'use strict';
// lib/page-worker: outside pages are read in a short-lived worker thread so a hostile document cannot freeze the server.
// Same text as the direct converters; hostile pages are refused with one sentence while the main thread never stands
// still; memory, queue, Stop and environment limits; fetchPage never caches or forwards a page that was too complex.
// No network: fetch, DNS and exec are fakes.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread } = require('worker_threads');
const { getEventListeners } = require('events');
const { monitorEventLoopDelay } = require('perf_hooks');
const { runPage, createPageRunner } = require('../lib/page-worker');
const { htmlToMarkdown, createWebFetch } = require('../lib/web-fetch');
const { parseDdgPage } = require('../lib/web-search');

const PAGE_SENTENCE = 'This page is too complex to read safely, so it was not read. Try another page on the same subject.';
const FILE_SENTENCE = 'This file is too complex to read safely, so it was not read. Try another source.';
// A loaded machine can make 50 ms flaky; the real numbers are printed on every run.
const STANDSTILL_MAX_MS = 250;

const ARTICLE = `<!doctype html><html><head><title>Hub &amp; Spokes</title><style>p{}</style><script>var x=1</script></head>
<body><nav><a href="/">Home</a> <a href="/docs">Docs</a></nav><header><h1>Site banner</h1></header>
<article><h1>Troubleshooting custom domains</h1>
<p>You can check for <strong>common errors</strong> and read the <a href="/pages/guide">guide</a> or <a href="https://example.com/x?y=1">another site</a>.</p>
<h2>Steps</h2><ol><li>Open settings</li><li>Press <em>Check again</em><ul><li>wait a minute</li></ul></li></ol>
<pre><code class="language-bash">dig +short example.com\nping x</code></pre>
<table><tr><th>Record</th><th>Value</th></tr><tr><td>A</td><td>192.0.2.153</td></tr><tr><td>CNAME</td><td>user.example.com | pipe</td></tr></table>
<blockquote>Quoted line</blockquote>
<p>Inline <code>code</code> and an image <img src="/img/a.png" alt="diagram"> and a <a href="#top">top</a> link and <a href="javascript:void(0)">js</a>.</p>
<p>${'filler text that makes the article the densest block on the page. '.repeat(8)}</p></article><footer>© footer</footer></body></html>`;
const NESTED_LISTS = '<html><body><main><h2>Lists</h2><ul><li>one<ul><li>two<ol><li>three</li><li>three b<ul><li>four</li></ul></li></ol></li></ul></li><li>again</li></ul>' + '<p>padding text for the main block. '.repeat(30) + '</p></main></body></html>';
const TABLES = '<html><head><title>Tables</title></head><body><article><table><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td>Bolts</td><td>12</td></tr><tr><td>Nuts | pipes</td><td colspan="1">7</td></tr></tbody></table><table><tr><td>solo</td></tr></table>' + '<p>text around the tables. '.repeat(30) + '</p></article></body></html>';
const CODE = '<html><body><article><h1>Code</h1><pre><code class="language-js">const a = 1;\n  if (a) {\n    go();\n  }</code></pre><p>Use <code>a &lt; b</code> and <kbd>Ctrl</kbd>.</p>' + '<p>words to make it dense. '.repeat(30) + '</p></article></body></html>';
const FOOTNOTES = '<html><body><article><p>A claim<sup id="fnref1"><a href="#fn1">1</a></sup> and another<sup><a href="#fn2">2</a></sup>.</p><p>' + 'More running text goes here. '.repeat(30) + '</p><ol class="footnotes"><li id="fn1">First note <a href="#fnref1">↩</a></li><li id="fn2">Second note <a href="https://example.com/n">src</a></li></ol></article></body></html>';
const UNUSUAL = '<html><head><title>Ünï — “quotes” 日本語 🎉</title></head><body><article><h1>Ünïcödé ☃ 𝔘𝔫𝔦</h1><p>Zero\u200bwidth, nbsp\u00a0here, tab\tand\r\nCRLF, combining e\u0301, Arabic مرحبا, emoji 👩\u200d👩\u200d👧, &amp; &lt;tag&gt; &#x1F600; &copy;.</p><p>' + 'filler line. '.repeat(40) + '</p></article></body></html>';
// a long page built here (the saved page of the newer line is not part of this version)
const FIXTURE = `<!doctype html><html><head><title>Long page</title></head><body><nav><a href="/a">Menu</a></nav><main>${Array.from({ length: 150 }, (_, i) => `<h3>Section ${i}</h3><p>Paragraph ${i} with <a href="/s/${i}">a link</a>, <em>emphasis</em> and <code>code</code>. ${'More running words of the page. '.repeat(6)}</p><ul><li>item ${i}a</li><li>item ${i}b</li></ul>`).join('\n')}</main><footer>footer</footer></body></html>`;
const PAGES = { ARTICLE, NESTED_LISTS, TABLES, CODE, FOOTNOTES, UNUSUAL, FIXTURE, EMPTY: '', PLAIN: 'just text, no tags' };

const DDG_HTML = `<html><body><table>
<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa&rut=1">Example A</a></td></tr>
<tr><td class="result-snippet">Snippet   for A</td></tr>
<tr><td><a class="result-link" href="https://example.org/b">Example B</a></td></tr>
<tr><td class="result-snippet">Snippet for B</td></tr>
<tr><td><a class="result-link" href="https://duckduckgo.com/y.js?ad_domain=ads.example&ad_provider=bingv7aa">Sponsored thing</a></td></tr>
<tr><td class="result-snippet">An advert</td></tr>
</table></body></html>`;

const hostileDivs = () => '<div>'.repeat(100000) + 'text';
// built so that this version's converter cannot finish them in time (it is quicker than the newer line's on flat nests of empty lists)
const hostileLists = () => '<ul><li>text '.repeat(1500) + 'x' + '</li></ul>'.repeat(1500);
const hostileQuotes = () => '<blockquote>'.repeat(3000) + Array.from({ length: 1000 }, (_, i) => `<p>line ${i} ${'word '.repeat(30)}</p>`).join('');
// 3000 nested [ with 1.9 million elements: re-formatting it indents every element by its depth
const hostileJson = () => { const per = Math.ceil(1.9e6 / 3000); return ('[' + '0,'.repeat(per)).repeat(3000) + '0' + ']'.repeat(3000); };

/** Runs fn while the main thread's longest standstill is measured (5 ms timer; the histogram's max, in ms). */
async function watched(fn) {
  const h = monitorEventLoopDelay({ resolution: 5 });
  let tick = 0, last = process.hrtime.bigint(), worst = 0n;
  const iv = setInterval(() => { const n = process.hrtime.bigint(); const gap = n - last; if (gap > worst) worst = gap; last = n; tick++; }, 5);
  h.enable();
  last = process.hrtime.bigint();
  let result, error;
  try { result = await fn(); } catch (e) { error = e; }
  h.disable(); clearInterval(iv);
  const standstill = Math.max(h.max / 1e6, Number(worst) / 1e6 - 5);
  return { result, error, standstill, ticks: tick };
}

/** A Worker class that notes what it was given and how many threads are alive. */
function spyClass() {
  const seen = { made: [], alive: 0 };
  class Spy extends Worker {
    constructor(file, opts) { super(file, opts); seen.made.push({ file, opts }); seen.alive++; this.once('exit', () => { seen.alive--; }); }
  }
  return { Spy, seen };
}
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 10)); } };

test('this file runs on the main thread', () => { assert.strictEqual(isMainThread, true); });

// ── identical text ──────────────────────────────────────────────────────────────────────────────────────────────
test('html: the worker gives the same title and markdown as htmlToMarkdown, for strings, Buffers and Uint8Arrays', async () => {
  for (const [name, html] of Object.entries(PAGES)) {
    for (const whole of [false, true]) {
      const want = htmlToMarkdown(html, 'https://example.com/a/b', { whole });
      assert.deepStrictEqual(await runPage('html', { html, baseUrl: 'https://example.com/a/b', whole }), want, `${name} string whole=${whole}`);
      assert.deepStrictEqual(await runPage('html', { html: Buffer.from(html), baseUrl: 'https://example.com/a/b', whole }), want, `${name} Buffer whole=${whole}`);
      assert.deepStrictEqual(await runPage('html', { html: new Uint8Array(Buffer.from(html)), baseUrl: 'https://example.com/a/b', whole }), want, `${name} Uint8Array whole=${whole}`);
    }
  }
  assert.deepStrictEqual(await runPage('html', { html: ARTICLE }), htmlToMarkdown(ARTICLE, '', { whole: false }), 'no base URL, no whole');
});

test('html: a Buffer that is a slice of a larger one, and a pooled Buffer, are copied; a whole one is handed over', async () => {
  const want = htmlToMarkdown(ARTICLE, '');
  const big = Buffer.concat([Buffer.from('JUNKJUNK'), Buffer.from(ARTICLE), Buffer.from('MOREJUNK')]);
  const slice = big.subarray(8, 8 + Buffer.byteLength(ARTICLE));
  assert.deepStrictEqual(await runPage('html', { html: slice }), want);
  assert.strictEqual(big.length > 0 && big.buffer.byteLength > 0, true, 'the larger buffer is untouched');
  const pooled = Buffer.from('<p>pooled</p>');   // small Buffer.from(string) lives in the shared pool
  assert.deepStrictEqual(await runPage('html', { html: pooled }), htmlToMarkdown('<p>pooled</p>', ''));
  assert.strictEqual(Buffer.from('still works').toString(), 'still works', 'the shared pool was not taken away');
  const own = Buffer.from(new Uint8Array(Buffer.from(ARTICLE)).buffer);   // covers its whole ArrayBuffer
  assert.deepStrictEqual(await runPage('html', { html: own }), want);
  assert.strictEqual(own.buffer.byteLength, 0, 'the whole buffer was handed over, not copied');
});

test('json: valid, invalid, BOM and Buffer input give the text the old code gave', async () => {
  const old = (t) => { try { return JSON.stringify(JSON.parse(t), null, 2); } catch { return t; } };
  const cases = ['{"a":[1,2,{"b":null}],"c":"ünï"}', '[1,2,3]', '  {"x": 1}  ', 'not json at all', '{"a":', '\uFEFF{"bom":true}', '', '"str"', '12', 'null', '{"a":1}\n'];
  for (const t of cases) {
    assert.strictEqual(await runPage('json', { text: t }), old(t), JSON.stringify(t));
    assert.strictEqual(await runPage('json', { text: Buffer.from(t) }), old(Buffer.from(t).toString('utf8')), `Buffer ${JSON.stringify(t)}`);
  }
});

test('ddg: the rows are those of parseDdgPage; the captcha text and the ad-row rule stay', async () => {
  assert.deepStrictEqual(await runPage('ddg', { html: DDG_HTML }), parseDdgPage(DDG_HTML));
  assert.deepStrictEqual(await runPage('ddg', { html: Buffer.from(DDG_HTML) }), parseDdgPage(DDG_HTML));
  const rows = parseDdgPage(DDG_HTML);
  assert.deepStrictEqual(rows.map(r => r.url), ['https://example.org/a', 'https://example.org/b'], 'the ad row is left out, the uddg wrapper removed');
  assert.strictEqual(rows[0].snippet, 'Snippet for A');
  await assert.rejects(runPage('ddg', { html: '<html>Our systems detected an anomaly, please complete the captcha</html>' }), (e) => e.message === 'DuckDuckGo asked for a captcha' && e.code !== 'PAGE_TOO_COMPLEX');
  assert.deepStrictEqual(await runPage('ddg', { html: '<html><body>nothing here</body></html>' }), []);
});

test('the other errors of a converter come through with their own message; an unknown op is refused', async () => {
  await assert.rejects(runPage('nope', {}), /unknown page operation/);
});

// ── hostile pages ───────────────────────────────────────────────────────────────────────────────────────────────
async function hostile(label, op, input, opts, sentence) {
  await runPage('html', { html: '<p>warm</p>' });   // module and thread machinery loaded before the clock starts
  const r = await watched(() => runPage(op, input, opts));
  console.log(`# standstill ${label}: ${r.standstill.toFixed(1)} ms (limit ${STANDSTILL_MAX_MS} ms)`);
  assert.ok(r.error, `${label}: refused`);
  assert.strictEqual(r.error.code, 'PAGE_TOO_COMPLEX', `${label}: ${r.error.message}`);
  assert.strictEqual(r.error.message, sentence);
  assert.ok(r.standstill < STANDSTILL_MAX_MS, `${label}: the main thread stood still ${r.standstill.toFixed(1)} ms`);
}

test('hostile: 100,000 nested divs', async () => { await hostile('divs', 'html', { html: hostileDivs() }, { timeoutMs: 1500 }, PAGE_SENTENCE); });
test('hostile: 1500 nested lists with 3000 items', async () => { await hostile('lists', 'html', { html: hostileLists() }, { timeoutMs: 1500 }, PAGE_SENTENCE); });
test('hostile: 3000 nested blockquotes with many lines, with the real default time limit', async () => {
  const t0 = Date.now();
  await hostile('blockquotes (default 10 s)', 'html', { html: hostileQuotes() }, {}, PAGE_SENTENCE);
  const took = Date.now() - t0;
  assert.ok(took >= 9000 && took < 14000, `ended at the 10 s limit, took ${took} ms`);
});
test('hostile: JSON nested 3000 deep with 1.9 million elements says "file" and "another source"', async () => {
  await hostile('json', 'json', { text: hostileJson() }, { timeoutMs: 1500 }, FILE_SENTENCE);
});
test('hostile: a Buffer of nested divs is refused the same way', async () => {
  await hostile('divs as Buffer', 'html', { html: Buffer.from(hostileDivs()) }, { timeoutMs: 1500 }, PAGE_SENTENCE);
});

test('a result over 20 million characters is too complex (the cap is applied inside the worker)', async () => {
  const text = '{"a":"' + 'x'.repeat(21 * 1000 * 1000) + '"}';   // reformatted: one line longer than the cap
  await assert.rejects(runPage('json', { text }), (e) => e.code === 'PAGE_TOO_COMPLEX' && e.message === FILE_SENTENCE);
});

test('memory: a document that needs more than the given limit ends the thread with the sentence, and the process lives on', async () => {
  const text = '[' + '{"a":1},'.repeat(1500000) + '{}]';   // about 1.5 million objects once parsed
  const { Spy, seen } = spyClass();
  const runner = createPageRunner({ WorkerClass: Spy });
  const before = process.memoryUsage().rss;
  await assert.rejects(runner.run('json', { text }, { memoryMb: 24 }), (e) => e.code === 'PAGE_TOO_COMPLEX' && e.message === FILE_SENTENCE);
  await until(() => seen.alive === 0);
  assert.strictEqual(runner.stats().running, 0);
  assert.ok(process.memoryUsage().rss - before < 400 * 1048576, 'the main process did not grow with it');
  assert.strictEqual(await runner.run('json', { text: '{"ok":true}' }), '{\n  "ok": true\n}', 'the next document is read');
});

// ── queue, Stop, threads ────────────────────────────────────────────────────────────────────────────────────────
test('queue: with every slot taken by hostile pages an ordinary page waits, then gives the right text; the wait does not count', async () => {
  const { Spy, seen } = spyClass();
  const runner = createPageRunner({ WorkerClass: Spy, slots: 3 });
  const bad = hostileDivs();
  const hostiles = [1, 2, 3].map(() => runner.run('html', { html: bad }, { timeoutMs: 1200 }).then(() => 'ok', (e) => e.code));
  await until(() => seen.made.length === 3);
  const t0 = Date.now();
  const ordinary = runner.run('html', { html: ARTICLE, baseUrl: 'https://example.com/' }, { timeoutMs: 1200 });
  assert.deepStrictEqual(runner.stats(), { running: 3, waiting: 1 });
  const got = await ordinary;
  assert.deepStrictEqual(got, htmlToMarkdown(ARTICLE, 'https://example.com/'), 'a time limit of 1.2 s was not used up while waiting');
  assert.ok(Date.now() - t0 >= 900, 'it really waited for a slot');
  assert.deepStrictEqual(await Promise.all(hostiles), ['PAGE_TOO_COMPLEX', 'PAGE_TOO_COMPLEX', 'PAGE_TOO_COMPLEX']);
  await until(() => seen.alive === 0);
  assert.deepStrictEqual(runner.stats(), { running: 0, waiting: 0 });
});

test('queue: documents wait in arrival order and never more than 3 threads run at once', async () => {
  const { Spy, seen } = spyClass();
  const runner = createPageRunner({ WorkerClass: Spy, slots: 3 });
  let peak = 0;
  const watch = setInterval(() => { peak = Math.max(peak, seen.alive); }, 2);
  const bad = hostileDivs();
  const jobs = [runner.run('html', { html: bad }, { timeoutMs: 600 }).catch(() => 0)];
  for (let i = 0; i < 8; i++) jobs.push(runner.run('html', { html: `<p>doc ${i}</p>` }));
  const out = await Promise.all(jobs);
  clearInterval(watch);
  assert.deepStrictEqual(out.slice(1).map(o => o.markdown), Array.from({ length: 8 }, (_, i) => `doc ${i}`));
  assert.deepStrictEqual(seen.made.map(m => m.opts.workerData.input.html).slice(1), Array.from({ length: 8 }, (_, i) => `<p>doc ${i}</p>`), 'threads started in arrival order');
  assert.ok(peak <= 3, `peak ${peak}`);
  await until(() => seen.alive === 0);
});

test('Stop: an already stopped signal starts nothing; a waiting document leaves the queue and never starts', async () => {
  const { Spy, seen } = spyClass();
  const runner = createPageRunner({ WorkerClass: Spy, slots: 1 });
  const done = new AbortController(); done.abort();
  await assert.rejects(runner.run('html', { html: '<p>x</p>' }, { signal: done.signal }), (e) => e.name === 'AbortError' && e.message === 'Stopped.');
  assert.strictEqual(seen.made.length, 0);
  const first = runner.run('html', { html: hostileDivs() }, { timeoutMs: 2500 }).catch((e) => e.code);
  await until(() => seen.made.length === 1);
  const ctl = new AbortController();
  const waiting = runner.run('html', { html: '<p>waits</p>' }, { signal: ctl.signal });
  const third = runner.run('html', { html: '<p>third</p>' });
  assert.deepStrictEqual(runner.stats(), { running: 1, waiting: 2 });
  assert.strictEqual(getEventListeners(ctl.signal, 'abort').length, 1);
  ctl.abort();
  await assert.rejects(waiting, (e) => e.name === 'AbortError' && e.message === 'Stopped.');
  assert.deepStrictEqual(runner.stats(), { running: 1, waiting: 1 });
  assert.strictEqual(getEventListeners(ctl.signal, 'abort').length, 0, 'the listener is gone');
  assert.deepStrictEqual(await third, { title: '', markdown: 'third' });
  assert.strictEqual(await first, 'PAGE_TOO_COMPLEX');
  assert.strictEqual(seen.made.length, 2, 'the stopped document never got a thread');
  await until(() => seen.alive === 0);
});

test('Stop: an abort while running ends the thread within a second and frees the slot', async () => {
  const { Spy, seen } = spyClass();
  const runner = createPageRunner({ WorkerClass: Spy, slots: 1 });
  const ctl = new AbortController();
  const running = runner.run('html', { html: hostileDivs() }, { signal: ctl.signal });
  const next = runner.run('html', { html: '<p>after</p>' });
  await until(() => seen.made.length === 1);
  setTimeout(() => ctl.abort(), 150);
  const t0 = Date.now();
  await assert.rejects(running, (e) => e.name === 'AbortError' && e.message === 'Stopped.');
  await until(() => seen.alive === 0, 1000);
  assert.ok(Date.now() - t0 < 1000, `the thread ended ${Date.now() - t0} ms after the start of the wait`);
  assert.deepStrictEqual(await next, { title: '', markdown: 'after' }, 'the slot was given to the next document');
  assert.strictEqual(getEventListeners(ctl.signal, 'abort').length, 0);
  await until(() => runner.stats().running === 0);
  assert.strictEqual(seen.alive, 0, 'no thread is left');
});

test('a document that finishes removes its listener; a thread that cannot be started is refused, never parsed here', async () => {
  const ctl = new AbortController();
  await runPage('html', { html: '<p>x</p>' }, { signal: ctl.signal });
  assert.strictEqual(getEventListeners(ctl.signal, 'abort').length, 0);
  class Broken { constructor() { throw new Error('no threads'); } }
  const runner = createPageRunner({ WorkerClass: Broken });
  await assert.rejects(runner.run('html', { html: '<p>x</p>' }), (e) => e.code === 'PAGE_TOO_COMPLEX' && e.message === PAGE_SENTENCE);
  await assert.rejects(runner.run('json', { text: '{}' }), (e) => e.code === 'PAGE_TOO_COMPLEX' && e.message === FILE_SENTENCE);
  assert.deepStrictEqual(runner.stats(), { running: 0, waiting: 0 }, 'the slot is free again');
});

test('a thread that dies without an answer is a crash: the sentence, and the slot is freed once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-worker-test-'));
  const file = path.join(dir, 'crash.js');
  fs.writeFileSync(file, "const { parentPort } = require('worker_threads'); parentPort.postMessage({ ok: true, value: 1 }); parentPort.postMessage({ ok: true, value: 2 });");
  const exits = path.join(dir, 'die.js');
  fs.writeFileSync(exits, 'process.exit(3);');
  const slotsRunner = createPageRunner({ file, slots: 1 });
  assert.strictEqual(await slotsRunner.run('html', { html: 'x' }), 1, 'a late second message is ignored');
  await until(() => slotsRunner.stats().running === 0);
  const dying = createPageRunner({ file: exits, slots: 1 });
  await assert.rejects(dying.run('html', { html: 'x' }), (e) => e.code === 'PAGE_TOO_COMPLEX');
  await until(() => dying.stats().running === 0);
  assert.deepStrictEqual(await Promise.all([1, 2, 3].map(() => dying.run('html', { html: 'x' }).catch((e) => e.code))), ['PAGE_TOO_COMPLEX', 'PAGE_TOO_COMPLEX', 'PAGE_TOO_COMPLEX']);
  assert.deepStrictEqual(dying.stats(), { running: 0, waiting: 0 });
});

// ── environment and limits ──────────────────────────────────────────────────────────────────────────────────────
test('the thread gets an empty environment, no execArgv and a heap limit that grows with the input', async () => {
  const { Spy, seen } = spyClass();
  const runner = createPageRunner({ WorkerClass: Spy });
  await runner.run('html', { html: '<p>x</p>' });
  const o = seen.made[0].opts;
  assert.deepStrictEqual(o.env, {});
  assert.deepStrictEqual(o.execArgv, []);
  assert.strictEqual(o.resourceLimits.maxOldGenerationSizeMb, 512, 'default');
  await runner.run('json', { text: ' '.repeat(16 * 1048576) });
  assert.strictEqual(seen.made[1].opts.resourceLimits.maxOldGenerationSizeMb, 512 + 16 * 8, 'raised with the input size');
  await runner.run('html', { html: '<p>x</p>' }, { memoryMb: 100 });
  assert.strictEqual(seen.made[2].opts.resourceLimits.maxOldGenerationSizeMb, 100, 'the option wins');
  assert.ok(fs.existsSync(seen.made[0].file));
  await until(() => seen.alive === 0);
});

test('the real thread sees none of the hub environment', async () => {
  process.env.HUB_PAGE_WORKER_TEST_SECRET = 'secret-value';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-worker-test-'));
  const file = path.join(dir, 'env.js');
  fs.writeFileSync(file, "const { parentPort } = require('worker_threads'); parentPort.postMessage({ ok: true, value: Object.keys(process.env) });");
  try { assert.deepStrictEqual(await createPageRunner({ file }).run('html', { html: 'x' }), []); }
  finally { delete process.env.HUB_PAGE_WORKER_TEST_SECRET; }
});

// ── fetchPage ───────────────────────────────────────────────────────────────────────────────────────────────────
function fetchRig(pages, o = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(String(url));
    const p = pages[String(url)];
    if (!p) return { ok: false, status: 404, url: String(url), headers: new Map(), arrayBuffer: async () => Buffer.alloc(0), text: async () => '' };
    const body = Buffer.from(typeof p.body === 'function' ? p.body() : p.body);
    return { ok: true, status: 200, url: String(url), headers: new Map([['content-type', p.type || 'text/html']]), arrayBuffer: async () => body, text: async () => body.toString() };
  };
  const lookup = async () => [{ address: '93.184.216.34' }];
  const logs = [];
  const wf = createWebFetch({ getSetting: (k) => (k === 'webFetch' ? (o.webFetch || {}) : undefined), fetchImpl, lookup, exec: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }, renderer: o.renderer === undefined ? null : o.renderer, blockedPorts: () => new Set(), log: (...a) => logs.push(a.join(' ')) });
  return { wf, calls, logs };
}

test('fetchPage: a hostile page gives the sentence, is not cached, never goes to Jina; a rendered one that is asked for says so; Stop ends it', async () => {
  const pages = { 'https://example.com/bad': { body: hostileDivs }, 'https://example.com/json': { body: hostileJson, type: 'application/json' }, 'https://example.com/shell': { body: '<html><body><p>tiny</p></body></html>' } };
  const { wf, calls, logs } = fetchRig(pages, { webFetch: { jina: true, render: 'always' }, renderer: async () => hostileDivs() });
  // the real 10 s limit, three hostile documents at once (three threads)
  const [plain, asJson, rendered] = await Promise.all([
    wf.fetchPage('https://example.com/bad', { render: false }).catch((e) => e),
    wf.fetchPage('https://example.com/json').catch((e) => e),
    wf.fetchPage('https://example.com/shell', { allowPrivate: true }).catch((e) => e),
  ]);
  assert.strictEqual(plain.code, 'PAGE_TOO_COMPLEX'); assert.strictEqual(plain.message, PAGE_SENTENCE);
  assert.strictEqual(asJson.code, 'PAGE_TOO_COMPLEX'); assert.strictEqual(asJson.message, FILE_SENTENCE);
  assert.ok(!calls.some(u => /jina/.test(u)), 'a page that is too complex is not sent to Jina Reader');
  // the render was asked for (always) and the rendered page is too complex: the sentence, not a quiet fall back to a near-empty plain page
  assert.strictEqual(rendered.code, 'PAGE_TOO_COMPLEX'); assert.strictEqual(rendered.message, PAGE_SENTENCE);
  assert.ok(!logs.some(l => /browser render failed/.test(l)), 'thrown on, not logged away');
  // not cached: the same address answered normally the next time is fetched again
  pages['https://example.com/bad'] = { body: '<html><body><article><p>fine now</p></article></body></html>' };
  const n = calls.length;
  const again = await wf.fetchPage('https://example.com/bad', { render: false });
  assert.ok(calls.length > n, 'downloaded again, nothing was cached');
  assert.match(again.markdown, /fine now/);
  assert.strictEqual(again.cached, false);
});

test('fetchPage: Stop ends the download and the conversion; a stopped page is not cached; the signal is not in the cache key', async () => {
  const pages = { 'https://example.com/slow': { body: hostileDivs }, 'https://example.com/ok': { body: '<html><body><article><p>fine</p></article></body></html>' } };
  const { wf, calls } = fetchRig(pages);
  const done = new AbortController(); done.abort();
  await assert.rejects(wf.fetchPage('https://example.com/ok', { signal: done.signal }), (e) => e.name === 'AbortError' && e.message === 'Stopped.');
  assert.strictEqual(calls.length, 0, 'an already stopped signal fetches nothing');
  const ctl = new AbortController();
  const running = wf.fetchPage('https://example.com/slow', { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 300);
  const t0 = Date.now();
  await assert.rejects(running, (e) => e.name === 'AbortError' && e.message === 'Stopped.');
  assert.ok(Date.now() - t0 < 1500, 'stopped at once, not after the 10 s limit');
  assert.strictEqual(getEventListeners(ctl.signal, 'abort').length, 0);
  const a = await wf.fetchPage('https://example.com/ok', { signal: new AbortController().signal });
  const b = await wf.fetchPage('https://example.com/ok');
  assert.strictEqual(a.cached, false); assert.strictEqual(b.cached, true, 'a different signal still hits the same cache entry');
  // toolText hands ctx.signal on
  await assert.rejects(wf.toolText({ url: 'https://example.com/ok' }, { signal: done.signal }), (e) => e.name === 'AbortError');
});

test('fetchPage: Stop during the browser render is thrown on, not logged away', async () => {
  const ctl = new AbortController();
  const { wf } = fetchRig({ 'https://example.com/shell': { body: '<html><body><p>tiny</p></body></html>' } }, { webFetch: { render: 'always' }, renderer: async () => { ctl.abort(); return '<p>late</p>'; } });
  await assert.rejects(wf.fetchPage('https://example.com/shell', { allowPrivate: true, signal: ctl.signal }), (e) => e.name === 'AbortError' && e.message === 'Stopped.');
});

test('PDF text: the trailing-space cleanup is linear on a long run of spaces and gives the old result', async () => {
  const old = /[ \t]+\n/g, now = /(?<![ \t])[ \t]+\n/g;
  const sample = 'a  \nb\t \n c \n\n  \nd   ';
  assert.strictEqual(sample.replace(now, '\n'), sample.replace(old, '\n'));
  const { wf } = (() => {
    const calls = [];
    const wf = createWebFetch({ fetchImpl: async () => ({ ok: true, status: 200, url: 'https://example.com/a.pdf', headers: new Map([['content-type', 'application/pdf']]), arrayBuffer: async () => Buffer.from('%PDF-1.4') }), lookup: async () => [{ address: '93.184.216.34' }], exec: async () => ({ stdout: 'start' + ' '.repeat(300000) + 'x\f page two  \nend' }), blockedPorts: () => new Set(), log: () => {} });
    return { wf, calls };
  })();
  const t0 = Date.now();
  const r = await wf.fetchPage('https://example.com/a.pdf', { maxLength: 200000 });   // this version has no full option: the tail is read with an offset
  const tail = await wf.fetchPage('https://example.com/a.pdf', { maxLength: 200000, offset: 300005 });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.match(r.markdown, /^start {199995}$/);
  assert.match(tail.markdown, /^x\n\n page two\nend$/);
});

test('callers hand the signal on: WebFetch and WebSearch of the hub tools', async () => {
  const { createHubTools } = require('../lib/hub-tools');
  let seenFetch, seenSearch;
  const tools = createHubTools({
    cwd: os.tmpdir(), allowPrivate: false,
    webFetch: { toolText: async (a, ctx) => { seenFetch = ctx; return 'page'; } },
    webSearch: { search: async (q, o) => { seenSearch = o; return { results: [], tried: [] }; }, render: () => 'none' },
  });
  const ctl = new AbortController();
  assert.deepStrictEqual(await tools.call('WebFetch', { url: 'https://example.com/' }, { signal: ctl.signal }), { text: 'page' });
  assert.strictEqual(seenFetch.signal, ctl.signal);
  await tools.call('WebSearch', { query: 'x' }, { signal: ctl.signal });
  assert.strictEqual(seenSearch.signal, ctl.signal);
});

test('ddg: rows whose texts multiply past the cap (nested result cells) are too complex, not sent back', async () => {
  const n = 300;   // each cell's text holds the text of every cell inside it
  const html = '<a class="result-link" href="https://example.com/">t</a>'.repeat(n) + '<table><tr><td class="result-snippet">'.repeat(n) + 'x'.repeat(100000);
  await assert.rejects(runPage('ddg', { html }), { code: 'PAGE_TOO_COMPLEX' });
});
