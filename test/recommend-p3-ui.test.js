'use strict';
// The recommendation on the three behaviour-change surfaces, through lib/ui-recommend.js (window.hubRecommend):
// the new-features card (lib/ui-feature-card.js, run in a sandbox with a small fake DOM), the Settings "For your review" rows
// (lib/ui-review.js data + app.js reviewPaintGroup source) and changes.html (its page script run against a tiny DOM).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const hubRecommend = require('../lib/ui-recommend.js');
const R = require('../lib/ui-review.js');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function node(tag) {
  const n = {
    tag, className: '', id: '', hidden: false, disabled: false, textContent: '', children: [], listeners: {}, attrs: {}, parentNode: null,
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
    replaceChildren(...c) { this.children.forEach((x) => { x.parentNode = null; }); this.children = []; c.forEach((x) => this.appendChild(x)); },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; }, removeAttribute(k) { delete this.attrs[k]; },
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
    get classList() { const self = this; return { add(c) { if (!self.className.split(' ').includes(c)) self.className = (self.className + ' ' + c).trim(); }, remove(c) { self.className = self.className.split(' ').filter((x) => x && x !== c).join(' '); } }; },
    focus() {},
    get lastChild() { return this.children[this.children.length - 1] || null; },
    get text() { return this.textContent + this.children.map((c) => c.text).join(''); },
    find(pred, out = []) { if (pred(this)) out.push(this); this.children.forEach((c) => c.find(pred, out)); return out; },
  };
  return n;
}
const has = (n, c) => n.className.split(' ').includes(c);

function cardPage(withHub, entries) {
  const d = { activeElement: null, readyState: 'complete', visibilityState: 'visible', listeners: {}, createElement: (t) => node(t),
    createTextNode: (t) => Object.assign(node('#text'), { textContent: String(t) }), getElementById: () => null, addEventListener() {} };
  d.body = node('body'); d.head = node('head'); d.documentElement = node('html');
  const fetch = (url) => Promise.resolve({ status: 200, json: async () => ({ ok: true, show: true, lead: 'harbor', leadDisplay: 'Harbor', entries, notices: [] }) });
  class MO { constructor() {} observe() {} disconnect() {} }
  const mod = { exports: {} };
  const ctx = { module: mod, document: d, fetch, location: { search: '' }, encodeURIComponent, JSON, Promise, console, MutationObserver: MO, Date: { now: () => 1000000 }, setTimeout, clearTimeout };
  if (withHub) ctx.hubRecommend = hubRecommend;
  vm.runInNewContext(read('lib/ui-feature-card.js'), ctx);
  const FC = mod.exports;
  const list = node('div'); list.id = 'messages'; list.appendChild(Object.assign(node('div'), { textContent: 'hello' }));
  FC.chatShown('harbor', list); FC.historyDrawn(list);
  const settle = async () => { for (let k = 0; k < 10; k++) await new Promise((r) => setImmediate(r)); };
  return { list, settle, rows: () => list.find((n) => has(n, 'fc-row')) };
}
const E = (id, rec) => ({ id, title: 'Title ' + id, summary: 'Does a thing.', cost: 'a little', leadMay: true, canSwitch: true, recommendation: rec });

test('new-features card: Recommended line through hubRecommend; on marks Turn on, off marks Leave off, none marks nothing', async () => {
  const p = cardPage(true, [E('e-on', { decision: 'on', why: 'It saves you a step.' }), E('e-off', { decision: 'off', why: 'It is rarely needed.' }), E('e-none', null)]);
  await p.settle();
  const [r1, r2, r3] = p.rows();
  assert.ok(r1.text.includes('Recommended: Turn on. It saves you a step.'));
  assert.ok(r2.text.includes('Recommended: Leave off. It is rarely needed.'));
  assert.ok(r3.text.includes('No recommendation given'));
  assert.ok(!/recommends:/.test(r1.text + r2.text), 'one recommendation line, not two');
  const marked = (r) => r.find((n) => n.tag === 'button' && has(n, 'mm-recommended')).map((b) => b.textContent);
  assert.deepStrictEqual(marked(r1), ['Turn on']);
  assert.deepStrictEqual(marked(r2), ['Leave off']);
  assert.deepStrictEqual(marked(r3), []);
  const btn = (r, t) => r.find((n) => n.tag === 'button' && n.textContent === t)[0];
  assert.strictEqual(btn(r2, 'Leave off').getAttribute('aria-description'), 'Recommended');
  assert.strictEqual(btn(r2, 'Turn on').getAttribute('aria-description'), undefined);
  assert.ok(!has(btn(r2, 'Leave off'), 'fc-go'), 'Leave off stays a plain button; the mark is the recommendation');
});

test('new-features card: without the shared renderer the old "<lead> recommends:" line still shows', async () => {
  const p = cardPage(false, [E('e-on', { decision: 'on', why: 'It saves you a step.' })]);
  await p.settle();
  assert.ok(p.rows()[0].text.includes('Harbor recommends: Turn on: It saves you a step.'));
});

test('Settings review rows: the feature rows carry the recommendation (review advice, else the default)', () => {
  const pend = (id, extra) => ({ id, state: 'pending', title: id, summary: 'S.', costs: 'C.', ...extra });
  const r = R.build({ changes: { changes: [pend('with-on', { recommend: 'on', recommendWhy: '  Good   idea. ' }), pend('with-off', { recommend: 'off', recommendWhy: 'Costs more.' }), pend('none')] }, now: 1 });
  const g = (id) => r.features.find((f) => f.id === id).recommendation;
  assert.deepStrictEqual(g('with-on'), { decision: 'on', why: 'Good idea.' });
  assert.deepStrictEqual(g('with-off'), { decision: 'off', why: 'Costs more.' });
  assert.strictEqual(g('none'), null);
});

test('Settings review rows: app.js hands the recommendation to hubRecommend and marks the matching button', () => {
  const src = read('app.js');
  const i = src.indexOf('function reviewPaintGroup()');
  const body = src.slice(i, src.indexOf('async function reviewDecide', i));
  assert.ok(body.includes('recommendation: f.recommendation'), 'the row data keeps the recommendation');
  assert.ok(body.includes('hubRecommend.el(rec, document)'), 'the line');
  assert.ok(body.includes("hubRecommend.mark([...row.querySelectorAll('button[data-decision]')], rec)"), 'the marked button');
  assert.ok(body.includes('data-choice="${k}" data-rv="decide"'), 'each decide button carries its choice value');
  assert.ok(/label: rd\.decision === 'on' \? 'Turn on' : 'Leave off'/.test(body));
  assert.match(read('index.html'), /<script src="\/ui-recommend\.js"><\/script>/);
});

test('changes.html: loads ui-recommend.js and shows the line and the marked button on pending rows only', async () => {
  const html = read('changes.html');
  assert.match(html, /<script src="\/ui-recommend\.js"><\/script>/);
  assert.ok(html.indexOf('/ui-recommend.js') < html.indexOf('<script>\n(function'), 'loaded before the page script');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const byId = { msg: node('div'), pending: node('div'), decided: node('div'), 'pending-sec': node('section'), 'decided-sec': node('section') };
  const doc = { getElementById: (id) => byId[id] || null, createElement: node, createTextNode: (t) => Object.assign(node('#text'), { textContent: String(t) }), head: node('head') };
  const base = { changes: 'c', benefits: 'b', costs: 'k', on: 'o', off: 'f', by: 'update', at: '2026-01-02T00:00:00.000Z' };
  const payload = { ok: true, changes: [
    { ...base, id: 'p-on', title: 'P on', state: 'pending', recommend: 'on', recommendWhy: 'Good for most.' },
    { ...base, id: 'p-off', title: 'P off', state: 'pending', recommend: 'off', recommendWhy: 'Costs more.' },
    { ...base, id: 'p-none', title: 'P none', state: 'pending' },
    { ...base, id: 'd-on', title: 'D on', state: 'on', recommend: 'on', recommendWhy: 'Already on.' }] };
  const ctx = { document: doc, location: { hash: '' }, setTimeout() {}, decodeURIComponent, encodeURIComponent, Date, isNaN, String, Array, Promise, hubRecommend,
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }) };
  vm.createContext(ctx); vm.runInContext(script, ctx);
  await new Promise((r) => setTimeout(r, 20));
  const [a, b, c] = byId.pending.children, [d] = byId.decided.children;
  const marked = (e) => e.find((n) => n.tag === 'button' && has(n, 'mm-recommended')).map((x) => x.textContent);
  assert.ok(a.text.includes('Recommended: Turn on. Good for most.'));
  assert.deepStrictEqual(marked(a), ['Turn on']);
  assert.ok(b.text.includes('Recommended: Leave off. Costs more.'));
  assert.deepStrictEqual(marked(b), ['Leave off']);
  assert.ok(c.text.includes('No recommendation given'));
  assert.deepStrictEqual(marked(c), []);
  assert.ok(!d.text.includes('Recommended') && !d.text.includes('No recommendation'), 'a decided row shows none');
  assert.deepStrictEqual(marked(d), []);
});

test('GET /api/behaviour-changes returns bc.list() whole, so the recommendation fields reach changes.html', () => {
  const src = read('server.js');
  const i = src.indexOf("pathname === '/api/behaviour-changes' && req.method === 'GET'");
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 700), /const changes = bc\.list\(\);[\s\S]*jsonResponse\(res, 200, \{ ok: true, changes,/);
});
