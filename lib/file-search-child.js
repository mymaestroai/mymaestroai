'use strict';
// The program of the short-lived search child (started by lib/file-search-run.js).
//
// Main thread: reads ONE request line from stdin ({ op: 'glob'|'grep', heapMb, limitMs, args }), starts a worker
// thread on this same file with a heap limit, and writes back one JSON header line followed by the raw body:
//   glob: { ok: true, total, shown } + the full list (only when asked)
//   grep: { ok: true } + the matching lines joined by a newline
//   failure: { ok: false, error, memory: true|undefined } + nothing
// The main thread stays free while the worker is busy, so it can end the whole process at once when the parent
// goes away (stdin closes: the parent keeps stdin open for as long as it waits) and when its own timer runs out.

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

function runWorker() {
  const search = require('./file-search');
  const post = (header, body = '') => parentPort.postMessage({ header: JSON.stringify(header), body });
  try {
    if (workerData.op === 'glob') {
      const r = search.globSearch(workerData.args);
      post({ ok: true, total: r.total, shown: r.shown }, r.full || '');
    } else if (workerData.op === 'grep') {
      post({ ok: true }, search.nodeGrep(workerData.args).join('\n'));
    } else post({ ok: false, error: 'unknown search' });
  } catch (e) {
    post({ ok: false, error: String((e && e.message) || e) });
  }
}

function runMain() {
  let started = false, finished = false;
  const die = () => process.exit(1);   // nothing is wanted any more: end at once, even in the middle of a worker's synchronous call

  process.stdin.on('end', die);
  process.stdin.on('error', die);
  process.stdout.on('error', die);

  const finish = (header, body = '') => {
    if (finished) return;
    finished = true;
    process.stdout.write(Buffer.from(JSON.stringify(header) + '\n' + body), () => process.exit(0));
  };

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (started) return;
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    started = true;
    let req;
    try { req = JSON.parse(buf.slice(0, nl)); } catch { return finish({ ok: false, error: 'the search request was not understood' }); }
    if (!req || (req.op !== 'glob' && req.op !== 'grep')) return finish({ ok: false, error: 'the search request was not understood' });
    const limitMs = Number(req.limitMs) > 0 ? Number(req.limitMs) : 60000;
    const heapMb = Number(req.heapMb) > 0 ? Number(req.heapMb) : 2048;
    setTimeout(die, limitMs + 2000);

    let got = false;
    let worker;
    try { worker = new Worker(__filename, { workerData: { op: req.op, args: req.args || {} }, resourceLimits: { maxOldGenerationSizeMb: heapMb } }); }
    catch (e) { return finish({ ok: false, error: `the search could not start: ${e.message}` }); }
    worker.on('message', (m) => { got = true; finished = true; process.stdout.write(Buffer.from(m.header + '\n' + m.body), () => process.exit(0)); });
    worker.on('error', (e) => {
      if (got) return;
      if (e && e.code === 'ERR_WORKER_OUT_OF_MEMORY') finish({ ok: false, error: 'out of memory', memory: true });
      else finish({ ok: false, error: String((e && e.message) || e) });
    });
    worker.on('exit', () => { if (!got) setImmediate(() => finish({ ok: false, error: 'the search ended unexpectedly' })); });
  });
}

if (!isMainThread) runWorker();
else if (require.main === module) runMain();

module.exports = {};
