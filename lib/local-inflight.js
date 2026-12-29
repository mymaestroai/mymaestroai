'use strict';
/**
 * local-inflight.js — how many requests to a local model (the local/<id> provider, the llama-swap proxy) are in flight right now.
 *
 * The engine update (lib/engine-update.js) switches the llama-server build only when this says nothing is running, so a request is
 * never cut off by the proxy loading the new build. A request is counted from the moment the hub sends it to the proxy until its
 * answer is over: lib/gateway-client chatCompletion (until the JSON is read) and chatCompletionStream (until the stream is read to its
 * end or abandoned: parseSSEStream's end), and the Local models page's Load / Test route.
 *
 * Every local engine (local, ninfer, ollama, lmstudio) is counted per provider: begin(provider) / countFor(provider). count() with no
 * argument is unchanged: the local/<id> proxy only (what the engine update waits on). Model sharing over a link (owner first) asks
 * countFor(<provider of the shared model>).
 *
 * begin() returns an end() function (idempotent). A request that never ends (a stream nobody reads) cannot hold the count forever:
 * an entry older than MAX_AGE_MS no longer counts.
 */
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const open = new Map();   // token -> { at (ms), provider }
let seq = 0;

/** begin() = a request to the local proxy (provider 'local'); begin('ollama') counts that provider. */
function begin(arg, nowArg, model, { linked = false } = {}) {
  const provider = typeof arg === 'string' ? arg : 'local';
  const now = typeof arg === 'function' ? arg : (typeof nowArg === 'function' ? nowArg : Date.now);
  const token = ++seq;
  // the bare model id (optional): countFor(provider, now, matches) counts only entries whose model the filter accepts
  // linked: the request serves a linked task of this install (model-serve); ownCountFor leaves it out
  open.set(token, { at: now(), provider, model: typeof model === 'string' && model ? model : null, linked: linked === true });
  return function end() { open.delete(token); };
}
/** matches(model) -> boolean (optional): an entry without a model always counts; a matches that throws counts the entry. */
function countFor(provider, now = Date.now, matches) { return countWhere(provider, now, matches, false); }
/** Like countFor, but requests that serve a linked task (begin's linked: true) are left out: the install's OWN requests (the owner's). */
function ownCountFor(provider, now = Date.now, matches) { return countWhere(provider, now, matches, true); }
function countWhere(provider, now, matches, skipLinked) {
  const t = now();
  let n = 0;
  for (const [k, v] of open) {
    if (t - v.at > MAX_AGE_MS) { open.delete(k); continue; }
    if (v.provider !== provider) continue;
    if (skipLinked && v.linked === true) continue;
    if (typeof matches === 'function' && v.model) {
      let ok = true;
      try { ok = matches(v.model) !== false; } catch { ok = true; }
      if (!ok) continue;
    }
    n++;
  }
  return n;
}
/** In flight to the local/<id> proxy. Other providers: countFor(provider). */
function count(now = Date.now) { return countFor('local', now); }
/** Runs fn (an async function) counted as one request. */
async function track(fn) {
  const end = begin();
  try { return await fn(); } finally { end(); }
}
function reset() { open.clear(); }

module.exports = { begin, count, countFor, ownCountFor, track, reset, MAX_AGE_MS };
