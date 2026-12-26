'use strict';
// The parent side of the file searches: runs each Glob / Grep fallback search in a short-lived child process
// (lib/file-search-child.js) so a slow tree or a slow regex never stops the server's own event loop.
//
// search(op, args, { signal }) -> Promise of one of
//   { ok: true, header, body }   the child answered; header is the parsed first line, body the raw rest (never parsed)
//   { ok: false, error }         the search failed (bad pattern, bad regex, the child could not run, too much output)
//   { timedOut: true }           the time limit passed; the child was killed
//   { memory: true }             the child ran out of its memory limit
//   { aborted: true }            the person pressed Stop (a search still waiting for a slot never starts a child)

const childProcess = require('child_process');
const os = require('os');
const path = require('path');

const CHILD_FILE = path.join(__dirname, 'file-search-child.js');
const MAX_OUTPUT = 40 * 1024 * 1024;

function defaultHeapMb() {
  const quarter = Math.floor(os.totalmem() / 4 / (1024 * 1024));
  return Math.max(256, Math.min(2048, quarter));
}

// Built from scratch: the child needs nothing the server holds (no keys, no tokens).
function childEnv() {
  const env = { NODE_NO_WARNINGS: '1' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

function createFileSearch({ spawnImpl = childProcess.spawn, limitMs = 60000, heapMb = defaultHeapMb(), maxParallel = 3 } = {}) {
  let running = 0;
  const queue = [];   // entries waiting for a slot, in order

  function pump() {
    while (running < maxParallel && queue.length) {
      const entry = queue.shift();
      running++;
      entry.start();
    }
  }

  function search(op, args, { signal } = {}) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) return resolve({ aborted: true });
      let state = 'queued';   // queued -> running -> done
      let child = null, timer = null, closed = false;
      const chunks = [];
      let total = 0;
      const entry = { start: () => start() };

      const onAbort = () => finish({ aborted: true });
      const onData = (c) => {
        chunks.push(c); total += c.length;
        if (total > MAX_OUTPUT) finish({ ok: false, error: 'the search returned too much; narrow the pattern or the path' });
      };
      const onError = (e) => finish({ ok: false, error: `the search could not run: ${(e && e.message) || e}` });
      const onClose = (code, sig) => {
        closed = true;
        finish(parse(Buffer.concat(chunks), code, sig));
      };

      // Every end path comes through here: timers and listeners go, the child is killed, the slot is freed - once.
      function finish(result) {
        if (state === 'done') return;
        const was = state;
        state = 'done';
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal) signal.removeEventListener('abort', onAbort);
        if (was === 'queued') { const i = queue.indexOf(entry); if (i >= 0) queue.splice(i, 1); }
        if (child) {
          try { child.stdout && child.stdout.removeListener('data', onData); } catch {}
          try { child.removeListener('close', onClose); child.removeListener('error', onError); } catch {}
          try { child.on('error', () => {}); } catch {}   // a late error from a killed child must not crash anything
          if (child.stdin) { try { child.stdin.removeListener('error', onError); child.stdin.on('error', () => {}); child.stdin.destroy(); } catch {} }
          if (!closed) { try { child.kill('SIGKILL'); } catch {} }
        }
        if (was === 'running') { running--; pump(); }
        resolve(result);
      }

      function parse(buf, code, sig) {
        const unexpected = { ok: false, error: 'the search ended unexpectedly' };
        // V8 sometimes aborts the whole child (SIGABRT, or exit code 134) when one allocation alone passes the heap limit: that is the memory case too
        if (sig === 'SIGABRT' || code === 134) return { memory: true };
        if (sig || (typeof code === 'number' && code !== 0)) return unexpected;
        const nl = buf.indexOf(10);
        if (nl < 0) return unexpected;
        let header;
        try { header = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch { return unexpected; }
        if (!header || typeof header !== 'object') return unexpected;
        if (header.ok === true) return { ok: true, header, body: buf.subarray(nl + 1).toString('utf8') };
        if (header.memory) return { memory: true };
        return { ok: false, error: String(header.error || 'the search failed') };
      }

      function start() {
        state = 'running';
        try {
          child = spawnImpl(process.execPath, [CHILD_FILE], {
            cwd: path.dirname(CHILD_FILE),
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
            env: childEnv(),
          });
        } catch (e) { return onError(e); }
        if (!child) return finish({ ok: false, error: 'the search ended unexpectedly' });
        timer = setTimeout(() => finish({ timedOut: true }), limitMs);   // the time limit starts when the child starts
        child.on('error', onError);
        child.on('close', onClose);
        if (child.stdout) child.stdout.on('data', onData);
        if (child.stdin) {
          child.stdin.on('error', () => {});   // EPIPE: the child is gone; its close says how
          try { child.stdin.write(JSON.stringify({ op, heapMb, limitMs, args }) + '\n'); } catch {}
          // stdin stays open on purpose: the child ends itself when it closes (the parent is gone)
        }
      }

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
      pump();
    });
  }

  return { search, limitMs, heapMb, maxParallel };
}

let shared = null;
function getFileSearch() { return shared || (shared = createFileSearch()); }

module.exports = { createFileSearch, getFileSearch, defaultHeapMb, CHILD_FILE };
