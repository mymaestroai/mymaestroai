'use strict';
// lib/ui-agent-card-more.js: the Memory, Access and Schedule and background work rows of the agent card. The real card runs against
// a small fake DOM and a fake hub (no browser, no server); every row's read and save is checked against the route and body it uses.
// Offline; reads no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const C = require('../lib/ui-agent-card.js');
const M = require('../lib/ui-agent-card-more.js');
const B = require('../lib/ui-agent-card-basics.js');
const RECORDS_ALL = JSON.parse(fs.readFileSync(path.join(root, 'templates/settings-records.json'), 'utf8'));
const REAL = (Array.isArray(RECORDS_ALL) ? RECORDS_ALL : RECORDS_ALL.records).filter((r) => /^Agent card > (Basics|Role and team|Memory|Access|Schedule and background work)/.test(r.home || ''));

// ---- a fake DOM (as in test/ui-agent-card.test.js) -----------------------------------------------------------------------
class El {
  constructor(tag, doc) { this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.attrs = {}; this.children = []; this.parentNode = null; this.listeners = {}; this._text = ''; this.style = {}; this.value = ''; this.scrollTop = 0; }
  get classList() {
    const el = this; const list = () => String(el.attrs.class || '').split(/\s+/).filter(Boolean);
    return { add: (c) => { const l = list(); if (!l.includes(c)) l.push(c); el.attrs.class = l.join(' '); }, remove: (c) => { el.attrs.class = list().filter((x) => x !== c).join(' '); }, contains: (c) => list().includes(c) };
  }
  get isConnected() { for (let n = this; n; n = n.parentNode) if (n === this.ownerDocument) return true; return false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  dispatch(t, extra = {}) { const ev = { type: t, target: this, stopped: false, preventDefault() {}, stopPropagation() { this.stopped = true; }, ...extra }; for (let n = this; n && !ev.stopped; n = n.parentNode) for (const fn of [...(n.listeners[t] || [])]) fn(ev); return ev; }
  click() { return this.dispatch('click'); }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView() {}
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelectorAll(sel) { return [...this.walk()].filter((e) => matchOne(e, sel)); }
}
function matchOne(el, simple) {
  const re = /([.])([\w-]+)|\[([\w-]+)(?:="?([^"\]]*)"?)?\]|^([a-zA-Z][\w-]*)/g;
  let m; let any = false;
  while ((m = re.exec(simple))) {
    any = true;
    if (m[5]) { if (el.tagName !== m[5].toUpperCase()) return false; }
    else if (m[1] === '.') { if (!el.classList.contains(m[2])) return false; }
    else if (m[3]) { const v = el.getAttribute(m[3]); if (v === null || (m[4] !== undefined && v !== m[4])) return false; }
  }
  return any;
}
function makeDoc() {
  const doc = new El('#document', null); doc.ownerDocument = doc; doc.createElement = (t) => new El(t, doc);
  doc.documentElement = new El('html', doc); doc.body = new El('body', doc); doc.appendChild(doc.documentElement); doc.documentElement.appendChild(doc.body); doc.activeElement = null;
  return doc;
}
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const all = (p, sel) => p.querySelectorAll(sel);
const rowOf = (p, id) => all(p, '.ac-row').find((r) => r.getAttribute('data-ac-row') === id);
const sums = (p) => Object.fromEntries(all(p, '.ac-sec').map((s) => [s.getAttribute('data-sec'), all(s, '.ac-sec-sum')[0].textContent]));

// ---- fixtures ------------------------------------------------------------------------------------------------------------
const ADMIN = { isAdmin: true, user: { id: 'u1' } };
const MEMBER = { isAdmin: false, user: { id: 'u2' } };
const resp = (status, json) => ({ ok: status < 300, status, json: async () => json });
const agentsFix = () => [
  { name: 'maestro', display: 'Maestro', lead: true, owner: null, sharedWith: [], model: 'claude-sdk/opus' },
  { name: 'harbor', display: 'Harbor', owner: 'u2', sharedWith: [], model: 'claude-sdk/sonnet', sandbox: 'container', lockbox: 'watch', toolWhitelist: ['read', 'write', 'web'], policy: { roots: ['/srv/shared'], overrides: { web: 'ask' } }, compaction: { mode: 'on', at: 0.7 }, maxContextMessages: 40, tools: 'inherit' },
];
const rec = (id, name, home, who) => ({ id, kind: 'setting', name, home, who: who || 'admin', what: name + ' does a thing. A second sentence.' });

function setup(over = {}) {
  M.resetCache();
  const doc = makeDoc();
  const opened = [];
  const confirms = []; const prompts = [];
  const win = { innerWidth: 1200, location: { pathname: '/', hash: '', search: '' }, addEventListener() {}, removeEventListener() {}, open: (...a) => opened.push(a),
    confirm: (q) => { confirms.push(q); return over.confirm !== false; }, prompt: (q) => { prompts.push(q); return over.promptAnswer === undefined ? null : over.promptAnswer; } };
  if (over.openSchedulePanel) win.openSchedulePanel = () => { opened.push(['scheduler']); };
  const state = Object.assign({
    agents: agentsFix(), fail: null, failRoutes: {},
    records: { records: [{ name: 'BRIEF.md', bytes: 2048 }, { name: 'notes.md', bytes: 6144 }], maxBytes: 65536 },
    compaction: { pct: 42, tokens: 84000, limit: 200000, lastRunAt: null, running: false },
    root: { agent: 'harbor', lead: false, memberOwned: false, sandboxed: false, grant: null, defaultMinutes: 60, maxMinutes: 1440 },
    recordTexts: { 'BRIEF.md': 'Brief text', 'notes.md': 'Notes text' },
    files: { 'SOUL.md': 'Be kind.', 'IDENTITY.md': 'Harbor, the port keeper.', 'MEMORY.md': 'Likes tea.', 'TOOLS.md': 'Uses git.', 'USER.md': 'Sam likes short answers.', 'TASKS.md': '- every day: tidy' },
    blocked: { entries: [] }, runStatus: 202,
    tasks: { tasks: [{ id: 't1', agent: 'harbor', status: 'active', nextRunAt: '2026-12-01T14:00:00.000Z' }, { id: 't2', agent: 'harbor', status: 'active', nextRunAt: '2026-12-02T14:00:00.000Z' }, { id: 't3', agent: 'quill', status: 'active', nextRunAt: '2026-12-01T10:00:00.000Z' }], tasksMd: [] },
    work: { ok: true, count: 0, handOffs: [], jobs: [], jobCount: 0, workers: [] },
  }, over.state || {});
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET'; const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    for (const [pat, r] of Object.entries(state.failRoutes)) if (url.includes(pat)) return resp(r.status, r.json);
    if (url === '/api/agents' && method === 'GET') return resp(200, JSON.parse(JSON.stringify(state.agents)));
    const pm = /^\/api\/agents\/([^/]+)$/.exec(url);
    if (pm && method === 'PATCH') {
      if (state.fail) return resp(400, { error: state.fail });
      const a = state.agents.find((x) => x.name === pm[1]);
      for (const [k, v] of Object.entries(body)) {
        if (v === null) delete a[k];
        else if (k === 'compaction' && v && typeof v === 'object') {   // the server merges it (null removes a key)
          const next = { ...(a[k] || {}) }; for (const [k2, v2] of Object.entries(v)) { if (v2 === null) delete next[k2]; else next[k2] = v2; }
          if (Object.keys(next).length) a[k] = next; else delete a[k];
        } else a[k] = v;
      }
      return resp(200, { ok: true });
    }
    if (/^\/api\/agents\/harbor\/records$/.test(url)) return resp(200, { ok: true, ...state.records });
    const rm = /^\/api\/agents\/harbor\/records\/([^/]+)$/.exec(url);
    if (rm) {
      const name = decodeURIComponent(rm[1]);
      if (state.recordFail) return resp(state.recordFail.status, { ok: false, error: state.recordFail.error });
      if (method === 'GET') return state.recordTexts[name] === undefined ? resp(404, { ok: false, error: 'no such record' }) : resp(200, { ok: true, name, content: state.recordTexts[name] });
      if (method === 'PUT' && state.putResult) return resp(200, { ok: true, result: state.putResult(name) });   // the real route: 200 with the status text of records.write
      if (method === 'PUT') { state.recordTexts[name] = body.content; if (!state.records.records.some((r) => r.name === name)) state.records.records.push({ name, bytes: String(body.content).length }); return resp(200, { ok: true }); }
      if (method === 'DELETE') { delete state.recordTexts[name]; state.records.records = state.records.records.filter((r) => r.name !== name); return resp(200, { ok: true }); }
    }
    if (url === '/api/agents/harbor/files' && method === 'GET') return state.filesFail ? resp(500, { error: 'files unavailable' }) : resp(200, { files: state.files });
    const fm = /^\/api\/agents\/harbor\/files\/([^/]+)$/.exec(url);
    if (fm && method === 'PUT') { if (state.fileFail) return resp(400, { success: false, error: state.fileFail }); state.files[decodeURIComponent(fm[1])] = body.content; return resp(200, { success: true }); }
    if (/^\/api\/agents\/harbor\/compaction$/.test(url) && method === 'GET' && state.compactionGetStatus && state.compactionGetStatus.length) return resp(state.compactionGetStatus.shift(), { error: 'no' });
    if (/^\/api\/agents\/harbor\/compaction$/.test(url)) return resp(200, { ok: true, ...state.compaction });
    if (/^\/api\/agents\/harbor\/compaction\/run$/.test(url)) return resp(state.runStatus, state.runStatus === 409 ? { error: 'already running' } : { ok: true, started: true });
    if (/^\/api\/root-grants\?agent=harbor$/.test(url)) return resp(200, { ok: true, ...state.root });
    if (url === '/api/root-grants' && method === 'POST') { state.root.grant = { agent: 'harbor', until: '2026-12-01T15:00:00.000Z', minutes: body.minutes }; return resp(200, { ok: true, grant: state.root.grant }); }
    if (url === '/api/root-grants/harbor' && method === 'DELETE') { state.root.grant = null; return resp(200, { ok: true, revoked: true }); }
    if (/^\/api\/lockbox\/watch\?agent=harbor/.test(url)) return resp(200, state.blocked);
    if (url === '/api/scheduled-tasks') return resp(200, state.tasks);
    if (/^\/api\/agents\/harbor\/working-on$/.test(url)) return resp(200, state.work);
    return resp(404, { error: 'no route ' + url });
  };
  const card = C.createCard({ doc, win, fetch, records: () => over.records || REAL, me: () => ('me' in over ? over.me : ADMIN), agentsList: () => JSON.parse(JSON.stringify(state.agents)), subscribe: () => () => {}, help: null, simple: false, phone: false, setTimeout: over.setTimeout || (() => {}), clearTimeout: over.clearTimeout || (() => {}) });
  return { card, doc, win, state, calls, opened, confirms, prompts, patches: () => calls.filter((c) => c.method === 'PATCH'), writes: () => calls.filter((c) => c.method !== 'GET') };
}
async function openAt(t, id) { await t.card.open('harbor', { row: id }); await flush(); return rowOf(t.card.el(), id); }
const sel = (row, i = 0) => all(row, 'select')[i];
const inp = (row) => all(row, 'input')[0];
const change = (el, v) => { if (typeof v === 'boolean') el.checked = v; else el.value = v; el.dispatch('change'); };
// (this file's fake DOM and fake hub are the ones of test/ui-agent-card-more.test.js)

// ---- fixtures of this file ------------------------------------------------------------------------------------------------
const OWNER_ONLY = "Only this agent's owner or an admin can change it.";
const OWNER_ME = { isAdmin: false, user: { id: 'owner' } };
const SAM = { isAdmin: false, user: { id: 'sam' } };
const sharedAgents = () => { const a = agentsFix(); const h = a.find((x) => x.name === 'harbor'); h.owner = 'owner'; h.sharedWith = ['sam']; return a; };
const forMe = (me, over = {}) => setup({ me, state: { agents: sharedAgents(), ...(over.state || {}) }, ...over });
const writesOf = (t) => t.calls.filter((c) => c.method !== 'GET');
const controlsIn = (row) => ['select', 'input', 'textarea', 'button'].flatMap((tag) => all(row, tag)).filter((e) => !/st-info/.test(e.attrs.class || ''));
const noteTexts = (row) => all(row, '.ac-note').map((n) => n.textContent);

const page = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const APP = page('app.js'), MOB = page('mobile.js'), INDEX = page('index.html'), MOBHTML = page('mobile.html');
const CARD = page('lib/ui-agent-card.js'), BASICS = page('lib/ui-agent-card-basics.js'), MORE = page('lib/ui-agent-card-more.js');
function fnText(src, header) {
  const at = src.indexOf(header);
  assert.ok(at >= 0, 'not found: ' + header);
  const open = src.indexOf('{', src.indexOf(')', at));
  let depth = 0, i = open;
  for (; i < src.length; i++) { const ch = src[i]; if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) break; } }
  return src.slice(at, i + 1);
}
const lineOf = (src, needle) => { const at = src.indexOf(needle); assert.ok(at >= 0, 'not found: ' + needle); return src.slice(at, src.indexOf('\n', at)); };

// ---- 1. the helpers: the hub's rule (lib/access.js mayChangeAgent), on the card, the desktop page and the phone page ----------
const shared = { name: 'harbor', owner: 'owner', sharedWith: ['sam'] };
const unowned = { name: 'maestro', owner: null, sharedWith: ['sam'] };
const RULE = [
  ['an admin may change any agent', { isAdmin: true, user: { id: 'root' } }, shared, true],
  ['an admin may change an agent with no owner', { isAdmin: true, user: { id: 'root' } }, unowned, true],
  ['the owning member may', OWNER_ME, shared, true],
  ['a member the agent is only shared with may not', SAM, shared, false],
  ['a member may not change an agent with owner null', SAM, unowned, false],
  ['an owner of no agent (empty id) may not', { isAdmin: false, user: { id: '' } }, { name: 'x', owner: '' }, false],
];
function pageHelper(src, kind) {
  // the page's own helper, cut out of the page and run alone
  const sb = { window: {}, AGENTS: [], agents: [], hubMe: null };
  const text = lineOf(src, 'const OWNER_ONLY_TEXT') + '\n' + fnText(src, 'function canChangeAgent(') + '\nthis.__can = canChangeAgent; this.__txt = OWNER_ONLY_TEXT;';
  vm.runInNewContext(text, sb);
  return { set(me, list) { sb.window.hubMe = me; sb.hubMe = me; sb.AGENTS = list; sb.agents = list; }, can: sb.__can, text: sb.__txt };
}
const vm = require('vm');
for (const [what, me, agent, want] of RULE) {
  test('canChangeAgent: ' + what, () => {
    assert.strictEqual(C.canChangeAgent(agent, me), want, 'the card');
    for (const [label, src] of [['app.js', APP], ['mobile.js', MOB]]) {
      const h = pageHelper(src);
      h.set(me, [agent]);
      assert.strictEqual(h.can(agent), want, label + ' with the record');
      assert.strictEqual(h.can(agent.name), want, label + ' with the name');
      assert.strictEqual(h.text, OWNER_ONLY, label + ' says the exact sentence');
    }
  });
}
test('canChangeAgent: a page that does not know who is signed in, and a hub without accounts, draw everything (the hub decides)', () => {
  for (const [label, src] of [['app.js', APP], ['mobile.js', MOB]]) {
    const h = pageHelper(src);
    h.set(null, [shared]); assert.strictEqual(h.can(shared), true, label + ': no /api/me answer');
    h.set({ accounts: false, user: null }, [shared]); assert.strictEqual(h.can(shared), true, label + ': no accounts');
    h.set(SAM, []); assert.strictEqual(h.can('not-listed-yet'), true, label + ': an agent the page has not listed');
  }
  assert.strictEqual(C.canChangeAgent(shared, null), true);
});

// ---- 2. the agent card (desktop, phone and Simple all draw it): behaviour -------------------------------------------------
test('card: for a member the agent is only shared with, Compress now and the compression row are read-only with the one sentence, and nothing is sent', async () => {
  const t = forMe(SAM);
  const compress = await openAt(t, 'OPT-0833');
  assert.deepStrictEqual(noteTexts(compress), [OWNER_ONLY]);
  assert.strictEqual(controlsIn(compress).length, 0, 'no button');
  const mode = await openAt(t, 'OPT-0040');
  assert.deepStrictEqual(noteTexts(mode), [OWNER_ONLY]);
  assert.strictEqual(controlsIn(mode).length, 0, 'no select');
  assert.strictEqual(writesOf(t).length, 0);
});
test('card: every other row a member is offered that changes the agent says the sentence once (blurb, longest reply, model); their own notification choice stays live', async () => {
  const t = forMe(SAM);
  for (const id of ['OPT-0005', 'OPT-0066', 'OPT-0047']) {
    const row = await openAt(t, id);
    if (!row) continue;   // not drawn for a member on this card
    const notes = noteTexts(row);
    assert.ok(notes.includes(OWNER_ONLY) || notes.includes('Only an admin can change this.'), id + ' ' + JSON.stringify(notes));
    assert.strictEqual(controlsIn(row).filter((e) => e.tagName !== 'BUTTON' || /ac-save|ac-action/.test(e.attrs.class || '')).length, 0, id + ' has no control');
  }
  const note = await openAt(t, 'OPT-0168');
  if (note) { assert.ok(!noteTexts(note).includes(OWNER_ONLY), 'notifications are the person\'s own'); }
  assert.strictEqual(writesOf(t).length, 0);
});
test('card: the agent\'s owner (a member) and an admin keep every control, with no sentence', async () => {
  for (const me of [OWNER_ME, ADMIN]) {
    const t = forMe(me);
    const mode = await openAt(t, 'OPT-0040');
    assert.strictEqual(controlsIn(mode).length > 0, true);
    assert.ok(!noteTexts(mode).includes(OWNER_ONLY));
    const compress = await openAt(t, 'OPT-0833');
    assert.ok(controlsIn(compress).some((e) => /Tidy memory now/.test(e.textContent)));
    assert.ok(!noteTexts(compress).includes(OWNER_ONLY));
  }
});
test('card: the identity-file and Records editors open read-only for a shared member (no Save, no New, no Delete), and write nothing', async () => {
  const mem = (id, name) => ({ id, kind: 'setting', name, home: 'Agent card > Memory', who: 'both', what: name + ' does a thing.' });
  const records = [mem('OPT-0021', 'Edit a record'), mem('OPT-0068', 'Personality notes'), mem('OPT-0069', 'Identity notes'), mem('OPT-0070', 'Notes'), mem('OPT-0071', 'Tool notes'), mem('OPT-0072', 'About you')];
  const t = forMe(SAM, { records });
  for (const id of ['OPT-0068', 'OPT-0069', 'OPT-0070', 'OPT-0071', 'OPT-0072']) {
    const row = await openAt(t, id);
    assert.deepStrictEqual(noteTexts(row), [OWNER_ONLY], id);
    const view = all(row, 'button').find((b) => b.textContent === 'View');
    assert.ok(view, id + ' can be read');
    view.click(); await flush();
    const ta = all(rowOf(t.card.el(), id), 'textarea')[0];
    assert.ok(ta && ta.getAttribute('readonly') === 'readonly', id + ' is read-only');
    assert.strictEqual(all(rowOf(t.card.el(), id), '.ac-save').length, 0, id + ' has no Save');
  }
  const rec = await openAt(t, 'OPT-0021');
  assert.deepStrictEqual(noteTexts(rec), [OWNER_ONLY]);
  const pick = sel(rec); pick.value = 'notes.md'; pick.dispatch('change'); await flush();
  const row = rowOf(t.card.el(), 'OPT-0021');
  assert.strictEqual(all(row, '.ac-new').length, 0, 'no New record');
  assert.strictEqual(all(row, '.ac-delete').length, 0, 'no Delete');
  assert.strictEqual(all(row, '.ac-save').length, 0, 'no Save');
  assert.ok(all(row, 'textarea')[0].getAttribute('readonly') === 'readonly');
  assert.strictEqual(writesOf(t).length, 0);
  // the owner of the same agent gets the editor as before
  const o = forMe(OWNER_ME, { records });
  const orow = await openAt(o, 'OPT-0068');
  assert.ok(all(orow, 'button').some((b) => b.textContent === 'Edit'));
  assert.ok(!all(orow, 'button').some((b) => b.textContent === 'View'));
});

// ---- 3. a stale page: the server's own sentence shows, once, where each of the eight calls fails --------------------------
const REFUSED = { success: false, ok: false, error: OWNER_ONLY, detail: OWNER_ONLY, code: 'owner_only' };
test('card: a 403 owner_only on PATCH, files PUT, records PUT and DELETE, compaction run shows the server\'s sentence exactly (no "error: detail" doubling)', async () => {
  // PATCH (patchAgent: the compaction row, an admin's page that is stale)
  const f = async () => ({ ok: false, status: 403, json: async () => REFUSED });
  const p = await C.patchAgent(f, 'harbor', { effort: 'high' }, 1000);
  assert.strictEqual(p.ok, false); assert.strictEqual(p.error, OWNER_ONLY);
  const onlyDetail = await C.patchAgent(async () => ({ ok: false, status: 403, json: async () => ({ detail: OWNER_ONLY }) }), 'harbor', {}, 1000);
  assert.strictEqual(onlyDetail.error, OWNER_ONLY, 'detail alone is shown too');
  // the others, through the real rows
  const mem = (id, name) => ({ id, kind: 'setting', name, home: 'Agent card > Memory', who: 'both', what: name + '.' });
  const records = [mem('OPT-0021', 'Edit a record'), mem('OPT-0068', 'Personality notes'), mem('OPT-0833', 'Compress now')];
  const t = setup({ me: ADMIN, records, state: { agents: sharedAgents(), failRoutes: { '/files/SOUL.md': { status: 403, json: REFUSED }, '/compaction/run': { status: 403, json: REFUSED } } } });
  const compress = await openAt(t, 'OPT-0833');
  all(compress, 'button').find((b) => /Tidy memory now/.test(b.textContent)).click(); await flush();
  const shown = (row) => [...all(row, '.ac-err'), ...all(row, '.ac-compress-msg')].map((e) => e.textContent).join(' | ');
  assert.ok(shown(rowOf(t.card.el(), 'OPT-0833')).includes(OWNER_ONLY), shown(rowOf(t.card.el(), 'OPT-0833')));
  assert.ok(!/Only this agent's owner or an admin can change it\.[^|]*Only this agent's/.test(shown(rowOf(t.card.el(), 'OPT-0833'))), 'said once');
  const soul = await openAt(t, 'OPT-0068');
  all(soul, 'button').find((b) => b.textContent === 'Edit').click(); await flush();
  const sr = rowOf(t.card.el(), 'OPT-0068'); all(sr, '.ac-save')[0].click(); await flush();
  assert.ok(all(rowOf(t.card.el(), 'OPT-0068'), '.ac-err').some((e) => e.textContent.includes(OWNER_ONLY)), 'SOUL.md save');
  const rec = await openAt(t, 'OPT-0021');
  const pick = sel(rec); pick.value = 'notes.md'; pick.dispatch('change'); await flush();
  t.state.failRoutes['/records/notes.md'] = { status: 403, json: REFUSED };   // the text is loaded; now the save is refused
  all(rowOf(t.card.el(), 'OPT-0021'), '.ac-save')[0].click(); await flush();
  assert.ok(all(rowOf(t.card.el(), 'OPT-0021'), '.ac-err').some((e) => e.textContent.includes(OWNER_ONLY)), 'records save');
  all(rowOf(t.card.el(), 'OPT-0021'), '.ac-delete')[0].click(); await flush();
  const errs = all(rowOf(t.card.el(), 'OPT-0021'), '.ac-err').map((e) => e.textContent);
  assert.ok(errs.length && errs.every((e) => e === OWNER_ONLY), 'records delete, said once: ' + JSON.stringify(errs));
});
test('card: the model, display-name and icon rows show body.error / detail of a refusal (send)', () => {
  assert.match(BASICS, /\(j && \(j\.error \|\| j\.message \|\| j\.detail\)\)/);
  for (const route of ["'/model', { model: value }", "'/display', { display }", "'/icon', { icon: str(value).trim() }"]) assert.ok(BASICS.includes(route), route);
  assert.match(MORE, /j\.detail !== String\(e\)/, 'plainError does not print the sentence twice');
  assert.match(CARD, /j\.error \|\| j\.detail \|\| j\.message/, 'patchAgent');
});

// ---- 4. the pages: every control consults the helper; the sentence is the same; each call surfaces the server's words ------
test('the sentence is the same on the card, the desktop page and the phone page', () => {
  assert.ok(CARD.includes('ownerOnly: "' + OWNER_ONLY + '"'));
  assert.ok(APP.includes('const OWNER_ONLY_TEXT = "' + OWNER_ONLY + '";'));
  assert.ok(MOB.includes('const OWNER_ONLY_TEXT = "' + OWNER_ONLY + '";'));
  assert.strictEqual(require('../lib/access.js').OWNER_ONLY_CHANGE, OWNER_ONLY, 'the hub says the same');
});
test('desktop page: the chat header\'s model and effort pickers, Auto and every model change consult canChangeAgent', () => {
  assert.match(fnText(APP, 'function ownerOnlyPaint('), /canChangeAgent\(chat\.agent\)[\s\S]*model-pick-[\s\S]*m\.disabled = locked[\s\S]*effort-pick-/);
  assert.match(fnText(APP, 'function ownerOnlyPaint('), /line\.textContent = locked \? OWNER_ONLY_TEXT/);
  assert.match(lineOf(APP, 'return `<select class="model-pick effort-pick"'), /isHubAdmin\(\) && canChangeAgent\(chat\.agent\) \? '' : ' disabled'/);
  assert.match(fnText(APP, 'async function applyModelChange('), /if \(!canChangeAgent\(chat\.agent\)\) \{ say\(OWNER_ONLY_TEXT\); return false; \}/);
  assert.match(fnText(APP, 'async function changeChatEffort('), /if \(!canChangeAgent\(chat\.agent\)\)[\s\S]*alert\(OWNER_ONLY_TEXT\)/);
  assert.match(fnText(APP, 'function paintAutoPick('), /ownerOnlyPaint\(chatId\)/);
  assert.match(fnText(APP, 'function refreshEffortPick('), /ownerOnlyPaint\(chat\.id\)/);
  assert.match(APP, /id="owner-only-line-\$\{chatId\}" hidden/);
  assert.match(INDEX, /\.owner-only-line \{/);
  assert.match(INDEX, /html\.mm-simple \.chat-container \.owner-only-line,/, 'Simple has no header pickers, so no line there; its card says it');
});
test('phone page: the chat header\'s model chooser, effort picker, Compress now and every model change consult canChangeAgent', () => {
  assert.match(fnText(MOB, 'async function fillModelPick('), /!isAdmin\(\) \|\| !canChangeAgent\(a\)/);
  assert.match(fnText(MOB, 'function fillEffortPick('), /sel\.disabled = !isAdmin\(\) \|\| !canChangeAgent\(a\)/);
  assert.match(fnText(MOB, 'async function applyModelChange('), /if \(!canChangeAgent\(a\)\) \{ say\(OWNER_ONLY_TEXT\); return false; \}/);
  assert.match(fnText(MOB, 'async function changeEffortFromPick('), /if \(!canChangeAgent\(a\)\)[\s\S]*toast\(OWNER_ONLY_TEXT\)/);
  assert.match(fnText(MOB, 'async function compressNow('), /if \(!canChangeAgent\(current\)\)[\s\S]*toast\(OWNER_ONLY_TEXT\)/);
  assert.match(fnText(MOB, 'function menuCompactPaint('), /canChangeAgent\(current\)[\s\S]*b\.disabled = locked[\s\S]*note\.textContent = locked \? OWNER_ONLY_TEXT/);
  assert.match(fnText(MOB, 'function toggleMenu('), /menuCompactPaint\(\)/);
  assert.match(MOBHTML, /<div id="menu-compact-note" class="chat-only menu-note" hidden><\/div>/);
});
test('the page that draws a control for the card\'s rows asks the card\'s own rule: renderRow, the editors and the records toolbar', () => {
  assert.match(CARD, /const sharedOnly = !canChangeAgent\(st\.agent, st\.me\) && def\.perPerson !== true/);
  assert.match(CARD, /else if \(sharedOnly\) \{ why = TEXT\.ownerOnly;/);
  assert.match(CARD, /canChange: canChangeAgent\(me\.agent, me\.me\)/, 'a row can ask ctx.canChange');
  assert.match(CARD, /inst\.roEditors\.has\(rec\.id\)/, 'saveEditor refuses a read-only editor');
  assert.match(MORE, /if \(!viewOnly\) bar\.appendChild\(make\)/);
  assert.match(MORE, /cur && !cur\.isNew && !viewOnly/);
  assert.match(BASICS, /perPerson: true/);
});
test('each page surfaces body.error / detail of a refused change (the model, Auto, effort and Compress now calls)', () => {
  for (const [label, src] of [['app.js', APP], ['mobile.js', MOB]]) {
    const h = fnText(src, 'function hubWhyRefused(');
    const fn = vm.runInNewContext('(' + h.replace('function hubWhyRefused', 'function') + ')');
    assert.strictEqual(fn(REFUSED, 403), OWNER_ONLY, label);
    assert.strictEqual(fn({ detail: OWNER_ONLY }, 403), OWNER_ONLY, label + ' detail alone');
    assert.strictEqual(fn(null, 500), 'HTTP 500', label + ' no body');
  }
  assert.match(APP, /Could not change the model: \$\{hubWhyRefused\(d, r\.status\)\}`\); return; \}\n        sel\.dataset\.model/, 'desktop Settings plan box');
  assert.match(APP, /say\(`Could not change the model: \$\{hubWhyRefused\(d, r\.status\)\}`\)/);
  assert.match(fnText(APP, 'async function setChatAuto('), /hubWhyRefused\(d, r\.status\)/);
  assert.match(fnText(APP, 'async function changeChatEffort('), /Could not change the effort: \$\{hubWhyRefused\(d, r\.status\)\}/);
  assert.match(MOB, /say\(`Could not change the model: \$\{hubWhyRefused\(d, r\.status\)\}`\)/);
  assert.match(fnText(MOB, 'async function setAgentAuto('), /hubWhyRefused\(d, r\.status\)/);
  assert.match(fnText(MOB, 'async function changeEffortFromPick('), /Could not change the effort: \$\{hubWhyRefused\(d, r\.status\)\}/);
  assert.match(fnText(MOB, 'async function compressNow('), /Could not start: \$\{hubWhyRefused\(d, r\.status\)\}/);
});
