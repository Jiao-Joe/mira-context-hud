/**
 * Single-file account ledger for mira-context-hud.
 * Pure attribution helpers are exported for tests and collector-side aggregation;
 * the file writer is explicitly enabled only by the official sidecar process.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const LEDGER_VERSION = 1;
export const SESSION_GAP_MS = 10 * 60_000;
export const GAP_ATTRIBUTION_MS = 90_000;
export const SESSION_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;
export const QUOTA_RETENTION_DAYS = 120;

function defaultReadJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf-8');
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch {
    try {
      const bak = `${filePath}.bak`;
      if (existsSync(bak)) return JSON.parse(readFileSync(bak, 'utf-8'));
    } catch {}
    return fallback;
  }
}

function defaultWriteJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  if (existsSync(filePath)) {
    try { writeFileSync(`${filePath}.bak`, readFileSync(filePath)); } catch {}
  }
  renameSync(tmp, filePath);
}

function defaultDateKey(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(ms));
}

function emptyState() {
  return {
    version: LEDGER_VERSION,
    lastSampledHostAt: 0,
    accounts: {},
    sessions: [],
    quotaDaily: {},
    updatedAt: null
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function ledgerRevision(state) {
  return createHash('sha1').update(stableStringify(state || emptyState())).digest('hex').slice(0, 16);
}

function shanghaiMidnightMs(dateKey) {
  return Date.parse(`${dateKey}T00:00:00+08:00`);
}

function previousDateKey(dateKey) {
  return defaultDateKey(shanghaiMidnightMs(dateKey) - 24 * 60 * 60 * 1000);
}

function normalizeState(raw) {
  const st = emptyState();
  if (!raw || typeof raw !== 'object') return st;
  st.version = LEDGER_VERSION;
  st.lastSampledHostAt = Number(raw.lastSampledHostAt || 0);
  st.accounts = raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts) ? raw.accounts : {};
  st.sessions = Array.isArray(raw.sessions) ? raw.sessions.filter((s) => s && s.accountKey && Number.isFinite(Number(s.startMs))) : [];
  st.quotaDaily = raw.quotaDaily && typeof raw.quotaDaily === 'object' && !Array.isArray(raw.quotaDaily) ? raw.quotaDaily : {};
  st.updatedAt = raw.updatedAt || null;
  return st;
}

function weeklyWindow(pool) {
  const wk = pool?.weekly && typeof pool.weekly === 'object' ? pool.weekly : null;
  if (!wk) return null;
  let pct = null;
  if (Number.isFinite(wk.remainingFraction)) pct = wk.remainingFraction * 100;
  else if (Number.isFinite(wk.remainingPercent)) pct = wk.remainingPercent;
  if (!Number.isFinite(pct)) return null;
  return { pct, resetTime: wk.resetTime || null };
}

function finalSegment(entry) {
  return Array.isArray(entry?.segments) && entry.segments.length ? entry.segments[entry.segments.length - 1] : null;
}

function closeAndStartSegment(entry, hostAt, startPct, resetTime) {
  entry.segments.push({
    startPct,
    minPct: startPct,
    firstSeenMs: hostAt,
    lastSeenMs: hostAt,
    resetTime: resetTime || null
  });
}

function ensureQuotaEntry(state, key, dateKey, accountKey, poolId, currentPct, resetTime, hostAt) {
  let entry = state.quotaDaily[key];
  if (entry && typeof entry === 'object' && Array.isArray(entry.segments) && entry.segments.length) return entry;

  let startPct = currentPct;
  let partialDay = true;
  const prevKey = `${previousDateKey(dateKey)}::${accountKey}::${poolId}`;
  const prevTail = finalSegment(state.quotaDaily[prevKey]);
  const midnight = shanghaiMidnightMs(dateKey);
  const prevTailLastSeenMs = Number(prevTail?.lastSeenMs || prevTail?.firstSeenMs || 0);
  const prevTailDistanceToMidnightMs = midnight - prevTailLastSeenMs;
  if (
    prevTail &&
    resetTime &&
    prevTail.resetTime === resetTime &&
    prevTailDistanceToMidnightMs >= 0 &&
    prevTailDistanceToMidnightMs <= 6 * 60 * 60 * 1000
  ) {
    startPct = Number(prevTail.minPct);
    partialDay = false;
  }

  entry = {
    dateKey,
    accountKey,
    poolId,
    partialDay,
    segments: [],
    createdAt: new Date(hostAt).toISOString(),
    updatedAt: new Date(hostAt).toISOString()
  };
  closeAndStartSegment(entry, hostAt, startPct, resetTime);
  state.quotaDaily[key] = entry;
  return entry;
}

function updateQuotaPool(state, accountKey, pool, dateKey, hostAt) {
  const poolId = String(pool?.id || '');
  if (!(poolId.startsWith('summary:') || poolId.startsWith('pool:'))) return;
  const win = weeklyWindow(pool);
  if (!win) return;
  const currentPct = win.pct;
  const resetTime = win.resetTime || null;
  const key = `${dateKey}::${accountKey}::${poolId}`;
  const entry = ensureQuotaEntry(state, key, dateKey, accountKey, poolId, currentPct, resetTime, hostAt);
  let seg = finalSegment(entry);

  const segResetMs = seg?.resetTime ? Date.parse(seg.resetTime) : NaN;
  const segWasExisting = seg && Number(seg.firstSeenMs || 0) < hostAt;
  const upwardJump = currentPct - Number(seg?.minPct ?? currentPct);
  const crossedKnownReset = segWasExisting && seg.resetTime && Number.isFinite(segResetMs) && hostAt >= segResetMs;
  const resetMarkerDisappeared = segWasExisting && seg.resetTime && !resetTime && upwardJump > 0.05;
  const fallbackJumpReset = segWasExisting && seg.resetTime == null && !resetTime && upwardJump >= 5;

  if (crossedKnownReset || resetMarkerDisappeared || fallbackJumpReset) {
    closeAndStartSegment(entry, hostAt, 100, resetTime);
    seg = finalSegment(entry);
  } else if (seg && seg.resetTime == null && resetTime) {
    seg.resetTime = resetTime;
  }

  seg = finalSegment(entry);
  seg.minPct = Math.min(Number(seg.minPct), currentPct);
  seg.lastSeenMs = Math.max(Number(seg.lastSeenMs || 0), hostAt);
  entry.partialDay = Boolean(entry.partialDay);
  entry.updatedAt = new Date(hostAt).toISOString();
}

function pruneState(state, nowMs) {
  const sessionCutoff = nowMs - SESSION_RETENTION_MS;
  state.sessions = state.sessions.filter((s) => Number(s.lastSeenMs || s.startMs || 0) >= sessionCutoff);
  const quotaCutoff = defaultDateKey(nowMs - QUOTA_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  for (const [k, v] of Object.entries(state.quotaDaily)) {
    if (!v?.dateKey || v.dateKey < quotaCutoff) delete state.quotaDaily[k];
  }
}

export function summarizeQuotaEntry(entry) {
  const used = (entry?.segments || []).reduce((sum, seg) => {
    return sum + Math.max(0, Number(seg.startPct || 0) - Number(seg.minPct || 0));
  }, 0);
  return {
    ...entry,
    usedPctRaw: used,
    todayUsedPct: Number(used.toFixed(1))
  };
}

export function attributeEvent(_source, eventTimeMs, sessions = [], nowMs = Date.now()) {
  if (!Number.isFinite(Number(eventTimeMs))) return 'unattributed';
  const t = Number(eventTimeMs);
  const ordered = [...(sessions || [])]
    .filter((s) => s && s.accountKey && Number.isFinite(Number(s.startMs)))
    .sort((a, b) => Number(a.startMs) - Number(b.startMs) || String(a.accountKey).localeCompare(String(b.accountKey)));
  if (!ordered.length || t < Number(ordered[0].startMs)) return 'unattributed';

  for (let i = 0; i < ordered.length; i++) {
    const seg = ordered[i];
    const start = Number(seg.startMs);
    const end = Number(seg.lastSeenMs || seg.startMs);
    if (t >= start && t <= end) return seg.accountKey;
    const next = ordered[i + 1];
    if (next && t > end && t < Number(next.startMs)) {
      if (next.accountKey === seg.accountKey) return seg.accountKey;
      const gapBefore = t - end;
      const gapAfter = Number(next.startMs) - t;
      const nearest = Math.min(gapBefore, gapAfter);
      if (nearest <= GAP_ATTRIBUTION_MS) {
        return gapBefore < gapAfter ? seg.accountKey : next.accountKey;
      }
      return 'unattributed';
    }
  }

  const tail = ordered[ordered.length - 1];
  const tailEnd = Number(tail.lastSeenMs || tail.startMs);
  if (t > tailEnd && Number(nowMs) - tailEnd <= SESSION_GAP_MS) return tail.accountKey;
  return 'unattributed';
}

export function createAccountUsageBucket() {
  return {
    inputTokens: 0,
    cacheTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    costUSD: 0,
    steps: 0,
    bySource: {
      desktop: { totalTokens: 0, costUSD: 0, steps: 0 },
      cli: { totalTokens: 0, costUSD: 0, steps: 0 },
      home: { totalTokens: 0, costUSD: 0, steps: 0 }
    }
  };
}

export function addUsageEvent(bucket, rec = {}) {
  const b = bucket || createAccountUsageBucket();
  const totalTok = Number(rec.totalTokens || 0);
  const cost = Number(rec._effCostUSD || rec.costUSD || 0);
  b.inputTokens += Number(rec.inputTokens || 0);
  b.cacheTokens += Number(rec.cacheTokens || 0);
  b.cacheWriteTokens += Number(rec.cacheWriteTokens || 0);
  b.outputTokens += Number(rec.outputTokens || 0);
  b.thinkingTokens += Number(rec.thinkingTokens || 0);
  b.totalTokens += totalTok;
  b.costUSD += cost;
  b.steps += 1;
  if (!b.bySource) {
    b.bySource = {
      desktop: { totalTokens: 0, costUSD: 0, steps: 0 },
      cli: { totalTokens: 0, costUSD: 0, steps: 0 },
      home: { totalTokens: 0, costUSD: 0, steps: 0 }
    };
  }
  const ch = rec.usageChannel === 'home' ? 'home' : (rec.source === 'cli' ? 'cli' : 'desktop');
  const sub = b.bySource[ch] || (b.bySource[ch] = { totalTokens: 0, costUSD: 0, steps: 0 });
  sub.totalTokens += totalTok;
  sub.costUSD += cost;
  sub.steps += 1;
  return b;
}

export function createAccountLedger(deps = {}) {
  const stateDir = deps.stateDir || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(process.cwd(), '.mira-hud-data');
  const filePath = deps.filePath || join(typeof stateDir === 'function' ? stateDir() : stateDir, 'account_ledger_v1.json');
  const readJsonSafe = deps.readJsonSafe || defaultReadJsonSafe;
  const writeJsonAtomic = deps.writeJsonAtomic || defaultWriteJsonAtomic;
  const dateKeyFn = deps.formatLocalDateKey || ((d) => defaultDateKey(d instanceof Date ? d.getTime() : Number(d)));
  let writerEnabled = false;
  let memoryState = null;
  let diskCache = { mtimeMs: -1, size: -1, state: null };

  function read() {
    if (writerEnabled && memoryState) return structuredClone(memoryState);
    let st = null;
    try { st = statSync(filePath); } catch {}
    const mt = st ? st.mtimeMs : -1;
    const size = st ? st.size : -1;
    if (diskCache.state && diskCache.mtimeMs === mt && diskCache.size === size) return structuredClone(diskCache.state);
    const state = normalizeState(readJsonSafe(filePath, null));
    diskCache = { mtimeMs: mt, size, state };
    return structuredClone(state);
  }

  function write(state) {
    writeJsonAtomic(filePath, state);
    memoryState = structuredClone(state);
    try {
      const st = statSync(filePath);
      diskCache = { mtimeMs: st.mtimeMs, size: st.size, state: structuredClone(state) };
    } catch {}
  }

  function sample(host) {
    if (!writerEnabled) return { ok: true, sampled: false, reason: 'readonly' };
    const hostAt = Number(host?.at || 0);
    const accountKey = String(host?.plan?.accountKey || '');
    if (
      host?.quotaStatus?.state !== 'live' ||
      !accountKey ||
      accountKey === 'default' ||
      !Number.isFinite(hostAt) ||
      hostAt <= 0
    ) return { ok: true, sampled: false, reason: 'not-live' };

    const state = memoryState || normalizeState(readJsonSafe(filePath, null));
    if (hostAt <= Number(state.lastSampledHostAt || 0)) {
      memoryState = state;
      return { ok: true, sampled: false, reason: 'duplicate-host-at' };
    }

    state.lastSampledHostAt = hostAt;
    state.updatedAt = new Date(hostAt).toISOString();
    const plan = host.plan || {};
    const prev = state.accounts[accountKey] || {};
    state.accounts[accountKey] = {
      accountKey,
      tierKey: plan.tierKey || prev.tierKey || 'unknown',
      tierName: plan.tierName || prev.tierName || '未识别套餐',
      maskedEmail: plan.maskedEmail || prev.maskedEmail || '',
      ...(prev.tierBadge ? { tierBadge: prev.tierBadge } : {}),
      firstSeenAt: prev.firstSeenAt || new Date(hostAt).toISOString(),
      lastSeenAt: new Date(hostAt).toISOString()
    };

    const tail = state.sessions[state.sessions.length - 1];
    if (tail && tail.accountKey === accountKey && hostAt - Number(tail.lastSeenMs || tail.startMs) <= SESSION_GAP_MS) {
      tail.lastSeenMs = Math.max(Number(tail.lastSeenMs || tail.startMs), hostAt);
    } else {
      state.sessions.push({ accountKey, startMs: hostAt, lastSeenMs: hostAt });
    }
    state.sessions.sort((a, b) => Number(a.startMs) - Number(b.startMs));

    const dateKey = dateKeyFn(new Date(hostAt));
    for (const pool of Array.isArray(host.quotas) ? host.quotas : []) {
      updateQuotaPool(state, accountKey, pool, dateKey, hostAt);
    }
    pruneState(state, hostAt);
    write(state);
    return { ok: true, sampled: true, rev: ledgerRevision(state) };
  }

  return {
    filePath,
    enableWriter() { writerEnabled = true; memoryState = normalizeState(readJsonSafe(filePath, null)); },
    isWriter() { return writerEnabled; },
    read,
    sample,
    rev() { return ledgerRevision(read()); },
    summarize() {
      const state = read();
      const quotaDaily = {};
      for (const [k, v] of Object.entries(state.quotaDaily || {})) quotaDaily[k] = summarizeQuotaEntry(v);
      return { ...state, quotaDaily, rev: ledgerRevision(state) };
    }
  };
}
