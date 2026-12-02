'use strict';
// Provider sign-up guides: the data file and its loader (lib/provider-guides), the shared renderer (lib/ui-provider-guide),
// the public route, and the screens that call the renderer. No server, no browser, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const guides = require(path.join(__dirname, '..', 'lib', 'provider-guides.js'));
const ui = require(path.join(__dirname, '..', 'lib', 'ui-provider-guide.js'));

const IDS = ['claude', 'chatgpt', 'anthropic', 'openai', 'google', 'openrouter', 'perplexity', 'elevenlabs', 'brave', 'serper', 'tavily'];
const FILE = path.join(__dirname, '..', 'templates', 'provider-guides.json');
const fileThere = fs.existsSync(FILE);

function tmpFile(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-test-'));
  const f = path.join(dir, 'g.json');
  fs.writeFileSync(f, text);
  return f;
}
const goodGuide = (over) => Object.assign({ id: 'anthropic', kind: 'key', name: 'Anthropic API key', oneLine: 'One line.', steps: ['Do one.', 'Do two.'], url: 'https://example.com/keys', urlLabel: 'Open the page', back: 'Paste it back.' }, over || {});

test('the real file has exactly the 11 ids in order (skipped while the file is missing)', (t) => {
  if (!fileThere) return t.skip('templates/provider-guides.json is not written yet');
  const all = guides.all();
  assert.deepStrictEqual(all.providers.map(g => g.id), IDS);
  assert.ok(all.checked);
});

test('every guide in the real file has an https url and short steps (skipped while the file is missing)', (t) => {
  if (!fileThere) return t.skip('templates/provider-guides.json is not written yet');
  for (const g of guides.all().providers) {
    assert.ok(g.url.startsWith('https://'), g.id + ' url');
    assert.ok(g.steps.length > 0, g.id + ' steps');
    for (const s of g.steps) assert.ok(s.length < 120, g.id + ' step too long: ' + s);
    assert.ok(['key', 'subscription'].includes(g.kind));
    assert.strictEqual(guides.get(g.id), g);
  }
});

test('a missing or malformed file gives an empty list and never throws', () => {
  const empty = { checked: null, providers: [] };
  assert.deepStrictEqual(guides.loadFile(path.join(os.tmpdir(), 'pg-no-such-file.json')), empty);
  assert.deepStrictEqual(guides.loadFile(tmpFile('{ not json')), empty);
  assert.deepStrictEqual(guides.loadFile(tmpFile('[]')), empty);
  assert.deepStrictEqual(guides.loadFile(tmpFile(JSON.stringify({ checked: '2026-12-02', providers: [goodGuide({ url: 'http://example.com' })] }))), empty);
  assert.deepStrictEqual(guides.loadFile(tmpFile(JSON.stringify({ checked: '2026-12-02', providers: [goodGuide({ steps: 'no' })] }))), empty);
  assert.deepStrictEqual(guides.loadFile(tmpFile(JSON.stringify({ checked: '2026-12-02', providers: [goodGuide({ kind: 'other' })] }))), empty);
  const ok = guides.loadFile(tmpFile(JSON.stringify({ checked: '2026-12-02', providers: [goodGuide()] })));
  assert.strictEqual(ok.providers.length, 1);
  assert.strictEqual(typeof guides.all().providers.length, 'number');
  assert.strictEqual(guides.get('nope'), null);
});

test('html() draws the guide and escapes every field', () => {
  const evil = '<script>alert(1)</script>';
  ui._set({ checked: 'x', providers: [goodGuide({ id: 'anthropic', oneLine: evil, steps: [evil, 'ok'], urlLabel: evil, back: evil, url: 'https://example.com/?a=1&b="2"' })] });
  const h = ui.html('anthropic');
  assert.ok(!h.includes('<script>'), 'no raw script tag');
  assert.ok(h.includes('&lt;script&gt;'));
  assert.ok(h.startsWith('<details class="pg-guide"'));
  assert.ok(h.includes('<summary>How do I get this?</summary>'));
  assert.ok(h.includes('<ol'));
  assert.ok(h.includes('target="_blank" rel="noopener noreferrer"'));
  assert.ok(h.includes('class="pg-copy" data-copy="https://example.com/?a=1&amp;b=&quot;2&quot;"'));
  assert.ok(h.includes('Copy link'));
});

test('html() ignores a non-https url and returns an empty string for an unknown id', () => {
  ui._set({ checked: 'x', providers: [goodGuide({ id: 'brave', url: 'javascript:alert(1)' }), goodGuide({ id: 'serper', url: 'http://example.com' })] });
  for (const id of ['brave', 'serper']) {
    const h = ui.html(id);
    assert.ok(h.includes('<details'), id);
    assert.ok(!h.includes('href='), id + ' no link');
    assert.ok(!h.includes('pg-copy'), id + ' no copy button');
    assert.ok(!h.includes('javascript:'), id);
  }
  assert.strictEqual(ui.html('nope'), '');
  assert.strictEqual(ui.html(undefined), '');
  assert.strictEqual(ui.slot('nope'), '<div class="pg-slot" data-pg-id="nope"></div>');
});

test('the route is public, GET only, and the script is served', () => {
  const access = require(path.join(__dirname, '..', 'lib', 'access.js'));
  assert.ok(access.PUBLIC_EXACT.has('/api/provider-guides'));
  assert.ok(access.PUBLIC_EXACT.has('/ui-provider-guide.js'));
  const server = read('server.js');
  assert.ok(server.includes("pathname === '/api/provider-guides' && req.method === 'GET'"));
  assert.ok(!/pathname === '\/api\/provider-guides' && req\.method === '(POST|PUT|PATCH|DELETE)'/.test(server));
  const files = require(path.join(__dirname, '..', 'lib', 'static-files.js'));
  assert.ok(read('lib', 'static-files.js').includes("['ui-provider-guide.js', 'lib/ui-provider-guide.js']"));
  assert.ok(files);
});

test('welcome.html, index.html and mobile.html load the script', () => {
  for (const f of ['welcome.html', 'index.html', 'mobile.html']) assert.ok(read(f).includes('<script src="/ui-provider-guide.js"></script>'), f);
});

test('the screens call hubProviderGuide.html for the providers', () => {
  const welcome = read('welcome.html');
  assert.ok(welcome.includes('hubProviderGuide.html('), 'welcome');
  for (const id of ['claude', 'chatgpt', 'perplexity', 'brave', 'serper', 'tavily']) assert.ok(welcome.includes('data-pg-id="' + id + '"'), 'welcome ' + id);
  assert.ok(welcome.includes('id="k-guide"'));
  assert.ok(welcome.includes("$('k-provider').addEventListener('change', showKeyGuide)"));

  const grepApp = (src) => src.split('\n').filter(l => l.includes('hubProviderGuide.html('));
  const app = read('app.js');
  const lines = grepApp(app).join('\n');
  assert.ok(lines.includes('hubProviderGuide.html(p.id)'), 'app key rows (anthropic, openai, google, perplexity, openrouter, elevenlabs)');
  for (const id of ['chatgpt', 'claude']) assert.ok(lines.includes("hubProviderGuide.html('" + id + "')"), 'app ' + id);
  assert.ok(lines.includes('hubProviderGuide.html(id)'), 'app keyRow (brave, serper, tavily)');
  assert.ok(app.includes('id="st-key-steps-anthropic"'));
  assert.ok(/keyRow\('brave'/.test(app) && /keyRow\('serper'/.test(app) && /keyRow\('tavily'/.test(app));
  for (const id of ['anthropic', 'openai', 'google', 'perplexity', 'openrouter', 'elevenlabs']) assert.ok(new RegExp("\\{ id: '" + id + "',[^}]*hasKey: true").test(app), id + ' is a key row');

  const mobile = read('mobile.js');
  const m = grepApp(mobile).join('\n');
  assert.ok(m.includes('hubProviderGuide.html(s.id)'), 'phone search services');
  for (const id of ['claude', 'chatgpt']) assert.ok(m.includes("hubProviderGuide.html('" + id + "')"), 'phone ' + id);
});

test('nothing in Simple mode hides the guide', () => {
  for (const f of ['index.html', 'mobile.html', 'welcome.html']) {
    for (const line of read(f).split('\n')) {
      if (/html\.mm-simple/.test(line) && /(pg-|\.st-pg|\bdetails\b|\.pg-slot)/.test(line) && /display:\s*none/.test(line)) assert.fail(f + ': ' + line.slice(0, 160));
    }
  }
});
