'use strict';
// The graphics card queue (lib/local-card-queue): the queue alone with a fake clock, then the gateway with a stand-in proxy.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('local-card-queue-iso-');
const { createCardQueue } = require(path.join(ISO.lib, 'local-card-queue'));

// ── fake clock ──
function clock() {
  let t = 1000; const timers = new Set();
  const c = {
    now: () => t,
    setTimer: (fn, ms) => { const o = { fn, at: t + ms, unref() { return this; } }; timers.add(o); return o; },
    clearTimer: (o) => { timers.delete(o); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = [...timers].filter(o => o.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next); t = Math.max(t, next.at); next.fn();
      }
      t = end;
    },
    timers,
  };
  return c;
}
const tick = () => new Promise(r => setImmediate(r));
const mk = (extra = {}) => { const c = clock(); const q = createCardQueue({ conflicts: (a, b) => a !== b, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...extra }); return { c, q }; };
// acquire and record when it starts
function req(q, model, order, opts = {}) {
  const r = { model, started: false, rel: null, waits: [], err: null };
  r.p = q.acquire(model, { ...opts, onWait: (b) => r.waits.push(b) }).then(rel => { r.started = true; r.rel = rel; order.push(model + (r.tag || '')); return rel; }, e => { r.err = e; });
  return r;
}

test('1. arrival order: A runs, B waits, a later C (conflicting with both) waits behind B', async () => {
  const { q } = mk({ joinGraceMs: 0 });
  const order = [];
  const a = req(q, 'A', order), b = req(q, 'B', order), c = req(q, 'C', order);
  await tick();
  assert.deepStrictEqual(order, ['A']);
  assert.deepStrictEqual(b.waits, ['A']);
  a.rel(); await tick();
  assert.deepStrictEqual(order, ['A', 'B']);
  assert.strictEqual(c.started, false);
  b.rel(); await tick();
  assert.deepStrictEqual(order, ['A', 'B', 'C']);
});

test('2. no starvation: A requests keep overlapping, B still gets its turn after the grace', async () => {
  const { c, q } = mk({ joinGraceMs: 15000 });
  const order = [];
  const a1 = req(q, 'A', order); await tick();
  const b = req(q, 'B', order);
  c.advance(5000);
  const a2 = req(q, 'A', order); await tick();   // joins: B waited less than the grace
  assert.strictEqual(a2.started, true);
  c.advance(11000);                              // B has waited 16 s
  const a3 = req(q, 'A', order); await tick();   // no longer joins
  assert.strictEqual(a3.started, false);
  a1.rel(); a2.rel(); await tick();
  assert.strictEqual(b.started, true, 'B goes before A3');
  assert.strictEqual(a3.started, false);
  b.rel(); await tick();
  assert.strictEqual(a3.started, true);
});

test('3. join grace: a short burst of one model runs together while another waits', async () => {
  const { c, q } = mk({ joinGraceMs: 15000 });
  const order = [];
  const a1 = req(q, 'A', order); await tick();
  const b = req(q, 'B', order);
  c.advance(1000);
  const a2 = req(q, 'A', order), a3 = req(q, 'A', order); await tick();
  assert.strictEqual(a2.started && a3.started, true);
  assert.strictEqual(b.started, false);
  assert.deepStrictEqual(a2.waits, []);
  a1.rel(); a2.rel(); a3.rel(); await tick();
  assert.strictEqual(b.started, true);
});

test('4. different cards are independent', async () => {
  const { q } = mk({ conflicts: (a, b) => a !== b && a[0] === b[0] });   // same first letter = same card
  const order = [];
  const a1 = req(q, 'A1', order), b1 = req(q, 'B1', order), a2 = req(q, 'A2', order); await tick();
  assert.deepStrictEqual(order, ['A1', 'B1']);
  assert.strictEqual(b1.waits.length, 0);
  assert.deepStrictEqual(a2.waits, ['A1']);
  a1.rel(); await tick();
  assert.deepStrictEqual(order, ['A1', 'B1', 'A2']);
});

test('5. all waiters of one model start together', async () => {
  const { q } = mk({ joinGraceMs: 0 });
  const order = [];
  const a = req(q, 'A', order); await tick();
  const b1 = req(q, 'B', order), b2 = req(q, 'B', order), b3 = req(q, 'B', order); await tick();
  assert.strictEqual(b1.started || b2.started || b3.started, false);
  a.rel(); await tick();
  assert.strictEqual(b1.started && b2.started && b3.started, true);
});

test('6. abort while waiting: removed, rejected with an abort error, the ones behind move up', async () => {
  const { q } = mk({ joinGraceMs: 0 });
  const order = [];
  const a = req(q, 'A', order); await tick();
  const ac = new AbortController();
  const b = req(q, 'B', order, { signal: ac.signal });
  const c = req(q, 'C', order);
  await tick();
  ac.abort(); await tick();
  assert.strictEqual(b.err && b.err.name, 'AbortError');
  assert.strictEqual(q.state().waiting.length, 1);
  a.rel(); await tick();
  assert.strictEqual(c.started, true, 'C moved up');
  const pre = new AbortController(); pre.abort();
  await assert.rejects(q.acquire('A', { signal: pre.signal }), (e) => e.name === 'AbortError');
});

test('7. max wait: a waiter goes on after maxWaitMs, never refused', async () => {
  const { c, q } = mk({ maxWaitMs: 60000, maxHoldMs: 3600000 });
  const order = [];
  const a = req(q, 'A', order); await tick();
  const b = req(q, 'B', order); await tick();
  c.advance(59000); await tick();
  assert.strictEqual(b.started, false);
  c.advance(2000); await tick();
  assert.strictEqual(b.started, true);
  assert.strictEqual(b.err, null);
  a.rel(); b.rel();
});

test('8. max hold: a running request older than maxHoldMs no longer blocks', async () => {
  const { c, q } = mk({ maxWaitMs: 3600000, maxHoldMs: 60000 });
  const order = [];
  req(q, 'A', order); await tick();   // never released: a stream nobody reads
  const b = req(q, 'B', order); await tick();
  assert.strictEqual(b.started, false);
  c.advance(61000); await tick();
  assert.strictEqual(b.started, true);
  const late = req(q, 'C', order); await tick();
  assert.strictEqual(late.started, false, 'B is running and holds C');
});

test('9. release is idempotent; onWait is called once and only when it waits; timers are unref-ed', async () => {
  const { q } = mk();
  const order = [];
  const a = req(q, 'A', order); await tick();
  assert.deepStrictEqual(a.waits, []);
  const b = req(q, 'B', order); await tick();
  assert.deepStrictEqual(b.waits, ['A']);
  a.rel(); a.rel(); a.rel(); await tick();
  assert.deepStrictEqual(b.waits, ['A']);
  assert.strictEqual(q.state().running.length, 1);
  b.rel(); b.rel();
  assert.strictEqual(q.state().running.length, 0);
  // real timers do not keep the process alive
  const real = createCardQueue({ conflicts: (x, y) => x !== y });
  const r1 = await real.acquire('A');
  const w = real.acquire('B'); w.catch(() => {});
  q.reset();
  real.reset();
  await w.catch(() => {});
  r1();
});

// ── the gateway with a stand-in proxy ───────────────────────────────────
const log = console.log, warn = console.warn, error = console.error;
const lines = [];
let gw, lm, origBaseUrl, origShares, origFetch;
const hostsSeen = [];
test.before(() => {
  console.log = (...a) => { lines.push(a.map(String).join(' ')); }; console.warn = () => {}; console.error = () => {};
  gw = require(path.join(ISO.lib, 'gateway-client'));
  lm = require(path.join(ISO.lib, 'local-models')).getLocalModels();
  origBaseUrl = lm.baseUrl; origShares = lm.sharesCard;
  origFetch = global.fetch;
  global.fetch = (url, init) => { hostsSeen.push(new URL(String(url)).host); return origFetch(url, init); };
});
test.after(() => { console.log = log; console.warn = warn; console.error = error; lm.baseUrl = origBaseUrl; lm.sharesCard = origShares; global.fetch = origFetch; });

// a proxy with two models: it records overlap per model pair
function proxy({ ms = 60, onRequest } = {}) {
  const st = { active: new Map(), seen: [], maxOverlapOther: 0, models: [] };
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      st.seen.push(body.model);
      const act = st.active;
      for (const [m, n] of act) if (m !== body.model && n > 0) st.maxOverlapOther++;
      act.set(body.model, (act.get(body.model) || 0) + 1);
      const done = () => act.set(body.model, act.get(body.model) - 1);
      if (onRequest) { const r = onRequest(body, res, done); if (r === 'handled') return; }
      setTimeout(() => {
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'full ' + body.model } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n'); res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'full ' + body.model }, finish_reason: 'stop' }], usage: {} }));
        }
        done();
      }, ms);
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, st, url: `http://127.0.0.1:${server.address().port}` })));
}
const closers = [];
test.afterEach(() => { lm.baseUrl = origBaseUrl; lm.sharesCard = origShares; while (closers.length) closers.pop()(); require(path.join(ISO.lib, 'local-card-queue')).shared.reset(); });
const point = (p) => { lm.baseUrl = () => p.url; closers.push(() => p.server.close()); };
const MSG = [{ role: 'user', content: 'hi' }];
const ask = (model, o = {}) => gw.chatCompletion(MSG, { model, noRetries: true, ...o });
const stream = async (model, o = {}) => {
  const res = await gw.chatCompletionStream(MSG, { model, noRetries: true, ...o });
  let text = '';
  for await (const c of gw.parseSSEStream(res, {})) text += (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '';
  return text;
};
const sharing = (v) => { lm.sharesCard = () => v; };

test('10. two agents at the same time, two models on one card: both answered in full, the proxy never sees two models at once (non-stream)', async () => {
  const p = await proxy(); point(p); sharing(true);
  const [r1, r2] = await Promise.all([ask('local/m-a', { agent: 'one' }), ask('local/m-b', { agent: 'two' })]);
  assert.strictEqual(r1.choices[0].message.content, 'full m-a');
  assert.strictEqual(r2.choices[0].message.content, 'full m-b');
  assert.strictEqual(p.st.maxOverlapOther, 0);
  assert.ok(lines.some(l => /\[gateway\] two: local\/m-b waits for the graphics card \(local\/m-a is answering\)/.test(l)), 'the wait is logged');
  assert.ok(lines.some(l => /\[gateway\] two: local\/m-b goes on after/.test(l)), 'and the go-on');
});

test('11. streams: both answered in full, never two models at once; onLocalWait is called for the one that waits', async () => {
  const p = await proxy(); point(p); sharing(true);
  const waits = [];
  const [t1, t2] = await Promise.all([stream('local/m-a'), stream('local/m-b', { onLocalWait: (x) => waits.push(x) })]);
  assert.strictEqual(t1, 'full m-a');
  assert.strictEqual(t2, 'full m-b');
  assert.strictEqual(p.st.maxOverlapOther, 0);
  assert.deepStrictEqual(waits, [{ model: 'local/m-b', blockedBy: 'local/m-a' }]);
  // an onLocalWait that throws changes nothing
  const [t3, t4] = await Promise.all([stream('local/m-a'), stream('local/m-b', { onLocalWait: () => { throw new Error('x'); } })]);
  assert.strictEqual(t3 + t4, 'full m-afull m-b');
});

test('12. a stream and a non-stream of two models mixed', async () => {
  const p = await proxy(); point(p); sharing(true);
  const [t1, r2, t3] = await Promise.all([stream('local/m-a'), ask('local/m-b'), stream('local/m-a')]);
  assert.strictEqual(t1, 'full m-a'); assert.strictEqual(t3, 'full m-a');
  assert.strictEqual(r2.choices[0].message.content, 'full m-b');
  assert.strictEqual(p.st.maxOverlapOther, 0);
});

test('13. models on different cards overlap', async () => {
  const p = await proxy({ ms: 150 }); point(p); sharing(false);
  const [r1, r2] = await Promise.all([ask('local/m-a'), ask('local/m-b')]);
  assert.strictEqual(r1.choices[0].message.content, 'full m-a');
  assert.ok(p.st.maxOverlapOther > 0, 'they ran at the same time');
});

test('14. aliases of one entry never conflict (real entries)', async () => {
  const q = require(path.join(ISO.lib, 'local-card-queue'));
  assert.strictEqual(q.conflicts('x', 'x'), false);
  const orig = lm.models.get;
  const list = [{ id: 'real', aliases: ['nick'], enabled: true }, { id: 'other', aliases: [], enabled: true }];
  lm.models.get = (id) => list.find(m => m.id === id) || null;
  const origList = lm.models.list; lm.models.list = () => list;
  try {
    assert.strictEqual(q.conflicts('nick', 'real'), false);
    assert.strictEqual(q.conflicts('local/nick', 'real'), false);
    sharing(true);
    assert.strictEqual(q.conflicts('nick', 'other'), true);
    sharing(false);
    assert.strictEqual(q.conflicts('nick', 'other'), false);
  } finally { lm.models.get = orig; lm.models.list = origList; }
});

test('15. an abandoned stream and a failed request free the card', async () => {
  let n = 0;
  const p = await proxy({ onRequest: (body, res, done) => {
    n++;
    if (n === 2) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'context too long' } })); done(); return 'handled'; }
  } });
  point(p); sharing(true);
  // abandoned: the stream is read for one frame, then dropped
  const res = await gw.chatCompletionStream(MSG, { model: 'local/m-a', noRetries: true });
  const it = gw.parseSSEStream(res, {});
  await it.next(); await it.return();
  const t0 = Date.now();
  await assert.rejects(ask('local/m-b'), /Provider 400/);   // starts at once: the abandoned stream let go
  assert.ok(Date.now() - t0 < 500);
  const r = await ask('local/m-a');                          // and the failed one let go too
  assert.strictEqual(r.choices[0].message.content, 'full m-a');
  assert.deepStrictEqual(require(path.join(ISO.lib, 'local-card-queue')).shared.state().running, []);
});

test('16. every request has the model the caller asked for, and only the stand-in was called', async () => {
  const p = await proxy(); point(p); sharing(true);
  hostsSeen.length = 0;
  await Promise.all([ask('local/m-a'), ask('local/m-b'), stream('local/m-a'), stream('local/m-b')]);
  assert.deepStrictEqual([...p.st.seen].sort(), ['m-a', 'm-a', 'm-b', 'm-b']);
  assert.ok(hostsSeen.length >= 4);
  for (const h of hostsSeen) assert.strictEqual(h, new URL(p.url).host);
});

test('17. an abort while waiting: rejected as an abort, nothing sent, card state clean', async () => {
  const p = await proxy({ ms: 200 }); point(p); sharing(true);
  const ac = new AbortController();
  const first = ask('local/m-a');
  await tick();
  const second = ask('local/m-b', { signal: ac.signal });
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(second, (e) => e && e.name === 'AbortError');
  await first;
  assert.deepStrictEqual(p.st.seen, ['m-a']);
});
