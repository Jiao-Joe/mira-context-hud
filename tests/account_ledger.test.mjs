import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  attributeEvent,
  createAccountLedger,
  summarizeQuotaEntry
} from '../sidecars/dashboard/account_ledger.mjs';

process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = mkdtempSync(join(tmpdir(), 'mira-hud-ledger-test-env-'));
const {
  formatLocalDateKey,
  getShanghaiHour,
  shiftShanghaiDateKey,
  updateQuotaCapacityCalibration,
  buildQuotaCalibrationSnapshot
} = await import('../sidecars/dashboard/collector.mjs');
const { resolveEffectivePlanStatus } = await import('../sidecars/dashboard/pricing.mjs');
const { buildCapsulePayload } = await import('../sidecars/dashboard/composer_capsule.mjs');

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), 'mira-ledger-test-'));
  return createAccountLedger({ stateDir: dir });
}

function hostAt(at, pct, {
  accountKey = 'acct-pro-1',
  tierKey = 'pro',
  resetTime = null,
  poolId = 'summary:gemini-main',
  state = 'live'
} = {}) {
  return {
    at,
    quotaStatus: { state },
    plan: {
      accountKey,
      tierKey,
      tierName: tierKey === 'ultra' ? 'Google AI Ultra' : 'Google AI Pro',
      maskedEmail: tierKey === 'ultra' ? 'u***@e***.com' : 'p***@e***.com'
    },
    quotas: [{
      id: poolId,
      weekly: {
        remainingFraction: pct / 100,
        remainingPercent: pct,
        resetTime
      }
    }]
  };
}

function quotaEntry(ledger, dateKey, accountKey = 'acct-pro-1', poolId = 'summary:gemini-main') {
  return ledger.read().quotaDaily[`${dateKey}::${accountKey}::${poolId}`];
}

test('非写者进程 sample() 不生成账本文件', () => {
  const ledger = makeLedger();
  const out = ledger.sample(hostAt(1_000, 99));
  assert.equal(out.sampled, false);
  assert.equal(out.reason, 'readonly');
  assert.equal(existsSync(ledger.filePath), false);
});

test('相同 host.at 喂 5 次不续命、不新增段、不重写文件', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  const at = 1_000_000;
  assert.equal(ledger.sample(hostAt(at, 99)).sampled, true);
  const before = statSync(ledger.filePath).mtimeMs;
  const tailBefore = ledger.read().sessions.at(-1).lastSeenMs;
  for (let i = 0; i < 5; i++) {
    const out = ledger.sample(hostAt(at, 98));
    assert.equal(out.sampled, false);
    assert.equal(out.reason, 'duplicate-host-at');
  }
  assert.equal(statSync(ledger.filePath).mtimeMs, before);
  assert.equal(ledger.read().sessions.length, 1);
  assert.equal(ledger.read().sessions.at(-1).lastSeenMs, tailBefore);
});

test('99→97→重置回100(null)→95(新 resetTime) 合计 7.0', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  const oldReset = '2026-12-01T00:00:00.000Z';
  const newReset = '2026-12-08T00:00:00.000Z';
  ledger.sample(hostAt(1_000, 99, { resetTime: oldReset }));
  ledger.sample(hostAt(2_000, 97, { resetTime: oldReset }));
  ledger.sample(hostAt(3_000, 100, { resetTime: null }));
  ledger.sample(hostAt(4_000, 95, { resetTime: newReset }));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(4_000)));
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 7.0);
  assert.equal(entry.segments.length, 2);
});

test('44.9→45.0→44.6 合计 0.3，上弹不扣减已记消耗', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  ledger.sample(hostAt(10_000, 44.9));
  ledger.sample(hostAt(20_000, 45.0));
  ledger.sample(hostAt(30_000, 44.6));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(30_000)));
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 0.3);
  assert.equal(entry.segments.length, 1);
});

test('全程 remainingFraction=1 且 resetTime=null 合计 0', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  for (let i = 0; i < 4; i++) ledger.sample(hostAt(100_000 + i * 1000, 100));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(103_000)));
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 0);
});

test('跨零点同 resetTime 继承昨日 minPct，partialDay=false', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  const resetTime = '2026-12-01T00:00:00.000Z';
  const beforeMidnight = Date.parse('2026-11-26T15:50:00.000Z'); // 上海 23:50
  const afterMidnight = Date.parse('2026-11-26T16:05:00.000Z'); // 上海 00:05 次日
  ledger.sample(hostAt(beforeMidnight, 50, { resetTime }));
  ledger.sample(hostAt(afterMidnight, 49.2, { resetTime }));
  const todayKey = formatLocalDateKey(new Date(afterMidnight));
  const entry = quotaEntry(ledger, todayKey);
  assert.equal(entry.partialDay, false);
  assert.equal(entry.segments[0].startPct, 50);
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 0.8);
});


test('跨零点衔接按“昨日最后采样距零点”判定，不按今日首采时刻判定', () => {
  const resetTime = '2026-12-01T00:00:00.000Z';
  const beforeClose = Date.parse('2026-11-26T15:59:00.000Z'); // 上海 23:59，距零点 1 分钟
  const firstNextMorning = Date.parse('2026-11-26T23:00:00.000Z'); // 上海次日 07:00
  const ledger = makeLedger();
  ledger.enableWriter();
  ledger.sample(hostAt(beforeClose, 50, { resetTime }));
  ledger.sample(hostAt(firstNextMorning, 49.2, { resetTime }));
  const day = formatLocalDateKey(new Date(firstNextMorning));
  const entry = quotaEntry(ledger, day);
  assert.equal(entry.partialDay, false);
  assert.equal(entry.segments[0].startPct, 50);
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 0.8);

  const staleLedger = makeLedger();
  staleLedger.enableWriter();
  const tooEarly = Date.parse('2026-11-26T09:59:00.000Z'); // 上海 17:59，距零点 6 小时 1 分钟
  staleLedger.sample(hostAt(tooEarly, 50, { resetTime }));
  staleLedger.sample(hostAt(firstNextMorning, 49.2, { resetTime }));
  const staleEntry = quotaEntry(staleLedger, day);
  assert.equal(staleEntry.partialDay, true);
  assert.equal(staleEntry.segments[0].startPct, 49.2);
  assert.equal(summarizeQuotaEntry(staleEntry).todayUsedPct, 0);
});

test('已知 resetTime 到位优先封段，新段从 100 起算', () => {
  const resetTime = '2026-11-27T00:01:00.000Z';
  const before1 = Date.parse('2026-11-27T00:00:00.000Z');
  const before2 = Date.parse('2026-11-27T00:00:30.000Z');
  const after = Date.parse('2026-11-27T00:01:30.000Z');
  const ledger = makeLedger();
  ledger.enableWriter();
  ledger.sample(hostAt(before1, 90, { resetTime }));
  ledger.sample(hostAt(before2, 80, { resetTime }));
  ledger.sample(hostAt(after, 70, { resetTime }));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(after)));
  assert.equal(entry.segments.length, 2);
  assert.equal(entry.segments[1].startPct, 100);
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 40);
});

test('resetTime 全程缺失时，>=5% 上弹才走百分比兜底封段', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  ledger.sample(hostAt(50_000, 100));
  ledger.sample(hostAt(100_000, 90));
  ledger.sample(hostAt(200_000, 100));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(200_000)));
  assert.equal(entry.segments.length, 2);
  assert.equal(entry.segments[1].startPct, 100);
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 10);
});

test('resetTime 从 null 变有值时优先回填，不因同次上弹误封段', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  ledger.sample(hostAt(100_000, 90, { resetTime: null }));
  ledger.sample(hostAt(200_000, 100, { resetTime: '2026-12-01T00:00:00.000Z' }));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(200_000)));
  assert.equal(entry.segments.length, 1);
  assert.equal(entry.segments[0].resetTime, '2026-12-01T00:00:00.000Z');
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 0);
});

test('非空 resetTime 仅变化不擅自封段，仍以时间到位为准', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  ledger.sample(hostAt(100_000, 99, { resetTime: '2026-12-01T00:00:00.000Z' }));
  ledger.sample(hostAt(200_000, 98, { resetTime: '2026-12-02T00:00:00.000Z' }));
  const entry = quotaEntry(ledger, formatLocalDateKey(new Date(200_000)));
  assert.equal(entry.segments.length, 1);
  assert.equal(summarizeQuotaEntry(entry).todayUsedPct, 1);
});

test('账号 A 缓存续命不吃掉切号边界事件', () => {
  const aEnd = 100_000;
  const bStart = 200_000;
  const sessions = [
    { accountKey: 'acct-a', startMs: 90_000, lastSeenMs: aEnd },
    { accountKey: 'acct-b', startMs: bStart, lastSeenMs: bStart }
  ];
  const equidistantBoundaryEvent = aEnd + (bStart - aEnd) / 2;
  assert.notEqual(attributeEvent('desktop', equidistantBoundaryEvent, sessions, bStart + 120_000), 'acct-a');
  assert.equal(attributeEvent('desktop', equidistantBoundaryEvent, sessions, bStart + 120_000), 'acct-b');
});

test('纯函数时间轴归属与 nowMs 无关；间隙和 CLI 归属确定', () => {
  const sessions = [
    { accountKey: 'acct-ultra', startMs: 1_000, lastSeenMs: 5_000 },
    { accountKey: 'acct-pro', startMs: 200_000, lastSeenMs: 210_000 }
  ];
  for (const nowMs of [20_000, 500_000, 999_999_999]) {
    assert.equal(attributeEvent('desktop', 3_000, sessions, nowMs), 'acct-ultra');
    assert.equal(attributeEvent('desktop', 7_000, sessions, nowMs), 'acct-ultra');
    assert.equal(attributeEvent('desktop', 195_000, sessions, nowMs), 'acct-pro');
    assert.equal(attributeEvent('desktop', 100_000, sessions, nowMs), 'unattributed');
    assert.equal(attributeEvent('cli', 3_000, sessions, nowMs), 'acct-ultra');
    assert.equal(attributeEvent('cli', 195_000, sessions, nowMs), 'acct-pro');
    assert.equal(attributeEvent('home', 195_000, sessions, nowMs), 'acct-pro');
  }
  assert.equal(attributeEvent('desktop', 500, sessions, 999_999_999), 'unattributed');
  assert.equal(attributeEvent('cli', 500, sessions, 999_999_999), 'unattributed');
});

test('Ultra/Pro 同池互不影响，切号不串账', () => {
  const ledger = makeLedger();
  ledger.enableWriter();
  const ultra = { accountKey: 'acct-ultra', tierKey: 'ultra' };
  const pro = { accountKey: 'acct-pro-1', tierKey: 'pro' };
  ledger.sample(hostAt(100_000, 99, { ...ultra }));
  ledger.sample(hostAt(101_000, 98, { ...ultra }));
  ledger.sample(hostAt(102_000, 90, { ...pro }));
  ledger.sample(hostAt(103_000, 88, { ...pro }));
  ledger.sample(hostAt(104_000, 97, { ...ultra }));
  const day = formatLocalDateKey(new Date(104_000));
  const ultraEntry = quotaEntry(ledger, day, 'acct-ultra');
  const proEntry = quotaEntry(ledger, day, 'acct-pro-1');
  assert.equal(summarizeQuotaEntry(ultraEntry).todayUsedPct, 2);
  assert.equal(summarizeQuotaEntry(proEntry).todayUsedPct, 2);
  assert.equal(ledger.read().accounts['acct-ultra'].tierKey, 'ultra');
  assert.equal(ledger.read().accounts['acct-pro-1'].tierKey, 'pro');
});

test('TZ=America/Los_Angeles 下 formatLocalDateKey 仍固定上海日期', () => {
  process.env.TZ = 'America/Los_Angeles';
  const at = Date.parse('2026-11-27T17:00:00.000Z'); // 上海 11-28 01:00，洛杉矶 11-27 09:00
  assert.equal(formatLocalDateKey(new Date(at)), '2026-11-28');
  assert.equal(getShanghaiHour(new Date(at)), 1);
  assert.equal(shiftShanghaiDateKey(new Date(at), -1), '2026-11-27');
});

test('双 Ultra 账号分槽独立容量标定，5x 与 20x 互不串账', () => {
  const store = { version: 1, entries: {} };
  const poolId = 'summary:gemini models|gemini-5h+gemini-weekly';
  const t0 = Date.parse('2026-12-01T07:00:00.000Z');
  updateQuotaCapacityCalibration(store, {
    poolId, windowKey: 'weekly', remainingFraction: 1.0, totalTokens: 1_000_000, resetTime: '2026-12-08T00:00:00Z', accountKey: 'acct_5x'
  }, t0);
  updateQuotaCapacityCalibration(store, {
    poolId, windowKey: 'weekly', remainingFraction: 0.90, totalTokens: 11_000_000, resetTime: '2026-12-08T00:00:00Z', accountKey: 'acct_5x'
  }, t0 + 60_000);

  updateQuotaCapacityCalibration(store, {
    poolId, windowKey: 'weekly', remainingFraction: 1.0, totalTokens: 20_000_000, resetTime: '2026-12-08T00:00:00Z', accountKey: 'acct_20x'
  }, t0 + 120_000);
  updateQuotaCapacityCalibration(store, {
    poolId, windowKey: 'weekly', remainingFraction: 0.95, totalTokens: 40_000_000, resetTime: '2026-12-08T00:00:00Z', accountKey: 'acct_20x'
  }, t0 + 180_000);

  const cal5x = buildQuotaCalibrationSnapshot(store, poolId, 'weekly', 0.90, t0 + 200_000, 'acct_5x');
  const cal20x = buildQuotaCalibrationSnapshot(store, poolId, 'weekly', 0.95, t0 + 200_000, 'acct_20x');
  assert.equal(cal5x.estTotalTokens, 100_000_000);
  assert.equal(cal20x.estTotalTokens, 400_000_000);
  assert.equal(buildQuotaCalibrationSnapshot(store, poolId, 'weekly', 1.0, t0 + 200_000, 'acct_fresh'), null);
});

test('tierBadge 尾标透传至 planStatus 与底部小胶囊且不污染 isCustomized', () => {
  const eff = resolveEffectivePlanStatus(
    { status: 'identified', tierKey: 'ultra', tierName: 'Google AI Ultra', officialPriceMonthly: 249.99, currency: 'USD', symbol: '$' },
    { tierBadge: 'Ultra 20x' }
  );
  assert.equal(eff.tierBadge, 'Ultra 20x');
  assert.equal(eff.isCustomized, false);

  const payload = buildCapsulePayload({
    nowMs: Date.parse('2026-12-01T12:00:00+08:00'),
    scan: { planStatus: eff, modelQuotas: [] },
    ledger: {
      activeAccount: { accountKey: 'acct_20x', tierKey: 'ultra', tierBadge: 'Ultra 20x', maskedEmail: 'u20***@example.com' },
      accounts: {
        acct_20x: { accountKey: 'acct_20x', tierKey: 'ultra', tierBadge: 'Ultra 20x', maskedEmail: 'u20***@example.com' },
        acct_5x: { accountKey: 'acct_5x', tierKey: 'ultra', tierBadge: 'Ultra 5x', maskedEmail: 'u5***@example.com' }
      },
      todayByAccount: {
        dateKey: '2026-12-01',
        accounts: {
          acct_20x: { totalTokens: 1_500_000, costUSD: 1.5, steps: 5 },
          acct_5x: { totalTokens: 50_000_000, costUSD: 35.0, steps: 200 }
        }
      },
      quotaDaily: {}
    }
  });
  assert.equal(payload.tierBadge, 'Ultra 20x');
  assert.ok(payload.todayAccounts.some((x) => x.label.startsWith('Ultra 20x · ')));
  assert.ok(payload.todayAccounts.some((x) => x.label.startsWith('Ultra 5x · ')));
});

test('Token 活跃趋势 7 种统计方式全部输出分账号用量与区间额度消耗（含自定义昨今与跨天累加）', async () => {
  const vm = await import('node:vm');
  const { readFileSync } = await import('node:fs');
  const appPath = new URL('../sidecars/dashboard/app.js', import.meta.url);
  const appSrc = readFileSync(appPath, 'utf-8');

  const elements = new Map();
  const makeEl = (id) => ({
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    max: '',
    disabled: false,
    scrollLeft: 0,
    scrollWidth: 600,
    clientWidth: 400,
    dataset: {},
    style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, width: 560, top: 0, height: 132 }; }
  });
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { dataset: {}, style: { setProperty() {} } },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {}
  };
  const win = {
    __MIRA_HUD_ENABLE_TEST_HOOK__: true,
    document: doc,
    location: { search: '', href: 'http://127.0.0.1/' },
    matchMedia() { return { matches: false, addEventListener() {} }; },
    addEventListener() {},
    requestAnimationFrame(fn) { fn(); }
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    navigator: { userAgent: 'node-test' },
    location: win.location,
    localStorage: { getItem() { return null; }, setItem() {} },
    Intl,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    JSON,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  const hud = win.__MIRA_HUD_TEST_HOOK__;
  assert.ok(hud);

  const ledgerData = {
    accounts: {
      acct_20x: { accountKey: 'acct_20x', tierKey: 'ultra', tierBadge: 'Ultra 20x', maskedEmail: 'u20***@example.com' },
      acct_5x: { accountKey: 'acct_5x', tierKey: 'ultra', tierBadge: 'Ultra 5x', maskedEmail: 'u5***@example.com' },
      acct_pro: { accountKey: 'acct_pro', tierKey: 'pro', tierName: 'Google AI Pro', maskedEmail: 'pro***@example.com' }
    },
    quotaDaily: {
      '2026-11-29::acct_pro::summary:gemini': {
        dateKey: '2026-11-29', accountKey: 'acct_pro', poolId: 'summary:gemini models',
        usedPctRaw: 12.39, todayUsedPct: 12.4,
        segments: [{ startPct: 100, minPct: 87.61, firstSeenMs: 1000, lastSeenMs: 2000 }]
      },
      '2026-12-01::acct_20x::summary:gemini': {
        dateKey: '2026-12-01', accountKey: 'acct_20x', poolId: 'summary:gemini models',
        usedPctRaw: 6.35, todayUsedPct: 6.4,
        segments: [{ startPct: 100, minPct: 93.65, firstSeenMs: 3000, lastSeenMs: 4000 }]
      },
      '2026-12-01::acct_20x::summary:claude': {
        dateKey: '2026-12-01', accountKey: 'acct_20x', poolId: 'summary:claude and gpt models',
        usedPctRaw: 31.43, todayUsedPct: 31.4,
        segments: [{ startPct: 98.78, minPct: 67.35, firstSeenMs: 3000, lastSeenMs: 4000 }]
      },
      '2026-12-01::acct_5x::summary:gemini': {
        dateKey: '2026-12-01', accountKey: 'acct_5x', poolId: 'summary:gemini models',
        usedPctRaw: 8.92, todayUsedPct: 8.9,
        segments: [{ startPct: 27.29, minPct: 18.37, firstSeenMs: 3000, lastSeenMs: 3500 }]
      },
      '2026-12-02::acct_20x::summary:gemini': {
        dateKey: '2026-12-02', accountKey: 'acct_20x', poolId: 'summary:gemini models',
        usedPctRaw: 4.76, todayUsedPct: 4.8,
        segments: [{ startPct: 94.03, minPct: 89.27, firstSeenMs: 5000, lastSeenMs: 6000 }]
      },
      '2026-12-02::acct_20x::summary:claude': {
        dateKey: '2026-12-02', accountKey: 'acct_20x', poolId: 'summary:claude and gpt models',
        usedPctRaw: 21.13, todayUsedPct: 21.1,
        segments: [{ startPct: 67.35, minPct: 46.22, firstSeenMs: 5000, lastSeenMs: 6000 }]
      }
    }
  };

  const dailyMap = {
    '2026-11-29': {
      total: 30_000_000, input: 3_000_000, cache: 26_000_000, output: 1_000_000, steps: 100, costUSD: 15, refCostUSD: 15,
      byModel: [{ name: 'Gemini 4 Neon', tokens: 30_000_000, input: 3_000_000, cache: 26_000_000, steps: 100, costUSD: 15 }],
      byAccount: [{
        accountKey: 'acct_pro', tokens: 30_000_000, steps: 100, costUSD: 15,
        byModel: [{ name: 'Gemini 4 Neon', tokens: 30_000_000, input: 3_000_000, cache: 26_000_000, steps: 100, costUSD: 15 }]
      }]
    },
    '2026-12-01': {
      total: 192_000_000, input: 16_000_000, cache: 174_000_000, output: 2_000_000, steps: 1000, costUSD: 86, refCostUSD: 86,
      byModel: [{ name: 'Gemini 4 Neon', tokens: 192_000_000, input: 16_000_000, cache: 174_000_000, steps: 1000, costUSD: 86 }],
      byAccount: [
        {
          accountKey: 'acct_20x', tokens: 125_000_000, steps: 600, costUSD: 49,
          byModel: [
            { name: 'Gemini 4 Neon', tokens: 124_000_000, input: 10_000_000, cache: 113_000_000, steps: 595, costUSD: 48 },
            { name: 'Claude Opus 5.5', tokens: 1_000_000, input: 200_000, cache: 700_000, steps: 5, costUSD: 1 }
          ]
        },
        {
          accountKey: 'acct_5x', tokens: 67_000_000, steps: 400, costUSD: 37,
          byModel: [{ name: 'Gemini 4 Neon', tokens: 67_000_000, input: 6_000_000, cache: 60_000_000, steps: 400, costUSD: 37 }]
        }
      ]
    },
    '2026-12-02': {
      total: 88_000_000, input: 8_000_000, cache: 79_000_000, output: 1_000_000, steps: 500, costUSD: 40, refCostUSD: 40,
      byModel: [
        { name: 'Gemini 4 Neon', tokens: 78_000_000, input: 7_000_000, cache: 70_000_000, steps: 450, costUSD: 32 },
        { name: 'Gemini 4 Hydrogen', tokens: 10_000_000, input: 1_000_000, cache: 9_000_000, steps: 50, costUSD: 8 }
      ],
      byAccount: [{
        accountKey: 'acct_20x', tokens: 88_000_000, steps: 500, costUSD: 40,
        byModel: [
          { name: 'Gemini 4 Neon', tokens: 78_000_000, input: 7_000_000, cache: 70_000_000, steps: 450, costUSD: 32 },
          { name: 'Gemini 4 Hydrogen', tokens: 10_000_000, input: 1_000_000, cache: 9_000_000, steps: 50, costUSD: 8 }
        ]
      }]
    }
  };

  const todayHourly = Array.from({ length: 24 }, (_, hour) => ({
    hour, total: 0, input: 0, cache: 0, output: 0, steps: 0, costUSD: 0, byModel: [], byAccount: []
  }));
  todayHourly[15] = {
    hour: 15, total: 22_000_000, input: 2_000_000, cache: 19_750_000, output: 250_000, steps: 120, costUSD: 10,
    byModel: [{ name: 'Gemini 4 Neon', tokens: 22_000_000, input: 2_000_000, cache: 19_750_000, steps: 120, costUSD: 10 }],
    byAccount: [{
      accountKey: 'acct_20x', tokens: 22_000_000, steps: 120, costUSD: 10,
      byModel: [{ name: 'Gemini 4 Neon', tokens: 22_000_000, input: 2_000_000, cache: 19_750_000, steps: 120, costUSD: 10 }]
    }]
  };

  const hist = {
    todayKey: '2026-12-02',
    firstUseDate: '2026-11-29',
    modelQuotas: [],
    planStatus: { monthlyUSD: 249.99 },
    sources: { all: { conversationsCount: 10, transcriptsCount: 10 } },
    dailyMapBySource: { all: dailyMap },
    hourlyBySource: { all: { today: todayHourly, yesterday: [] } },
    analyticsBySource: {
      all: {
        summary: { grandTotalTokens: 310_000_000, activeDaysCount: 3, totalSteps: 1600, todayTokens: 88_000_000, monthTokens: 280_000_000, monthActiveDays: 2, yearTokens: 310_000_000, yearActiveDays: 3 },
        costs: { allTime: { hybrid: { totalCostUSD: 141 } }, period: { hybrid: { totalCostUSD: 126 } } }
      }
    }
  };

  hud.state.ledgerData = ledgerData;
  hud.state.historyData = hist;
  hud.state.sourceFilter = 'all';

  // 1. 2d preset ("昨今") in custom mode -> summary card has Ultra 20x 2-day cumulative burn & Ultra 5x
  const p2d = hud.resolveCustomDatePreset('2d', hist);
  assert.equal(p2d.start, '2026-12-01');
  assert.equal(p2d.end, '2026-12-02');
  hud.state.chartMode = 'custom';
  hud.state.customRange = { preset: '2d', start: '2026-12-01', end: '2026-12-02', granularity: 'auto' };
  hud.renderHistoryPanel(hist);
  const customSumHtml = doc.getElementById('custom-range-summary').innerHTML;
  assert.match(customSumHtml, /Ultra 20x/);
  assert.match(customSumHtml, /u20\*\*\*@example\.com/);
  assert.match(customSumHtml, /Gemini -11\.1% 余\s*89\.3%/);
  assert.match(customSumHtml, /Claude -52\.6% 余\s*46\.2%/);
  assert.match(customSumHtml, /Ultra 5x/);
  assert.match(customSumHtml, /Gemini -8\.9% 余\s*18\.4%/);

  // 2. monthly mode -> 2026-12 inspector has full quota burn
  hud.state.chartMode = 'monthly';
  hud.renderHistoryPanel(hist);
  const monthInsp = doc.getElementById('day-inspector').innerHTML;
  assert.match(monthInsp, /Ultra 20x/);
  assert.match(monthInsp, /Gemini -11\.1% 余\s*89\.3%/);
  assert.match(monthInsp, /Claude -52\.6% 余\s*46\.2%/);

  // 3. weekly mode -> week 2026-11-29 ~ 2026-12-02 has all 3 accounts + quota burn
  hud.state.chartMode = 'weekly';
  hud.renderHistoryPanel(hist);
  const weekInsp = doc.getElementById('day-inspector').innerHTML;
  assert.match(weekInsp, /Ultra 20x/);
  assert.match(weekInsp, /Ultra 5x/);
  assert.match(weekInsp, /pro\*\*\*@example\.com/);
  assert.match(weekInsp, /Gemini -12\.4% 余\s*87\.6%/);

  // 4. yearly mode -> defaults to full year with all 3 accounts + quota burn
  hud.state.chartMode = 'yearly';
  hud.renderHistoryPanel(hist);
  const yearInsp = doc.getElementById('day-inspector').innerHTML;
  assert.match(yearInsp, /2026 年全年/);
  assert.match(yearInsp, /Gemini -11\.1% 余\s*89\.3%/);
  assert.match(yearInsp, /Gemini -12\.4% 余\s*87\.6%/);

  // 5. cumulative mode -> As of 2026-12-02 has cumulative per-account usage + quota burn
  hud.state.chartMode = 'cumulative';
  hud.renderHistoryPanel(hist);
  const cumInsp = doc.getElementById('day-inspector').innerHTML;
  assert.match(cumInsp, /截至 2026-12-02/);
  assert.match(cumInsp, /Ultra 20x/);
  assert.match(cumInsp, /Claude -52\.6% 余\s*46\.2%/);
  assert.match(cumInsp, /pro\*\*\*@example\.com/);

  // 6. hourly mode -> hour 15 has per-account tokens + cost-weighted hourly estimated burn (no misleading mid-day 余)
  hud.state.chartMode = 'hourly';
  hud.state.hourlyDay = 'today';
  hud.renderHistoryPanel(hist);
  const hourInsp = doc.getElementById('day-inspector').innerHTML;
  assert.match(hourInsp, /Ultra 20x/);
  assert.match(hourInsp, /Gemini ≈-1\.2%/);
  assert.doesNotMatch(hourInsp, /Gemini ≈-1\.2% 余/);

  // 7. daily mode -> single day still exact
  hud.state.chartMode = 'daily';
  hud.state.selectedBucketKey = '2026-12-02';
  hud.renderHistoryPanel(hist);
  const dayInsp = doc.getElementById('day-inspector').innerHTML;
  assert.match(dayInsp, /Gemini -4\.8% 余\s*89\.3%/);
  assert.match(dayInsp, /Claude -21\.1% 余\s*46\.2%/);
});
