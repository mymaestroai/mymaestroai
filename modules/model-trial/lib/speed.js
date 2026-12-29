'use strict';
// Speed and GPU measurements, all through an injected step function (no tools, no network of our own).
const { execFile } = require('child_process');

const SHORT_PROMPT = 'Say hello to the owner in one short sentence.';
const LONG_PROMPT = 'Write a plain-text essay of about 500 words on why people keep notebooks. No lists, no headings.';

// One formula everywhere: tokens/s = completion tokens / seconds after the first streamed token (reasoning or answer).
// Completion tokens = the provider's usage count; when usage is missing, the streamed deltas are counted instead.
// Needs at least 2 streamed deltas and some time after the first token; otherwise null ('not measured'), never a guess.
// Step results without a deltas field (an adapter that cannot count) are taken as having enough.
function rate(r) {
  const usageOut = (r.usage && Number(r.usage.out)) || 0;
  const deltas = Number.isFinite(r.deltas) ? r.deltas : null;
  const out = usageOut > 0 ? usageOut : (deltas || 0);
  const total = Number(r.totalMs) || 0;
  const first = Number(r.firstTokenMs) || 0;
  const loadedInStep = !!r.loadedInStep;
  const load = loadedInStep ? (Number(r.loadMs) || 0) : 0;
  const gen = total - load - first;
  const ok = out > 0 && gen > 0 && (deltas === null || deltas >= 2);
  return {
    outTokens: out, ttftMs: first, totalMs: total, deltas, loadMs: load, loadedInStep,
    tokensPerSec: ok ? Math.round((out / (gen / 1000)) * 10) / 10 : null,
    computed: usageOut > 0 ? 'usage tokens / time after first token' : 'streamed deltas / time after first token',
  };
}

// stepFn(messages, [], { maxTokens }) -> { text, calls, usage:{in,out}, firstTokenMs, totalMs, deltas }
// The run's step wrapper loads the model (a timed warm-up) before each call, so load time is never inside these numbers.
async function measureSpeed(stepFn) {
  const res = { short: null, long: null, ttftMs: null, error: null };
  try {
    // A probe that had to load the model inside the call is run once more now that the model is loaded.
    const probe = async (prompt, maxTokens) => {
      const msgs = [{ role: 'user', content: prompt }];
      let r = await stepFn(msgs, [], { maxTokens, stepNo: 0 });
      if (r && r.loadedInStep) return { ...rate(await stepFn(msgs, [], { maxTokens, stepNo: 0 })), retried: true };
      return rate(r);
    };
    res.short = await probe(SHORT_PROMPT, 64);
    res.long = await probe(LONG_PROMPT, 1024);
    res.ttftMs = res.short.ttftMs;
  } catch (e) {
    res.error = (e && e.message) || String(e);
  }
  return res;
}

// Default sampler: the graphics memory in use (MB) of EACH card, [{ uuid, mb }], or null when nvidia-smi is missing or fails.
// (Summed over all cards, another model's memory on another card would count as the tried model's.)
function nvidiaSample() {
  return new Promise((resolve) => {
    try {
      execFile('nvidia-smi', ['--query-gpu=uuid,memory.used', '--format=csv,noheader,nounits'], { timeout: 4000 }, (err, stdout) => {
        if (err) return resolve(null);
        const cards = [];
        for (const l of String(stdout).split('\n')) {
          const [uuid, mb] = l.split(',').map((x) => x.trim());
          if (uuid && Number.isFinite(parseFloat(mb))) cards.push({ uuid, mb: parseFloat(mb) });
        }
        resolve(cards.length ? cards : null);
      });
    } catch { resolve(null); }
  });
}
// A sample is a number (all cards together: a test's stand-in) or [{ uuid, mb }] (one entry per card).
function cardsOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return [{ uuid: '', mb: v }];
  if (Array.isArray(v)) { const a = v.filter((c) => c && Number.isFinite(c.mb)); return a.length ? a : null; }
  return null;
}

// Sample GPU memory every intervalMs (500) while fn() runs. sample is injectable: async () => MB | [{ uuid, mb }] | null.
// Returns { peakMb, value, cards } : peakMb is null when the sampler never produced a number (no nvidia-smi); value is fn's result.
// peakMb is the peak of ONE card: the one named by `card` (its UUID; null when that card was never seen), else, with several cards,
// the card whose use grew most during the run (peak minus its first reading), else the only one. cards: every card's peak.
// An error from fn is rethrown after sampling stops.
async function gpuPeakMb(fn, { sample = nvidiaSample, intervalMs = 500, card = null } = {}) {
  const peaks = new Map();   // uuid -> { first, peak }
  let seen = false;
  let busy = false;
  const take = async () => {
    if (busy) return;
    busy = true;
    try { const cs = cardsOf(await sample()); if (cs) { seen = true; for (const c of cs) { const p = peaks.get(c.uuid); if (!p) peaks.set(c.uuid, { first: c.mb, peak: c.mb }); else p.peak = Math.max(p.peak, c.mb); } } } catch { /* ignore */ }
    busy = false;
  };
  const result = (value) => {
    const all = [...peaks.entries()].map(([uuid, p]) => ({ uuid, peakMb: p.peak, grewMb: p.peak - p.first }));
    let pick = null;
    if (card) pick = all.find((c) => c.uuid === card) || null;
    else if (all.length) pick = all.reduce((a, b) => (b.grewMb > a.grewMb ? b : a));
    return { peakMb: pick ? pick.peakMb : null, value, cards: all };
  };
  await take();
  if (!seen) return { peakMb: null, value: await fn(), cards: [] }; // no GPU tool: do not poll
  const timer = setInterval(take, intervalMs);
  try {
    const value = await fn();
    clearInterval(timer);
    busy = false;
    await take();
    return result(value);
  } finally { clearInterval(timer); }
}

module.exports = { rate, measureSpeed, gpuPeakMb, nvidiaSample, SHORT_PROMPT, LONG_PROMPT };
