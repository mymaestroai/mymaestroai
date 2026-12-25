'use strict';
// The Local models page and the graphics card choice: the page's source (the drop-down after "GPU layers", its help words,
// the own-CUDA_VISIBLE_DEVICES words, the table and "Loaded now" lines) and its script run against a small fake DOM (no jsdom
// here): the drop-down shows only when status.cardChoice, lists the cards, keeps an unlisted card selected, is disabled by an
// own CUDA_VISIBLE_DEVICES line, and the save body carries gpu only when the drop-down is shown and usable. Offline; no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'local-models.html'), 'utf8');
const U1 = 'GPU-11111111-2222-3333-4444-555555555555', U2 = 'GPU-66666666-7777-8888-9999-aaaaaaaaaaaa', U3 = 'GPU-bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

test('source: the Graphics card drop-down sits after GPU layers, with the in-place help and the own-line words', () => {
  const iNgl = html.indexOf('id="f-ngl"'), iGpu = html.indexOf('id="f-gpu"'), iCmd = html.indexOf('id="f-cmd"');
  assert.ok(iNgl > 0 && iGpu > iNgl && iGpu < iCmd, 'after GPU layers, before the command');
  assert.match(html, /<label id="f-gpu-label"[^>]*>Graphics card<\/label>/);
  assert.ok(html.includes('Models on different cards stay loaded at the same time. Models on the same card take turns, and an automatic model takes turns with all of them. If the chosen card is missing, the model does not start anywhere else.'));
  assert.ok(html.includes('This model has its own CUDA_VISIBLE_DEVICES line under Environment, so that line decides the card and the model takes turns with all others.'));
  assert.ok(html.includes('Automatic (takes turns with every other model)'));
  assert.match(html, /\(not available\)/);
  assert.match(html, /card set by its own CUDA_VISIBLE_DEVICES line: /);
  assert.match(html, /models on different graphics cards stay loaded together/);
  // the field is not tied to one engine (no f-llama / f-cmd / f-file class on it)
  assert.doesNotMatch(html.slice(iGpu - 120, iGpu + 60), /f-llama|f-cmd|f-file/);
  // narrow screens: the card line breaks long names
  assert.match(html, /\.cardline\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

// ── a small fake DOM ─────────────────────────────────────────────────────────────────────────────────
function makeDom(status) {
  const els = {};
  const mk = (id) => {
    const cls = new Set();
    const el = {
      id, value: '', innerHTML: '', textContent: '', disabled: false, checked: false, placeholder: '', offsetTop: 0, scrollTop: 0, scrollHeight: 0, dataset: {}, handlers: {},
      get className() { return [...cls].join(' '); }, set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); },
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => { if (on === undefined ? !cls.has(c) : on) cls.add(c); else cls.delete(c); } },
      addEventListener(ev, fn) { (el.handlers[ev] = el.handlers[ev] || []).push(fn); },
      querySelector: () => ({ disabled: false }),
    };
    return el;
  };
  const document = { getElementById: (id) => els[id] || (els[id] = mk(id)), querySelectorAll: () => [] };
  const posts = [];
  const fetch = async (url, opts = {}) => {
    const u = String(url).split('?')[0];
    const j = (o) => ({ ok: true, status: 200, json: async () => o });
    if (u === '/api/local-models' && !opts.method) return j({ ok: true, ...status });
    if (u === '/api/local-models/models') { const body = JSON.parse(opts.body); posts.push(body); return j({ ok: true, model: { id: body.id }, running: false, problems: [] }); }
    if (u === '/api/auth/status') return j({ ok: true, user: { name: 'Owner', role: 'admin' } });
    return j({ ok: true, text: '', dirs: [] });
  };
  const sandbox = { document, fetch, window: { scrollTo() {}, prompt: () => null }, location: { href: '', pathname: '/local-models' }, hubConfirm: {}, hubRecommend: { DEFAULTS: {} }, setTimeout, clearTimeout, console, encodeURIComponent, Promise, JSON, Array, Set, Map, Number, String, RegExp };
  sandbox.globalThis = sandbox;
  const script = html.slice(html.indexOf('<script>\n(function') + 9, html.lastIndexOf('</script>'));
  vm.runInNewContext(script, sandbox);
  return { els, el: (id) => document.getElementById(id), posts };
}
const tick = () => new Promise((r) => setTimeout(r, 15));
const base = { enabled: true, running: false, port: 8080, startPort: 5800, globalTTL: 900, healthCheckTimeout: 120, modelsDirs: [], detect: {}, loaded: [] };
const LABELS = [{ uuid: U1, index: 0, name: 'NVIDIA GeForce RTX 5090', label: 'GeForce RTX 5090, 32 GB' }, { uuid: U2, index: 1, name: 'NVIDIA GeForce RTX 4090', label: 'GeForce RTX 4090, 24 GB' }];
const llama = (id, over = {}) => ({ id, engine: 'llama.cpp', path: `/m/${id}.gguf`, ngl: 99, ...over });
const editRow = (dom, id) => dom.el('model-rows').handlers.click[0]({ target: { closest: (sel) => (sel === 'button[data-act]' ? { dataset: { act: 'edit' }, closest: () => ({ dataset: { id } }) } : null) } });
const submit = (dom) => dom.el('model-form').handlers.submit[0]({ preventDefault() {}, target: { querySelector: () => ({ disabled: false }) } });
const optionsOf = (dom) => [...dom.el('f-gpu').innerHTML.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);

test('page: one card and no card chosen anywhere: the drop-down stays hidden and the save body has no gpu', async () => {
  const dom = makeDom({ ...base, cardChoice: false, cards: { ok: true, cards: [LABELS[0]] }, cardNotes: {}, ownCard: {}, models: [llama('plain')] });
  await tick();
  assert.ok(dom.el('f-gpu-wrap').classList.contains('hidden') && dom.el('f-gpu-label').classList.contains('hidden'));
  assert.doesNotMatch(dom.el('model-rows').innerHTML, /cardline|cardwarn/);
  dom.el('f-id').value = 'plain'; dom.el('f-engine').value = 'llama.cpp';
  await submit(dom); await tick();
  assert.equal(dom.posts.length, 1);
  assert.ok(!('gpu' in dom.posts[0]), 'a body without gpu keeps the stored card');
});

test('page: with cards the drop-down lists Automatic and every card; an unlisted card stays selected as "(not available)"; the table, notes and Loaded now name the card', async () => {
  const dom = makeDom({
    ...base, cardChoice: true, cards: { ok: true, cards: LABELS },
    loaded: [{ model: 'on1', state: 'ready' }, { model: 'auto1', state: 'ready' }],
    cardNotes: { on3: "on3 can't start because its graphics card, Old card, 8 GB, isn't available." }, ownCard: { own1: '1' },
    models: [llama('on1', { gpu: U1, gpuName: 'GeForce RTX 5090, 32 GB' }), llama('auto1'), llama('own1', { env: ['CUDA_VISIBLE_DEVICES=1'] }), llama('on3', { gpu: U3, gpuName: 'Old card, 8 GB' })],
  });
  await tick();
  assert.ok(!dom.el('f-gpu-wrap').classList.contains('hidden'));
  assert.deepEqual(optionsOf(dom), [['', 'Automatic (takes turns with every other model)'], [U1, 'GeForce RTX 5090, 32 GB'], [U2, 'GeForce RTX 4090, 24 GB']]);
  const rows = dom.el('model-rows').innerHTML;
  assert.match(rows, /<div class="cardline">GeForce RTX 5090, 32 GB<\/div>/);
  assert.match(rows, /card set by its own CUDA_VISIBLE_DEVICES line: 1/);
  assert.match(rows, /<div class="cardwarn">on3 can't start because its graphics card, Old card, 8 GB, isn&#39;t available\.|<div class="cardwarn">on3 can't start because its graphics card, Old card, 8 GB, isn't available\.<\/div>/);
  assert.match(dom.el('engine-kv').innerHTML, /on1 \(ready, GeForce RTX 5090, 32 GB\)/);
  assert.match(dom.el('engine-kv').innerHTML, /auto1 \(ready\)/, 'a model with no card is named as before');
  // edit the one with a listed card
  editRow(dom, 'on1');
  assert.equal(dom.el('f-gpu').value, U1); assert.equal(dom.el('f-gpu').disabled, false);
  // edit the one whose card is not there: one more option keeps it selected
  editRow(dom, 'on3');
  assert.deepEqual(optionsOf(dom).slice(-1), [[U3, 'Old card, 8 GB (not available)']]);
  assert.equal(dom.el('f-gpu').value, U3);
  dom.el('f-id').value = 'on3'; await submit(dom); await tick();
  assert.equal(dom.posts[0].gpu, U3, 'saved as it was: the missing card stays');
  // Add a model (no entry): Automatic
  dom.el('btn-cancel-edit').handlers.click[0]();
  assert.equal(dom.el('f-gpu').value, '');
});

test('page: an own CUDA_VISIBLE_DEVICES line disables the drop-down and says why; taking the line out enables it again; the body then has no gpu', async () => {
  const dom = makeDom({ ...base, cardChoice: true, cards: { ok: true, cards: LABELS }, cardNotes: {}, ownCard: { own1: '1' }, models: [llama('own1', { env: ['CUDA_VISIBLE_DEVICES=1'] })] });
  await tick();
  editRow(dom, 'own1');
  assert.equal(dom.el('f-gpu').disabled, true);
  assert.ok(!dom.el('f-gpu-own').classList.contains('hidden')); assert.ok(dom.el('f-gpu-hint').classList.contains('hidden'));
  await submit(dom); await tick();
  assert.ok(!('gpu' in dom.posts[0]));
  dom.el('f-env').value = 'FOO=1';
  dom.el('f-env').handlers.input[0]();
  assert.equal(dom.el('f-gpu').disabled, false);
  assert.ok(dom.el('f-gpu-own').classList.contains('hidden')); assert.ok(!dom.el('f-gpu-hint').classList.contains('hidden'));
  dom.el('f-env').value = 'A=1\nCUDA_VISIBLE_DEVICES=0,1';
  dom.el('f-env').handlers.input[0]();
  assert.equal(dom.el('f-gpu').disabled, true);
  // the choice itself goes in the body
  dom.el('f-env').value = ''; dom.el('f-env').handlers.input[0]();
  dom.el('f-gpu').value = U2; dom.el('f-id').value = 'own1';
  await submit(dom); await tick();
  assert.equal(dom.posts[dom.posts.length - 1].gpu, U2);
  dom.el('f-gpu').value = '';
  await submit(dom); await tick();
  assert.equal(dom.posts[dom.posts.length - 1].gpu, '', 'Automatic is sent as an empty choice: the card is cleared');
});

test('server routes: save resolves the card first and keeps the stored one without gpu; Load and Test ask for the card; only Apply config forces', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const line = (needle) => server.split('\n').find((l) => l.includes(needle)) || '';
  const save = line("pathname === '/api/local-models/models' && req.method === 'POST'");
  assert.ok(save.indexOf('lm.resolveGpu(b.gpu, lm.models.get(b.id))') > 0 && save.indexOf('lm.resolveGpu') < save.indexOf('lm.models.upsert({ ...b, gpu: kept.gpu, gpuName: kept.gpuName })'), 'resolved before the save');
  const apply = line("pathname === '/api/local-models/apply'");
  assert.match(apply, /lm\.apply\(\{ force: true \}\)/);
  assert.equal((server.match(/lm\.apply\(\{ force: true \}\)/g) || []).length, 1, 'only the button forces');
  const i = server.indexOf("(pathname === '/api/local-models/load' || pathname === '/api/local-models/test')");
  const block = server.slice(i, i + 3500);
  assert.ok(block.indexOf('lm.cardProblem(id)') > 0 && block.indexOf('lm.cardProblem(id)') < block.indexOf('await fetch('), 'asked before the request goes out');
  assert.match(block, /jsonResponse\(res, 409, \{ error: why \}\)/);
  assert.match(block, /lm\.cardProblem\(id, \{ fresh: true \}\)/);
});

test('server: a load refused for a missing card is answered before the request is counted as in flight', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const route = src.slice(src.indexOf("pathname === '/api/local-models/load'"));
  const check = route.indexOf('await lm.cardProblem(id)'), count = route.indexOf("require('./lib/local-inflight').begin('local', undefined, id)");
  assert.ok(check > 0 && count > 0 && check < count, 'counted first, a refused load would stay "in flight" and hold back an engine update for hours');
});

test('source: the saving sentence is on the page once, by the Save model button; the build button says it builds for every graphics card', () => {
  const words = 'Saving this stops the local models that are loaded now, also in the middle of an answer; they load again when next asked.';
  assert.equal(html.split(words).length - 1, 1, 'once');
  const iSave = html.indexOf('>Save model</button>'), iHint = html.indexOf(words);
  assert.ok(iSave > 0 && iHint > iSave && iHint - iSave < 400, 'right after the button\'s row');
  assert.match(html.slice(iHint - 80, iHint), /<div class="hint" id="save-hint">$/);
  assert.match(html, /Build llama\.cpp compiles llama-server for this machine[^<]*built for every graphics card in this computer/);
  assert.match(html, /Build llama\.cpp from source in the background[^']*for every graphics card in this computer\?/);
  assert.match(html, /status\.cardNotes && status\.cardNotes\[m\.id\]/, 'the rows still show the card notes');
});

test('source: at 720 px and below each model is a block; the ids, data-act buttons and the warning row stay', () => {
  const m = html.match(/@media \(max-width: 720px\) \{([\s\S]*?)\n  \}\n<\/style>/);
  assert.ok(m, 'one media block for phones');
  assert.match(m[1], /\.mtable tr\[data-id\]\s*\{[^}]*display:\s*grid/);
  assert.match(m[1], /grid-template-areas:\s*"id state" "engine engine" "ctx ttl" "btns btns"/);
  assert.match(m[1], /td\[data-label\]::before\s*\{[^}]*attr\(data-label\)/);
  assert.match(m[1], /td\.opt\s*\{\s*display:\s*none/);
  assert.match(html, /<table class="mtable">/);
  assert.match(html, /data-label="Context"/); assert.match(html, /data-label="Idle unload"/);
  for (const a of ['load', 'test', 'unload', 'edit', 'remove']) assert.ok(html.includes(`data-act="${a}"`), a);
  assert.ok(html.includes('class="noterow"') && html.includes('id="model-rows"'));
});
