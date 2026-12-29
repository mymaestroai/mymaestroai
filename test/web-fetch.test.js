'use strict';
// Web fetch (lib/web-fetch): HTML to markdown with links, headings, lists, tables and code kept; main-content pick;
// private-address refusal (including a public name resolving to a private address, and a redirect there); PDF via
// pdftotext; text and JSON; browser rendering for script-only pages; Jina fallback only when enabled; the cache; the
// tool text with paging; and the private-address policy by agent kind. No network: fetch, DNS, exec are fakes.
const { test } = require('node:test');
const assert = require('node:assert');
const { createWebFetch, htmlToMarkdown, isPrivateIp } = require('../lib/web-fetch');

const ARTICLE = `<!doctype html><html><head><title>Hub &amp; Spokes</title><style>p{}</style><script>var x=1</script></head>
<body><nav><a href="/">Home</a> <a href="/docs">Docs</a></nav>
<header><h1>Site banner</h1></header>
<article>
<h1>Troubleshooting custom domains</h1>
<p>You can check for <strong>common errors</strong> and read the <a href="/pages/guide">guide</a> or <a href="https://example.com/x?y=1">another site</a>.</p>
<h2>Steps</h2>
<ol><li>Open settings</li><li>Press <em>Check again</em><ul><li>wait a minute</li></ul></li></ol>
<pre><code class="language-bash">dig +short example.com\nping x</code></pre>
<table><tr><th>Record</th><th>Value</th></tr><tr><td>A</td><td>185.199.108.153</td></tr><tr><td>CNAME</td><td>user.github.io | pipe</td></tr></table>
<blockquote>Quoted line</blockquote>
<p>Inline <code>code</code> and an image <img src="/img/a.png" alt="diagram"> and a <a href="#top">top</a> link and <a href="javascript:void(0)">js</a>.</p>
<p>${'filler text that makes the article the densest block on the page. '.repeat(8)}</p>
</article>
<footer>© footer</footer></body></html>`;

function rig(o = {}) {
  const calls = [];
  const pages = o.pages || {};
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const p = pages[String(url)];
    if (!p) return { ok: false, status: 404, url: String(url), headers: new Map(), arrayBuffer: async () => Buffer.alloc(0), text: async () => '' };
    if (p instanceof Error) throw p;
    const body = Buffer.isBuffer(p.body) ? p.body : Buffer.from(String(p.body || ''));
    const headers = new Map(Object.entries({ 'content-type': p.type || 'text/html; charset=utf-8', ...(p.headers || {}) }));
    return { ok: p.status ? p.status < 400 : true, status: p.status || 200, url: p.finalUrl || String(url), headers, arrayBuffer: async () => body, text: async () => body.toString() };
  };
  const dnsMap = { 'example.com': ['93.184.216.34'], 'docs.github.com': ['140.82.112.3'], 'evil.example': ['10.0.0.5'], 'tail.example': ['100.64.0.10'], ...(o.dns || {}) };
  const lookup = async (h) => { const a = dnsMap[h]; if (!a) { const e = new Error('ENOTFOUND'); e.code = 'ENOTFOUND'; throw e; } return a.map(address => ({ address })); };
  const execCalls = [];
  const exec = async (file, args, opts) => { execCalls.push([file, ...args]); if (opts) execCalls[execCalls.length - 1].opts = opts; if (o.exec) return o.exec(file, args, opts); if (file === 'pdftotext') return { stdout: 'PDF TEXT\fpage two' }; const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };
  const settings = { webFetch: o.webFetch || {} };
  let t = 1_000_000;
  const wf = createWebFetch({
    getSetting: (k) => settings[k], fetchImpl, lookup, exec,
    renderer: o.renderer === undefined ? null : o.renderer,
    isMemberOwned: (a) => !!(a && a.owner === 'member1'),
    blockedPorts: () => new Set(o.blockedPorts || [18080]),
    log: () => {}, now: () => t, allowUrl: o.allowUrl,
  });
  return { wf, calls, execCalls, settings, tick: (ms) => { t += ms; } };
}

test('isPrivateIp covers loopback, RFC1918, link-local, CGNAT/Tailscale, multicast, IPv6 local and mapped v4', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.77.1', '169.254.1.1', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '::1', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:192.168.0.1']) assert.strictEqual(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '93.184.216.34', '100.128.0.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.strictEqual(isPrivateIp(ip), false, ip);
});

test('HTML becomes markdown with structure and absolute links, chrome stripped, the densest block chosen', () => {
  const { title, markdown } = htmlToMarkdown(ARTICLE, 'https://docs.github.com/en/pages/x');
  assert.strictEqual(title, 'Hub & Spokes');
  assert.match(markdown, /^# Troubleshooting custom domains\n\n/);
  assert.ok(!markdown.includes('Site banner') && !markdown.includes('Home') && !markdown.includes('footer'), 'nav/header/footer removed');
  assert.match(markdown, /\*\*common errors\*\* and read the \[guide\]\(https:\/\/docs\.github\.com\/pages\/guide\) or \[another site\]\(https:\/\/example\.com\/x\?y=1\)\./);
  assert.match(markdown, /## Steps\n\n1\. Open settings\n2\. Press \*Check again\*\n {2}- wait a minute/);
  assert.match(markdown, /```bash\ndig \+short example\.com\nping x\n```/);
  assert.match(markdown, /\| Record \| Value \|\n\| --- \| --- \|\n\| A \| 185\.199\.108\.153 \|\n\| CNAME \| user\.github\.io \\\| pipe \|/);
  assert.match(markdown, /> Quoted line/);
  assert.match(markdown, /Inline `code` and an image !\[diagram\]\(https:\/\/docs\.github\.com\/img\/a\.png\) and a top link and js\./);
  assert.ok(!/var x=1/.test(markdown), 'scripts dropped');
});

test('a page is fetched, converted, titled, and served from the cache until it expires', async () => {
  const { wf, calls, tick } = rig({ pages: { 'https://docs.github.com/en/pages/x': { body: ARTICLE } } });
  const p = await wf.fetchPage('https://docs.github.com/en/pages/x');
  assert.strictEqual(p.title, 'Hub & Spokes');
  assert.strictEqual(p.via, 'fetch');
  assert.strictEqual(p.cached, false);
  assert.strictEqual(p.contentType, 'text/html');
  assert.match(p.markdown, /^# Troubleshooting/);
  const again = await wf.fetchPage('https://docs.github.com/en/pages/x');
  assert.strictEqual(again.cached, true);
  assert.strictEqual(calls.length, 1);
  tick(11 * 60000);
  await wf.fetchPage('https://docs.github.com/en/pages/x');
  assert.strictEqual(calls.length, 2, 'refetched after the cache expired');
  assert.match(calls[0].init.headers['User-Agent'], /Mozilla/);
});

test('private, local and resolved-private addresses are refused by default; allowed when the caller says so', async () => {
  const { wf, calls } = rig({ pages: { 'http://127.0.0.1:9999/api/x': { body: '{"a":1}', type: 'application/json' }, 'https://evil.example/': { body: '<p>x</p>' }, 'https://tail.example/': { body: '<p>x</p>' } } });
  for (const u of ['http://127.0.0.1:9999/api/x', 'http://localhost/', 'http://hub.local/', 'http://192.168.77.10/', 'http://[::1]/', 'https://evil.example/', 'https://tail.example/']) {
    await assert.rejects(wf.fetchPage(u), /refused/, u);
  }
  assert.strictEqual(calls.length, 0, 'nothing was requested');
  await assert.rejects(wf.fetchPage('ftp://example.com/x'), /only http and https/);
  await assert.rejects(wf.fetchPage('not a url'), /not a valid URL/);
  await assert.rejects(wf.fetchPage('https://nowhere.example/'), /cannot resolve/);
  const ok = await wf.fetchPage('http://127.0.0.1:9999/api/x', { allowPrivate: true });
  assert.strictEqual(ok.via, 'text');
  assert.strictEqual(ok.markdown, '{\n  "a": 1\n}', 'JSON is pretty-printed');
});

test('a redirect to a private address is refused even when the first host is public', async () => {
  const { wf } = rig({ pages: { 'https://example.com/go': { body: '<p>secret</p>', finalUrl: 'http://192.168.77.1/admin' } } });
  await assert.rejects(wf.fetchPage('https://example.com/go'), /redirected to a refused address/);
});

test('PDFs go through pdftotext; a missing pdftotext is explained; plain text and binary are handled', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(100)]);
  const { wf, execCalls } = rig({ pages: { 'https://example.com/doc.pdf': { body: pdf, type: 'application/pdf' }, 'https://example.com/readme.txt': { body: 'plain  text', type: 'text/plain' }, 'https://example.com/a.zip': { body: Buffer.alloc(10), type: 'application/zip' } } });
  const p = await wf.fetchPage('https://example.com/doc.pdf');
  assert.strictEqual(p.via, 'pdf');
  assert.strictEqual(p.title, 'doc.pdf');
  assert.strictEqual(p.markdown, 'PDF TEXT\n\npage two');
  assert.strictEqual(execCalls[0][0], 'pdftotext');
  assert.strictEqual(execCalls[0][1], '-layout');
  assert.strictEqual((await wf.fetchPage('https://example.com/readme.txt')).markdown, 'plain  text');
  const z = await wf.fetchPage('https://example.com/a.zip');
  assert.match(z.markdown, /binary content: application\/zip, 10 bytes/);
  const noPdf = rig({ pages: { 'https://example.com/doc.pdf': { body: pdf, type: 'application/pdf' } }, exec: async () => { const e = new Error('spawn pdftotext ENOENT'); e.code = 'ENOENT'; throw e; } });
  await assert.rejects(noPdf.wf.fetchPage('https://example.com/doc.pdf'), /needs pdftotext/);
});

test('a script-only page is rendered in the browser when rendering is auto and a renderer exists; never when off', async () => {
  const shell = `<html><head><title>App</title><script src="a.js"></script><script src="b.js"></script><script>boot()</script></head><body><div id="root"></div></body></html>`;
  const rendered = `<html><head><title>App (rendered)</title></head><body><main><h1>Dashboard</h1><p>${'Real content. '.repeat(40)}</p></main></body></html>`;
  let renders = 0;
  const r1 = rig({ pages: { 'https://example.com/app': { body: shell } }, renderer: async () => { renders++; return rendered; } });
  const p = await r1.wf.fetchPage('https://example.com/app', { allowPrivate: true });
  assert.strictEqual(renders, 1);
  assert.strictEqual(p.via, 'browser');
  assert.strictEqual(p.title, 'App (rendered)');
  assert.match(p.markdown, /^# Dashboard/);
  const r2 = rig({ pages: { 'https://example.com/app': { body: shell } }, renderer: async () => { throw new Error('must not render'); }, webFetch: { render: 'off' } });
  const q = await r2.wf.fetchPage('https://example.com/app');
  assert.strictEqual(q.via, 'fetch');
  assert.match(q.markdown, /no readable content extracted/);
  const r3 = rig({ pages: { 'https://example.com/app': { body: shell } }, renderer: null });
  assert.strictEqual((await r3.wf.fetchPage('https://example.com/app')).via, 'fetch', 'no renderer: plain result');
  // render: true forces the browser even for a page with content, and is cached separately
  const r4 = rig({ pages: { 'https://docs.github.com/en/pages/x': { body: ARTICLE } }, renderer: async () => rendered });
  const plain = await r4.wf.fetchPage('https://docs.github.com/en/pages/x', { allowPrivate: true });
  const forced = await r4.wf.fetchPage('https://docs.github.com/en/pages/x', { render: true, allowPrivate: true });
  assert.strictEqual(plain.via, 'fetch'); assert.strictEqual(forced.via, 'browser'); assert.strictEqual(forced.cached, false);
});

test('Jina Reader is used only when enabled, and never for refused addresses', async () => {
  const pages = { 'https://r.jina.ai/https://example.com/blocked': { body: 'Title: From Jina\n\nMarkdown body', type: 'text/markdown' } };
  const off = rig({ pages });
  await assert.rejects(off.wf.fetchPage('https://example.com/blocked'), /HTTP 404/);
  const on = rig({ pages, webFetch: { jina: true } });
  const p = await on.wf.fetchPage('https://example.com/blocked');
  assert.strictEqual(p.via, 'jina');
  assert.strictEqual(p.title, 'From Jina');
  await assert.rejects(on.wf.fetchPage('http://192.168.0.1/'), /refused/);
  assert.ok(!on.calls.some(c => c.url.includes('r.jina.ai/http://192.168')), 'the private URL never left the box');
});

test('the tool text pages long content with offset, names the source after a redirect, and reflects allowPrivate', async () => {
  const long = `<html><head><title>Long</title></head><body><main><p>${Array.from({ length: 2000 }, (_, i) => `w${i}`).join(' ')}</p></main></body></html>`;
  const { wf } = rig({ pages: { 'https://example.com/long': { body: long, finalUrl: 'https://example.com/long/' } } });
  const first = await wf.toolText({ url: 'https://example.com/long', max_length: 1000 });
  assert.match(first, /^# Long\n\nw0 w1 w2 /);
  assert.match(first, /\.\.\. \(\d+ more characters; call again with offset: 1000\)/);
  assert.match(first, /— fetched from https:\/\/example\.com\/long\//);
  const second = await wf.toolText({ url: 'https://example.com/long', max_length: 1000, offset: 1000 });
  assert.ok(!/w0 w1 /.test(second), 'continues from the offset');
  assert.match(second, /^# Long\n\n\S/);
  assert.match(second, /offset: 2000/);
  await assert.rejects(wf.toolText({ url: 'http://127.0.0.1:9999/' }, {}), /refused/);
});

test('allowPrivateFor follows settings.webFetch.allowPrivate and the agent\'s kind', () => {
  const admin = { name: 'maestro', owner: null }, member = { name: 'kid', owner: 'member1' };
  const d = rig();
  // Default since the 2026-10-16 review (F21): nobody reaches private addresses until the owner opts in.
  assert.strictEqual(d.wf.allowPrivateFor(admin), false);
  assert.strictEqual(d.wf.allowPrivateFor(member), false);
  d.settings.webFetch = { allowPrivate: 'admin' };
  assert.strictEqual(d.wf.allowPrivateFor(admin), true);
  assert.strictEqual(d.wf.allowPrivateFor(member), false);
  d.settings.webFetch = { allowPrivate: 'none' };
  assert.strictEqual(d.wf.allowPrivateFor(admin), false);
  d.settings.webFetch = { allowPrivate: 'all' };
  assert.strictEqual(d.wf.allowPrivateFor(member), true);
  assert.deepStrictEqual(d.wf.config(), { allowPrivate: 'all', render: 'auto', jina: false, cacheMinutes: 10, maxLength: 20000 });
});

test('oversized bodies and HTTP errors are reported as errors', async () => {
  const { wf } = rig({ pages: { 'https://example.com/big': { body: Buffer.alloc(5 * 1024 * 1024), headers: { 'content-length': String(5 * 1024 * 1024) } }, 'https://example.com/500': { body: 'boom', status: 500 } } });
  await assert.rejects(wf.fetchPage('https://example.com/big'), /too large/);
  await assert.rejects(wf.fetchPage('https://example.com/500'), /HTTP 500/);
});

test('opts.maxBytes raises the size limit for one call: 5 MB refused by default, accepted at 8 MB', async () => {
  const MB = 1024 * 1024;
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(5 * MB)]);
  const { wf, execCalls } = rig({ pages: { 'https://example.com/long.pdf': { body: pdf, type: 'application/pdf', headers: { 'content-length': String(pdf.length) } } } });
  await assert.rejects(wf.fetchPage('https://example.com/long.pdf'), /too large/);
  await assert.rejects(wf.fetchPage('https://example.com/long.pdf', { maxBytes: 4 * MB }), /too large/);
  const p = await wf.fetchPage('https://example.com/long.pdf', { maxBytes: 8 * MB });
  assert.strictEqual(p.via, 'pdf');
  assert.strictEqual(execCalls[0].opts.maxBuffer, 16 * MB, 'the PDF-to-text buffer follows the chosen limit');
});

test('opts.maxBytes is clamped: raised to 4 MB when lower, cut to 64 MB when higher', async () => {
  const MB = 1024 * 1024;
  const body = Buffer.alloc(3 * MB, 'a');
  const low = rig({ pages: { 'https://example.com/t.txt': { body, type: 'text/plain' } } });
  assert.strictEqual((await low.wf.fetchPage('https://example.com/t.txt', { maxBytes: 1024 })).via, 'text', 'a 3 MB body still passes with maxBytes 1 KB');
  const mid = rig({ pages: { 'https://example.com/m.txt': { body: Buffer.alloc(5 * MB, 'a'), type: 'text/plain' } } });
  await assert.rejects(mid.wf.fetchPage('https://example.com/m.txt', { maxBytes: 1024 }), /limit 4194304|too large/);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(10)]);
  const hi = rig({ pages: {
    'https://example.com/a.pdf': { body: pdf, type: 'application/pdf', headers: { 'content-length': String(65 * MB) } },
    'https://example.com/b.pdf': { body: pdf, type: 'application/pdf', headers: { 'content-length': String(63 * MB) } },
  } });
  await assert.rejects(hi.wf.fetchPage('https://example.com/a.pdf', { maxBytes: 500 * MB }), /limit 67108864/);
  assert.strictEqual((await hi.wf.fetchPage('https://example.com/b.pdf', { maxBytes: 500 * MB })).via, 'pdf');
  assert.strictEqual(hi.execCalls[0].opts.maxBuffer, 128 * MB, 'the buffer uses the clamped 64 MB limit');
  assert.strictEqual(require('../lib/web-fetch').HARD_MAX_BYTES, 64 * MB);
});

test('the gateway tool definitions use the new modules and expose the new parameters', () => {
  const { BUILTIN_TOOLS } = require('../lib/provider-tools');
  assert.deepStrictEqual(BUILTIN_TOOLS.WebSearch.parameters.properties.backend.enum, ['brave', 'perplexity', 'serper', 'tavily', 'searxng', 'duckduckgo']);
  assert.deepStrictEqual(BUILTIN_TOOLS.WebSearch.parameters.properties.freshness.enum, ['day', 'week', 'month', 'year']);
  assert.ok(BUILTIN_TOOLS.WebFetch.parameters.properties.offset && BUILTIN_TOOLS.WebFetch.parameters.properties.render);
  assert.strictEqual(BUILTIN_TOOLS.WebFetch.handler.length, 2, 'takes (args, ctx)');
  assert.match(BUILTIN_TOOLS.WebFetch.handler.toString(), /toolText\(\{ url, max_length, offset, render \}, ctx \|\| \{\}\)/);
  const fs = require('fs'); const path = require('path');
  const sdk = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(sdk, /try \{ allowPrivate = require\('\.\/web-fetch'\)\.getWebFetch\(\)\.allowPrivateFor\(agent\); \} catch \{\}\s*\n[\s\S]*?const tools = hubToolsLib\.createHubTools\(\{ cwd, sandbox: box, allowPrivate,/, 'the per-turn hands decide allowPrivate per agent');
  const settings = fs.readFileSync(path.join(__dirname, '..', 'lib', 'settings.js'), 'utf8');
  assert.match(settings, /s\.webSearch\.keys[\s\S]*maskKey\(String\(v\)\)/, 'search keys are masked for the UI');
});

test('never reachable, whatever the private-address setting: link-local/metadata addresses and the hub\'s own ports on private addresses (review F21)', async () => {
  const { wf } = rig({ blockedPorts: [9999, 18080], dns: { 'self.example': ['127.0.0.1'], 'meta.example': ['169.254.169.254'] }, pages: { 'http://127.0.0.1:8080/x': { body: '<p>engine page</p>' } } });
  for (const u of ['http://127.0.0.1:9999/api/health', 'http://localhost:9999/', 'http://self.example:9999/x', 'http://192.168.77.5:18080/v1/models', 'http://[::ffff:127.0.0.1]:9999/']) {
    await assert.rejects(wf.fetchPage(u, { allowPrivate: true }), /hub's own services/, u);
  }
  for (const u of ['http://169.254.169.254/latest/meta-data/', 'http://meta.example/', 'http://metadata.google.internal/computeMetadata/v1/', 'http://[fe80::1]/']) {
    await assert.rejects(wf.fetchPage(u, { allowPrivate: true }), /link-local/, u);
  }
  // a private address on another port is still the owner's call (allowPrivate true here)
  const r = await wf.fetchPage('http://127.0.0.1:8080/x', { allowPrivate: true });
  assert.match(r.markdown || r.text || JSON.stringify(r), /engine page/);
  // and a public site is unaffected
  await assert.rejects(wf.fetchPage('https://example.com/nothing', { allowPrivate: false }), /HTTP 404/);
});

test('pdftotext gets more time for a larger byte limit: 30 s by default, at most 120 s (32 MB)', async () => {
  const { pdfTimeoutMs, MAX_BYTES } = require('../lib/web-fetch');
  assert.strictEqual(pdfTimeoutMs(MAX_BYTES), 30000);
  assert.strictEqual(pdfTimeoutMs(8 * 1024 * 1024), 60000);
  assert.strictEqual(pdfTimeoutMs(32 * 1024 * 1024), 120000);
  assert.strictEqual(pdfTimeoutMs(64 * 1024 * 1024), 120000);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(100)]);
  const pages = { 'https://example.com/doc.pdf': { body: pdf, type: 'application/pdf' } };
  const a = rig({ pages });
  await a.wf.fetchPage('https://example.com/doc.pdf');
  assert.strictEqual(a.execCalls[0].opts.timeout, 30000);
  const b = rig({ pages });
  await b.wf.fetchPage('https://example.com/doc.pdf', { maxBytes: 32 * 1024 * 1024 });
  assert.strictEqual(b.execCalls[0].opts.timeout, 120000);
});

// Redirects are followed by hand: every hop is checked before it is requested.
const hop = (to, status = 302) => ({ status, body: '', headers: { location: to } });
const ok = { body: '<html><body><p>landed</p></body></html>' };

test('a public page redirecting to a private address is refused and the private URL is never requested', async () => {
  for (const target of ['http://192.168.77.1/admin', 'http://169.254.169.254/latest/meta-data/', 'http://evil.example/x']) {
    const { wf, calls } = rig({ pages: { 'https://example.com/go': hop(target), [target]: ok } });
    await assert.rejects(wf.fetchPage('https://example.com/go'), /redirected to a refused address/);
    assert.deepStrictEqual(calls.map(c => c.url), ['https://example.com/go']);
    assert.strictEqual(calls[0].init.redirect, 'manual');
  }
});

test('a redirect chain public -> public -> page works, and finalUrl is the last URL', async () => {
  const { wf, calls } = rig({ pages: {
    'https://example.com/a': hop('/b', 301),
    'https://example.com/b': hop('https://docs.github.com/c', 303),
    'https://docs.github.com/c': ok,
  } });
  const r = await wf.fetchPage('https://example.com/a');
  assert.strictEqual(r.finalUrl, 'https://docs.github.com/c');
  assert.match(r.markdown, /landed/);
  assert.strictEqual(calls.length, 3);
});

test('a redirect to file:// or ftp:// is refused', async () => {
  for (const target of ['file:///etc/passwd', 'ftp://example.com/x']) {
    const { wf, calls } = rig({ pages: { 'https://example.com/go': hop(target) } });
    await assert.rejects(wf.fetchPage('https://example.com/go'), /redirected to a refused address/);
    assert.strictEqual(calls.length, 1);
  }
});

test('more than 5 redirects are refused; exactly 5 work', async () => {
  const chain = (n) => { const p = {}; for (let i = 0; i < n; i++) p[`https://example.com/r${i}`] = hop(`/r${i + 1}`); p[`https://example.com/r${n}`] = ok; return p; };
  const a = rig({ pages: chain(6) });
  await assert.rejects(a.wf.fetchPage('https://example.com/r0'), /too many redirects/);
  const b = rig({ pages: chain(5) });
  assert.match((await b.wf.fetchPage('https://example.com/r0')).markdown, /landed/);
});

test('with allowPrivate (the owner\'s all mode) a redirect to a private address is followed', async () => {
  const { wf, calls } = rig({ pages: { 'https://example.com/go': hop('http://192.168.77.1/admin'), 'http://192.168.77.1/admin': ok } });
  const r = await wf.fetchPage('https://example.com/go', { allowPrivate: true });
  assert.strictEqual(r.finalUrl, 'http://192.168.77.1/admin');
  assert.strictEqual(calls.length, 2);
});

test('the cache key includes the access mode: a page fetched with private access is not served to a caller without it', async () => {
  const { wf, calls } = rig({ pages: { 'https://evil.example/internal': { body: '<html><body><p>internal page A</p></body></html>' } } });
  const a = await wf.fetchPage('https://evil.example/internal', { allowPrivate: true });
  assert.match(a.markdown, /internal page A/);
  await assert.rejects(wf.fetchPage('https://evil.example/internal', { allowPrivate: false }), /refused/);
  assert.strictEqual(calls.length, 1, 'the refused call never reached the cache or the network');
  // and the other way round: a public page cached for a member is not a hit for the private-access caller (separate entries)
  const b = await wf.fetchPage('https://evil.example/internal', { allowPrivate: true });
  assert.strictEqual(b.cached, true);
});

test('the browser-render fallback is used only when private addresses are allowed', async () => {
  const shell = `<html><head><title>App</title><script>boot()</script></head><body><div id="root"></div></body></html>`;
  const rendered = `<html><body><main><h1>Dashboard</h1><p>${'Real content. '.repeat(40)}</p></main></body></html>`;
  let renders = 0;
  const renderer = async () => { renders++; return rendered; };
  const pages = { 'https://example.com/app': { body: shell } };
  const denied = rig({ pages, renderer });
  const p = await denied.wf.fetchPage('https://example.com/app', { allowPrivate: false });
  assert.strictEqual(renders, 0); assert.strictEqual(p.via, 'fetch');
  const forced = await denied.wf.fetchPage('https://example.com/app', { allowPrivate: false, render: true });
  assert.strictEqual(renders, 0); assert.strictEqual(forced.via, 'fetch');
  const allowed = rig({ pages, renderer });
  assert.strictEqual((await allowed.wf.fetchPage('https://example.com/app', { allowPrivate: true })).via, 'browser');
  assert.strictEqual(renders, 1);
});

test('makeGuardedLookup refuses private and mixed answers at connect time and supports both callback shapes', async () => {
  const { makeGuardedLookup } = require('../lib/web-fetch');
  const fake = (list, err) => (host, opts, cb) => { fake.seen = opts; setImmediate(() => err ? cb(err) : cb(null, list)); };
  const run = (lk, host, opts) => new Promise((resolve) => lk(host, opts, (...a) => resolve(a)));
  const pub = [{ address: '93.184.216.34', family: 4 }];
  // public: all:false -> (null, address, family); all:true -> (null, array)
  const [e1, addr, fam] = await run(makeGuardedLookup(fake(pub)), 'example.com', {});
  assert.strictEqual(e1, null); assert.strictEqual(addr, '93.184.216.34'); assert.strictEqual(fam, 4);
  assert.strictEqual(fake.seen.all, true, 'the underlying lookup is always asked for all addresses');
  const [e2, arr] = await run(makeGuardedLookup(fake(pub)), 'example.com', { all: true });
  assert.strictEqual(e2, null); assert.deepStrictEqual(arr, pub);
  // the 2-argument form (no options)
  const [e3, a3] = await new Promise((resolve) => makeGuardedLookup(fake(pub))('example.com', (...a) => resolve(a)));
  assert.strictEqual(e3, null); assert.strictEqual(a3, '93.184.216.34');
  // private, mixed, and a lookup error
  for (const list of [[{ address: '10.0.0.5', family: 4 }], [{ address: '127.0.0.1', family: 4 }], [{ address: '93.184.216.34', family: 4 }, { address: '192.168.77.9', family: 4 }], [{ address: '::1', family: 6 }], [{ address: '169.254.169.254', family: 4 }]]) {
    for (const opts of [{}, { all: true }]) {
      const [err] = await run(makeGuardedLookup(fake(list)), 'rebind.example', opts);
      assert.ok(err instanceof Error); assert.match(err.message, /refused: rebind\.example resolves to a private address/);
    }
  }
  const [er] = await run(makeGuardedLookup(fake(null, new Error('ENOTFOUND'))), 'nx.example', {});
  assert.match(er.message, /ENOTFOUND/);
});

test('without an injected fetch, a guarded dispatcher is passed unless private addresses are allowed (global fetch is faked)', async () => {
  const seen = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return { ok: true, status: 200, url: String(url), headers: new Map([['content-type', 'text/plain']]), arrayBuffer: async () => Buffer.from('hi') }; };
  try {
    const wf = createWebFetch({ getSetting: () => ({}), lookup: async () => [{ address: '93.184.216.34' }], blockedPorts: () => new Set(), log: () => {} });
    await wf.fetchPage('https://example.com/a', { allowPrivate: false });
    await wf.fetchPage('https://example.com/b', { allowPrivate: true });
    assert.ok(seen[0].init.dispatcher, 'guarded dispatcher for a caller without private access');
    assert.strictEqual(seen[1].init.dispatcher, undefined, 'unchanged when private addresses are allowed');
  } finally { globalThis.fetch = orig; }
});

test('a refusal at connect time (fetch failed, reason in cause) never goes to Jina Reader', async () => {
  const refused = new TypeError('fetch failed'); refused.cause = new Error('refused: example.com resolves to a private address');
  const pages = { 'https://example.com/rebind': refused, 'https://r.jina.ai/https://example.com/rebind': { body: 'Title: From Jina\n\nleaked', type: 'text/markdown' } };
  const on = rig({ pages, webFetch: { jina: true } });
  await assert.rejects(() => on.wf.fetchPage('https://example.com/rebind'), /fetch failed|refused/);
  assert.ok(!on.calls.some(c => c.url.includes('r.jina.ai')), 'the URL never went to Jina');
});

// allowUrl: a per-instance veto asked for the first address and every redirect target, before DNS or the request.
test('allowUrl that throws for the first URL refuses it and nothing is requested', async () => {
  const { wf, calls } = rig({ pages: { 'https://example.com/ok': ok }, allowUrl: (u) => { if (u.hostname === 'example.com') throw new Error('blocked by policy'); } });
  await assert.rejects(wf.fetchPage('https://example.com/ok'), /blocked by policy/);
  assert.strictEqual(calls.length, 0, 'no request was made');
});

test('allowUrl refuses a redirect to a refused host, and the refused host is never requested', async () => {
  const { wf, calls } = rig({ pages: { 'https://example.com/go': hop('https://tail.example/x'), 'https://tail.example/x': ok }, allowUrl: (u) => { if (u.hostname === 'tail.example') throw new Error('tail.example is not on the list'); } });
  await assert.rejects(wf.fetchPage('https://example.com/go'), /redirected to a refused address/);
  assert.ok(!calls.some(c => c.url.includes('tail.example')), 'the refused host was never requested');
});

test('allowUrl that allows both hosts of a redirect: the page is returned', async () => {
  const { wf, calls } = rig({ pages: { 'https://example.com/go': hop('https://docs.github.com/x'), 'https://docs.github.com/x': ok }, allowUrl: () => {} });
  const r = await wf.fetchPage('https://example.com/go');
  assert.strictEqual(r.finalUrl, 'https://docs.github.com/x');
  assert.match(r.markdown, /landed/);
  assert.strictEqual(calls.length, 2);
});

test('with allowUrl set, Jina Reader is never used even when enabled', async () => {
  const pages = { 'https://r.jina.ai/https://example.com/blocked': { body: 'Title: From Jina\n\nMarkdown body', type: 'text/markdown' } };
  const r = rig({ pages, webFetch: { jina: true }, allowUrl: () => {} });
  await assert.rejects(r.wf.fetchPage('https://example.com/blocked'), /HTTP 404/);
  assert.ok(!r.calls.some(c => c.url.includes('r.jina.ai')), 'r.jina.ai is never requested');
});

test('full: true returns the whole page text; without it the page is truncated at the default maxLength', async () => {
  const words = Array.from({ length: 20000 }, (_, i) => `word${i}`).join(' ');   // more than the default 20000-character limit
  const page = `<html><head><title>Big</title></head><body><main><p>${words}</p></main></body></html>`;
  const { wf } = rig({ pages: { 'https://example.com/big': { body: page } } });
  const cut = await wf.fetchPage('https://example.com/big');
  assert.strictEqual(cut.markdown.length, 20000);
  assert.strictEqual(cut.truncated, true);
  assert.ok(cut.length > 20000);
  const whole = await wf.fetchPage('https://example.com/big', { full: true });
  assert.strictEqual(whole.markdown.length, cut.length);
  assert.strictEqual(whole.truncated, false);
  assert.strictEqual(whole.offset, 0);
  assert.strictEqual(whole.length, cut.length);
});

test('unreadable is true for an empty HTML page, a binary page and a PDF with no text, and absent for a normal page', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(100)]);
  const { wf } = rig({ pages: {
    'https://example.com/shell': { body: '<html><head><title>App</title><script>boot()</script></head><body><div id="root"></div></body></html>' },
    'https://example.com/a.zip': { body: Buffer.alloc(10), type: 'application/zip' },
    'https://example.com/scan.pdf': { body: pdf, type: 'application/pdf' },
    'https://example.com/good.txt': { body: 'plain text', type: 'text/plain' },
  }, exec: async (file) => file === 'pdftotext' ? { stdout: '   ' } : undefined });
  const shell = await wf.fetchPage('https://example.com/shell');
  assert.match(shell.markdown, /no readable content extracted/);
  assert.strictEqual(shell.unreadable, true);
  const z = await wf.fetchPage('https://example.com/a.zip');
  assert.match(z.markdown, /binary content/);
  assert.strictEqual(z.unreadable, true);
  const scanned = await wf.fetchPage('https://example.com/scan.pdf');
  assert.strictEqual(scanned.markdown, '(no text in this PDF; it may be scanned)');
  assert.strictEqual(scanned.unreadable, true);
  const plain = await wf.fetchPage('https://example.com/good.txt');
  assert.ok(!('unreadable' in plain), 'the property is absent for a normal page');
});

test('<sup> keeps its text behind a ^ (24,500<sup>1</sup> is not 24,5001), empty ones give nothing', () => {
  const page = `<html><head><title>S</title></head><body><main><p>The limit is $24,500<sup>1</sup> and 10<sup>3</sup> cells, H<sub>2</sub>O</p>
<p>${'filler text that makes the page long enough for the conversion. '.repeat(8)}</p></main></body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/s');
  assert.match(markdown, /\$24,500\^1 and 10\^3 cells/);
});

test('full: true reads the whole page, not only the densest block, and does not share a cache entry with a normal read', async () => {
  const page = `<html><head><title>Rules</title></head><body><div class="content">${'long navigation text. '.repeat(30)}</div>
<div><p>The elective deferral limit is $24,500.</p></div></body></html>`;
  const { wf, calls } = rig({ pages: { 'https://example.com/rule': { body: page } }, webFetch: { cacheMinutes: 10 } });
  const normal = await wf.fetchPage('https://example.com/rule');
  assert.ok(!normal.markdown.includes('deferral limit'));
  const whole = await wf.fetchPage('https://example.com/rule', { full: true });
  assert.strictEqual(whole.cached, false);
  assert.match(whole.markdown, /elective deferral limit is \$24,500/);
  assert.strictEqual(calls.length, 2);
  const again = await wf.fetchPage('https://example.com/rule');
  assert.strictEqual(again.cached, true);
  assert.ok(!again.markdown.includes('deferral limit'));
  assert.match(htmlToMarkdown(page, '', { whole: true }).markdown, /deferral limit/);
});

// Side texts (dialogs, small .content blocks) must not stand in for the real content: only blocks with a fair share
// of the page's running text (links not counted) are picked as main.
test('the saved eCFR page: the real text wins over the hidden dialog help text', () => {
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'web-fetch', 'ecfr-section.html'), 'utf8');
  const { markdown } = htmlToMarkdown(html, 'https://www.ecfr.gov/current/title-29/section-825.200');
  assert.ok(markdown.includes('limited to a total of 12 workweeks of leave during any 12-month period'), 'the real text is there');
  assert.ok(markdown.includes('825.200'), 'the section number is there');
  assert.ok(!markdown.includes('Navigate by entering citations'), 'the dialog help text is gone');
  // The markdown starts with 'Table of Contents' or the section text, not the site menu; the real text comes early
  // (after the page's own 'Table of Contents' utility bar); the site menu itself is gone.
  const head = markdown.slice(0, 600);
  assert.ok(head.includes('Table of Contents') || head.includes('825.200'), 'the page opens with the section text, not the menu');
  assert.ok(markdown.indexOf('limited to a total of 12 workweeks') < 4000, 'the real text comes early');
  assert.ok(!markdown.includes('Agency-prepared Indexes'), 'the site menu is gone');
});

// Without a main block, the whole body was used before, so a site menu came first; now the page is stepped into.
test('no main block: a menu of links is stepped past and the page text is kept', () => {
  const menu = Array.from({ length: 60 }, (_, i) => `<a href="/p${i}">Menu item number ${i} goes somewhere on the site</a>`).join(' ');
  const text = 'Word '.repeat(1000);   // 5000 characters of running text
  const page = `<!doctype html><html><body><div>${menu}</div><div>${text}</div></body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/x');
  assert.ok(!markdown.includes('Menu item'), 'the menu is gone');
  assert.ok(markdown.includes(text.trim()), 'the page text is there');
});

test('no main block: a short notice beside the text is kept, the whole body is used', () => {
  const text = 'Word '.repeat(1000);   // 5000 characters of running text
  const notice = 'Closed on Friday: the office does not answer that day.';
  const smallMenu = '<a href="/a">Alpha</a> <a href="/b">Beta</a>';
  const page = `<!doctype html><html><body><div>${smallMenu}</div><div>${text}</div><div>${notice}</div></body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/x');
  assert.ok(markdown.includes(text.trim()), 'the page text is there');
  assert.ok(markdown.includes(notice), 'the notice is kept (stepping into the text would have dropped it)');
});

test('whole: true keeps the menu of the no-main-block page', () => {
  const menu = Array.from({ length: 60 }, (_, i) => `<a href="/p${i}">Menu item number ${i} goes somewhere on the site</a>`).join(' ');
  const text = 'Word '.repeat(1000);
  const page = `<!doctype html><html><body><div>${menu}</div><div>${text}</div></body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/x', { whole: true });
  assert.ok(markdown.includes('Menu item number 0'), 'the menu stays in the whole text');
  assert.ok(markdown.includes(text.trim()), 'the page text is there');
});

test('a dialog is stripped: its text never stands in for the real content (role=dialog, <dialog>, aria-modal)', () => {
  const dialogText = 'Dialog side text that must never be mistaken for the page content, even when it is the only block matching the main selector. '.repeat(3).slice(0, 400);
  const realParagraph = 'The real text of the page is spread over ordinary divs and is the content the reader came for. ';
  const realDivs = Array.from({ length: 12 }, () => `<div><p>${realParagraph.repeat(5)}</p></div>`).join('\n');
  const variants = [
    `<div role="dialog" class="content">${dialogText}</div>`,
    `<dialog class="content">${dialogText}</dialog>`,
    `<div aria-modal="true"><div class="content">${dialogText}</div></div>`,
  ];
  for (const dialog of variants) {
    const page = `<!doctype html><html><head><title>D</title></head><body><main>${realDivs}</main>${dialog}</body></html>`;
    const { markdown } = htmlToMarkdown(page, 'https://example.com/d');
    assert.ok(!markdown.includes(dialogText.slice(0, 60)), `dialog text gone (${dialog.slice(0, 30)}...)`);
    assert.ok(markdown.includes(realParagraph.trim()), `real text there (${dialog.slice(0, 30)}...)`);
  }
});

test('a side text without any dialog: a small .content block is not picked when the real text is elsewhere', () => {
  const sideText = 'Choosing an item from citations and headings will bring you directly to the content of this page.'.repeat(3).slice(0, 300);
  assert.ok(sideText.length >= 250, 'the side text is about 300 characters');
  const realParagraph = 'The real text of the page is long and plain, spread over ordinary divs that hold what the reader came to read. ';
  const realDivs = Array.from({ length: 30 }, () => `<div><p>${realParagraph.repeat(2)}</p></div>`).join('\n');
  const page = `<!doctype html><html><head><title>S</title></head><body><div class="content">${sideText}</div>${realDivs}</body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/s');
  // The pick falls back to the whole body (the side text may remain in it), but the real text must be there.
  assert.ok(markdown.includes(realParagraph.trim()), 'the real text is there');
  assert.ok(markdown.includes(sideText.slice(0, 80)), 'the body fallback kept the page whole');
});

test('links do not count toward running text: a main block of plain text wins over a link wall', () => {
  const mainText = 'This is the main text of the page, written in ordinary words that a reader came here to read. ';
  const mainParagraphs = mainText.repeat(Math.ceil(2000 / mainText.length)).slice(0, 2000);
  const linkChunk = 'A link to another page somewhere on the site. ';
  const linkText = linkChunk.repeat(Math.ceil(20000 / linkChunk.length)).slice(0, 20000);
  const page = `<!doctype html><html><head><title>L</title></head><body><main><p>${mainParagraphs}</p></main>
<div>${Array.from({ length: 40 }, () => `<a href="https://example.com/x">${linkText.slice(0, 500)}</a>`).join(' ')}</div></body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/l');
  assert.ok(markdown.includes(mainParagraphs.trim().slice(0, 60)), 'the main text is there');
  assert.ok(!markdown.includes('A link to another page'), 'the link wall is not in the result');
});

test('a main block with 40% of the running text still wins alone', () => {
  const mainText = 'The main content of this page, which the reader came to read and which should be picked. ';
  const filler = 'Surrounding page text outside the main block that still counts toward the running total of the page. ';
  // main block ~2200 characters of running text; the body ~5500, so the block holds about 40%.
  const mainParagraphs = mainText.repeat(Math.ceil(2200 / mainText.length)).slice(0, 2200);
  const fillerParagraphs = filler.repeat(Math.ceil(3300 / filler.length)).slice(0, 3300);
  const page = `<!doctype html><html><head><title>M</title></head><body><div class="content"><p>${mainParagraphs}</p></div>
<p>${fillerParagraphs}</p></body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/m');
  assert.ok(markdown.includes(mainParagraphs.trim().slice(0, 60)), 'the main block is returned');
  assert.ok(!markdown.includes(fillerParagraphs.trim().slice(0, 60)), 'the rest is not in the result');
});

test('with whole: true the dialogs are gone too and everything else is there', () => {
  const realText = 'The full text of the page, kept whole even when a dialog sits beside it on the page. ';
  const dialogText = 'Text inside a dialog that is stripped even in whole mode, because dialogs are chrome. ';
  const page = `<!doctype html><html><head><title>W</title></head><body>
<main><p>${realText.repeat(6)}</p></main>
<div role="dialog" class="content"><p>${dialogText.repeat(6)}</p></div>
<p>Aside note kept in the whole text.</p>
</body></html>`;
  const { markdown } = htmlToMarkdown(page, 'https://example.com/w', { whole: true });
  assert.ok(markdown.includes(realText.trim()), 'the real text is there');
  assert.ok(!markdown.includes(dialogText.trim()), 'the dialog text is gone');
  assert.ok(markdown.includes('Aside note kept in the whole text.'), 'everything else is there');
});

// ── a body is read with a limit on the DECODED bytes; Stop reaches pdftotext; a too-complex render is not turned into "empty" ──
const http = require('http');
const zlib = require('zlib');
const MB = 1024 * 1024;

/** A gzip body of a few hundred KB that unpacks to `mb` MB of `fill`, built without ever holding the plain bytes. */
async function gzipOf(mb, fill) {
  const gz = zlib.createGzip(); const parts = [];
  gz.on('data', (c) => parts.push(c));
  const done = new Promise((res) => gz.on('end', res));
  const block = Buffer.alloc(MB, fill);
  for (let i = 0; i < mb; i++) if (!gz.write(block)) await new Promise((res) => gz.once('drain', res));
  gz.end(); await done;
  return Buffer.concat(parts);
}
const serve = (handler) => new Promise((resolve) => { const srv = http.createServer(handler); srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` })); });
const realFetch = () => createWebFetch({ getSetting: () => ({}), blockedPorts: () => new Set(), log: () => {} });

test('a small gzip body that unpacks to 300 MB is refused as too large, quickly, without the memory growing', async () => {
  for (const fill of [0, 0x20]) {   // zeros, then spaces
    const gz = await gzipOf(300, fill);
    assert.ok(gz.length < 1024 * 1024, `the compressed body is small (${gz.length})`);
    const { srv, base } = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); res.write(gz.subarray(0, 1000)); res.end(gz.subarray(1000)); });   // no content-length
    try {
      global.gc && global.gc();
      const before = process.memoryUsage().rss; const t0 = Date.now();
      await assert.rejects(realFetch().fetchPage(`${base}/x`, { allowPrivate: true }), /too large \(>4194304 bytes\)/);
      const grew = (process.memoryUsage().rss - before) / MB;
      console.log(`# gzip bomb (fill ${fill}): ${gz.length} bytes -> refused in ${Date.now() - t0} ms, rss grew ${grew.toFixed(1)} MB`);
      assert.ok(Date.now() - t0 < 5000, 'refused quickly');
      assert.ok(grew < 100, `rss grew by ${grew} MB`);
    } finally { srv.closeAllConnections(); srv.close(); }
  }
});

test('a chunked body over the limit is refused; one under it is read whole', async () => {
  const { srv, base } = await serve((req, res) => {
    const n = req.url === '/big' ? 6 : 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    let i = 0; const next = () => { if (i++ >= n) return res.end(); res.write(Buffer.alloc(MB, 0x61), next); }; next();
  });
  try {
    const wf = realFetch();
    await assert.rejects(wf.fetchPage(`${base}/big`, { allowPrivate: true }), /too large \(>4194304 bytes\)/);
    const p = await wf.fetchPage(`${base}/small`, { allowPrivate: true, maxLength: 200000 });
    assert.strictEqual(p.length, MB);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('readLimited: the stream is cancelled at the limit, and the bytes come back in an own ArrayBuffer', async () => {
  const { readLimited } = require('../lib/web-fetch');
  let pulls = 0, cancelled = false;
  const endless = new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(MB)); }, cancel() { cancelled = true; } }));
  await assert.rejects(readLimited(endless, 3 * MB), /too large \(>3145728 bytes\)/);
  assert.ok(cancelled && pulls <= 5, `cancelled after ${pulls} pulls`);
  const small = await readLimited(new Response('abc'), MB);
  assert.strictEqual(small.toString(), 'abc');
  assert.strictEqual(small.buffer.byteLength, 3, 'not a pooled buffer');
  assert.strictEqual((await readLimited({ arrayBuffer: async () => Buffer.alloc(5) }, 10)).length, 5);
  await assert.rejects(readLimited({ body: null, text: async () => 'x'.repeat(11) }, 10), /too large/);
});

test('Jina Reader\'s answer has the same byte limit', async () => {
  let pulls = 0;
  const wf = createWebFetch({
    getSetting: () => ({ jina: true }), blockedPorts: () => new Set(), lookup: async () => [{ address: '93.184.216.34' }], log: () => {},
    fetchImpl: async (url) => String(url).startsWith('https://r.jina.ai/')
      ? new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(MB)); } }), { status: 200 })
      : { ok: false, status: 404, url: String(url), headers: new Map(), arrayBuffer: async () => Buffer.alloc(0) },
  });
  await assert.rejects(wf.fetchPage('https://example.com/blocked'), /too large \(>4194304 bytes\)/);
  assert.ok(pulls <= 8, `read ${pulls} MB`);
});

const SHELL = '<html><head><title>App</title><script src="a.js"></script></head><body><div id="root"></div></body></html>';
const tooComplex = () => { const e = new Error('This page is too complex to read safely, so it was not read. Try another page on the same subject.'); e.code = 'PAGE_TOO_COMPLEX'; return e; };

test('a rendered page that is too complex, with an empty plain page: the sentence is thrown, Jina is not asked, nothing is cached', async () => {
  const r = rig({ pages: { 'https://example.com/app': { body: SHELL } }, webFetch: { jina: true }, renderer: async () => { throw tooComplex(); } });
  await assert.rejects(r.wf.fetchPage('https://example.com/app', { allowPrivate: true }), /too complex to read safely/);
  assert.ok(!r.calls.some(c => c.url.includes('r.jina.ai')), 'no Jina request');
  assert.strictEqual((await r.wf.status()).cacheEntries, 0, 'nothing cached');
  const forced = rig({ pages: { 'https://docs.github.com/a': { body: ARTICLE } }, renderer: async () => { throw tooComplex(); } });
  await assert.rejects(forced.wf.fetchPage('https://docs.github.com/a', { allowPrivate: true, render: true }), /too complex to read safely/);
});

test('a readable plain page is returned as it is when the browser is not needed (a too-complex render is never asked for)', async () => {
  let renders = 0;
  const r = rig({ pages: { 'https://docs.github.com/a': { body: ARTICLE } }, renderer: async () => { renders++; throw tooComplex(); } });
  const p = await r.wf.fetchPage('https://docs.github.com/a', { allowPrivate: true });
  assert.strictEqual(p.via, 'fetch'); assert.match(p.markdown, /filler text/); assert.strictEqual(renders, 0);
});

test('Stop during pdftotext: rejected with AbortError, the signal went to exec, nothing is cached', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(100)]);
  const ctl = new AbortController();
  let seen = null;
  const r = rig({ pages: { 'https://example.com/doc.pdf': { body: pdf, type: 'application/pdf' } },
    exec: (file, args, opts) => new Promise((_, reject) => { seen = opts.signal; opts.signal.addEventListener('abort', () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; e.code = 'ABORT_ERR'; reject(e); }); setTimeout(() => ctl.abort(), 10); }) });
  await assert.rejects(r.wf.fetchPage('https://example.com/doc.pdf', { signal: ctl.signal }), (e) => e.name === 'AbortError');
  assert.strictEqual(seen, ctl.signal, 'the signal was handed to exec');
  assert.strictEqual((await r.wf.status()).cacheEntries, 0);
});

test('a page whose signal fires after the work is done is neither cached nor returned', async () => {
  const ctl = new AbortController();
  const r = rig({ pages: { 'https://example.com/doc.pdf': { body: Buffer.from('%PDF-1.4 x'), type: 'application/pdf' } }, exec: async () => { ctl.abort(); return { stdout: 'text' }; } });
  await assert.rejects(r.wf.fetchPage('https://example.com/doc.pdf', { signal: ctl.signal }), (e) => e.name === 'AbortError');
  assert.strictEqual((await r.wf.status()).cacheEntries, 0);
});
