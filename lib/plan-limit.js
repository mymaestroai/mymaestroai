'use strict';
// Plan-limit helpers for hand-offs that resume by themselves (lib/hand-offs.js asks, lib/sdk-chat.js answers).
// Pure: usage objects and the clock are passed in, nothing here reads a file or the network.
//   planLimitFrom(x)        a gateway event, a Claude rate_limit_info or an error/text -> { resetsAt: ISO|null, reason } or null
//   createLimitTracker()    watches one turn's events; limit() answers null or { resetsAt, reason } once the turn is over
//   planResetFor(model, deps)    ISO time the plan window of that model resets, or null
//   planAvailable(model, deps)   true when usage data says the plan is no longer refusing; false when it is; null = unknown

const PLAN_WORDING = /usage limit|extra usage|out of extra usage|hit your (usage )?limit|limit reached|resets? (at|in) /i;
const FRESH_MS = 20 * 60 * 1000;   // usage data older than this says nothing about now
const MAX_FUTURE_MS = 8 * 24 * 3600 * 1000;

/** A reset time as ISO from seconds, milliseconds or an ISO string; null when it is not a time. */
function isoOf(v) {
  if (v == null || v === '') return null;
  let ms = null;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) { const n = Number(v); ms = n < 1e12 ? n * 1000 : n; }
  else { const t = Date.parse(String(v)); ms = Number.isFinite(t) ? t : null; }
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  try { return new Date(ms).toISOString(); } catch { return null; }
}

/** "resets in 2 hours 30 minutes", "retry after 90 seconds" -> milliseconds, or null (a clock time like "resets at 5pm" is not read). */
function waitMsOf(text) {
  const t = String(text || '');
  let m = /resets? in\s+((?:\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,and]*)+)/i.exec(t);
  const part = m ? m[1] : null;
  if (part) {
    let ms = 0;
    for (const x of part.matchAll(/(\d+)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
      const n = Number(x[1]), u = x[2].toLowerCase();
      ms += u.startsWith('h') ? n * 3600000 : u.startsWith('m') ? n * 60000 : n * 1000;
    }
    return ms || null;
  }
  m = /retry[- ]after[:\s]+(\d+)\s*(ms|s|sec|seconds?|m|min|minutes?|h|hours?)?/i.exec(t);
  if (!m) return null;
  const n = Number(m[1]), u = (m[2] || 's').toLowerCase();
  return u === 'ms' ? n : u.startsWith('h') ? n * 3600000 : u.startsWith('m') ? n * 60000 : n * 1000;
}

/** A Claude rate_limit_info: a rejected status is the plan refusing. */
function fromRateLimitInfo(ri) {
  if (!ri || typeof ri !== 'object' || ri.status !== 'rejected') return null;
  const reason = `The Claude plan refused the turn (${ri.rateLimitType || 'limit'} reached).`;
  return { resetsAt: isoOf(ri.resetsAt), reason };
}

/** A turn error (Error, text or a turn_error event) that says the subscription plan's usage limit was reached. */
function fromError(err, { classify, now = Date.now } = {}) {
  let cls = null;
  try { cls = classify ? classify(err) : null; } catch { cls = null; }
  const text = String((cls && cls.message) || (err && err.message) || (typeof err === 'string' ? err : '') || '');
  const kind = cls ? cls.kind : (err && err.kind) || null;
  if (kind !== 'rate_limit' || !PLAN_WORDING.test(text)) return null;
  const ms = waitMsOf(text);   // provider-pacing's own parse caps a wait at 15 minutes: a plan reset is hours away, so it is read here uncapped
  const resetsAt = ms != null && ms > 0 && ms < MAX_FUTURE_MS ? new Date(now() + ms).toISOString() : null;
  return { resetsAt, reason: text.replace(/\s+/g, ' ').trim().slice(0, 200) };
}

/** One entry point: a gateway event { type: 'plan_refused' | 'turn_error' }, a rate_limit_info, or an error/text. */
function planLimitFrom(x, deps = {}) {
  if (x == null) return null;
  if (typeof x === 'object' && !(x instanceof Error)) {
    if (x.type === 'plan_refused') return { resetsAt: isoOf(x.resetsAt), reason: 'The Claude plan refused the turn.' };
    if (x.type === 'turn_error') return fromError({ kind: x.kind, message: x.message, retryAfterMs: x.retryAfterMs }, { ...deps, classify: deps.classify || ((o) => ({ kind: o.kind, retryAfterMs: o.retryAfterMs || null, message: String(o.message || '') })) });
    if (x.status === 'rejected') return fromRateLimitInfo(x);
  }
  return fromError(x, deps);
}

/** Watches one turn: note(event) for each gateway event; limit() after the turn is over. A turn that completed without a refusal answers null. */
function createLimitTracker(deps = {}) {
  let found = null;
  return {
    note(gateway) { if (!found) { const l = planLimitFrom(gateway, deps); if (l) found = l; } },
    limit() { return found ? { resetsAt: found.resetsAt || null, reason: found.reason } : null; },
  };
}

const modelOf = (m) => (typeof m === 'string' ? m : '');

/** claude-sdk/ models: the usage object's refusedFor(model).resetsAt, else the earliest rejected window; codex-cli/: reachedUntil of a limit that is reached. */
function planResetFor(model, { planUsage = null, codexUsage = null } = {}) {
  const m = modelOf(model);
  try {
    if (m.startsWith('claude-sdk/') && planUsage) {
      const id = m.slice('claude-sdk/'.length);
      const ref = planUsage.refusedFor(id);
      if (ref && ref.resetsAt) return isoOf(ref.resetsAt);
      const snap = planUsage.snapshot ? planUsage.snapshot() : null;
      const wins = snap && snap.windows ? Object.values(snap.windows) : [];
      const times = wins.filter((w) => w && w.rejected && w.resets_at).map((w) => Date.parse(w.resets_at)).filter(Number.isFinite);
      return times.length ? new Date(Math.min(...times)).toISOString() : null;
    }
    if (m.startsWith('codex-cli/') && codexUsage) {
      const snap = codexUsage.snapshot();
      const times = ((snap && snap.limits) || []).filter((l) => l && l.reached && l.reachedUntil).map((l) => Date.parse(l.reachedUntil)).filter(Number.isFinite);
      return times.length ? new Date(Math.min(...times)).toISOString() : null;
    }
  } catch { /* unknown */ }
  return null;
}

/** true: usage data says the plan is not refusing now; false: it still is; null: unknown (other providers, no fresh data). */
function planAvailable(model, { planUsage = null, codexUsage = null, now = Date.now, since = null } = {}) {
  const newer = (t) => since == null || (Number.isFinite(typeof t === 'number' ? t : Date.parse(t || '')) && (typeof t === 'number' ? t : Date.parse(t)) > since);
  const fresh = (iso) => { const t = typeof iso === 'number' ? iso : Date.parse(iso || ''); return Number.isFinite(t) && now() - t <= FRESH_MS; };
  const m = modelOf(model);
  try {
    if (m.startsWith('claude-sdk/') && planUsage) {
      const snap = planUsage.snapshot ? planUsage.snapshot() : null;
      if (!snap || !snap.fetchedAt || snap.available === false || !fresh(snap.fetchedAt) || !newer(snap.fetchedAt)) return null;
      const ref = planUsage.refusedFor(m.slice('claude-sdk/'.length));
      if (!ref || !ref.family) return null;
      return !ref.refused;
    }
    if (m.startsWith('codex-cli/') && codexUsage) {
      const snap = codexUsage.snapshot();
      if (!snap || !snap.readAt || !fresh(snap.readAt) || !newer(snap.readAt) || !Array.isArray(snap.limits) || !snap.limits.length) return null;
      return !snap.limits.some((l) => l && l.reached);
    }
  } catch { /* unknown */ }
  return null;
}

// makeChunk's `model` field carries a stand-in on hub-made chunks; only a real model name says what a turn ran on.
const NOT_A_MODEL = new Set(['gateway', 'agent-hub', 'tiger-team', 'claude-sdk']);
/** The model a turn really started on, from a stream chunk's `model` and the agent's configured model; null when the chunk names none.
 *  The configured model (same name, or the provider-prefixed form of it) is returned as configured, so the two compare equal. */
function turnModelFrom(chunkModel, configured) {
  if (typeof chunkModel !== 'string' || !chunkModel.trim() || NOT_A_MODEL.has(chunkModel)) return null;
  const c = typeof configured === 'string' ? configured : '';
  if (c && (c === chunkModel || c.endsWith('/' + chunkModel))) return c;
  return chunkModel;
}

module.exports = { turnModelFrom, waitMsOf, planLimitFrom, createLimitTracker, planResetFor, planAvailable, isoOf, PLAN_WORDING };
