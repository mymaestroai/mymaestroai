'use strict';
// Speed and GPU measurements, all through an injected step function (no tools, no network of our own).
const { execFile } = require('child_process');

const SHORT_PROMPT = 'Say hello to the owner in one short sentence.';
const LONG_PROMPT = 'Write a plain-text essay of about 500 words on why people keep notebooks. No lists, no headings.';

function rate(r) {
  const out = (r.usage && Number(r.usage.out)) || 0;
  const total = Number(r.totalMs) || 0;
  const first = Number(r.firstTokenMs) || 0;
  const gen = total - first > 0 ? total - first : total;
  return { outTokens: out, ttftMs: first, totalMs: total, tokensPerSec: gen > 0 && out > 0 ? Math.round((out / (gen / 1000)) * 10) / 10 : null };
}

// stepFn(messages, [], { maxTokens }) -> { text, calls, usage:{in,out}, firstTokenMs, totalMs }
async function measureSpeed(stepFn) {
  const res = { short: null, long: null, ttftMs: null, error: null };
  try {
    res.short = rate(await stepFn([{ role: 'user', content: SHORT_PROMPT }], [], { maxTokens: 64, stepNo: 0 }));
    res.long = rate(await stepFn([{ role: 'user', content: LONG_PROMPT }], [], { maxTokens: 1024, stepNo: 0 }));
    res.ttftMs = res.short.ttftMs;
  } catch (e) {
    res.error = (e && e.message) || String(e);
  }
  return res;
}

// Default sampler: total GPU memory in use (MB, summed over GPUs), or null when nvidia-smi is missing or fails.
function nvidiaSample() {
  return new Promise((resolve) => {
    try {
      execFile('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { timeout: 4000 }, (err, stdout) => {
        if (err) return resolve(null);
        const nums = String(stdout).split('\n').map((l) => parseFloat(l)).filter((n) => Number.isFinite(n));
        resolve(nums.length ? nums.reduce((a, b) => a + b, 0) : null);
      });
    } catch { resolve(null); }
  });
}

// Sample GPU memory every intervalMs (500) while fn() runs. sample is injectable: async () => MB | null.
// Returns { peakMb, value } : peakMb is null when the sampler never produced a number (no nvidia-smi); value is fn's result.
// An error from fn is rethrown after sampling stops.
async function gpuPeakMb(fn, { sample = nvidiaSample, intervalMs = 500 } = {}) {
  let peak = null;
  let busy = false;
  const take = async () => {
    if (busy) return;
    busy = true;
    try { const v = await sample(); if (typeof v === 'number' && Number.isFinite(v)) peak = peak === null ? v : Math.max(peak, v); } catch { /* ignore */ }
    busy = false;
  };
  await take();
  if (peak === null) return { peakMb: null, value: await fn() }; // no GPU tool: do not poll
  const timer = setInterval(take, intervalMs);
  try {
    const value = await fn();
    clearInterval(timer);
    busy = false;
    await take();
    return { peakMb: peak, value };
  } finally { clearInterval(timer); }
}

module.exports = { measureSpeed, gpuPeakMb, nvidiaSample, SHORT_PROMPT, LONG_PROMPT };
