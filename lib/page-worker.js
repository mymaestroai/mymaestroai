'use strict';
/**
 * Outside pages are read in a worker thread, never in the server's own: a hostile document (100,000 nested <div>, a
 * JSON file nested 3,000 deep, a page of nested blockquotes) can take the parser many seconds or all the memory, and
 * on the server's thread that freezes every user.
 *
 *   runPage(op, input, { signal, timeoutMs, memoryMb }) -> Promise
 *     'html'  { html, baseUrl, whole }  -> { title, markdown }       (htmlToMarkdown of lib/web-fetch)
 *     'json'  { text }                  -> the re-formatted text, or the text as it was when it is not JSON
 *     'ddg'   { html }                  -> the rows of a DuckDuckGo lite page (parseDdgPage of lib/web-search)
 *   html / text may be a string, a Buffer or a Uint8Array (decoded to utf8 inside the worker).
 *
 * One fresh thread per document (nothing of a page stays for the next one), with an empty environment, a time limit
 * counted from the start of its thread and a heap limit; at most 3 threads at once, the rest wait in arrival order.
 * A page that runs over the time or the memory, makes too large a result or crashes the thread is refused with
 * code PAGE_TOO_COMPLEX; it is never parsed in the main thread instead. Both sides live in this file; the worker
 * requires the converters lazily, so each exists once.
 */
const { Worker, isMainThread, parentPort, workerData, isMarkedAsUntransferable } = require('worker_threads');

const MAX_SLOTS = 3;
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_MEMORY_MB = 512;
const MAX_MEMORY_MB = 1024;
const MAX_RESULT_CHARS = 20 * 1000 * 1000;   // blockquotes nested deep multiply their text; past this the page counts as too complex

// ── Worker side ────────────────────────────────────────────────────────────────────────────────────────────────
const asText = (v) => (typeof v === 'string' ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('utf8'));

function convert(op, input) {
  if (op === 'html') return require('./web-fetch').htmlToMarkdown(asText(input.html), input.baseUrl || '', { whole: !!input.whole });
  if (op === 'json') {
    const text = asText(input.text);
    try { return JSON.stringify(JSON.parse(text), null, 2); }
    catch (e) { if (e instanceof RangeError) throw e; return text; }   // not JSON: as it came (a RangeError is a too-deep file)
  }
  if (op === 'ddg') return require('./web-search').parseDdgPage(asText(input.html));
  throw new Error(`unknown page operation: ${op}`);
}

function workerMain() {
  let msg;
  try {
    const v = convert(workerData.op, workerData.input);
    const parts = typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(Object.values) : Object.values(v || {});   // a text, { title, markdown } or rows of texts
    const size = parts.reduce((n, t) => n + String(t).length, 0);
    msg = size > MAX_RESULT_CHARS ? { tooComplex: true } : { ok: true, value: v };
  } catch (e) {
    msg = e instanceof RangeError ? { tooComplex: true } : { error: { message: String(e && e.message || e), name: (e && e.name) || 'Error' } };
  }
  parentPort.postMessage(msg);
}

// ── Main side ──────────────────────────────────────────────────────────────────────────────────────────────────
function tooComplexError(op) {
  const file = op === 'json';
  const e = new Error(`This ${file ? 'file' : 'page'} is too complex to read safely, so it was not read. Try another ${file ? 'source' : 'page on the same subject'}.`);
  e.code = 'PAGE_TOO_COMPLEX';
  return e;
}
function abortError() {
  const e = new Error('Stopped.');
  e.name = 'AbortError'; e.code = 'ABORT_ERR';
  return e;
}

/** The bytes for the thread: the ArrayBuffer itself when the view covers all of it (the caller gives its buffer away),
 *  else a plain copy. A pooled Buffer (shared with other Buffers) is never handed over. */
function handOver(v, transfer) {
  if (typeof v === 'string' || !ArrayBuffer.isView(v)) return typeof v === 'string' ? v : String(v == null ? '' : v);
  const ab = v.buffer;
  let own = ab instanceof ArrayBuffer && v.byteOffset === 0 && v.byteLength === ab.byteLength;
  try { if (own && isMarkedAsUntransferable && isMarkedAsUntransferable(ab)) own = false; } catch { own = false; }
  const u8 = own ? new Uint8Array(ab, 0, ab.byteLength) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  transfer.push(u8.buffer);
  return u8;
}

function memoryFor(input) {
  const f = input && (input.html !== undefined ? input.html : input.text);
  const bytes = typeof f === 'string' ? f.length : f && f.byteLength || 0;
  return Math.max(MIN_MEMORY_MB, Math.min(MAX_MEMORY_MB, MIN_MEMORY_MB + Math.floor(bytes / 1048576) * 8));   // 64 MB of input reaches the cap
}

/**
 * createPageRunner({ WorkerClass, slots, timeoutMs, file }) -> { run(op, input, opts), stats() }. The default runner is
 * behind runPage; tests give a stand-in WorkerClass (to read the Worker options) or another worker file.
 */
function createPageRunner({ WorkerClass = Worker, slots = MAX_SLOTS, timeoutMs: defaultTimeout = DEFAULT_TIMEOUT_MS, file = __filename } = {}) {
  const queue = [];
  let running = 0;

  function pump() {
    while (running < slots && queue.length) start(queue.shift());
  }

  function start(job) {
    running++;
    let released = false;
    const release = () => { if (released) return; released = true; running--; pump(); };   // exactly once, when the thread is gone (or never was)
    const { op, input, opts } = job;
    let worker = null, timer = null;
    const end = (err, value) => {   // settles once; later events are ignored
      if (job.done) return;
      job.done = true;
      clearTimeout(timer);
      if (job.signal) job.signal.removeEventListener('abort', job.onAbort);
      if (err) job.reject(err); else job.resolve(value);
      if (worker) { try { worker.terminate().catch(() => {}); } catch {} }
    };
    job.end = end;
    try {
      const transfer = [];
      const data = { op, input: { ...input } };
      for (const k of ['html', 'text']) if (input[k] !== undefined) data.input[k] = handOver(input[k], transfer);
      const mb = Number(opts.memoryMb) > 0 ? Number(opts.memoryMb) : memoryFor(input);
      worker = new WorkerClass(file, {
        workerData: { pageWorker: 1, ...data }, transferList: transfer,
        env: {}, execArgv: [], stdout: true, stderr: true,   // none of the hub's environment; the thread's own output is not the hub's log
        resourceLimits: { maxOldGenerationSizeMb: mb, maxYoungGenerationSizeMb: Math.min(64, Math.max(8, Math.floor(mb / 8))) },
      });
    } catch {
      end(tooComplexError(op)); release();   // the thread could not be started: refused, never parsed here
      return;
    }
    timer = setTimeout(() => end(tooComplexError(op)), Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : defaultTimeout);
    worker.on('message', (m) => {
      if (job.done) return;
      if (m && m.ok) end(null, m.value);
      else if (m && m.error) { const e = new Error(m.error.message); if (m.error.name && m.error.name !== 'Error') e.name = m.error.name; end(e); }
      else end(tooComplexError(op));
    });
    worker.on('messageerror', () => end(tooComplexError(op)));
    worker.on('error', () => end(tooComplexError(op)));   // out of memory (ERR_WORKER_OUT_OF_MEMORY), an uncaught crash
    worker.on('exit', () => { end(tooComplexError(op)); release(); });   // gone without an answer = a crash
  }

  function run(op, input = {}, { signal, timeoutMs, memoryMb } = {}) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortError());
      const job = { op, input: input || {}, opts: { timeoutMs, memoryMb }, resolve, reject, signal, done: false, onAbort: null, end: null };
      if (signal) {
        job.onAbort = () => {
          const i = queue.indexOf(job);
          if (i >= 0) { queue.splice(i, 1); job.done = true; signal.removeEventListener('abort', job.onAbort); reject(abortError()); }   // waiting: leaves the queue, never starts
          else if (job.end) job.end(abortError());   // running: the thread is ended
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
  }
  return { run, stats: () => ({ running, waiting: queue.length }) };
}

let shared = null;
/** runPage(op, input, { signal, timeoutMs, memoryMb }) -> Promise; see the top of the file. */
function runPage(op, input, opts) {
  if (!shared) shared = createPageRunner();
  return shared.run(op, input, opts);
}

if (!isMainThread && workerData && workerData.pageWorker === 1) workerMain();

module.exports = { runPage, createPageRunner, abortError, tooComplexError, MAX_SLOTS, DEFAULT_TIMEOUT_MS, MAX_RESULT_CHARS };
