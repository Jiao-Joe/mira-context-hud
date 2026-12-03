/**
 * Official Antigravity UI Sidecar Backend for Context & Token Viewer.
 *
 * Uses `sidecar_sdk` (`SidecarApp`, `Response`) when launched by Antigravity,
 * and supports `--standalone` loopback mode for local testing or browser preview.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, watchFile } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ackAuxPaneTrigger,
  collectTokenHistory,
  createLoopbackSessionToken,
  getMenubarMode,
  getSettings,
  getSidebarEntryStatus,
  guardLoopbackRequest,
  injectCsrfMeta,
  launchCliTerminal,
  LOOPBACK_SECURITY_HEADERS,
  markAuxPaneOpening,
  markAuxPaneSwitched,
  readLoopbackJsonBody,
  readAuxPaneTrigger,
  recordAuxActiveConversation,
  saveSettings,
  scanConversation,
  setSidebarEntrypoint,
  updateActiveSessionHint,
  waitForAuxPaneTrigger,
  writeAuxPaneTrigger,
  PLUGIN_ID,
  PLUGIN_URI,
  accountLedger,
  getAccountBadgesMap,
  getHostUserStatus,
  getLatestTodayByAccount
} from './collector.mjs';
import { controlFloatWindow, getFloatWindowStatus } from './float_window.mjs';
import { buildCapsulePayload, startComposerCapsule } from './composer_capsule.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_ASSETS = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8']
};

const NO_CACHE_HEADERS = { 'Cache-Control': 'no-store, must-revalidate' };

const LEGACY_FLOAT_STATE_PATH = join(
  homedir(),
  '.gemini',
  'antigravity',
  'sidecar_data',
  ['context', 'viewer'].join('-'),
  'dashboard',
  'data',
  'float_window_state.json'
);
let legacyMenubarDetected = false;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function detectLegacyMenubar() {
  try {
    const st = JSON.parse(readFileSync(LEGACY_FLOAT_STATE_PATH, 'utf-8'));
    return isPidAlive(st?.pid);
  } catch {
    return false;
  }
}

function getLegacyMenubarDetected() {
  return legacyMenubarDetected;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function ledgerResponseRev(summary, todayByAccount) {
  const capsule = getCapsuleStatus();
  const { updatedAt: _capsuleUpdatedAt, ...stableCapsuleStatus } = capsule;
  return createHash('sha1').update(stableStringify({
    ledgerRev: summary.rev,
    todayByAccount,
    capsuleStatus: stableCapsuleStatus,
    legacyMenubarDetected: getLegacyMenubarDetected()
  })).digest('hex').slice(0, 16);
}


let capsuleStatus = {
  state: 'disabled',
  mounted: false,
  reason: 'composer capsule not initialized',
  conflict: null,
  updatedAt: null
};

function getCapsuleStatus() {
  return { ...capsuleStatus };
}

function setCapsuleStatus(next) {
  capsuleStatus = { ...capsuleStatus, ...(next || {}), updatedAt: new Date().toISOString() };
}

let composerCapsule = null;
let composerCapsuleEnabled = true;
let officialRuntimeActive = false;
let capsuleTransition = Promise.resolve();
let capsuleShutdownStarted = false;

function productRootsFromDataDir(dataDir) {
  if (dataDir) {
    const root = resolve(dataDir);
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (basename(dir) === 'sidecar_data') return [dirname(dir)];
    }
    return [root];
  }
  return ['antigravity', 'antigravity-ide'].map((product) => join(homedir(), '.gemini', product));
}

function mergeAccountBadges(accounts = {}) {
  const badges = getAccountBadgesMap();
  const out = {};
  for (const [k, v] of Object.entries(accounts || {})) {
    if (!v || typeof v !== 'object') continue;
    const badge = badges[k] || v.tierBadge || '';
    out[k] = badge ? { ...v, tierBadge: badge } : v;
  }
  return out;
}

function createCapsuleInspect() {
  return async (convId) => {
    const [snap, host] = await Promise.all([
      scanConversation(convId, { skipRecentList: true }),
      getHostUserStatus(false, { background: true })
    ]);
    const summary = accountLedger.summarize();
    const accountsWithBadges = mergeAccountBadges(summary.accounts || {});
    const tail = Array.isArray(summary.sessions) ? summary.sessions[summary.sessions.length - 1] : null;
    const activeAccount = tail?.accountKey ? accountsWithBadges[tail.accountKey] : null;
    return buildCapsulePayload({
      scan: { ...snap, modelQuotas: host.quotas || [], planStatus: host.plan || {} },
      ledger: { ...summary, accounts: accountsWithBadges, activeAccount, todayByAccount: getLatestTodayByAccount() }
    });
  };
}

function transitionComposerCapsule(enabled) {
  capsuleTransition = capsuleTransition.then(async () => {
    if (!officialRuntimeActive || capsuleShutdownStarted) return;
    if (!enabled) {
      const current = composerCapsule;
      composerCapsule = null;
      if (current) await current.stop();
      setCapsuleStatus({ state: 'disabled', mounted: false, reason: 'composerCapsuleEnabled=false' });
      return;
    }
    if (composerCapsule) return;
    setCapsuleStatus({ state: 'starting', mounted: false, reason: 'composer capsule starting' });
    composerCapsule = startComposerCapsule(createCapsuleInspect(), {
      productRoots: productRootsFromDataDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR),
      onStatus: (st) => setCapsuleStatus(st),
      onOpenDashboard: () => writeAuxPaneTrigger({ targetPlugin: PLUGIN_ID, uri: PLUGIN_URI, action: 'open' }),
      isDashboardOpenAcked: (seq) => Number(readAuxPaneTrigger().ackSeq || 0) >= Number(seq || 0),
      onOrphan: () => {
        setCapsuleStatus({ state: 'orphan-exit', mounted: false });
        void shutdownOfficialSidecar('检测到孤儿进程');
      }
    });
  }).catch((err) => {
    setCapsuleStatus({ state: 'inject-failed', mounted: false, reason: String(err?.message || err || 'capsule transition failed') });
  });
  return capsuleTransition;
}

async function shutdownOfficialSidecar(reason = 'shutdown') {
  if (capsuleShutdownStarted) return;
  capsuleShutdownStarted = true;
  officialRuntimeActive = false;
  await capsuleTransition.catch(() => {});
  const current = composerCapsule;
  composerCapsule = null;
  try { await current?.stop(); } catch {}
  console.log(`[mira-context-hud] ${reason}，胶囊已清理`);
  process.exit(0);
}

function createHandlers(getDefaultConvId, makeResponse, handlerOpts = {}) {
  const allowDiskCacheWithoutLs = Boolean(handlerOpts.allowDiskCacheWithoutLs);
  return {
    indexHtml: () => makeResponse(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
      contentType: 'text/html; charset=utf-8',
      headers: NO_CACHE_HEADERS
    }),
    staticAsset: (file, contentType) => () =>
      makeResponse(readFileSync(join(__dirname, file), 'utf-8'), {
        contentType,
        headers: NO_CACHE_HEADERS
      }),

    apiContext: async (data = {}) => {
      const convId = data.conversationId || getDefaultConvId() || '';
      const force = data.force === '1' || data.force === 'true' || data.force === true;
      const snap = await scanConversation(convId, { force, allowDiskCacheWithoutLs });
      if (!force && data.etag && snap.etag && data.etag === snap.etag) {
        return {
          ok: true,
          unchanged: true,
          etag: snap.etag,
          conversationId: snap.conversationId,
          pinnedConvId: snap.pinnedConvId ?? null,
          recentConversations: snap.recentConversations
        };
      }
      return snap;
    },

    apiHistory: async (data = {}) => {
      const force = data.force === '1' || data.force === 'true' || data.force === true;
      const hist = await collectTokenHistory({ force, allowDiskCacheWithoutLs });
      if (!force && data.etag && hist.etag && data.etag === hist.etag) {
        return { ok: true, unchanged: true, etag: hist.etag };
      }
      return hist;
    },

    apiLedger: async (data = {}) => {
      const summary = accountLedger.summarize();
      const accountsWithBadges = mergeAccountBadges(summary.accounts || {});
      const summaryWithBadges = { ...summary, accounts: accountsWithBadges };
      const todayByAccount = getLatestTodayByAccount();
      const rev = ledgerResponseRev(summaryWithBadges, todayByAccount);
      if (data.rev && data.rev === rev) {
        return { ok: true, unchanged: true, rev };
      }
      const sessions = Array.isArray(summary.sessions) ? summary.sessions : [];
      const tail = sessions[sessions.length - 1];
      const activeAccount = tail?.accountKey ? (accountsWithBadges[tail.accountKey] || null) : null;
      return {
        ok: true,
        rev,
        activeAccount,
        accounts: accountsWithBadges,
        quotaDaily: summary.quotaDaily || {},
        todayByAccount,
        capsuleStatus: getCapsuleStatus(),
        legacyMenubarDetected: getLegacyMenubarDetected()
      };
    },
    apiGetSettings: async () => getSettings({ allowDiskCacheWithoutLs }),
    apiSaveSettings: async (data = {}) => {
      const out = await saveSettings(data);
      if (typeof data?.uiPreferences?.composerCapsuleEnabled === 'boolean') {
        composerCapsuleEnabled = data.uiPreferences.composerCapsuleEnabled;
        void transitionComposerCapsule(composerCapsuleEnabled);
      }
      return out;
    },
    apiLaunchCli: async (data = {}) => launchCliTerminal(data),
    apiFloatStatus: async () => getFloatWindowStatus(),
    apiFloatControl: async (data = {}) => controlFloatWindow(data),
    apiAuxTriggerGet: async (data = {}) => {
      const holdMs = Math.max(0, Math.min(1500, Number(data.holdMs || 0)));
      if (holdMs > 0) {
        await new Promise((r) => setTimeout(r, holdMs));
      }
      const since = Number(data.since || 0);
      const waitMs = Number(data.waitMs ?? data.timeoutMs ?? 8000);
      return waitForAuxPaneTrigger({ since, timeoutMs: waitMs });
    },
    apiAuxTriggerPost: async (data = {}) => {
      if (data.action === 'opening') {
        return markAuxPaneOpening({ seq: Number(data.seq || 0) });
      }
      if (data.action === 'ack') {
        return ackAuxPaneTrigger({
          seq: Number(data.seq || 0),
          plugin: String(data.plugin || PLUGIN_ID)
        });
      }
      if (data.action === 'switched') {
        return markAuxPaneSwitched({ seq: Number(data.seq || 0) });
      }
      if (data.action === 'hello') {
        return recordAuxActiveConversation({ convId: String(data.convId || '') });
      }
      const trigger = writeAuxPaneTrigger({
        targetPlugin: String(data.targetPlugin || PLUGIN_ID),
        uri: String(data.uri || PLUGIN_URI),
        action: String(data.action || 'toggle'),
        convId: typeof data.convId === 'string' ? data.convId : '',
        revealPath: typeof data.revealPath === 'string' ? data.revealPath : ''
      });
      if (trigger?.ok === false || !trigger?.seq) {
        return { ok: false, lockBusy: true, error: '共享触发锁繁忙，请稍后重试', trigger };
      }
      return { ok: true, trigger };
    },
    apiEntrypointsStatus: async () => {
      const fw = getFloatWindowStatus();
      return {
        ...getSidebarEntryStatus(),
        menubarEnabled: fw.menubarEnabled,
        menubarMode: fw.menubarMode || getMenubarMode(),
        menubarActive: fw.menubarActive,
        menubarSupported: fw.menubarSupported,
        shortcut: fw.shortcut,
        shortcutActive: fw.shortcutActive,
        auxShortcut: fw.auxShortcut,
        auxShortcutActive: fw.auxShortcutActive,
        floatWindow: fw,
        composerCapsuleEnabled,
        capsuleStatus: getCapsuleStatus(),
        legacyMenubarDetected: getLegacyMenubarDetected()
      };
    },
    apiEntrypointsControl: async (data = {}) => {
      if (data.target === 'shortcut-recording' || typeof data.recording === 'boolean') {
        const res = await controlFloatWindow({
          action: 'set-recording',
          recording: Boolean(data.recording)
        }).catch(() => ({ ok: false }));
        return {
          ...getSidebarEntryStatus(),
          ...res,
          floatWindow: getFloatWindowStatus()
        };
      }
      const isAuxShortcutUpdate = (
        data.target === 'aux-shortcut' ||
        data.auxShortcutReset === true ||
        data.auxAccelerator !== undefined ||
        data.auxShortcutAccelerator !== undefined ||
        typeof data.auxShortcutEnabled === 'boolean'
      );
      const isShortcutUpdate = !isAuxShortcutUpdate && (
        data.target === 'shortcut' ||
        data.shortcutReset === true ||
        data.reset === true ||
        data.accelerator !== undefined ||
        data.shortcutAccelerator !== undefined ||
        typeof data.shortcutEnabled === 'boolean' ||
        data.shortcutScope !== undefined ||
        data.scope !== undefined
      );
      const hasSessionHint = typeof data.pinnedConvId === 'string' || typeof data.activeHostConvId === 'string';
      if (hasSessionHint) {
        updateActiveSessionHint({
          pinnedConvId: typeof data.pinnedConvId === 'string' ? data.pinnedConvId : undefined,
          userFocusedConvId: typeof data.activeHostConvId === 'string' ? data.activeHostConvId : undefined,
          userFocusedAt: data.activeHostConvId ? Date.now() : undefined
        });
        await controlFloatWindow({ action: 'refresh-session' }).catch(() => {});
        if (
          !isShortcutUpdate &&
          !isAuxShortcutUpdate &&
          typeof data.menubarEnabled !== 'boolean' &&
          typeof data.menubarMode !== 'string' &&
          typeof data.sidebarEnabled !== 'boolean' &&
          !data.target
        ) {
          const fw = getFloatWindowStatus();
          return {
            ...getSidebarEntryStatus(),
            menubarEnabled: fw.menubarEnabled,
            menubarMode: fw.menubarMode || getMenubarMode(),
            menubarActive: fw.menubarActive,
            menubarSupported: fw.menubarSupported,
            shortcut: fw.shortcut,
            shortcutActive: fw.shortcutActive,
            auxShortcut: fw.auxShortcut,
            auxShortcutActive: fw.auxShortcutActive,
            floatWindow: fw
          };
        }
      }

      if (isAuxShortcutUpdate) {
        const res = await controlFloatWindow({
          action: 'set-aux-shortcut',
          enabled: typeof data.enabled === 'boolean' ? data.enabled : data.auxShortcutEnabled,
          accelerator: data.accelerator ?? data.auxAccelerator ?? data.auxShortcutAccelerator,
          scope: data.scope ?? data.shortcutScope,
          reset: Boolean(data.reset || data.auxShortcutReset)
        });
        return {
          ...getSidebarEntryStatus(),
          ...res,
          floatWindow: getFloatWindowStatus()
        };
      }

      if (isShortcutUpdate) {
        const res = await controlFloatWindow({
          action: 'set-shortcut',
          enabled: typeof data.enabled === 'boolean' ? data.enabled : data.shortcutEnabled,
          accelerator: data.accelerator ?? data.shortcutAccelerator,
          scope: data.scope ?? data.shortcutScope,
          reset: Boolean(data.reset || data.shortcutReset)
        });
        return {
          ...getSidebarEntryStatus(),
          ...res,
          floatWindow: getFloatWindowStatus()
        };
      }

      if (typeof data.menubarMode === 'string' || data.target === 'menubar-mode') {
        const res = await controlFloatWindow({
          action: 'set-menubar-mode',
          menubarMode: data.menubarMode
        });
        return {
          ...getSidebarEntryStatus(),
          ...res,
          floatWindow: getFloatWindowStatus()
        };
      }
      if (typeof data.menubarEnabled === 'boolean' || data.target === 'menubar') {
        const res = await controlFloatWindow({
          action: 'set-menubar',
          menubarEnabled: data.menubarEnabled
        });
        return {
          ...getSidebarEntryStatus(),
          ...res,
          floatWindow: getFloatWindowStatus()
        };
      }
      if (typeof data.sidebarEnabled === 'boolean' || data.target === 'sidebar') {
        const cur = getSidebarEntryStatus();
        const nextEnabled = typeof data.sidebarEnabled === 'boolean'
          ? data.sidebarEnabled
          : !cur.sidebarEnabled;
        const out = setSidebarEntrypoint(nextEnabled);
        return {
          ...out,
          floatWindow: getFloatWindowStatus()
        };
      }
      const res = await controlFloatWindow({ action: 'set-menubar' });
      return {
        ...getSidebarEntryStatus(),
        ...res,
        floatWindow: getFloatWindowStatus()
      };
    }
  };
}

async function startOfficialSidecar() {
  if (process.env.ANTIGRAVITY_SIDECAR_HOT_RELOAD !== '0') {
    let reloadTimer = null;
    for (const f of ['main.mjs', 'collector.mjs', 'account_ledger.mjs', 'composer_capsule.mjs', 'pricing.mjs', 'float_window.mjs', 'app.js', 'styles.css', 'index.html']) {
      watchFile(join(__dirname, f), { interval: 2500 }, (curr, prev) => {
        if (curr.mtimeMs > 0 && curr.mtimeMs !== prev.mtimeMs && !reloadTimer) {
          reloadTimer = setTimeout(() => { void shutdownOfficialSidecar('热重载'); }, 350);
        }
      });
    }
  }
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const h = createHandlers(
    () => app.config.conversationId || '',
    (body, opts) => new Response(body, opts)
  );

  app.page('/', h.indexHtml);
  app.page('/sidebar', h.indexHtml);
  for (const [route, [file, contentType]] of Object.entries(STATIC_ASSETS)) {
    app.api(route, h.staticAsset(file, contentType), 'GET');
  }

  app.api('/api/context', h.apiContext, 'GET');
  app.api('/api/history', h.apiHistory, 'GET');
  app.api('/api/ledger', h.apiLedger, 'GET');
  app.api('/api/settings', h.apiGetSettings, 'GET');
  app.api('/api/settings', h.apiSaveSettings, 'POST');
  app.api('/api/launch-cli', h.apiLaunchCli, 'POST');
  app.api('/api/float-window', h.apiFloatStatus, 'GET');
  app.api('/api/float-window', h.apiFloatControl, 'POST');
  app.api('/api/entrypoints', h.apiEntrypointsStatus, 'GET');
  app.api('/api/entrypoints', h.apiEntrypointsControl, 'POST');
  app.api('/api/aux-pane-trigger', h.apiAuxTriggerGet, 'GET');
  app.api('/api/aux-pane-trigger', h.apiAuxTriggerPost, 'POST');

  if (process.platform === 'darwin') {
    const t = setTimeout(() => {
      legacyMenubarDetected = detectLegacyMenubar();
      if (legacyMenubarDetected) return;
      controlFloatWindow({ action: 'ensure-menubar' }).catch(() => {});
    }, 350);
    t.unref?.();
  }

  accountLedger.enableWriter();

  try {
    const settings = await getSettings();
    composerCapsuleEnabled = settings.uiPreferences?.composerCapsuleEnabled !== false;
  } catch {}
  officialRuntimeActive = true;
  await transitionComposerCapsule(composerCapsuleEnabled);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => { void shutdownOfficialSidecar(sig); });
  }

  const sampleLedgerNow = async () => {
    try {
      const host = await getHostUserStatus(false, { background: false });
      accountLedger.sample(host);
      // Keep todayByAccount warm even when the side dashboard panel is closed
      await collectTokenHistory({ background: true }).catch(() => {});
    } catch {}
  };
  const firstSampleTimer = setTimeout(() => { sampleLedgerNow(); }, 2000);
  firstSampleTimer.unref?.();
  const ledgerTimer = setInterval(() => { sampleLedgerNow(); }, 60_000);
  ledgerTimer.unref?.();

  await app.run();
}

async function startStandaloneServer() {
  setCapsuleStatus({ state: 'missing', mounted: false, reason: 'standalone mode: composer CDP unavailable' });
  const portIdx = process.argv.indexOf('--port');
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1] || 18970) : 18970;
  const sessionToken = createLoopbackSessionToken();
  const h = createHandlers(
    () => process.env.ANTIGRAVITY_CONVERSATION_ID || '',
    (body, opts) => ({ __rawResponse: true, body, ...opts }),
    { allowDiskCacheWithoutLs: true }
  );

  const serveStandaloneHtml = async () => ({
    __rawResponse: true,
    body: injectCsrfMeta(readFileSync(join(__dirname, 'index.html'), 'utf-8'), sessionToken),
    contentType: 'text/html; charset=utf-8',
    headers: NO_CACHE_HEADERS
  });

  const routes = new Map([
    ['GET:/', serveStandaloneHtml],
    ['GET:/sidebar', serveStandaloneHtml],
    ['GET:/preload.js', async () => ({
      __rawResponse: true,
      body: 'window.sidecar = window.sidecar || { conversationId: new URLSearchParams(location.search).get("conversationId") || "", fetch: (u, o) => fetch(u, o), getWorkspaceUris: async () => [], onWorkspaceChange: () => () => {} };',
      contentType: 'application/javascript; charset=utf-8',
      headers: NO_CACHE_HEADERS
    })],
    ['GET:/styles.css', async () => h.staticAsset('styles.css', 'text/css; charset=utf-8')()],
    ['GET:/app.js', async () => h.staticAsset('app.js', 'application/javascript; charset=utf-8')()],
    ['GET:/api/context', h.apiContext],
    ['GET:/api/history', h.apiHistory],
    ['GET:/api/ledger', h.apiLedger],
    ['GET:/api/settings', h.apiGetSettings],
    ['POST:/api/settings', h.apiSaveSettings],
    ['POST:/api/launch-cli', h.apiLaunchCli],
    ['GET:/api/float-window', h.apiFloatStatus],
    ['POST:/api/float-window', h.apiFloatControl],
    ['GET:/api/entrypoints', h.apiEntrypointsStatus],
    ['POST:/api/entrypoints', h.apiEntrypointsControl],
    ['GET:/api/aux-pane-trigger', h.apiAuxTriggerGet],
    ['POST:/api/aux-pane-trigger', h.apiAuxTriggerPost]
  ]);

  const server = createServer(async (req, res) => {
    try {
      const activePort = server.address()?.port || port;
      const guard = guardLoopbackRequest(req, res, { port: activePort, token: sessionToken });
      if (!guard.ok) return;

      const lookupMethod = guard.method === 'HEAD' ? 'GET' : guard.method;
      const handler = routes.get(`${lookupMethod}:${guard.url.pathname}`);
      if (!handler) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          ...NO_CACHE_HEADERS,
          ...LOOPBACK_SECURITY_HEADERS
        });
        res.end(guard.method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'Not found' }));
        return;
      }

      const data = Object.fromEntries(guard.url.searchParams.entries());
      if (guard.method === 'POST') {
        const postBody = await readLoopbackJsonBody(req);
        Object.assign(data, postBody);
      }

      const out = await handler(data);
      if (out?.__rawResponse) {
        res.writeHead(out.status || 200, {
          'Content-Type': out.contentType || 'text/plain; charset=utf-8',
          ...(out.headers || {}),
          ...LOOPBACK_SECURITY_HEADERS
        });
        res.end(guard.method === 'HEAD' ? undefined : out.body);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        ...NO_CACHE_HEADERS,
        ...LOOPBACK_SECURITY_HEADERS
      });
      res.end(guard.method === 'HEAD' ? undefined : JSON.stringify(out));
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      if (!res.headersSent) {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          ...NO_CACHE_HEADERS,
          ...LOOPBACK_SECURITY_HEADERS
        });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal server error' }));
      }
    }
  });

  const shouldOpen = process.argv.includes('--open');
  const openInBrowser = (targetUrl) => {
    if (process.platform === 'darwin') {
      execFile('/usr/bin/open', [targetUrl], () => {});
    } else if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', targetUrl], () => {});
    } else {
      execFile('xdg-open', [targetUrl], () => {});
    }
  };

  let retriedAnyPort = false;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && !retriedAnyPort) {
      retriedAnyPort = true;
      server.listen(0, '127.0.0.1');
      return;
    }
    console.error(`[mira-context-hud] server failed: ${err.message}`);
    process.exitCode = 1;
  });

  server.listen(port, '127.0.0.1', () => {
    const actualUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(`[mira-context-hud] Web 看板已启动：${actualUrl}（按 Ctrl+C 退出）`);
    if (shouldOpen) openInBrowser(actualUrl);
  });
}

if (process.argv.includes('--standalone') || !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
  startStandaloneServer();
} else {
  startOfficialSidecar();
}
