import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';

import {
  buildCapsulePayload,
  buildRuntimeBundle,
  filterComposerTargets,
  isValidDevtoolsWsUrl,
  payloadNeedsApply
} from '../sidecars/dashboard/composer_capsule.mjs';

process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = mkdtempSync(join(tmpdir(), 'mira-hud-capsule-test-'));

test('真实 15 个 CDP target 结构中仅选中 1 个 composer page', () => {
  const origin = 'https://127.0.0.1:44321';
  const port = 9222;
  const targets = [
    { id: 'data-1', type: 'page', url: 'data:text/html,one', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/data-1` },
    { id: 'data-2', type: 'page', url: 'data:text/html,two', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/data-2` },
    { id: 'composer-1', type: 'page', url: `${origin}/workbench`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/composer-1` },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `plugin-${i}`,
      type: 'iframe',
      url: `plugin://example-${i}/index.html`,
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/plugin-${i}`
    }))
  ];
  assert.equal(targets.length, 15);
  const picked = filterComposerTargets(targets, origin, port);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, 'composer-1');
});

test('WebSocket URL 严格校验拒绝异常 host/query/hash/userinfo 与错误路径', () => {
  assert.equal(isValidDevtoolsWsUrl('ws://127.0.0.1:9222/devtools/page/abc', 9222, 'abc'), true);
  assert.equal(isValidDevtoolsWsUrl('ws://example.com:9222/devtools/page/abc', 9222, 'abc'), false);
  assert.equal(isValidDevtoolsWsUrl('ws://127.0.0.1:9222/devtools/page/abc?x=1', 9222, 'abc'), false);
  assert.equal(isValidDevtoolsWsUrl('ws://127.0.0.1:9222/devtools/page/abc#x', 9222, 'abc'), false);
  assert.equal(isValidDevtoolsWsUrl('ws://u:p@127.0.0.1:9222/devtools/page/abc', 9222, 'abc'), false);
  assert.equal(isValidDevtoolsWsUrl('ws://127.0.0.1:9222/devtools/page/other', 9222, 'abc'), false);
});

test('scanConversation(skipRecentList:true) 连续两次同 etag，且不写 statusline 快照', async () => {
  const { scanConversation } = await import('../sidecars/dashboard/collector.mjs');
  const convId = '12345678-1234-1234-1234-123456789abc';
  const a = await scanConversation(convId, { skipRecentList: true, allowDiskCacheWithoutLs: true });
  const b = await scanConversation(convId, { skipRecentList: true, allowDiskCacheWithoutLs: true });
  assert.equal(typeof a.etag, 'string');
  assert.equal(a.etag, b.etag);
  assert.equal(b.conversationId, convId);
  assert.equal(existsSync(join(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'statusline_snap_v1.json')), false);
});

test('payload diff 阻止重复 apply，路径/会话/加载态变化才重新 apply', () => {
  const entry = { lastPayload: '{"x":1}', lastPath: '/c/a', lastConversationId: 'conv-a' };
  assert.equal(payloadNeedsApply(entry, '{"x":1}', '/c/a', 'conv-a', true), false);
  assert.equal(payloadNeedsApply(entry, '{"x":2}', '/c/a', 'conv-a', true), true);
  assert.equal(payloadNeedsApply(entry, '{"x":1}', '/c/b', 'conv-a', true), true);
  assert.equal(payloadNeedsApply(entry, '{"x":1}', '/c/a', 'conv-b', true), true);
  assert.equal(payloadNeedsApply(entry, '{"x":1}', '/c/a', 'conv-a', false), true);
});

test('runtime bundle 可编译且包含 owner、心跳、冲突检测、路径守卫、ResizeObserver', () => {
  const bundle = buildRuntimeBundle(123456);
  assert.equal(typeof bundle.hash, 'string');
  new Function(bundle.code);
  for (const needle of [
    '__miraHudCapsule',
    '15000',
    'conflict_agy_capsule',
    'stale_agy_capsule_dom',
    'ResizeObserver',
    'path !== location.pathname',
    'footer.appendChild(host)',
    'ackOpen()',
    'previous?.dispose?.()',
    'data-testid="subagent-tab-composer"',
    'data-testid="voice-dock-composer"'
  ]) {
    assert.equal(bundle.code.includes(needle), true, `missing ${needle}`);
  }
  assert.equal(bundle.code.includes('.cap:not(.compact) .short{display:none}'), false);
});

function evalCapsuleRuntime({ legacyDom = false, legacyLive = false, owner = 123456 } = {}) {
  const sandbox = {
    document: {
      querySelectorAll: () => [],
      getElementById: (id) => (id === 'agy-capsule-host' && legacyDom ? { isConnected: true } : null),
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    location: { pathname: '/c/12345678-1234-1234-1234-123456789abc' },
    innerHeight: 800,
    innerWidth: 1200,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    Date
  };
  if (legacyLive) sandbox.__agyCapsuleDeck = { owner: 1 };
  vm.createContext(sandbox);
  vm.runInContext(buildRuntimeBundle(owner).code, sandbox);
  return sandbox.__miraHudCapsule;
}

test('页面运行时行为识别旧 agy-capsule 活冲突与 DOM 残余', () => {
  const live = evalCapsuleRuntime({ legacyDom: true, legacyLive: true });
  const liveState = live.readState(live.owner);
  assert.equal(liveState.conflict, 'conflict_agy_capsule');
  assert.equal(liveState.hasFooter, false);
  live.dispose();

  const stale = evalCapsuleRuntime({ legacyDom: true, legacyLive: false });
  const staleState = stale.readState(stale.owner);
  assert.equal(staleState.conflict, 'stale_agy_capsule_dom');
  stale.dispose();

  const clean = evalCapsuleRuntime({ legacyDom: false, legacyLive: false });
  const cleanState = clean.readState(clean.owner);
  assert.equal(cleanState.conflict, null);
  clean.dispose();
});

test('buildCapsulePayload 吃上游真实 scan 字段，并按 Gemini/Claude 分池统计今日燃烧', () => {
  const dateKey = '2026-11-27';
  const quotas = [
    {
      id: 'summary:gemini-main',
      title: 'Gemini 模型配额池',
      displayTitle: 'Gemini 模型',
      fiveHour: { remainingFraction: 0.84, resetTime: '2026-11-27T12:00:00Z' },
      weekly: { remainingFraction: 0.53, resetTime: '2026-12-01T00:00:00Z' }
    },
    {
      id: 'summary:claude-main',
      title: '非 Gemini 模型（Claude / GPT）配额池',
      displayTitle: '非 Gemini 模型（Claude / GPT）',
      fiveHour: { remainingFraction: 0.77, resetTime: '2026-11-27T12:00:00Z' },
      weekly: { remainingFraction: 0.66, resetTime: '2026-12-01T00:00:00Z' }
    }
  ];
  const payload = buildCapsulePayload({
    nowMs: Date.parse('2026-11-27T10:00:00+08:00'),
    scan: {
      context: {
        used: 41000,
        budget: 100000,
        percent: 41,
        cacheHitPercent: 98.7,
        quota: { poolId: 'summary:claude-main' }
      },
      speed: { tps: 45.84 },
      lastTurnAt: 123000,
      modelQuotas: quotas,
      planStatus: { tierKey: 'pro', maskedEmail: 'p***@e***.com' }
    },
    ledger: {
      activeAccount: { accountKey: 'acct-pro', tierKey: 'pro', maskedEmail: 'p***@e***.com' },
      accounts: { 'acct-pro': { accountKey: 'acct-pro', tierKey: 'pro', maskedEmail: 'p***@e***.com' } },
      todayByAccount: { dateKey, accounts: { 'acct-pro': { totalTokens: 12345, costUSD: 1.23 } } },
      quotaDaily: {
        [`${dateKey}::acct-pro::summary:gemini-main`]: { dateKey, accountKey: 'acct-pro', poolId: 'summary:gemini-main', todayUsedPct: 12.5 },
        [`${dateKey}::acct-pro::summary:claude-main`]: { dateKey, accountKey: 'acct-pro', poolId: 'summary:claude-main', todayUsedPct: 3.4 }
      }
    }
  });
  assert.equal(payload.tierKey, 'pro');
  assert.equal(payload.contextPct, 41);
  assert.equal(payload.cachePct, 98.7);
  assert.equal(payload.tokPerSec, 45.8);
  assert.equal(payload.fiveHourPct, 77);
  assert.equal(payload.weeklyPct, 66);
  assert.equal(payload.weeklyTodayPct, 3.4);
  assert.equal(payload.geminiWeeklyPct, 53);
  assert.equal(payload.claudeWeeklyPct, 66);
  assert.equal(payload.geminiTodayPct, 12.5);
  assert.equal(payload.claudeTodayPct, 3.4);
  assert.equal(payload.todayTokens, 12345);
  assert.equal(payload.todayCostUSD, 1.23);
  assert.equal(payload.lastTurnAt, 123000);
});

test('buildCapsulePayload 不含瞬时 generatedAt，输入不变时 payload diff 稳定', () => {
  const base = Date.parse('2026-11-27T10:00:00+08:00');
  const scan = {
    context: { used: 100, budget: 1000, percent: 10, cacheHitPercent: 50 },
    speed: { tps: 12.3 },
    modelQuotas: [],
    planStatus: { tierKey: 'pro' }
  };
  const ledger = {
    activeAccount: { accountKey: 'acct-pro', tierKey: 'pro' },
    accounts: {},
    todayByAccount: { dateKey: '2026-11-27', accounts: {} },
    quotaDaily: {}
  };
  const a = buildCapsulePayload({ scan, ledger, nowMs: base });
  const b = buildCapsulePayload({ scan, ledger, nowMs: base + 2000 });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(Object.hasOwn(a, 'generatedAt'), false);
});


test('runtime bundle 正确识别暗夜(color(srgb)/theme-dark)与白天(rgb白底)主题，即使系统为浅色也不串台', () => {
  const bundle = buildRuntimeBundle(654321);
  new Function(bundle.code);
  for (const needle of [
    'detectLightTheme',
    'parseColorLuma',
    '.bar.theme-light .pill',
    '.bar.theme-light .c-bright{color:#18181b',
    '.bar.theme-light .tier-ultra{color:#6d28d9',
    '.bar.theme-light .pop{',
    'themeObserver?.disconnect()'
  ]) {
    assert.equal(bundle.code.includes(needle), true, `missing ${needle}`);
  }
  const probe = (bg, bodyCls) => {
    const toggled = [];
    const barEl = {
      classList: {
        toggle(cls, val) {
          toggled.push([cls, val]);
        }
      },
      addEventListener() {},
      querySelectorAll: () => []
    };
    const mkEl = () => ({ innerHTML: '', dataset: {}, style: {}, querySelector: () => barEl, querySelectorAll: () => [] });
    const shadow = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '[data-el="bar"]') return barEl;
        return mkEl();
      },
      querySelectorAll: () => []
    };
    const card = { parentElement: null, _bg: bg };
    const footer = {
      parentElement: card,
      clientWidth: 1000,
      closest: (s) => (s === '[data-testid="conversation-view"]' ? { getAttribute: () => '12345678-1234-1234-1234-123456789abc', closest: () => null } : null),
      checkVisibility: () => true,
      getBoundingClientRect: () => ({ top: 100, bottom: 130, left: 10, right: 800 }),
      getAttribute: () => '',
      appendChild(el) { el.parentElement = footer; this._child = el; }
    };
    let host = null;
    const sandbox = {
      document: {
        documentElement: { className: 'overlay-scrollbars', getAttribute: () => '' },
        body: { className: bodyCls, getAttribute: () => '' },
        querySelectorAll: (s) => (s.includes('.agy-composer-footer') ? [footer] : []),
        getElementById: (id) => (id === 'mira-hud-capsule-host' ? host : null),
        createElement: () => {
          host = {
            id: '',
            style: {},
            dataset: {},
            setAttribute() {},
            attachShadow: () => shadow,
            shadowRoot: shadow,
            remove() { host = null; }
          };
          return host;
        },
        addEventListener() {},
        removeEventListener() {}
      },
      getComputedStyle: (el) => ({ backgroundColor: el?._bg || 'rgba(0, 0, 0, 0)', colorScheme: '' }),
      matchMedia: () => ({ matches: true }), // 系统强制浅色，测试暗夜是否会被误判
      location: { pathname: '/c/12345678-1234-1234-1234-123456789abc' },
      innerHeight: 800,
      innerWidth: 1200,
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => 1,
      clearTimeout() {},
      Date
    };
    vm.createContext(sandbox);
    vm.runInContext(bundle.code, sandbox);
    sandbox.__miraHudCapsule.readState(654321);
    sandbox.__miraHudCapsule.dispose();
    return toggled.filter(([c]) => c === 'theme-light').pop()?.[1];
  };
  assert.equal(probe('color(srgb 0.144847 0.144847 0.144847)', 'theme-standalone dark dark-theme'), false);
  assert.equal(probe('rgb(255, 255, 255)', 'theme-standalone light light-theme'), true);
  assert.equal(probe('color(srgb 0.98 0.98 0.98)', 'theme-standalone light'), true);
});
