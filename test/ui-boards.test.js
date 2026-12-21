'use strict';
// lib/ui-boards.js: the Boards view (fake DOM, fake fetch). Everything is set with textContent; the form posts as the owner; remove, archive and
// delete ask through hubConfirm with the words in hubRecommend.DEFAULTS; the server's warnings show before a new board is saved. Plus the
// source checks that both pages load the file, have the entries (admin only, behaviour change on) and refresh on boards_changed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const BV = require('../lib/ui-boards.js');
const REC = require('../lib/ui-recommend.js');
const HC = require('../lib/ui-confirm.js');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

class Node { constructor() { this.parentNode = null; this.childNodes = []; } appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; } removeChild(c) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; } }
class Txt extends Node { constructor(t) { super(); this.data = String(t); } get textContent() { return this.data; } }
class El extends Node {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.attrs = {}; this.cls = new Set(); this.id = ''; this.listeners = {}; this.value = ''; this.checked = false; this.disabled = false; this.hidden = false; this.html = 0; }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.cls].join(' '); }
  set textContent(v) { this.childNodes = []; if (String(v)) this.appendChild(new Txt(v)); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set innerHTML(v) { throw new Error('innerHTML is never used'); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get classList() { return { add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c), contains: (c) => this.cls.has(c) }; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  fire(t) { for (const f of this.listeners[t] || []) f({ target: this }); }
  click() { this.fire('click'); }
  type(v) { this.value = v; this.fire('input'); }
  tick(on) { this.checked = on; this.fire('change'); }
  focus() { if (this.ownerDoc) this.ownerDoc.activeElement = this; }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.childNodes) if (c.find) c.find(pred, out); return out; }
}
function fakeDoc() {
  const d = { head: new El('head'), body: new El('body'), activeElement: null, listeners: {}, createElement(t) { const e = new El(t); e.ownerDoc = d; return e; }, createTextNode: (t) => new Txt(t),
    getElementById(id) { return d.head.childNodes.find((c) => c.id === id) || null; },
    addEventListener(t, f) { (d.listeners[t] = d.listeners[t] || []).push(f); }, removeEventListener() {} };
  return d;
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const buttons = (box, label) => box.find((e) => e.tagName === 'BUTTON' && (label === undefined || e.textContent === label || e.getAttribute('aria-label') === label));
const one = (box, label) => { const b = buttons(box, label); assert.equal(b.length, 1, `one button "${label}", got ${b.length}`); return b[0]; };

const BOARD = { id: 'tb-aaaaaaaa', name: 'Launch plan', purpose: 'Ship v2', members: ['Ada', 'Bo'], noteCount: 2, lastNoteAt: Date.now() - 1000, archived: false, archivedAt: null };
const NOTES = [
  { seq: 1, at: Date.now() - 5000, author: 'Ada', title: 'First', body: 'Line one\nLine two', refs: ['docs/a.md', 'docs/b.md'] },
  { seq: 2, at: Date.now() - 1000, author: 'owner', title: 'Second', body: 'Reply', refs: [] },
];
/** A fake server: records every call, answers from `state`. */
function server(state) {
  const calls = [];
  const fetch = async (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });
    const send = (status, data) => ({ status, json: async () => data });
    if (method === 'GET' && url === '/api/boards') return send(200, { ok: true, on: state.on !== false, boards: state.boards });
    let m = /^\/api\/boards\/([^/]+)\/notes\?since=(\d+)&limit=(\d+)$/.exec(url);
    if (method === 'GET' && m) {
      const b = state.boards.find((x) => x.id === m[1]);
      if (!b) return send(404, { error: 'gone' });
      return send(200, { ok: true, board: b, notes: state.notes.filter((n) => n.seq > Number(m[2])).slice(0, Number(m[3])) });
    }
    if (method === 'POST' && url === '/api/boards') return state.create ? send(...state.create(body)) : send(200, { ok: true, saved: true, board: BOARD });
    m = /^\/api\/boards\/([^/]+)(?:\/(notes|archive|members\/remove))?$/.exec(url);
    if (m) {
      if (method === 'POST' && m[2] === 'notes') { const n = { seq: 3, at: Date.now(), author: 'owner', title: body.title, body: body.body, refs: [] }; state.notes.push(n); return send(200, { ok: true, note: n }); }
      if (method === 'POST' && m[2] === 'members/remove') { const b = state.boards.find((x) => x.id === m[1]); b.members = b.members.filter((x) => x !== body.agent); return send(200, { ok: true }); }
      if (method === 'POST' && m[2] === 'archive') { const b = state.boards.find((x) => x.id === m[1]); b.archived = true; return send(200, { ok: true }); }
      if (method === 'DELETE' && !m[2]) { state.boards = state.boards.filter((x) => x.id !== m[1]); return send(200, { ok: true }); }
    }
    return send(404, { error: 'no' });
  };
  return { fetch, calls };
}
function rig(over = {}) {
  const doc = fakeDoc();
  const box = doc.createElement('div');
  const state = { boards: [{ ...BOARD, members: [...BOARD.members] }], notes: NOTES.map((n) => ({ ...n })), ...over };
  const srv = server(state);
  const asked = [];
  const answer = { value: true };
  const confirm = { yesNo: async (q, o) => { asked.push({ q, o }); return answer.value; } };
  const agents = [{ name: 'Ada', display: 'Ada the planner' }, { name: 'Bo' }, { name: 'Cy', display: 'Cy' }];
  return { doc, box, state, srv, asked, answer, open: async (o = {}) => { await BV.open(box, { doc, fetch: srv.fetch, confirm, recommend: REC, agents: () => agents, heading: false, ...o }); await flush(); }, calls: srv.calls };
}
test.afterEach(() => BV.close());

test('the list shows name, purpose, agents, note count, last note time and the archived tag; boards are buttons', async () => {
  const r = rig({ boards: [{ ...BOARD }, { ...BOARD, id: 'tb-bbbbbbbb', name: 'Old', purpose: '', members: [], noteCount: 0, lastNoteAt: null, archived: true }] });
  await r.open();
  const text = r.box.textContent;
  assert.match(text, /Launch plan/);
  assert.match(text, /Ship v2/);
  assert.match(text, /Agents: Ada the planner, Bo/);
  assert.match(text, /2 notes · Last note \d/);
  assert.match(text, /Old/);
  assert.match(text, /Archived/);
  assert.match(text, /No agents/);
  assert.match(text, /0 notes/);
  assert.ok(r.box.find((e) => e.cls.has('bd-row')).every((e) => e.tagName === 'BUTTON'));
  one(r.box, 'New board'); one(r.box, 'Refresh');
});

test('an empty list says so; with the behaviour change off it says how to turn it on, and has no New board button', async () => {
  const r = rig({ boards: [], on: false });
  await r.open();
  assert.match(r.box.textContent, /Team boards are off/);
  assert.match(r.box.textContent, /No boards yet/);
  assert.equal(buttons(r.box, 'New board').length, 0);
  const r2 = rig({ boards: [] });
  await r2.open();
  assert.match(r2.box.textContent, /No boards yet/);
  assert.equal(buttons(r2.box, 'New board').length, 1);
});

test('opening a board shows its notes oldest to newest with author, time, title, body and refs; "owner" reads You', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  const notes = r.box.find((e) => e.tagName === 'ARTICLE');
  assert.equal(notes.length, 2);
  assert.match(notes[0].textContent, /^Ada the planner · .*First/);
  assert.match(notes[0].textContent, /Line one\nLine two/);
  assert.match(notes[0].textContent, /Files: docs\/a\.md, docs\/b\.md/);
  assert.match(notes[1].textContent, /^You · .*Second/);
  assert.ok(r.box.textContent.indexOf('First') < r.box.textContent.indexOf('Second'));
  one(r.box, '‹ Boards'); one(r.box, 'Archive'); one(r.box, 'Delete');
  assert.ok(r.calls.some((c) => /\/notes\?since=0&limit=50$/.test(c.url)));
});

test('a long board loads page after page, oldest first', async () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ seq: i + 1, at: Date.now(), author: 'Ada', title: 'n' + (i + 1), body: 'b', refs: [] }));
  const r = rig({ notes: many });
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  const arts = r.box.find((e) => e.tagName === 'ARTICLE');
  assert.equal(arts.length, 120);
  assert.match(arts[0].textContent, /AM|PM|\d n1b$/);
  assert.ok(arts[0].textContent.endsWith('n1b') && arts[119].textContent.endsWith('n120b'));
  assert.match(arts[119].textContent, /n120/);
});

test('names, purposes and notes are text only: markup stays visible text and no element is made from it', async () => {
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const r = rig({ boards: [{ ...BOARD, name: evil, purpose: evil, members: [evil] }], notes: [{ seq: 1, at: Date.now(), author: evil, title: evil, body: evil, refs: [evil] }] });
  await r.open();
  assert.ok(r.box.textContent.includes(evil));
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  assert.ok(r.box.textContent.includes(evil));
  assert.equal(r.box.find((e) => ['IMG', 'SCRIPT', 'IFRAME'].includes(e.tagName)).length, 0);
  assert.doesNotMatch(read('lib/ui-boards.js'), /innerHTML|insertAdjacentHTML|document\.write/);
});

test('post form: title and note go as the owner; the box empties; an empty title or note is stopped before sending', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  const inputs = r.box.find((e) => e.id === 'bd-note-title-in' || e.id === 'bd-note-body-in');
  const [title, body] = [inputs.find((e) => e.id === 'bd-note-title-in'), inputs.find((e) => e.id === 'bd-note-body-in')];
  one(r.box, 'Post note').click();
  await flush();
  assert.match(r.box.textContent, /Give the note a title/);
  title.type('Status');
  one(r.box, 'Post note').click();
  await flush();
  assert.match(r.box.textContent, /Write something in the note/);
  assert.equal(r.calls.filter((c) => c.method === 'POST').length, 0);
  body.type('All good');
  one(r.box, 'Post note').click();
  await flush();
  const post = r.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post, { method: 'POST', url: '/api/boards/tb-aaaaaaaa/notes', body: { title: 'Status', body: 'All good' } });
  assert.match(r.box.textContent, /Note posted/);
  assert.equal(r.box.find((e) => e.id === 'bd-note-title-in')[0].value, '');
  assert.equal(r.box.find((e) => e.tagName === 'ARTICLE').length, 3);
});

test('delete asks through hubConfirm with the boardDelete words (recommend no, danger, Keep it first); only yes sends DELETE', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  r.answer.value = false;
  one(r.box, 'Delete').click();
  await flush();
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0].q, /Delete the board “Launch plan” and all its notes\?/);
  assert.deepEqual({ yes: r.asked[0].o.yes, no: r.asked[0].o.no, danger: r.asked[0].o.danger, recommend: r.asked[0].o.recommend, why: r.asked[0].o.why },
    { yes: 'Delete it', no: 'Keep it', danger: true, recommend: 'no', why: 'The board and all its notes are removed for good.' });
  assert.equal(r.calls.filter((c) => c.method === 'DELETE').length, 0);
  r.answer.value = true;
  one(r.box, 'Delete').click();
  await flush();
  assert.equal(r.calls.filter((c) => c.method === 'DELETE').length, 1);
  assert.match(r.box.textContent, /Board deleted/);
  assert.match(r.box.textContent, /No boards yet/);
});

test('the real confirm card shows the recommendation and its safe button first', async () => {
  const doc = fakeDoc();
  const box = doc.createElement('div');
  const state = { boards: [{ ...BOARD }], notes: [] };
  const srv = server(state);
  await BV.open(box, { doc, fetch: srv.fetch, confirm: HC, recommend: REC, agents: () => [] });
  await flush();
  box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  one(box, 'Delete').click();
  await flush();
  const card = doc.body.find((e) => e.getAttribute && e.getAttribute('role') === 'dialog')[0];
  assert.match(card.textContent, /Recommended: Keep it\. The board and all its notes are removed for good\./);
  const [no, yes] = doc.body.find((e) => e.tagName === 'BUTTON');
  assert.equal(no.textContent, 'Keep it');
  assert.equal(yes.textContent, 'Delete it');
  no.click();
  await flush();
  assert.equal(srv.calls.filter((c) => c.method === 'DELETE').length, 0);
});

test('remove a member: an x beside each name, asked through hubConfirm (boardMemberRemove), then the name is gone', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  const x = one(r.box, 'Remove Bo from this board');
  assert.equal(x.textContent, '✕');
  r.answer.value = false;
  x.click();
  await flush();
  assert.equal(r.asked[0].o.recommend, 'no');
  assert.equal(r.asked[0].o.why, REC.DEFAULTS.boardMemberRemove.why);
  assert.equal(r.asked[0].o.danger, true);
  assert.match(r.asked[0].q, /Remove Bo from the board “Launch plan”\?/);
  assert.equal(r.calls.filter((c) => c.url.endsWith('/members/remove')).length, 0);
  r.answer.value = true;
  one(r.box, 'Remove Bo from this board').click();
  await flush();
  const call = r.calls.find((c) => c.url.endsWith('/members/remove'));
  assert.deepEqual(call.body, { agent: 'Bo' });
  assert.equal(buttons(r.box, 'Remove Bo from this board').length, 0);
  one(r.box, 'Remove Ada the planner from this board');
});

test('archive asks first (boardArchive); an archived board has no Archive button and no note form', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  one(r.box, 'Archive').click();
  await flush();
  assert.equal(r.asked[0].o.why, REC.DEFAULTS.boardArchive.why);
  assert.equal(r.asked[0].o.recommend, REC.DEFAULTS.boardArchive.choice);
  assert.equal(r.calls.filter((c) => c.url.endsWith('/archive')).length, 1);
  assert.equal(buttons(r.box, 'Archive').length, 0);
  assert.equal(buttons(r.box, 'Post note').length, 0);
  assert.match(r.box.textContent, /This board is archived\. No new notes can be added\./);
});

test('New board: name, purpose and agents to pick; a plain save goes to the server as the owner', async () => {
  const r = rig();
  await r.open();
  one(r.box, 'New board').click();
  const name = r.box.find((e) => e.id === 'bd-new-name')[0];
  const purpose = r.box.find((e) => e.id === 'bd-new-purpose')[0];
  one(r.box, 'Save board').click();
  await flush();
  assert.match(r.box.textContent, /Give the board a name/);
  name.type('Roadmap'); purpose.type('Q3');
  one(r.box, 'Save board').click();
  await flush();
  assert.match(r.box.textContent, /Pick at least one agent/);
  const picks = r.box.find((e) => e.tagName === 'INPUT' && e.getAttribute('type') === 'checkbox');
  assert.equal(picks.length, 3);
  assert.match(r.box.find((e) => e.cls.has('bd-pick'))[0].textContent, /Ada the planner/);
  picks[0].tick(true); picks[2].tick(true);
  one(r.box, 'Save board').click();
  await flush();
  assert.deepEqual(r.calls.find((c) => c.method === 'POST' && c.url === '/api/boards').body, { name: 'Roadmap', purpose: 'Q3', members: ['Ada', 'Cy'] });
  assert.match(r.box.textContent, /Board saved/);
});

test('warnings show before saving; Cancel keeps the form and saves nothing; Save anyway sends confirm', async () => {
  const warn = 'Med\'s notes on this board can be read by Ada.';
  const r = rig({ create: (b) => (b.confirm ? [200, { ok: true, saved: true, board: BOARD, warnings: [warn] }] : [200, { ok: true, saved: false, warnings: [warn] }]) });
  await r.open();
  one(r.box, 'New board').click();
  r.box.find((e) => e.id === 'bd-new-name')[0].type('Mixed');
  r.box.find((e) => e.tagName === 'INPUT' && e.getAttribute('type') === 'checkbox')[0].tick(true);
  one(r.box, 'Save board').click();
  await flush();
  assert.match(r.box.textContent, /Before you save/);
  assert.ok(r.box.textContent.includes(warn));
  assert.equal(buttons(r.box, 'Save board').length, 0, 'the plain save is replaced by the two choices');
  assert.equal(r.calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal(r.calls.find((c) => c.method === 'POST').body.confirm, undefined);
  one(r.box, 'Cancel').click();
  await flush();
  assert.ok(!r.box.textContent.includes('Before you save'));
  assert.equal(r.calls.filter((c) => c.method === 'POST').length, 1, 'cancel saves nothing');
  assert.equal(r.box.find((e) => e.id === 'bd-new-name')[0].value, 'Mixed', 'what was typed is kept');
  one(r.box, 'Save board').click();
  await flush();
  one(r.box, 'Save anyway').click();
  await flush();
  const posts = r.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 3);
  assert.equal(posts[2].body.confirm, true);
  assert.match(r.box.textContent, /Board saved/);
});

test('a refusal from the server is shown as the server wrote it (textContent)', async () => {
  const r = rig({ create: () => [400, { error: 'Cy is set to "Keep this agent to itself"; the owner can change that in its settings.' }] });
  await r.open();
  one(r.box, 'New board').click();
  r.box.find((e) => e.id === 'bd-new-name')[0].type('X');
  r.box.find((e) => e.tagName === 'INPUT' && e.getAttribute('type') === 'checkbox')[2].tick(true);
  one(r.box, 'Save board').click();
  await flush();
  assert.match(r.box.textContent, /Cy is set to "Keep this agent to itself"/);
});

test('the pick list filters by what is typed and starts from the page\'s agent list (300 agents work)', async () => {
  const agents = Array.from({ length: 300 }, (_, i) => ({ name: 'agent' + i, display: 'Agent number ' + i }));
  const r = rig();
  await r.open({ agents: () => agents });
  one(r.box, 'New board').click();
  const rows = r.box.find((e) => e.cls.has('bd-pick'))[0].childNodes;
  assert.equal(rows.length, 300);
  r.box.find((e) => e.tagName === 'INPUT' && e.getAttribute('placeholder') === 'Find an agent')[0].type('number 29');
  assert.equal(rows.filter((x) => !x.hidden).length, 11);
});

test('a refresh with nothing new leaves the drawn page alone (what is being typed stays); changed data redraws', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  const title = r.box.find((e) => e.id === 'bd-note-title-in')[0];
  title.type('half typed');
  await BV.refresh();
  assert.equal(r.box.find((e) => e.id === 'bd-note-title-in')[0], title, 'same element');
  r.state.notes.push({ seq: 3, at: Date.now(), author: 'Bo', title: 'Third', body: 'x', refs: [] });
  await BV.refresh();
  assert.equal(r.box.find((e) => e.tagName === 'ARTICLE').length, 3);
  assert.equal(r.box.find((e) => e.id === 'bd-note-title-in')[0].value, 'half typed', 'the draft survives a redraw');
});

test('a board deleted elsewhere: the next refresh goes back to the list with a plain line', async () => {
  const r = rig();
  await r.open();
  r.box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  r.state.boards = [];
  await BV.refresh();
  assert.match(r.box.textContent, /That board is not there any more/);
  assert.match(r.box.textContent, /No boards yet/);
});

test('onChanged refreshes after about a second, once for a burst; close stops it', async () => {
  const r = rig();
  await r.open();
  const before = r.calls.length;
  BV.onChanged(); BV.onChanged(); BV.onChanged();
  await new Promise((res) => setTimeout(res, BV.DEBOUNCE_MS + 150));
  await flush();
  assert.equal(r.calls.filter((c) => c.url === '/api/boards').length, 2, 'one more list fetch: ' + (r.calls.length - before));
  BV.close();
  BV.onChanged();
  const n = r.calls.length;
  await new Promise((res) => setTimeout(res, BV.DEBOUNCE_MS + 150));
  assert.equal(r.calls.length, n);
});

test('available(): true only for a 200 with on:true (an admin with team boards on)', async () => {
  const f = (status, body) => async () => ({ status, json: async () => body });
  assert.equal(await BV.available({ fetch: f(200, { ok: true, on: true, boards: [] }) }), true);
  assert.equal(await BV.available({ fetch: f(200, { ok: true, on: false, boards: [] }) }), false);
  assert.equal(await BV.available({ fetch: f(403, { error: 'admin_only' }) }), false);
  assert.equal(await BV.available({ fetch: async () => { throw new Error('down'); } }), false);
});

test('the three recommendation entries exist as { choice, why } in hubRecommend.DEFAULTS and the view uses exactly those keys', () => {
  for (const k of ['boardDelete', 'boardMemberRemove', 'boardArchive']) {
    const d = REC.DEFAULTS[k];
    assert.ok(d && (d.choice === 'yes' || d.choice === 'no') && typeof d.why === 'string' && d.why.length > 10, k);
    assert.ok(d.why.length <= REC.WHY_MAX, k + ' fits one line');
    assert.equal(BV.defaults(k, REC), d);
    assert.match(read('lib/ui-boards.js'), new RegExp(`confirmFirst\\('${k}'`));
  }
  assert.equal(REC.DEFAULTS.boardDelete.why, 'The board and all its notes are removed for good.');
  assert.equal(REC.DEFAULTS.boardDelete.choice, 'no');
});

test('with no confirm card available nothing destructive is sent', async () => {
  const doc = fakeDoc(); const box = doc.createElement('div');
  const srv = server({ boards: [{ ...BOARD }], notes: [] });
  await BV.open(box, { doc, fetch: srv.fetch, agents: () => [], confirm: { yesNo: async () => { throw new Error('boom'); } } });
  await flush();
  box.find((e) => e.cls.has('bd-row'))[0].click();
  await flush();
  one(box, 'Delete').click();
  await flush();
  assert.equal(srv.calls.filter((c) => c.method === 'DELETE').length, 0);
});

// ── the pages ──
test('static-files maps ui-boards.js; both pages load it after ui-tasks.js', () => {
  assert.match(read('lib/static-files.js'), /\['ui-boards\.js', 'lib\/ui-boards\.js'\]/);
  for (const f of ['index.html', 'mobile.html']) {
    const h = read(f);
    assert.match(h, /<script src="\/ui-boards\.js"><\/script>/);
    assert.ok(h.indexOf('/ui-tasks.js') < h.indexOf('/ui-boards.js'), f);
  }
});

test('desktop: a Boards door in Settings (hidden until an admin with team boards on; the top bar keeps its pinned set), the panel, the entry check and the live event', () => {
  const html = read('index.html');
  assert.ok(!html.includes('id="boards-btn"'), 'no Boards button in the top bar (test/ui-header pins its controls)');
  const app = read('app.js');
  assert.match(app, /function openBoardsPanel\(/);
  assert.match(app, /gsModal\([^)]*\{ dock: true, title: 'Boards' \}/);
  assert.match(app, /BoardsView\.open\(/);
  assert.match(app, /BoardsView\.close\(\)/);
  assert.match(app, /isHubAdmin\(\) && await BoardsView\.available\(\)/);
  assert.match(app, /addEventListener\('boards_changed'/);
});

test('phone: a Boards item beside Tasks in the menu (hidden until an admin with team boards on), a screen with a back arrow, a route and the live event', () => {
  const html = read('mobile.html');
  const tools = html.indexOf('data-group="tools"');
  const tasks = html.indexOf('id="menu-tasks"');
  const item = html.indexOf('id="menu-boards"');
  assert.ok(tools > 0 && item > tasks && item - tasks < 200, 'menu-boards follows menu-tasks in the Tools group');
  assert.match(html, /id="menu-boards" hidden/);
  assert.match(html, /id="screen-boards"/);
  assert.match(html, /id="boards-back"[^>]*aria-label="Back"/);
  assert.match(html, /id="boards-body"/);
  const js = read('mobile.js');
  assert.match(js, /\$\('menu-boards'\)\?\.addEventListener\('click', \(\) => navigate\('boards'\)\)/);
  assert.match(js, /\['agents', 'chat', 'activity', 'tasks', 'boards'\]/);
  assert.match(js, /BoardsView\.open\(\$\('boards-body'\), \{ phone: true/);
  assert.match(js, /BoardsView\.close\(\)/);
  assert.match(js, /on\('boards_changed'/);
  assert.match(js, /if \(h === '#boards'\)/);
  assert.match(js, /isAdmin\(\) && await BoardsView\.available\(\)/);
});

test('same words on both pages: neither page words the Boards entry differently', () => {
  assert.match(read('mobile.html'), /id="menu-boards"[^>]*>[^<]*Boards</);
  assert.match(read('app.js'), /stDoorHtml\('boards', 'Boards',/);
  assert.equal(BV.WORDS.heading, 'Boards');
  assert.match(read('mobile.html'), /<section id="screen-boards"[\s\S]*?<h1>Boards<\/h1>/);
});

test('phone: the board view has the inner padding of the other phone screens (#tasks-body); the desktop padding is unchanged', () => {
  const css = read('lib/ui-boards.js');
  const tasks = /#tasks-body \{ padding: ([^;]+);/.exec(read('mobile.html'));
  assert.ok(tasks, 'the phone Tasks body has a padding');
  assert.ok(css.includes(`'.bd-root.bd-phone { padding: ${tasks[1]}; }'`), 'the phone root takes the same padding');
  assert.ok(css.includes("'.bd-root { box-sizing: border-box; padding: 4px 2px 16px;"), 'the desktop root is as before');
  assert.match(css, /'bd-root' \+ \(st\.phone \? ' bd-phone' : ''\)/);
});
