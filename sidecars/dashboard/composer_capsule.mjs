/**
 * Read-only composer capsule injector for mira-context-hud.
 * It mounts a compact account/quota projection in the Antigravity composer footer
 * through the local CDP endpoint. No model picker, effort control, or telemetry hijack.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const INSTANCE_TS = Date.now();
const TICK_MS = 2000;
const CDP_IDLE_MS = 15000;
export const CAPSULE_HOST_ID = 'mira-hud-capsule-host';
export const LEGACY_CAPSULE_HOST_ID = 'agy-capsule-host';

export const PORT_FILE = process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
  : process.platform === 'win32'
    ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort');

async function loopbackFetch(url, init = {}) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) throw new Error('non-loopback URL rejected');
  return fetch(u, { ...init, redirect: 'error' });
}

export function createComposerOriginResolver(productRoots = [], env = process.env, now = Date.now) {
  let session;
  return async function composerOrigin() {
    const address = env.ANTIGRAVITY_LS_ADDRESS;
    const token = env.ANTIGRAVITY_CSRF_TOKEN;
    const match = /^(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(address || '');
    if (!match || +match[2] > 65535 || !token) { session = null; return null; }
    for (const root of productRoots) {
      let hub;
      try { hub = JSON.parse(readFileSync(join(root, 'daemon', `hub_${match[2]}.json`), 'utf8')); } catch { continue; }
      if (hub?.httpPort !== +match[2] || !Number.isInteger(hub.httpsPort) || hub.httpsPort < 1 || hub.httpsPort > 65535) continue;
      const origin = new URL(`https://127.0.0.1:${hub.httpsPort}`).origin;
      if (!session || session.address !== address || session.token !== token || session.origin !== origin || session.pid !== hub.pid) {
        session = { address, token, origin, pid: hub.pid, verified: false, retryAt: 0, delay: 4000 };
      }
      if (session.verified) return origin;
      if (now() < session.retryAt) return null;
      try {
        const res = await loopbackFetch(`http://${match[1]}:${match[2]}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': token },
          body: '{}',
          signal: AbortSignal.timeout(3000)
        });
        await res.body?.cancel();
        if (res.ok) { session.verified = true; return origin; }
      } catch {}
      session.retryAt = now() + session.delay;
      session.delay = Math.min(60_000, session.delay * 2);
      return null;
    }
    session = null;
    return null;
  };
}

export function isValidDevtoolsWsUrl(raw, expectedPort, targetId) {
  try {
    const ws = new URL(raw);
    const expected = new URL(`ws://127.0.0.1:${expectedPort}`);
    return ws.origin === expected.origin &&
      ws.pathname === `/devtools/page/${targetId}` &&
      !ws.username && !ws.password && !ws.search && !ws.hash;
  } catch { return false; }
}

export function filterComposerTargets(targets, origin, port) {
  return (Array.isArray(targets) ? targets : []).filter((t) => {
    if (!origin || t?.type !== 'page' || typeof t.id !== 'string' || !t.id) return false;
    try {
      if (new URL(t.url).origin !== origin) return false;
    } catch { return false; }
    return isValidDevtoolsWsUrl(t.webSocketDebuggerUrl, port, t.id);
  });
}

export function payloadNeedsApply(entry, payload, path, convId, loadedMain = true) {
  return entry.lastPayload !== payload || entry.lastPath !== path || entry.lastConversationId !== convId || loadedMain === false;
}

function pageRuntimeSource() {
  return `(() => {
  const INSTANCE_TS = __OWNER__;
  const HOST_ID = '${CAPSULE_HOST_ID}';
  const LEGACY_ID = '${LEGACY_CAPSULE_HOST_ID}';
  const previous = globalThis.__miraHudCapsule;
  if (previous?.owner > INSTANCE_TS) return 'superseded';
  try { previous?.dispose?.(); } catch {}
  function findFooterLeft() {
    let main = null, fresh = null;
    const excluded = '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';
    for (const el of document.querySelectorAll('.agy-composer-footer > div:first-child')) {
      if (el.closest(excluded)) continue;
      const view = el.closest('[data-testid="conversation-view"]');
      if (!view && !el.closest('[data-testid="agent-input-box"]')?.closest('[data-media-drop-scope]')) continue;
      if (!el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      if (Math.min(r.bottom, innerHeight) <= Math.max(r.top, 0) || Math.min(r.right, innerWidth) <= Math.max(r.left, 0)) continue;
      if (view) {
        const pane = view.closest('[data-pane-id]');
        if (pane && !pane.hasAttribute('data-pane-unfocused')) return el;
        main ??= el;
      } else fresh ??= el;
    }
    return main || fresh;
  }
  function convIdOf(el) {
    const id = el?.getAttribute('data-cascade-id') || el?.closest('[data-testid="conversation-view"]')?.getAttribute('data-cascade-id') || '';
    if (/^[0-9a-f-]{36}$/i.test(id)) return id;
    const parts = location.pathname.split('/');
    const cIdx = parts.indexOf('c');
    const fromPath = cIdx >= 0 ? (parts[cIdx + 1] || '') : '';
    return /^[0-9a-f-]{36}$/i.test(fromPath) ? fromPath : '';
  }
  function parseColorLuma(color) {
    if (!color || color === 'transparent') return null;
    const raw = String(color).trim();
    const srgb = raw.match(/^color\\(\\s*srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+%?))?\\s*\\)$/i);
    if (srgb) {
      let a = 1;
      if (srgb[4] !== undefined) a = srgb[4].endsWith('%') ? parseFloat(srgb[4]) / 100 : Number(srgb[4]);
      if (!Number.isFinite(a) || a < 0.08) return null;
      return (0.299 * Number(srgb[1]) + 0.587 * Number(srgb[2]) + 0.114 * Number(srgb[3])) * 255;
    }
    const rgb = raw.match(/^rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:\\s*[,\\/]\\s*([\\d.]+%?))?\\s*\\)$/i);
    if (rgb) {
      let a = 1;
      if (rgb[4] !== undefined) a = rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : Number(rgb[4]);
      if (!Number.isFinite(a) || a < 0.08) return null;
      return 0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3]);
    }
    return null;
  }
  function detectLightTheme(anchor) {
    const rootEl = document.documentElement;
    const bodyEl = document.body;
    if (typeof getComputedStyle === 'function') {
      let cur = anchor;
      for (let i = 0; cur && i < 12; i += 1) {
        try {
          const luma = parseColorLuma(getComputedStyle(cur).backgroundColor);
          if (luma !== null) return luma >= 150;
        } catch {}
        cur = cur.parentElement;
      }
      for (const el of [bodyEl, rootEl]) {
        if (!el) continue;
        try {
          const cs = getComputedStyle(el);
          const luma = parseColorLuma(cs.backgroundColor);
          if (luma !== null) return luma >= 150;
          const scheme = String(cs.colorScheme || '').trim().toLowerCase();
          if (scheme === 'dark') return false;
          if (scheme === 'light') return true;
        } catch {}
      }
    }
    const hint = [
      rootEl?.getAttribute?.('data-theme') || '',
      rootEl?.className || '',
      bodyEl?.getAttribute?.('data-theme') || '',
      bodyEl?.className || ''
    ].join(' ').toLowerCase().split(/\\s+/);
    if (hint.some((c) => c === 'dark' || c === 'dark-theme' || c === 'theme-dark')) return false;
    if (hint.some((c) => c === 'light' || c === 'light-theme' || c === 'theme-light')) return true;
    try {
      if (typeof matchMedia === 'function') return matchMedia('(prefers-color-scheme: light)').matches;
    } catch {}
    return false;
  }
  function mount(data) {
    const footer = findFooterLeft();
    if (!footer) return false;
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      host.style.display = 'contents';
      host.setAttribute('translate', 'no');
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>' +
        ':host{display:contents}' +
        '.bar{display:inline-flex;align-items:center;gap:6px;margin-inline:6px;font:12.5px/1.25 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none}' +
        '.slot{position:relative;display:inline-flex;align-items:center}' +
        '.pill{appearance:none;-webkit-appearance:none;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.085);outline:0;display:inline-flex;align-items:center;gap:7px;padding:3px 8px;border-radius:7px;font:inherit;color:#e4e4e7;white-space:nowrap;cursor:pointer;transition:background .15s ease,border-color .15s ease}' +
        '.pill:hover,.slot.open .pill{background:rgba(255,255,255,.095);border-color:rgba(255,255,255,.16)}' +
        '.pill-ctx{padding-left:4px}' +
        '.seg{display:inline-flex;align-items:center;gap:3.5px}' +
        '.lbl{color:#9ca3af;font-weight:400}' +
        '.ic{width:13px;height:13px;flex:none;stroke:#a1a1aa;fill:none;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}' +
        '.tier{font-size:11px;font-weight:650;padding:1.5px 6px;border-radius:5px;letter-spacing:.01em}' +
        '.tier-ultra{color:#c9b2e8;background:rgba(168,139,212,.18);box-shadow:inset 0 0 0 1px rgba(196,170,232,.22)}' +
        '.tier-pro{color:#93bdf2;background:rgba(96,150,224,.18);box-shadow:inset 0 0 0 1px rgba(147,189,242,.22)}' +
        '.tier-other{color:#c4c4cc;background:rgba(161,161,170,.16)}' +
        '.c-bright{color:#e4e4e7;font-weight:500}' +
        '.c-soft{color:#d4d4d8;font-weight:450}' +
        '.c-green{color:#9dcbb5;font-weight:500}' +
        '.c-warn{color:#ddb87a;font-weight:550}' +
        '.c-hot{color:#df8a8a;font-weight:600}' +
        '.burn{color:#d6b47c;font-weight:500;font-size:11.5px;margin-left:1px}' +
        '.pop{display:none;position:absolute;bottom:calc(100% + 10px);left:0;width:288px;padding:12px 14px;border:1px solid rgba(255,255,255,.14);border-radius:12px;background:rgba(22,22,26,.97);backdrop-filter:blur(14px);box-shadow:0 12px 32px rgba(0,0,0,.44);color:#a1a1aa;font:12.5px/1.48 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:normal;z-index:9999}' +
        '.slot[data-slot="quota"] .pop{left:auto;right:0}' +
        '.slot.open .pop{display:block}' +
        '.pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;padding-bottom:7px;border-bottom:1px solid rgba(255,255,255,.09);color:#f4f4f5;font-weight:600}' +
        '.row{display:flex;justify-content:space-between;align-items:center;gap:10px;margin:5px 0}' +
        '.row b{color:#f4f4f5;font-weight:550}' +
        '.sub-list{margin-top:7px;padding-top:7px;border-top:1px dashed rgba(255,255,255,.1)}' +
        '.sub-ttl{font-size:11.5px;color:#d4d4d8;margin-bottom:4px;font-weight:550}' +
        '.note{opacity:.72;font-size:11.5px;margin-top:6px}' +
        '.btn{margin-top:9px;width:100%;appearance:none;border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:6px 10px;background:rgba(255,255,255,.09);color:#f4f4f5;font-size:12px;font-weight:550;cursor:pointer;transition:background .15s}' +
        '.btn:hover{background:rgba(255,255,255,.16)}' +
        '.hint{color:#fbbf24;font-size:11.5px;margin-top:6px;display:none}' +
        '.bar.theme-light .pill{background:rgba(24,24,27,.045);border-color:rgba(24,24,27,.13);color:#18181b}' +
        '.bar.theme-light .pill:hover,.bar.theme-light .slot.open .pill{background:rgba(24,24,27,.09);border-color:rgba(24,24,27,.24)}' +
        '.bar.theme-light .lbl{color:#52525b}' +
        '.bar.theme-light .ic{stroke:#52525b}' +
        '.bar.theme-light .tier-ultra{color:#6d28d9;background:rgba(124,58,237,.12);box-shadow:inset 0 0 0 1px rgba(124,58,237,.26)}' +
        '.bar.theme-light .tier-pro{color:#1d4ed8;background:rgba(37,99,235,.11);box-shadow:inset 0 0 0 1px rgba(37,99,235,.24)}' +
        '.bar.theme-light .tier-other{color:#3f3f46;background:rgba(63,63,70,.1);box-shadow:inset 0 0 0 1px rgba(63,63,70,.18)}' +
        '.bar.theme-light .c-bright{color:#18181b;font-weight:550}' +
        '.bar.theme-light .c-soft{color:#27272a;font-weight:500}' +
        '.bar.theme-light .c-green{color:#15803d;font-weight:550}' +
        '.bar.theme-light .c-warn{color:#b45309;font-weight:600}' +
        '.bar.theme-light .c-hot{color:#dc2626;font-weight:650}' +
        '.bar.theme-light .burn{color:#b45309;font-weight:600}' +
        '.bar.theme-light .pop{border-color:rgba(24,24,27,.14);background:rgba(255,255,255,.97);box-shadow:0 12px 32px rgba(0,0,0,.14);color:#52525b}' +
        '.bar.theme-light .pop-head{border-bottom-color:rgba(24,24,27,.09);color:#18181b}' +
        '.bar.theme-light .row b{color:#18181b}' +
        '.bar.theme-light .sub-list{border-top-color:rgba(24,24,27,.12)}' +
        '.bar.theme-light .sub-ttl{color:#3f3f46}' +
        '.bar.theme-light .btn{border-color:rgba(24,24,27,.14);background:rgba(24,24,27,.055);color:#18181b}' +
        '.bar.theme-light .btn:hover{background:rgba(24,24,27,.11)}' +
        '.bar.theme-light .hint{color:#b45309}' +
        '.bar.compact-sm .opt-sm{display:none}' +
        '.bar.compact-xs .opt-sm,.bar.compact-xs .opt-md{display:none}' +
        '</style>' +
        '<div class="bar" data-el="bar">' +
          '<span class="slot" data-slot="ctx"><button type="button" class="pill pill-ctx" data-btn="ctx"></button><div class="pop" data-pop="ctx"></div></span>' +
          '<span class="slot opt-sm" data-slot="cost"><button type="button" class="pill" data-btn="cost"></button><div class="pop" data-pop="cost"></div></span>' +
          '<span class="slot" data-slot="quota"><button type="button" class="pill" data-btn="quota"></button><div class="pop" data-pop="quota"></div></span>' +
        '</div>';
      const bar = shadow.querySelector('[data-el="bar"]');
      const closeAll = () => shadow.querySelectorAll('.slot.open').forEach((s) => s.classList.remove('open'));
      bar.addEventListener('click', (ev) => {
        const openDash = ev.target?.closest?.('[data-open-dashboard]');
        if (openDash) {
          ev.stopPropagation();
          delete host.dataset.ackOpen;
          globalThis.__miraHudOpenDashboard?.();
          const hint = openDash.parentElement?.querySelector?.('[data-el="hint"]');
          if (hint) {
            hint.style.display = 'none';
            setTimeout(() => { if (!host.dataset.ackOpen) hint.style.display = 'block'; }, 1500);
          }
          return;
        }
        const btn = ev.target?.closest?.('[data-btn]');
        if (!btn) { ev.stopPropagation(); return; }
        ev.stopPropagation();
        const slot = btn.closest('.slot');
        const wasOpen = slot?.classList.contains('open');
        closeAll();
        if (slot && !wasOpen) {
          slot.classList.add('open');
          if (data) render(host, data);
        }
      });
      if (!outsideClickHandler) {
        outsideClickHandler = () => document.getElementById(HOST_ID)?.shadowRoot?.querySelectorAll('.slot.open')?.forEach((s) => s.classList.remove('open'));
        document.addEventListener('click', outsideClickHandler);
      }
      if (!escHandler) {
        escHandler = (ev) => { if (ev.key === 'Escape') outsideClickHandler?.(); };
        document.addEventListener('keydown', escHandler);
      }
    }
    if (host.parentElement !== footer) footer.appendChild(host);
    render(host, data || {});
    return true;
  }
  function pct(x) { return Number.isFinite(x) ? Math.round(x) + '%' : '--'; }
  function money(x) { return Number.isFinite(x) ? '$' + x.toFixed(2) : '--'; }
  function burn(x) { return Number.isFinite(x) ? '-' + x.toFixed(1) + '%' : '--'; }
  function fmtTok(n) {
    if (!Number.isFinite(n)) return '--';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  }
  function fmtReset(iso) {
    if (!iso) return '满额未激活';
    const ms = Date.parse(iso) - Date.now();
    if (!Number.isFinite(ms)) return '--';
    if (ms <= 0) return '即将重置';
    const mins = Math.floor(ms / 60000);
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    return d > 0 ? d + 'd ' + h + 'h' : (h > 0 ? h + 'h ' + m + 'm' : m + 'm');
  }
  function esc(x) { return String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function quotaColor(v) {
    if (!Number.isFinite(v)) return 'c-bright';
    if (v <= 20) return 'c-hot';
    if (v <= 50) return 'c-warn';
    return 'c-bright';
  }
  function render(host, d) {
    const root = host.shadowRoot;
    const bar = root.querySelector('[data-el="bar"]');
    const btnCtx = root.querySelector('[data-btn="ctx"]');
    const btnCost = root.querySelector('[data-btn="cost"]');
    const btnQuota = root.querySelector('[data-btn="quota"]');
    const popCtx = root.querySelector('[data-pop="ctx"]');
    const popCost = root.querySelector('[data-pop="cost"]');
    const popQuota = root.querySelector('[data-pop="quota"]');
    const tierLabel = esc(d.tierBadge || (d.tierKey === 'ultra' ? 'Ultra' : d.tierKey === 'pro' ? 'Pro' : '--'));
    const tierCls = d.tierKey === 'ultra' ? 'tier tier-ultra' : d.tierKey === 'pro' ? 'tier tier-pro' : 'tier tier-other';
    const ctxCls = Number.isFinite(d.contextPct) ? (d.contextPct >= 85 ? 'c-hot' : d.contextPct >= 70 ? 'c-warn' : 'c-bright') : 'c-bright';
    const cacheCls = Number.isFinite(d.cachePct) ? (d.cachePct < 50 ? 'c-hot' : d.cachePct < 75 ? 'c-warn' : 'c-bright') : 'c-bright';
    const icDb = '<svg class="ic" viewBox="0 0 16 16"><ellipse cx="8" cy="4" rx="5.2" ry="2"/><path d="M2.8 4v8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V4"/><path d="M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2"/></svg>';
    const icCache = '<svg class="ic" viewBox="0 0 16 16"><path d="M8 2.4 2.6 5.2 8 8l5.4-2.8L8 2.4Z"/><path d="M2.6 8.2 8 11l5.4-2.8"/><path d="M2.6 11.2 8 14l5.4-2.8"/></svg>';
    const icZap = '<svg class="ic" viewBox="0 0 16 16"><path d="M9.1 1.8 3.8 8.7h4l-.9 5.5 5.3-6.9h-4l.9-5.5Z"/></svg>';
    const icClk = '<svg class="ic" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.6V8l2.3 1.4"/></svg>';
    const icCal = '<svg class="ic" viewBox="0 0 16 16"><rect x="2.4" y="3.3" width="11.2" height="10.2" rx="1.8"/><path d="M2.4 6.5h11.2M5.5 2v2.4M10.5 2v2.4"/></svg>';
    const wkBurnHtml = Number.isFinite(d.weeklyTodayPct) && d.weeklyTodayPct > 0
      ? '<span class="burn">(-' + d.weeklyTodayPct.toFixed(1) + '%)</span>'
      : '';

    btnCtx.innerHTML =
      '<span class="' + tierCls + '">' + tierLabel + '</span>' +
      '<span class="seg ' + ctxCls + '">' + icDb + pct(d.contextPct) + '</span>' +
      '<span class="seg ' + cacheCls + ' opt-md">' + icCache + pct(d.cachePct) + '</span>';

    btnCost.innerHTML =
      '<span class="seg c-soft">' + icZap + (d.tokPerSec || 0) + ' <span class="lbl">t/s</span></span>' +
      '<span class="seg c-bright">' + money(d.todayCostUSD) + '</span>';

    btnQuota.innerHTML =
      '<span class="seg ' + quotaColor(d.fiveHourPct) + ' opt-md">' + icClk + pct(d.fiveHourPct) + '</span>' +
      '<span class="seg ' + quotaColor(d.weeklyPct) + '">' + icCal + pct(d.weeklyPct) + '</span>' +
      wkBurnHtml;

    const dashBtn = '<button class="btn" data-open-dashboard>打开全景看板</button><div class="hint" data-el="hint">请先在侧栏打开一次全景看板</div>';
    const idleMin = d.lastTurnAt ? Math.max(0, Math.floor((Date.now() - d.lastTurnAt) / 60000)) : null;

    popCtx.innerHTML =
      '<div class="pop-head"><span>本窗上下文与缓存</span><span class="' + tierCls + '">' + tierLabel + '</span></div>' +
      (d.model ? '<div class="row"><span>当前模型</span><b>' + esc(d.model) + '</b></div>' : '') +
      '<div class="row"><span>窗口占用</span><b>' + fmtTok(d.usedTokens) + ' / ' + fmtTok(d.maxTokens) + '（' + pct(d.contextPct) + '）</b></div>' +
      '<div class="row"><span>本轮缓存命中</span><b class="' + (d.cachePct >= 80 ? 'c-green' : cacheCls) + '">' + pct(d.cachePct) + '</b></div>' +
      (Number.isFinite(d.sessionCostUSD) ? '<div class="row"><span>本会话折算</span><b>' + money(d.sessionCostUSD) + (d.sessionCacheSavingsUSD > 0 ? '（省 ' + money(d.sessionCacheSavingsUSD) + '）' : '') + '</b></div>' : '') +
      (idleMin == null ? '' : '<div class="row"><span>距上轮静置</span><b>' + idleMin + ' 分钟</b></div>') +
      dashBtn;

    const fmtSub = (a) => {
      const chSegs = [];
      const bySource = a?.bySource;
      if (bySource && typeof bySource === 'object') {
        if (bySource.desktop?.costUSD > 0 || bySource.desktop?.totalTokens > 0) chSegs.push('桌面 ' + money(bySource.desktop.costUSD));
        if (bySource.cli?.costUSD > 0 || bySource.cli?.totalTokens > 0) chSegs.push('CLI ' + money(bySource.cli.costUSD));
        if (bySource.home?.costUSD > 0 || bySource.home?.totalTokens > 0) chSegs.push('Home ' + money(bySource.home.costUSD));
      }
      let out = '';
      if (chSegs.length) {
        out += '<div style="font-size:11px;opacity:.72;margin:-1px 0 3px 8px">└ ' + chSegs.join(' · ') + '</div>';
      }
      if (a?.quotaSummary) {
        const qParts = String(a.quotaSummary).split(/\s*·\s*/).filter(Boolean);
        qParts.forEach((p, idx) => {
          const mb = idx === qParts.length - 1 ? 6 : 2;
          out += '<div class="burn" style="font-size:11px;margin:0 0 ' + mb + 'px 8px">└ 周额度 ' + esc(p) + '</div>';
        });
      } else if (chSegs.length) {
        out = out.replace('margin:-1px 0 3px 8px', 'margin:-1px 0 6px 8px');
      }
      return out;
    };
    const acctRows = Array.isArray(d.todayAccounts) && d.todayAccounts.length
      ? '<div class="sub-list"><div class="sub-ttl">今日全账号汇总（Token · 折算 · 额度）</div>' +
        d.todayAccounts.map((a) => '<div class="row"><span>' + esc(a.label) + '</span><b>' + fmtTok(a.totalTokens) + ' · ' + money(a.costUSD) + '</b></div>' + fmtSub(a)).join('') +
        '</div>'
      : '';
    popCost.innerHTML =
      '<div class="pop-head"><span>速度与今日账单</span><span class="c-bright">' + money(d.todayCostUSD) + '</span></div>' +
      '<div class="row"><span>最新生成速度</span><b>' + (d.tokPerSec || 0) + ' tok/s</b></div>' +
      (Number.isFinite(d.ttft) ? '<div class="row"><span>首字延迟 TTFT</span><b>' + d.ttft.toFixed(2) + 's</b></div>' : '') +
      '<div class="row"><span>本号今日 Token</span><b>' + fmtTok(d.todayTokens) + '</b></div>' +
      '<div class="row"><span>本号今日折算</span><b>' + money(d.todayCostUSD) + '</b></div>' +
      acctRows +
      dashBtn;

    const otherAccts = Array.isArray(d.otherTodayAccounts) && d.otherTodayAccounts.length
      ? '<div class="sub-list"><div class="sub-ttl">今日其他已用账号（切号留存）</div>' +
        d.otherTodayAccounts.map((a) => {
          const qParts = String(a.quotaSummary || '').split(/\s*·\s*/).filter(Boolean);
          if (qParts.length > 1) {
            return (
              '<div class="row"><span>' + esc(a.label) + '</span><b>' + fmtTok(a.totalTokens) + ' · ' + money(a.costUSD) + '</b></div>' +
              qParts.map((p, idx) => '<div class="burn" style="font-size:11px;margin:0 0 ' + (idx === qParts.length - 1 ? 5 : 2) + 'px 8px">└ 周额度 ' + esc(p) + '</div>').join('')
            );
          }
          return (
            '<div class="row"><span>' + esc(a.label) + '</span><b class="burn">' + esc(a.quotaSummary || '—') + '</b></div>' +
            '<div style="font-size:11px;opacity:.74;margin:-2px 0 4px 8px">└ ' + fmtTok(a.totalTokens) + ' · ' + money(a.costUSD) + '</div>'
          );
        }).join('') +
        '</div>'
      : '';
    popQuota.innerHTML =
      '<div class="pop-head"><span class="' + tierCls + '">' + tierLabel + '</span><b>' + esc(d.maskedEmail || '当前账号') + '</b></div>' +
      '<div class="row"><span>Gemini 5h 余量</span><b class="' + quotaColor(d.gemini5hPct) + '">' + pct(d.gemini5hPct) + ' · ' + fmtReset(d.gemini5hReset) + '</b></div>' +
      '<div class="row"><span>Gemini 每周（今耗）</span><b><span class="' + quotaColor(d.geminiWeeklyPct) + '">' + pct(d.geminiWeeklyPct) + '</span> <span class="burn">(' + burn(d.geminiTodayPct) + ')</span> · ' + fmtReset(d.geminiWeeklyReset) + '</b></div>' +
      '<div class="row"><span>Claude 5h 余量</span><b class="' + quotaColor(d.claude5hPct) + '">' + pct(d.claude5hPct) + ' · ' + fmtReset(d.claude5hReset) + '</b></div>' +
      '<div class="row"><span>Claude 每周（今耗）</span><b><span class="' + quotaColor(d.claudeWeeklyPct) + '">' + pct(d.claudeWeeklyPct) + '</span> <span class="burn">(' + burn(d.claudeTodayPct) + ')</span> · ' + fmtReset(d.claudeWeeklyReset) + '</b></div>' +
      otherAccts +
      '<div class="note">周额度为账号全端合计 · 与本机 Token 口径独立</div>' +
      dashBtn;

    const outerFooter = host.parentElement?.closest?.('.agy-composer-footer') || host.parentElement;
    if (resizeObserver && resizeObserver._target !== outerFooter) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    const applyCompact = () => {
      const w = outerFooter?.clientWidth || 1000;
      bar.classList.toggle('compact-sm', w < 660);
      bar.classList.toggle('compact-xs', w < 460);
    };
    const applyTheme = () => {
      bar.classList.toggle('theme-light', detectLightTheme(outerFooter || host.parentElement));
    };
    applyCompact();
    applyTheme();
    if (!resizeObserver && typeof ResizeObserver !== 'undefined' && outerFooter) {
      resizeObserver = new ResizeObserver(applyCompact);
      resizeObserver._target = outerFooter;
      resizeObserver.observe(outerFooter);
    }
    if (!themeObserver && typeof MutationObserver !== 'undefined') {
      themeObserver = new MutationObserver(() => {
        const curBar = document.getElementById(HOST_ID)?.shadowRoot?.querySelector?.('[data-el="bar"]');
        if (curBar) curBar.classList.toggle('theme-light', detectLightTheme(document.getElementById(HOST_ID)?.parentElement));
      });
      for (const targetEl of [document.documentElement, document.body]) {
        if (targetEl) themeObserver.observe(targetEl, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'] });
      }
    }
    if (!themeMedia && typeof matchMedia === 'function') {
      try {
        themeMedia = matchMedia('(prefers-color-scheme: light)');
        themeMediaHandler = () => {
          const curBar = document.getElementById(HOST_ID)?.shadowRoot?.querySelector?.('[data-el="bar"]');
          if (curBar) curBar.classList.toggle('theme-light', detectLightTheme(document.getElementById(HOST_ID)?.parentElement));
        };
        themeMedia.addEventListener?.('change', themeMediaHandler);
      } catch {
        themeMedia = null;
        themeMediaHandler = null;
      }
    }
  }
  function removeHost() {
    resizeObserver?.disconnect();
    resizeObserver = null;
    document.getElementById(HOST_ID)?.remove();
  }
  function sync(payload) {
    const footer = findFooterLeft();
    if (!footer) return { hasFooter: false, conversationId: '' };
    const cid = convIdOf(footer);
    if (cid !== syncConvId) {
      syncConvId = cid;
      data = null;
      payload = null;
      removeHost();
    }
    mount(payload || data || {});
    return { hasFooter: true, conversationId: cid, path: location.pathname };
  }
  let data = null, disposed = false, lastReadAt = Date.now(), syncConvId = '__init__', resizeObserver = null, themeObserver = null, themeMedia = null, themeMediaHandler = null, outsideClickHandler = null, escHandler = null;
  const timer = setInterval(() => {
    if (Date.now() - lastReadAt > 15000) {
      removeHost();
      if (globalThis.__miraHudCapsule === api) delete globalThis.__miraHudCapsule;
      clearInterval(timer);
      return;
    }
    sync(data);
  }, 1000);
  const api = {
    owner: INSTANCE_TS,
    hash: '__HASH__',
    readState(caller) {
      if (caller < INSTANCE_TS) return 'superseded';
      lastReadAt = Date.now();
      const legacyLive = !!document.getElementById(LEGACY_ID) && !!globalThis.__agyCapsuleDeck;
      const staleLegacyDom = !!document.getElementById(LEGACY_ID) && !globalThis.__agyCapsuleDeck;
      if (legacyLive) removeHost();
      const cur = legacyLive ? { hasFooter: false, conversationId: '' } : sync(data);
      return { owner: INSTANCE_TS, hash: '__HASH__', path: location.pathname, mounted: !!document.getElementById(HOST_ID), conflict: legacyLive ? 'conflict_agy_capsule' : (staleLegacyDom ? 'stale_agy_capsule_dom' : null), ...cur };
    },
    apply(next, path, caller, convId) {
      if (caller < INSTANCE_TS) return 'superseded';
      if (caller !== INSTANCE_TS || disposed || path !== location.pathname) return false;
      const cur = sync(data);
      if (convId && cur.conversationId && cur.conversationId !== convId) return false;
      data = next;
      return sync(data).hasFooter;
    },
    ackOpen() {
      const host = document.getElementById(HOST_ID);
      if (host) host.dataset.ackOpen = '1';
      return !!host;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      themeObserver?.disconnect();
      themeObserver = null;
      if (themeMedia && themeMediaHandler) {
        try { themeMedia.removeEventListener?.('change', themeMediaHandler); } catch {}
      }
      themeMedia = null;
      themeMediaHandler = null;
      if (outsideClickHandler) {
        document.removeEventListener('click', outsideClickHandler);
        outsideClickHandler = null;
      }
      if (escHandler) {
        document.removeEventListener('keydown', escHandler);
        escHandler = null;
      }
      removeHost();
      if (globalThis.__miraHudCapsule === api) delete globalThis.__miraHudCapsule;
    }
  };
  globalThis.__miraHudCapsule = api;
  return true;
})()`;
}

export function buildRuntimeBundle(owner = INSTANCE_TS) {
  const raw = pageRuntimeSource();
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  const code = raw.replaceAll('__OWNER__', String(Number(owner))).replaceAll('__HASH__', hash);
  return { code, hash };
}

export function startComposerCapsule(inspect, options = {}) {
  const owner = options.instanceTs || INSTANCE_TS;
  const bundle = buildRuntimeBundle(owner);
  const sockets = new Map();
  const now = options.now || Date.now;
  const composerOrigin = options.composerOrigin || createComposerOriginResolver(options.productRoots || [], options.env || process.env, now);
  let cachedPages = [], lastListAt = 0, stopped = false, busy = false, cdpState = 'unknown', timer = null;

  const setStatus = (patch) => options.onStatus?.({ state: cdpState, mounted: false, conflict: null, ...(typeof patch === 'string' ? { state: patch } : patch) });
  const retire = (entry, id) => {
    if (!entry || entry.closed) return;
    entry.closed = true;
    for (const cb of entry.pending.values()) cb(undefined);
    entry.pending.clear();
    try { entry.ws.close(); } catch {}
    if (sockets.get(id) === entry) sockets.delete(id);
  };
  const command = (entry, method, params) => new Promise((resolve) => {
    if (entry.ws.readyState !== 1) return resolve(undefined);
    const id = entry.nextId++;
    const t = setTimeout(() => { entry.pending.delete(id); resolve(undefined); }, 3000);
    entry.pending.set(id, (msg) => { clearTimeout(t); resolve(msg?.result); });
    try { entry.ws.send(JSON.stringify({ id, method, params })); } catch { clearTimeout(t); entry.pending.delete(id); resolve(undefined); }
  });
  const evaluate = async (entry, context, expression) => {
    if (!context || context !== entry.context) return undefined;
    return (await command(entry, 'Runtime.evaluate', { uniqueContextId: context, expression, returnByValue: true }))?.result?.value;
  };
  const handleOpenDashboard = async (entry) => {
    let trigger = null;
    try { trigger = await options.onOpenDashboard?.(); } catch {}
    const seq = Number(trigger?.seq || 0);
    if (!seq || typeof options.isDashboardOpenAcked !== 'function') return;
    const deadline = Date.now() + 1400;
    while (!stopped && Date.now() < deadline) {
      let acked = false;
      try { acked = options.isDashboardOpenAcked(seq) === true; } catch {}
      if (acked) {
        await evaluate(entry, entry.context, 'globalThis.__miraHudCapsule?.ackOpen?.()');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  };

  const connect = async (target) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    const entry = { ws, pending: new Map(), nextId: 1, lastPayload: '', lastPath: '', lastConversationId: '', origin: new URL(target.url).origin, closed: false };
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws timeout')), 3000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('ws error')); };
    });
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Runtime.executionContextCreated') {
          const ctx = msg.params.context;
          if (ctx.auxData?.isDefault && ctx.auxData.frameId === entry.frameId) {
            entry.context = ctx.origin === entry.origin ? ctx.uniqueId : null;
            entry.lastPayload = '';
          }
        } else if (msg.method === 'Runtime.executionContextsCleared' || (msg.method === 'Runtime.executionContextDestroyed' && msg.params.executionContextUniqueId === entry.context)) {
          entry.context = null;
          entry.lastPayload = '';
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__miraHudOpenDashboard') {
          void handleOpenDashboard(entry);
        }
        const cb = entry.pending.get(msg.id);
        if (cb) { entry.pending.delete(msg.id); cb(msg); }
      } catch {}
    };
    ws.onerror = ws.onclose = () => retire(entry, target.id);
    sockets.set(target.id, entry);
    const tree = await command(entry, 'Page.getFrameTree', {});
    entry.frameId = tree?.frameTree?.frame?.id;
    if (!entry.frameId || !await command(entry, 'Runtime.enable', {})) throw new Error('could not identify composer document');
    await command(entry, 'Runtime.addBinding', { name: '__miraHudOpenDashboard' });
    return entry;
  };
  const pages = async () => {
    if (lastListAt && now() - lastListAt < 4000) return cachedPages;
    let port;
    try { port = readFileSync(options.portFile || PORT_FILE, 'utf8').split(/\r?\n/)[0].trim(); } catch { cdpState = 'missing'; return []; }
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) { cdpState = 'missing'; return []; }
    try {
      const res = await loopbackFetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const targets = await res.json();
      const origin = await composerOrigin();
      cachedPages = filterComposerTargets(targets, origin, Number(port));
      lastListAt = now();
      cdpState = origin ? 'ok' : 'unverified';
      const ids = new Set(cachedPages.map((t) => t.id));
      for (const [id, entry] of sockets) if (!ids.has(id) || entry.origin !== origin) retire(entry, id);
      return cachedPages;
    } catch { cdpState = 'unreachable'; return []; }
  };
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    await Promise.all([...sockets].map(async ([id, entry]) => {
      try { await evaluate(entry, entry.context, `globalThis.__miraHudCapsule?.owner===${owner}&&globalThis.__miraHudCapsule.dispose()`); } finally { retire(entry, id); }
    }));
    options.onStatus?.({ state: 'stopped', mounted: false, conflict: null });
  };
  const supersede = async () => { await stop(); (options.onSuperseded || (() => {}))(); };
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      if (process.ppid === 1) { await stop(); options.onOrphan?.(); return; }
      const list = await pages();
      if (!list.length) { setStatus({ state: cdpState, mounted: false }); return; }
      let anyMounted = false, conflict = null, failures = 0;
      for (const target of list) {
        try {
          const entry = sockets.get(target.id) || await connect(target);
          const context = entry.context;
          const run = (expr) => evaluate(entry, context, expr);
          let state = await run(`globalThis.__miraHudCapsule?.readState(${owner})??null`);
          if (state === 'superseded') return await supersede();
          if (state?.owner !== owner || state.hash !== bundle.hash) {
            const installed = await run(bundle.code);
            if (installed === 'superseded') return await supersede();
            if (!installed) { failures++; continue; }
            entry.lastPayload = '';
            state = await run(`globalThis.__miraHudCapsule?.readState(${owner})??null`);
          }
          if (state === 'superseded') return await supersede();
          if (!state?.path) { failures++; continue; }
          conflict ||= state.conflict || null;
          if (state.conflict === 'conflict_agy_capsule') {
            await run(`globalThis.__miraHudCapsule?.dispose()`);
            continue;
          }
          const convId = state.conversationId || state.path.match(/\/c\/([0-9a-f-]{36})/i)?.[1] || '';
          if (!state.hasFooter || !convId) continue;
          const data = await Promise.resolve().then(() => inspect(convId)).catch(() => null);
          if (!data || stopped) continue;
          const payload = JSON.stringify(data);
          if (payloadNeedsApply(entry, payload, state.path, convId, state.mounted !== false)) {
            const applied = await run(`globalThis.__miraHudCapsule?.apply(${payload},${JSON.stringify(state.path)},${owner},${JSON.stringify(convId)})??false`);
            if (applied === 'superseded') return await supersede();
            if (applied) {
              entry.lastPayload = payload;
              entry.lastPath = state.path;
              entry.lastConversationId = convId;
            }
          }
          anyMounted ||= state.mounted === true;
        } catch { failures++; retire(sockets.get(target.id), target.id); }
      }
      cdpState = failures >= list.length ? 'inject-failed' : 'ok';
      setStatus({ state: cdpState, mounted: anyMounted, conflict });
    } finally {
      busy = false;
    }
  };
  const loop = async () => {
    await tick();
    if (!stopped) timer = setTimeout(loop, ['missing', 'unreachable', 'unverified'].includes(cdpState) ? CDP_IDLE_MS : TICK_MS);
  };
  timer = setTimeout(loop, 0);
  return { tick, stop, status: () => cdpState };
}

function windowPct(win) {
  if (Number.isFinite(win?.remainingFraction)) return win.remainingFraction * 100;
  if (Number.isFinite(win?.remainingPercent)) return win.remainingPercent;
  return null;
}
function metricsFromPool(pool) {
  return {
    id: pool?.id || null,
    fiveHourPct: windowPct(pool?.fiveHour),
    weeklyPct: windowPct(pool?.weekly),
    fiveHourReset: pool?.fiveHour?.resetTime || null,
    weeklyReset: pool?.weekly?.resetTime || null
  };
}
function poolText(pool) {
  return `${pool?.id || ''} ${pool?.title || ''} ${pool?.displayTitle || ''}`;
}
function isNonGeminiPool(pool) {
  return /claude|non-gemini|非\s*gemini|third[-_\s]?party|3p/i.test(poolText(pool));
}
function isGeminiPool(pool) {
  return /gemini/i.test(poolText(pool)) && !isNonGeminiPool(pool);
}
function poolMetrics(quotas, pred) {
  const pool = (quotas || []).find((p) => pred(p));
  return metricsFromPool(pool);
}

export function buildCapsulePayload({ scan = {}, ledger = {}, nowMs = Date.now() } = {}) {
  const active = ledger.activeAccount || null;
  const accounts = ledger.accounts || {};
  const account = active || (ledger.activeAccountKey && accounts[ledger.activeAccountKey]) || null;
  const quotaPools = scan.modelQuotas || scan.quotas || [];
  const gemini = poolMetrics(quotaPools, isGeminiPool);
  const claude = poolMetrics(quotaPools, isNonGeminiPool);
  const usage = scan.context || scan.contextWindowUsage || {};
  const used = Number(usage.used ?? usage.tokensUsed ?? usage.usedTokens ?? scan.contextTokens ?? 0);
  const max = Number(usage.budget ?? usage.maxTokens ?? usage.maxContextTokens ?? scan.maxContextTokens ?? 0);
  const explicitContextPct = Number(usage.percent);
  const shanghaiTodayKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(nowMs));
  const todayKey = shanghaiTodayKey;
  const usageDateKey = ledger.todayByAccount?.dateKey;
  const usageAccounts = usageDateKey === todayKey ? (ledger.todayByAccount.accounts || {}) : {};
  const todayUsage = usageAccounts[account?.accountKey] || {};
  const summarizeAcctQuota = (acctKey) => {
    if (!acctKey || acctKey.startsWith('unattributed')) return '';
    const byBrand = new Map();
    for (const entry of Object.values(ledger.quotaDaily || {})) {
      if (entry?.dateKey !== todayKey || entry.accountKey !== acctKey) continue;
      const pid = String(entry.poolId || '');
      const isCl = /claude|non-gemini|3p/i.test(pid);
      const isGe = !isCl && /gemini/i.test(pid);
      const brand = isCl ? 'Claude' : (isGe ? 'Gemini' : '其他');
      const segs = Array.isArray(entry.segments) ? entry.segments : [];
      const tailMin = segs.length ? Number(segs[segs.length - 1]?.minPct) : NaN;
      const used = Number(entry.todayUsedPct ?? entry.usedPctRaw ?? 0);
      const prev = byBrand.get(brand) || { used: 0, rem: NaN };
      prev.used += used;
      if (Number.isFinite(tailMin)) prev.rem = tailMin;
      byBrand.set(brand, prev);
    }
    const items = [];
    for (const [brand, info] of byBrand.entries()) {
      if (info.used <= 0 && brand === 'Claude' && byBrand.has('Gemini')) continue;
      const remStr = Number.isFinite(info.rem) ? ` 余${info.rem.toFixed(1)}%` : '';
      items.push(`${brand} -${info.used.toFixed(1)}%${remStr}`);
    }
    return items.join(' · ');
  };
  const allTodayKeys = new Set(Object.keys(usageAccounts));
  for (const entry of Object.values(ledger.quotaDaily || {})) {
    if (entry?.dateKey === todayKey && entry.accountKey) allTodayKeys.add(entry.accountKey);
  }
  const todayAccounts = [...allTodayKeys]
    .map((k) => {
      const u = usageAccounts[k] || {};
      let label = '启用前 / 未归属';
      if (k === 'unattributed_cli') label = 'CLI 未归属';
      else if (k !== 'unattributed') {
        const a = accounts[k] || {};
        const t = a.tierBadge || (a.tierKey === 'ultra' ? 'Ultra' : a.tierKey === 'pro' ? 'Pro' : '账号');
        label = `${t} · ${a.maskedEmail || k.slice(0, 8)}`;
      }
      return {
        key: k,
        label,
        totalTokens: Number(u?.totalTokens || 0),
        costUSD: Number(u?.costUSD || 0),
        bySource: u?.bySource || null,
        quotaSummary: summarizeAcctQuota(k)
      };
    })
    .filter((x) => x.totalTokens > 0 || x.costUSD > 0 || x.quotaSummary)
    .sort((a, b) => {
      const ra = a.key === account?.accountKey ? 0 : (a.key.startsWith('unattributed') ? 2 : 1);
      const rb = b.key === account?.accountKey ? 0 : (b.key.startsWith('unattributed') ? 2 : 1);
      return ra - rb || (b.costUSD - a.costUSD) || (b.totalTokens - a.totalTokens);
    })
    .slice(0, 6);
  const otherTodayAccounts = todayAccounts.filter((x) => x.key !== account?.accountKey && !x.key.startsWith('unattributed'));
  const burnForPool = (poolId) => {
    if (!todayKey || !account?.accountKey || !poolId) return null;
    let sum = 0;
    let found = false;
    for (const entry of Object.values(ledger.quotaDaily || {})) {
      if (entry?.dateKey === todayKey && entry.accountKey === account.accountKey && entry.poolId === poolId) {
        sum += Number(entry.todayUsedPct ?? entry.usedPctRaw ?? 0);
        found = true;
      }
    }
    return found ? sum : 0;
  };
  const contextualPoolId = scan.context?.quota?.poolId || scan.context?.quota?.id || null;
  const contextualPool = contextualPoolId ? quotaPools.find((p) => p?.id === contextualPoolId) : null;
  const current = contextualPool ? metricsFromPool(contextualPool) : (gemini.id ? gemini : claude);
  const tps = Number(scan.speed?.tps ?? scan.speed?.effectiveTps ?? scan.speed?.streamingTps ?? scan.tokensPerSecond ?? scan.generation?.tokensPerSecond ?? 0);
  const turns = Array.isArray(scan.turns) ? scan.turns : [];
  let lastTurnAt = scan.lastTurnAt || scan.lastTurnAtMs || null;
  if (!lastTurnAt && turns.length) {
    for (let i = turns.length - 1; i >= 0; i--) {
      const ts = Date.parse(turns[i]?.createdAt || '');
      if (Number.isFinite(ts) && ts > 0) { lastTurnAt = ts; break; }
    }
  }
  return {
    tierKey: account?.tierKey || scan.planStatus?.tierKey || 'unknown',
    tierBadge: account?.tierBadge || scan.planStatus?.tierBadge || '',
    maskedEmail: account?.maskedEmail || scan.planStatus?.maskedEmail || '',
    model: usage.model || '',
    usedTokens: Number.isFinite(used) ? used : null,
    maxTokens: Number.isFinite(max) && max > 0 ? max : null,
    contextPct: Number.isFinite(explicitContextPct) ? explicitContextPct : (max > 0 ? used / max * 100 : null),
    cachePct: Number.isFinite(usage.cacheHitPercent) ? usage.cacheHitPercent : (Number.isFinite(scan.cacheHitPct) ? scan.cacheHitPct : null),
    sessionCostUSD: Number.isFinite(usage.sessionCostUSD) ? usage.sessionCostUSD : null,
    sessionCacheSavingsUSD: Number.isFinite(usage.sessionCacheSavingsUSD) ? usage.sessionCacheSavingsUSD : 0,
    tokPerSec: Number.isFinite(tps) ? Math.round(tps * 10) / 10 : 0,
    ttft: Number.isFinite(scan.speed?.ttft) ? scan.speed.ttft : null,
    todayCostUSD: Number(todayUsage.costUSD || 0),
    todayTokens: Number(todayUsage.totalTokens || 0),
    todayAccounts,
    otherTodayAccounts,
    fiveHourPct: current.fiveHourPct,
    weeklyPct: current.weeklyPct,
    gemini5hPct: gemini.fiveHourPct,
    geminiWeeklyPct: gemini.weeklyPct,
    gemini5hReset: gemini.fiveHourReset,
    geminiWeeklyReset: gemini.weeklyReset,
    claude5hPct: claude.fiveHourPct,
    claudeWeeklyPct: claude.weeklyPct,
    claude5hReset: claude.fiveHourReset,
    claudeWeeklyReset: claude.weeklyReset,
    weeklyTodayPct: burnForPool(current.id) ?? 0,
    geminiTodayPct: burnForPool(gemini.id) ?? 0,
    claudeTodayPct: burnForPool(claude.id) ?? 0,
    lastTurnAt
  };
}
