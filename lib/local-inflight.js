'use strict';
/**
 * local-inflight.js — how many requests to a local model (the local/<id> provider, the llama-swap proxy) are in flight right now.
 *
 * The engine update (lib/engine-update.js) switches the llama-server build only when this says nothing is running, so a request is
 * never cut off by the proxy loading the new build. A request is counted from the moment the hub sends it to the proxy until its
 * answer is over: lib/gateway-client chatCompletion (until the JSON is read) and chatCompletionStream (until the stream is read to its
 * end or abandoned: parseSSEStream's end), and the Local models page's Load / Test route.
 *
 * begin() returns an end() function (idempotent). A request that never ends (a stream nobody reads) cannot hold the count forever:
 * an entry older than MAX_AGE_MS no longer counts.
 */
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const open = new Map();   // token -> started at (ms)
let seq = 0;

function begin(now = Date.now) {
  const token = ++seq;
  open.set(token, now());
  return function end() { open.delete(token); };
}
function count(now = Date.now) {
  const t = now();
  for (const [k, at] of open) if (t - at > MAX_AGE_MS) open.delete(k);
  return open.size;
}
/** Runs fn (an async function) counted as one request. */
async function track(fn) {
  const end = begin();
  try { return await fn(); } finally { end(); }
}
function reset() { open.clear(); }

module.exports = { begin, count, track, reset, MAX_AGE_MS };
