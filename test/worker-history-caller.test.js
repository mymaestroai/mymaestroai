'use strict';
// "Whose workers" in the worker history panel: the choice is re-made at every open (admin -> all agents,
// otherwise the agent in front) and a choice made inside the open panel holds until it closes. On the phone,
// a Back from an old run (keep) keeps the earlier choice and issues no new request. The page code runs here
// against stand-ins.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const mobile = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');

function extract(src, name) {
  let at = src.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} present`);
  if (src.slice(at - 6, at) === 'async ') at -= 6;
  let p = src.indexOf('(', at); let pd = 0;
  for (; p < src.length; p++) { if (src[p] === '(') pd++; else if (src[p] === ')' && --pd === 0) break; }
  let i = src.indexOf('{', p); let depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(at, i + 1);
}
const decl = app.slice(app.indexOf('    const workerHistory = {'), app.indexOf('\n', app.indexOf('    const workerHistory = {')));
const wkHistDecl = mobile.slice(mobile.indexOf('const wkHist = {'), mobile.indexOf('\n', mobile.indexOf('const wkHist = {')));
const tick = () => new Promise(r => setImmediate(r));

// A minimal fake element: append/appendChild collect children (strings or nodes), textContent is the own
// text plus the text of the children, listeners are kept per type and fired by dispatch.
function fakeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), className: '', value: '', hidden: false, type: '',
    children: [], handlers: {}, dataset: {}, _text: '',
    appendChild(c) { el.children.push(c); return c; },
    append(...cs) { el.children.push(...cs); },
    addEventListener(t, fn) { (el.handlers[t] = el.handlers[t] || []).push(fn); },
    dispatch(t) { (el.handlers[t] || []).forEach(fn => fn({ preventDefault() {} })); },
    setAttribute() {}, focus() {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
  };
  Object.defineProperty(el, 'textContent', {
    get() {
      return el._text + el.children.map(c => (typeof c === 'string' ? c : (c && (c.text != null ? c.text : c.textContent)) || '')).join('');
    },
    set(v) { el._text = String(v); el.children = []; },
  });
  el.querySelectorAll = (sel) => { const cls = sel.replace(/^\./, ''); return el.children.filter(c => typeof c === 'object' && c.className && c.className.includes(cls)); };
  el.querySelector = (sel) => {
    const tok = sel.split(' ')[0];
    return el.children.find(c => typeof c === 'object' && (tok.startsWith('#') ? c.id === tok.slice(1) : tok.startsWith('.') ? c.className && c.className.includes(tok.slice(1)) : c.tagName === tok.toUpperCase())) || null;
  };
  return el;
}

// ---------------- desktop (app.js) ----------------
function desk(opts = {}) {
  const pending = []; const reqs = [];
  const env = {
    filesApi: (url) => { reqs.push(url); return new Promise((resolve, reject) => pending.push({ url, resolve, reject })); },
    whRender: () => {},
    chats: opts.chats || {},
    AGENTS: opts.agents || [],
    window: { hubMe: opts.hubMe !== undefined ? opts.hubMe : { isAdmin: true } },
    workerKindLabel: (x) => x,
    fmtWorkerClock: () => '0:01',
    activeChat: 'c1',
    gsModal: (html) => { env.modalHtml = html; for (const id of ['wh-filters', 'wh-scope', 'wh-q', 'wh-list', 'wh-status']) ids[id] = fakeEl('div'); },
  };
  const ids = {}; const created = [];
  env.document = {
    createElement: (tag) => { const e = fakeEl(tag); created.push(e); return e; },
    createTextNode: (t) => ({ text: String(t) }),
    getElementById: (id) => ids[id] || null,
    querySelector: (sel) => sel.includes('SELECT') || sel.toLowerCase() === 'select' ? created.find(e => e.tagName === 'SELECT') || null : null,
  };
  const body = `
    const { filesApi, whRender, document, chats, AGENTS, window, workerKindLabel, fmtWorkerClock, gsModal } = env;
    let activeChat = env.activeChat;
    ${decl}
    ${['openWorkerHistory', 'whScope', 'whLoad'].map(n => extract(app, n)).join('\n')}
    return { workerHistory, openWorkerHistory, whScope, whLoad };`;
  const api = new Function('env', body)(env);
  const answer = (match, data) => { const i = pending.findIndex(p => p.url.includes(match)); assert.ok(i >= 0, `a request for ${match}`); const [p] = pending.splice(i, 1); p.resolve(data); };
  const pick = () => created.find(e => e.tagName === 'SELECT');
  const chips = () => created.filter(e => e.tagName === 'BUTTON' && e.className.includes('wh-chip'));
  return { env, api, ids, created, pending, reqs, answer, pick, chips };
}

test('desktop: the caller is chosen again at every open (admin: all agents; else the agent in front)', async () => {
  // admin: an earlier choice is reset to '*' at the open, and the list is every agent's workers
  let d = desk({ agents: [{ name: 'magellan' }, { name: 'kiln' }] });
  d.api.workerHistory.caller = 'magellan';
  d.api.openWorkerHistory();
  assert.strictEqual(d.api.workerHistory.caller, '*');
  assert.strictEqual(d.pending.length, 1);
  assert.ok(d.pending[0].url.startsWith('/api/workers?'), d.pending[0].url);
  d.answer('/api/workers', { ok: true, workers: [] }); await tick();
  // non-admin: the caller is the agent of the chat in front, not an earlier choice
  d = desk({ hubMe: { isAdmin: false }, agents: [{ name: 'magellan' }, { name: 'kiln' }], chats: { c1: { agent: 'kiln' } } });
  d.api.workerHistory.caller = 'magellan';
  d.api.openWorkerHistory();
  assert.strictEqual(d.api.workerHistory.caller, 'kiln');
  assert.strictEqual(d.pending.length, 1);
  assert.ok(d.pending[0].url.startsWith('/api/agents/kiln/workers?'), d.pending[0].url);
  d.answer('/api/agents/kiln/workers', { ok: true, workers: [] }); await tick();
});

test('desktop: a choice inside the open panel holds, with a scope line and "Show all" for an admin', async () => {
  const d = desk({ agents: [{ name: 'magellan' }, { name: 'kiln' }] });
  d.api.openWorkerHistory();
  const p0 = d.pending.length;   // the open's own request
  assert.strictEqual(p0, 1);
  const pick = d.pick();
  assert.ok(pick, 'the caller select is in the panel');
  pick.value = 'magellan';
  pick.dispatch('change');
  assert.strictEqual(d.api.workerHistory.caller, 'magellan', 'the in-panel choice holds');
  assert.strictEqual(d.pending.length, p0 + 1, 'the change issued a new request');
  assert.ok(d.pending[d.pending.length - 1].url.startsWith('/api/agents/magellan/workers?'), d.pending.at(-1).url);
  const line = d.ids['wh-scope'];
  assert.strictEqual(line.hidden, false, 'the scope line is shown');
  assert.ok(line.textContent.includes('Showing workers called by magellan.'), line.textContent);
  const all = line.children.find(c => typeof c === 'object' && c.className && c.className.includes('wh-scope-all'));
  assert.ok(all, 'an admin has a "Show all" button');
  assert.strictEqual(all.textContent, 'Show all');
  const p1 = d.pending.length;
  all.dispatch('click');
  assert.strictEqual(d.api.workerHistory.caller, '*');
  assert.strictEqual(line.hidden, true, 'the scope line hides again');
  assert.strictEqual(d.pending.length, p1 + 1);
  assert.ok(d.pending[d.pending.length - 1].url.startsWith('/api/workers?'), 'back to every agent\'s workers');
  for (const match of ['/api/workers?', '/api/agents/magellan/workers']) d.answer(match, { ok: true, workers: [] });
  await tick(); await tick();
});

test('desktop: every open issues a NEW list request; the second is not served from the first open\'s items', async () => {
  const d = desk({ agents: [{ name: 'magellan' }] });
  d.api.openWorkerHistory();
  assert.strictEqual(d.pending.length, 1, 'the first open requested');
  d.api.openWorkerHistory();
  assert.strictEqual(d.pending.length, 2, 'the second open requested again, not served from the first');
  assert.strictEqual(d.api.workerHistory.items.length, 0, 'no items from the earlier (unanswered) open');
  d.answer('/api/workers', { ok: true, workers: [{ workerId: 'old', caller: 'x' }] });   // the first answer is superseded
  assert.strictEqual(d.api.workerHistory.items.length, 0, 'the superseded answer is not shown');
  d.answer('/api/workers', { ok: true, workers: [] });
  await tick(); await tick();
  assert.strictEqual(d.api.workerHistory.items.length, 0);
  assert.strictEqual(d.pending.length, 0);
});

test('desktop: the first chip reads "All kinds"', () => {
  const d = desk({ agents: [{ name: 'magellan' }] });
  d.api.openWorkerHistory();
  assert.strictEqual(d.chips().length, 4);
  assert.strictEqual(d.chips()[0].textContent, 'All kinds');
});

// ---------------- phone (mobile.js) ----------------
function phone(opts = {}) {
  const pending = []; const reqs = []; const created = [];
  const sheetBody = fakeEl('div');
  const sheet = fakeEl('div');
  sheet.querySelector = (sel) => sel === '.wk-body' ? sheetBody
    : sheetBody.children.find(c => typeof c === 'object' && c.className && c.className.includes(sel.replace('.', ''))) || null;
  const wkEl = (tag, cls, text) => { const e = fakeEl(tag); if (cls) e.className = cls; if (text != null) e._text = String(text); created.push(e); return e; };
  const env = {
    $: (id) => id === 'wk-sheet' ? sheet : created.find(e => e.id === id) || null,
    wkEl,
    document: { createTextNode: (t) => ({ text: String(t) }), activeElement: null },
    isAdmin: () => (opts.isAdmin !== undefined ? opts.isAdmin : true),
    agents: opts.agents || [],
    agentByName: (n) => (opts.agents || []).find(a => a.name === n) || null,
    current: opts.current || null,
    wkView: opts.wkView || { mode: 'history' },
    wkJson: (url) => { reqs.push(url); return new Promise((resolve, reject) => pending.push({ url, resolve, reject })); },
    wkDay: () => 'Today', wkMarkOf: (o) => String(o), fmtWorkerClock: () => '0:01', shortModel: (m) => String(m),
    wkKind: (x) => x, displayName: (x) => x, wkDetail: () => fakeEl('div'), wkFetchRun: () => Promise.resolve(null),
  };
  const body = `
    const { $, wkEl, document, isAdmin, agents, agentByName, wkView, wkJson, wkDay, wkMarkOf, fmtWorkerClock, shortModel, wkKind, displayName, wkDetail, wkFetchRun } = env;
    let current = env.current;
    ${wkHistDecl}
    ${['wkHistoryShow', 'wkScope', 'wkLoad', 'wkHistoryRender'].map(n => extract(mobile, n)).join('\n')}
    return { wkHist, wkHistoryShow, wkScope, wkLoad };`;
  const api = new Function('env', body)(env);
  const answer = (match, data) => { const i = pending.findIndex(p => p.url.includes(match)); assert.ok(i >= 0, `a request for ${match}`); const [p] = pending.splice(i, 1); p.resolve(data); };
  const pick = () => created.find(e => e.tagName === 'SELECT');
  const chips = () => created.filter(e => e.tagName === 'BUTTON' && e.className.includes('wk-chip-f'));
  return { env, api, sheetBody, pending, reqs, answer, pick, chips };
}

test('phone: the caller is chosen again at every open (admin: all agents; else the agent in front)', () => {
  let d = phone({ agents: [{ name: 'magellan' }, { name: 'kiln' }] });
  d.api.wkHist.caller = 'magellan';
  d.api.wkHistoryShow();
  assert.strictEqual(d.api.wkHist.caller, '*');
  assert.strictEqual(d.pending.length, 1);
  assert.ok(d.pending[0].url.startsWith('/api/workers?'), d.pending[0].url);
  d = phone({ isAdmin: false, agents: [{ name: 'magellan' }, { name: 'kiln' }], current: 'kiln' });
  d.api.wkHist.caller = 'magellan';
  d.api.wkHistoryShow();
  assert.strictEqual(d.api.wkHist.caller, 'kiln');
  assert.strictEqual(d.pending.length, 1);
  assert.ok(d.pending[0].url.startsWith('/api/agents/kiln/workers?'), d.pending[0].url);
});

test('phone: a choice inside the open sheet holds, with a scope line and "Show all" for an admin', async () => {
  const d = phone({ agents: [{ name: 'magellan' }, { name: 'kiln' }] });
  d.api.wkHistoryShow();
  const p0 = d.pending.length;
  assert.strictEqual(p0, 1);
  const pick = d.pick();
  assert.ok(pick, 'the caller select is in the sheet');
  pick.value = 'magellan';
  pick.dispatch('change');
  assert.strictEqual(d.api.wkHist.caller, 'magellan', 'the in-sheet choice holds');
  assert.strictEqual(d.pending.length, p0 + 1, 'the change issued a new request');
  assert.ok(d.pending[d.pending.length - 1].url.startsWith('/api/agents/magellan/workers?'), d.pending.at(-1).url);
  const line = d.env.$('wk-scope');
  assert.strictEqual(line.hidden, false, 'the scope line is shown');
  assert.ok(line.textContent.includes('Showing workers called by magellan.'), line.textContent);
  const all = line.children.find(c => typeof c === 'object' && c.className && c.className.includes('wk-scope-all'));
  assert.ok(all, 'an admin has a "Show all" button');
  assert.strictEqual(all.textContent, 'Show all');
  const p1 = d.pending.length;
  all.dispatch('click');
  assert.strictEqual(d.api.wkHist.caller, '*');
  assert.strictEqual(line.hidden, true, 'the scope line hides again');
  assert.strictEqual(d.pending.length, p1 + 1);
  assert.ok(d.pending[d.pending.length - 1].url.startsWith('/api/workers?'), 'back to every agent\'s workers');
  for (const match of ['/api/workers?', '/api/agents/magellan/workers']) d.answer(match, { ok: true, workers: [] });
  await tick(); await tick();
});

test('phone: the first chip reads "All kinds"', () => {
  const d = phone({ agents: [{ name: 'magellan' }] });
  d.api.wkHistoryShow();
  assert.strictEqual(d.chips().length, 4);
  assert.strictEqual(d.chips()[0].textContent, 'All kinds');
});

test('phone: Back from an old run (keep) keeps the earlier caller and issues no new request', () => {
  const item = { workerId: 'a', caller: 'magellan', startedAt: '2026-12-01T14:00:00Z', outcome: 'done', description: 'run a', answer: 'ok' };
  const d = phone({ agents: [{ name: 'magellan' }, { name: 'kiln' }], wkView: { mode: 'history', keep: true } });
  d.api.wkHist.caller = 'magellan';
  d.api.wkHist.items = [item];
  d.api.wkHistoryShow();
  assert.strictEqual(d.api.wkHist.caller, 'magellan', 'the earlier choice is kept');
  assert.strictEqual(d.pending.length, 0, 'no new request for a Back from an old run');
  assert.deepStrictEqual(d.api.wkHist.items.map(w => w.workerId), ['a'], 'the list as it was');
});
