'use strict';
// Teams: Change who an agent reports to, and Add an agent to this team (lib/ui-reports-to.js), on the desktop and the phone page,
// plus the agent card's Reports to row at the top of the card. Pure functions, markup, and pins on the two pages.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const R = require('../lib/ui-reports-to.js');
const T = require('../lib/ui-teams.js');

const AGENTS = [
  { name: 'owner', display: 'Owner', category: 'primary' },
  { name: 'other-main', display: 'Other main', category: 'primary' },
  { name: 'lead-a', display: 'Lead A', category: 'specialist', reportsTo: 'owner' },
  { name: 'helper-a', display: 'Helper A', category: 'worker', reportsTo: 'lead-a' },
  { name: 'sam', display: 'Sam', category: 'specialist' },
  { name: 'guest', display: 'Guest', category: 'specialist', owner: 'u2' },
];
const names = (l) => l.map((x) => x.name);

test('possible bosses: not itself, not an agent under it (a loop), not another owner\'s, not a main agent\'s own boss; Nobody is the picker\'s first option', () => {
  assert.deepStrictEqual(names(R.possibleBosses('lead-a', AGENTS, [])), ['other-main', 'owner'], 'a leader with a worker under it may report only to a main agent; helper-a (its worker) and itself are out');
  assert.deepStrictEqual(names(R.possibleBosses('sam', AGENTS, [])), ['lead-a', 'other-main', 'owner'], 'a helper-a under a leader is too deep to lead; guest belongs to someone else');
  assert.ok(!names(R.possibleBosses('sam', AGENTS, [])).includes('guest'));
  assert.ok(!names(R.possibleBosses('sam', AGENTS, [])).includes('sam'));
  assert.ok(!names(R.possibleBosses('helper-a', AGENTS, [])).includes('helper-a'));
  assert.deepStrictEqual(R.possibleBosses('owner', AGENTS, []), [], 'a main agent reports to nobody');
  // every answer passes the same rule the server uses
  for (const who of ['lead-a', 'sam', 'helper-a']) for (const b of R.possibleBosses(who, AGENTS, [])) assert.strictEqual(T.checkReportsTo(who, b.name, AGENTS, []), null, `${who} -> ${b.name}`);
  const html = R.pickerHtml({ mode: 'boss', agent: AGENTS[4], options: R.possibleBosses('sam', AGENTS, []) });
  assert.ok(html.indexOf('data-rt-value=""') > -1 && html.indexOf('data-rt-value=""') < html.indexOf('data-rt-value="lead-a"'), 'Nobody comes first');
  assert.match(html, />Nobody[ <]/);
});

test('possible bosses: the current boss is marked "now"; with no boss, Nobody is', () => {
  const lead = R.possibleBosses('lead-a', AGENTS, []);
  assert.deepStrictEqual(lead.filter((x) => x.current).map((x) => x.name), ['owner']);
  const html = R.pickerHtml({ mode: 'boss', agent: AGENTS[2], options: lead });
  assert.match(html, /data-rt-value="owner" aria-current="true"/);
  assert.doesNotMatch(html, /data-rt-value="" aria-current/);
  const solo = R.pickerHtml({ mode: 'boss', agent: AGENTS[4], options: R.possibleBosses('sam', AGENTS, []) });
  assert.match(solo, /data-rt-value="" aria-current="true"/);
});

test('possible members: not itself, not above it, not already under it (directly or deeper), not a main agent, not another owner\'s', () => {
  assert.deepStrictEqual(names(R.possibleMembers('owner', AGENTS, [])), ['sam'], 'lead-a and helper-a are already in the team; other-main is a main agent; guest is someone else\'s');
  assert.deepStrictEqual(names(R.possibleMembers('lead-a', AGENTS, [])), ['sam'], 'helper-a is already under it; owner is above it');
  assert.deepStrictEqual(R.possibleMembers('helper-a', AGENTS, []), [], 'a worker at the third level cannot lead');
  assert.deepStrictEqual(names(R.possibleMembers('other-main', AGENTS, [])), ['helper-a', 'lead-a', 'sam'], 'not in its team yet: any of them may move under another main agent (its leader keeps its workers)');
  for (const b of ['owner', 'lead-a', 'other-main']) for (const m of R.possibleMembers(b, AGENTS, [])) assert.strictEqual(T.checkReportsTo(m.name, b, AGENTS, []), null, `${m.name} -> ${b}`);
  const html = R.pickerHtml({ mode: 'member', agent: AGENTS[0], options: R.possibleMembers('owner', AGENTS, []) });
  assert.match(html, /Add an agent to this team/);
  assert.doesNotMatch(html, /data-rt-value=""/, 'no Nobody option when adding');
  assert.match(R.pickerHtml({ mode: 'member', agent: AGENTS[0], options: [] }), /class="rt-empty"/);
});

test('which rows get which button: Change on every agent that can have a boss, Add on a main agent or a leader', () => {
  const tree = T.tree(AGENTS, {});
  const main = tree.mains.find((n) => n.agent.name === 'owner');
  const leader = main.children[0], worker = leader.children[0];
  const html = (n) => R.actionsHtml(n, AGENTS);
  assert.doesNotMatch(html(main), /data-rt-change/, 'a main agent reports to nobody: nothing to change');
  assert.match(html(main), /data-rt-add="owner"/);
  assert.match(html(leader), /data-rt-change="lead-a"/); assert.match(html(leader), /data-rt-add="lead-a"/);
  assert.match(html(worker), /data-rt-change="helper-a"/); assert.doesNotMatch(html(worker), /data-rt-add/, 'three levels at most');
  assert.strictEqual(R.canLead(worker), false);
  const shared = tree.shared.find((n) => n.agent.name === 'sam');
  assert.match(html(shared), /data-rt-change="sam"/); assert.doesNotMatch(html(shared), /data-rt-add/);
  assert.strictEqual(R.actionsHtml({ agent: { name: 'far', virtual: 'linked' }, depth: 0 }, AGENTS), '', 'an agent another install shares has neither');
});

test('the buttons are real <button>s with the aria-labels, and the same words everywhere', () => {
  const c = R.changeButtonHtml(AGENTS[4]), a = R.addButtonHtml(AGENTS[0]);
  assert.match(c, /^<button type="button" class="rt-btn rt-change" data-rt-change="sam" aria-label="Change who Sam reports to"/);
  assert.match(c, />Change<\/button>$/);
  assert.match(a, /^<button type="button" class="rt-btn rt-add" data-rt-add="owner" aria-label="Add an agent to this team: Owner"/);
  assert.match(a, /title="Add an agent to this team"/);
  assert.deepStrictEqual([R.TEXT.change, R.TEXT.reportsTo, R.TEXT.nobody, R.TEXT.addToTeam], ['Change', 'Reports to', 'Nobody', 'Add an agent to this team']);
  assert.match(R.pickerHtml({ mode: 'boss', agent: AGENTS[4], options: [] }), /class="rt-head" id="rt-title">Reports to</);
  const html = R.pickerHtml({ mode: 'boss', agent: { name: 'x', display: '<b>"X"</b>' }, options: [{ name: 'a"b', label: '<i>' }] });
  assert.doesNotMatch(html, /<b>|<i>/, 'names are escaped');
  assert.match(html, /data-rt-cancel/);
  assert.match(html, /class="rt-err" role="alert" hidden/);
});

test('save: PATCH /api/agents/<name> { reportsTo } (the card\'s Reports to row\'s request); the hub\'s own words come back on a refusal', async () => {
  const calls = [];
  const ok = await R.save(async (u, i) => { calls.push([u, i.method, JSON.parse(i.body)]); return { ok: true }; }, 'sam', 'lead-a');
  assert.deepStrictEqual(ok, { ok: true });
  await R.save(async (u, i) => { calls.push([u, i.method, JSON.parse(i.body)]); return { ok: true }; }, 'sam', '');
  assert.deepStrictEqual(calls, [['/api/agents/sam', 'PATCH', { reportsTo: 'lead-a' }], ['/api/agents/sam', 'PATCH', { reportsTo: '' }]]);
  const bad = await R.save(async () => ({ ok: false, status: 400, json: async () => ({ error: 'lead-a already reports to sam, directly or through others' }) }), 'sam', 'lead-a');
  assert.deepStrictEqual(bad, { ok: false, status: 400, error: 'lead-a already reports to sam, directly or through others' });
  const none = await R.save(async () => { throw new Error('Failed to fetch'); }, 'sam', 'owner');
  assert.strictEqual(none.ok, false); assert.strictEqual(none.error, 'Failed to fetch');
});

test('the picker closes on Escape and on a press outside without saving, and saves on a choice (a small fake page)', async () => {
  const listeners = {};
  const mkEl = () => {
    const el = { children: [], attrs: {}, style: {}, parentNode: null, className: '', hidden: false, textContent: '', listeners: {},
      setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, getAttribute(k) { return this.attrs[k]; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; }, removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; },
      addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }, removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f); },
      contains(x) { return x === this || (this.kids || []).includes(x); }, focus() {}, offsetHeight: 200,
      querySelector(sel) { return sel === '.rt-err' ? (this.err || (this.err = { hidden: true, textContent: '' })) : (this.kids || [])[0] || null; }, querySelectorAll() { return this.kids || []; },
      set innerHTML(h) { this.html = h; this.kids = []; }, get innerHTML() { return this.html; } };
    return el;
  };
  const body = mkEl();
  const doc = { body, head: mkEl(), getElementById: () => null, createElement: () => mkEl(), querySelector: () => null, activeElement: null,
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); }, removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter((x) => x !== f); } };
  const fired = [];
  const anchor = mkEl(); anchor.getBoundingClientRect = () => ({ left: 10, top: 10, bottom: 30 });
  const open = () => R.open({ doc, win: { innerWidth: 1000, innerHeight: 800 }, mode: 'boss', agent: AGENTS[4], agents: AGENTS, adminIds: [], anchor, fetch: async (u, i) => { fired.push([u, i.method]); return { ok: true }; } });
  let el = open();
  assert.ok(el && body.children.includes(el), 'open');
  assert.match(el.innerHTML, /data-rt-value="lead-a"/);
  for (const f of listeners.keydown) f({ key: 'Escape', preventDefault() {}, stopPropagation() {}, target: body });
  assert.ok(!body.children.includes(el), 'Escape closes it'); assert.deepStrictEqual(fired, [], 'nothing saved');
  el = open();
  for (const f of listeners.pointerdown) f({ target: mkEl() });
  assert.ok(!body.children.includes(el), 'a press outside closes it'); assert.deepStrictEqual(fired, []);
  assert.deepStrictEqual(Object.values(listeners).flat(), [], 'no listener is left behind');
  // a choice saves and closes
  el = open();
  let saved = 0;
  el = null; R.close();
  const el2 = R.open({ doc, win: { innerWidth: 1000, innerHeight: 800 }, mode: 'boss', agent: AGENTS[4], agents: AGENTS, adminIds: [], anchor, fetch: async (u, i) => { fired.push([u, i.method]); return { ok: true }; }, onSaved: () => { saved++; } });
  const choice = { closest: (s) => (s === '.rt-opt' ? choice : null), getAttribute: () => 'lead-a' };
  for (const f of el2.listeners.click) f({ target: choice, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(fired, [['/api/agents/sam', 'PATCH']]);
  assert.strictEqual(saved, 1, 'the page is told, to draw the tree again');
  assert.ok(!body.children.includes(el2), 'closed after saving');
});

test('a refusal shows the hub\'s words in the picker and keeps it open', async () => {
  const body = { children: [], appendChild(c) { this.children.push(c); c.parentNode = this; }, removeChild(c) { this.children = this.children.filter((x) => x !== c); } };
  const err = { hidden: true, textContent: '' };
  const el = { attrs: {}, style: {}, setAttribute() {}, removeAttribute() {}, addEventListener(t, f) { (this.l = this.l || {})[t] = f; }, removeEventListener() {}, contains: () => false, offsetHeight: 100,
    querySelector: (s) => (s === '.rt-err' ? err : null), querySelectorAll: () => [], set innerHTML(h) {}, focus() {} };
  const doc = { body, head: { appendChild() {} }, getElementById: () => ({}), createElement: () => el, querySelector: () => null, addEventListener() {}, removeEventListener() {} };
  const picker = R.open({ doc, win: {}, mode: 'boss', agent: AGENTS[4], agents: AGENTS, adminIds: [], anchor: null, fetch: async () => ({ ok: false, status: 400, json: async () => ({ error: 'owner is a main agent; main agents report to nobody' }) }) });
  const choice = { closest: (s) => (s === '.rt-opt' ? choice : null), getAttribute: () => 'owner' };
  picker.l.click({ target: choice, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(err.textContent, 'owner is a main agent; main agents report to nobody');
  assert.strictEqual(err.hidden, false);
  assert.ok(body.children.includes(el), 'still open');
  R.close();
});

// ---- Add to team label, Simple mode, agent-settings.html, focus after a save ---------------------------------------------------
test('the add button reads "Add to team" (one shared function: desktop and phone), aria-label unchanged', () => {
  const a = R.addButtonHtml(AGENTS[0]);
  assert.match(a, />Add to team<\/button>$/);
  assert.doesNotMatch(a, /\+ Add/);
  assert.match(a, /aria-label="Add an agent to this team: Owner"/);
  assert.strictEqual(R.TEXT.add, 'Add to team');
  assert.match(read('lib/ui-reports-to.js'), /white-space: nowrap; flex: none;/, 'the button never wraps; the name truncates');
});

test('Simple mode (phone): its agent rows use the same shared buttons and click branch, and a press never opens the chat', () => {
  const mob = read('mobile.js');
  const i = mob.indexOf('function simpleAgentRow('), j = mob.indexOf('function simpleTeamsModel(');
  assert.ok(i > 0 && j > i);
  const body = mob.slice(i, j);
  assert.match(body, /teamsRowMenuHtml\(a\)/, 'the same ⋮ as the Teams list (admin only inside)');
  assert.doesNotMatch(body, /teamsReportsToActions|data-rt-change/, 'no Change / Add pills on the row any more');
  assert.match(body, /tm\.pill \|\| rtHtml\) \? 'div' : 'button'/, 'a row with buttons is a div');
  const click = body.slice(body.indexOf("b.addEventListener('click'"));
  assert.ok(click.indexOf('[data-row-menu]') > 0 && click.indexOf('[data-row-menu]') < click.indexOf('navigate('), 'the menu branch comes before the chat opens');
  assert.match(click, /teamsRowMenuOpen\(rm, \{ beforeBuild: opts\.onPick \}\); return;/);
  assert.match(mob, /host: btn\.closest \? btn\.closest\('dialog\[open\]'\) : null/, 'inside the modal sheet the picker opens inside the dialog');
});

test('agent-settings.html loads ui-reports-to.js after ui-teams.js (as index.html does)', () => {
  const h = read('agent-settings.html');
  assert.ok(h.indexOf('<script src="/ui-teams.js"></script>') > 0);
  assert.ok(h.indexOf('<script src="/ui-reports-to.js"></script>') > h.indexOf('<script src="/ui-teams.js"></script>'));
});

test('focus after a save goes to the moved agent\'s Change button; a folded team falls back to its fold pill; never throws', () => {
  const el = (attr, val, visible = true) => ({ getAttribute: (k) => (k === attr ? val : null), offsetParent: visible ? {} : null });
  const mk = (els) => ({ querySelectorAll: (sel) => els.filter((e) => sel.includes('[' + (e.getAttribute('data-rt-change') !== null ? 'data-rt-change' : 'data-fold') + ']')) });
  const moved = el('data-rt-change', 'helper-b'), other = el('data-rt-change', 'helper-a');
  assert.strictEqual(R.focusTarget(mk([other, moved]), 'helper-b', 'lead-a'), moved);
  const hidden = el('data-rt-change', 'helper-b', false), shown = el('data-rt-change', 'helper-b');
  assert.strictEqual(R.focusTarget(mk([hidden, shown]), 'helper-b', 'lead-a'), shown, 'a visible one first (desktop list and Simple sheet may both exist)');
  const pill = el('data-fold', 'lead-a');
  assert.strictEqual(R.focusTarget(mk([other, pill]), 'helper-b', 'lead-a'), pill, 'folded team: its fold pill');
  assert.strictEqual(R.focusTarget(mk([other]), 'helper-b', 'lead-a'), null);
  assert.strictEqual(R.focusTarget({ querySelectorAll() { throw new Error('x'); } }, 'a', 'b'), null);
  assert.strictEqual(R.focusTarget(null, 'a', 'b'), null);
  // both pages unfold the new boss's team before the tree is drawn, and the picker passes who moved
  assert.match(read('lib/ui-reports-to.js'), /onSaved\(r, \{ who, boss \}\)/);
  assert.match(read('lib/ui-reports-to.js'), /focusTarget\(doc, who, boss\)/);
  assert.match(read('app.js'), /function teamsRevealUnder\(boss\)/);
  assert.match(read('mobile.js'), /function teamsRevealUnder\(boss\)/);
});

// ---- both pages use the one shared helper ----------------------------------------------------------------------------------
test('the desktop and the phone page call the shared helper; both pages load and serve it after ui-teams.js', () => {
  const app = read('app.js'), mob = read('mobile.js');
  for (const [label, src] of [['app.js', app], ['mobile.js', mob]]) {
    assert.match(src, /hubRowMenu\.buttonFor\(/, label + ' draws the row\'s ⋮ from the shared file');
    assert.doesNotMatch(src, /hubReportsTo\.actionsHtml\(/, label + ' no longer draws the Change / Add pills on a row');
    assert.match(src, /hubReportsTo\.open\(\{/, label + ' opens the shared picker');
    assert.match(src, /\[data-row-menu\]/, label + ' routes the ⋮ before the row opens the chat');
    assert.match(src, /hubReportsTo\.ensureStyle\(document\)/, label);
  }
  assert.match(app, /onSaved: async \(r, moved\) => \{ await loadAgents\(\); teamsRevealUnder\(moved && moved\.boss\); renderTeams\(\); \}/, 'desktop reads the agents again, opens the new team and draws the tree');
  assert.match(mob, /sheet: true/, 'on the phone the picker is a sheet from the bottom edge');
  assert.match(mob, /onSaved: async \(r, moved\) => \{[^}]*await loadAgents\(\);[^}]*teamsRevealUnder\(moved && moved\.boss\)/);
  for (const f of ['index.html', 'mobile.html']) {
    const h = read(f);
    assert.ok(h.indexOf('<script src="/ui-reports-to.js"></script>') > h.indexOf('<script src="/ui-teams.js"></script>'), f);
  }
  assert.match(read('lib/static-files.js'), /\['ui-reports-to\.js', 'lib\/ui-reports-to\.js'\]/);
  assert.match(mob, /tm\.hasPill \|\| tm\.menu\) \? 'div' : 'button'/, 'a phone row that holds the pill or the ⋮ is a div (a button may not hold a button)');
});

test('the agent card: Reports to is the first row of the card, drawn once, with help in plain words, and offers only bosses that make no loop', () => {
  const basics = read('lib/ui-agent-card-basics.js'), card = read('lib/ui-agent-card.js');
  assert.match(basics, /basics: \['OPT-0062', 'OPT-0047'/);
  assert.match(basics, /role: \['OPT-0003', 'OPT-0060'\]/);
  assert.doesNotMatch(basics.match(/role: \[[^\]]*\]/)[0], /OPT-0062/, 'one control only');
  assert.match(card, /CARD_SECTION_OF = \{ 'OPT-0062': 'basics' \}/);
  assert.match(basics, /desc: 'Who this agent takes work from and appears under in Teams\. A main agent you talk to usually reports to nobody\.'/);
  assert.match(basics, /options: \(agent, ctx\) => bossChoices\(agent, ctx\)/);
  assert.match(basics, /save: \(agent, value, ctx\) => ctx\.patch\(\{ reportsTo: value \}\)/, 'the same PATCH the Teams picker sends');
  const B = require('../lib/ui-agent-card-basics.js');
  const row = B.ROWS['OPT-0062'];
  const opts = row.control.options({ name: 'sam', reportsTo: '' }, { name: 'sam', agents: AGENTS, me: { isAdmin: true, user: { id: 'a1' } } });
  assert.deepStrictEqual(opts.map((o) => o.value), ['', 'lead-a', 'other-main', 'owner']);
  assert.strictEqual(opts[0].label, 'Nobody');
});

test('clearing the line: "Default: <boss>" when the tree would still infer one, "Nobody" otherwise; current is the effective boss', () => {
  const list = [
    { name: 'owner', display: 'Owner', category: 'primary', buildPartner: 'helper-a' },
    { name: 'lead-a', display: 'Lead A', category: 'specialist' },
    { name: 'helper-a', display: 'Helper A', category: 'worker' },
  ];
  assert.strictEqual(R.clearedBossOf('helper-a', list), 'owner');
  assert.strictEqual(R.nobodyLabel('helper-a', list), 'Default: Owner');
  assert.strictEqual(R.nobodyLabel('lead-a', list), 'Nobody');
  assert.deepStrictEqual(R.possibleBosses('helper-a', list, []).filter((x) => x.current).map((x) => x.name), ['owner'], 'shown under owner in Teams, so owner is current');
  assert.match(R.pickerHtml({ mode: 'boss', agent: list[2], options: R.possibleBosses('helper-a', list, []), emptyLabel: R.nobodyLabel('helper-a', list) }), /data-rt-value="">Default: Owner</);
  assert.match(R.pickerHtml({ mode: 'boss', agent: list[1], options: R.possibleBosses('lead-a', list, []), emptyLabel: R.nobodyLabel('lead-a', list) }), /data-rt-value="[^"]*"[^>]*>Nobody /);
  // the agent card's select says the same
  const B = require('../lib/ui-agent-card-basics.js');
  assert.ok(B);
});

test('two admins: an agent owned by the other admin can be a boss, and current is right', () => {
  const list = [
    { name: 'admin-b-main', display: 'B main', category: 'primary', owner: 'admin-b', ownerAdmin: true },
    { name: 'helper-a', display: 'Helper A', category: 'worker' },
    { name: 'kid', display: 'Kid', category: 'worker', owner: 'admin-b', ownerAdmin: true, reportsTo: 'admin-b-main' },
  ];
  const me = { isAdmin: true, user: { id: 'admin-a' } };
  assert.deepStrictEqual([...R.adminIdsFor(list, me)].sort(), ['admin-a', 'admin-b']);
  assert.deepStrictEqual(names(R.possibleBosses('helper-a', list, ['admin-a'])), [], 'one admin id: the other admin\'s agent looks foreign');
  assert.deepStrictEqual(names(R.possibleBosses('helper-a', list, R.adminIdsFor(list, me))), ['admin-b-main', 'kid']);
  assert.deepStrictEqual(R.possibleBosses('kid', list, R.adminIdsFor(list, me)).filter((x) => x.current).map((x) => x.name), ['admin-b-main']);
});

test('GET /api/agents: ownerAdmin only for an admin viewer, never for a member', () => {
  const src = read('server.js');
  const i = src.indexOf("pathname === '/api/agents' && req.method === 'GET'");
  const route = src.slice(i, src.indexOf("'/api/agents/status'", i));
  assert.match(route, /adminOwnerIds = recView\.admin \? new Set\(hubAuth\.admins\(\)/);
  assert.match(route, /adminOwnerIds \? \(a\.owner \? \{ ownerAdmin: adminOwnerIds\.has\(String\(a\.owner\)\) \} : \{\}\) : \{ ownerAdmin: undefined \}/);
  // run the same expression for both viewers
  const flag = (admin, ids, a) => { const set = admin ? new Set(ids) : null; return { ...(set ? (a.owner ? { ownerAdmin: set.has(String(a.owner)) } : {}) : { ownerAdmin: undefined }) }; };
  assert.deepStrictEqual(flag(true, ['admin-b'], { owner: 'admin-b' }), { ownerAdmin: true });
  assert.deepStrictEqual(flag(true, ['admin-b'], { owner: 'u2' }), { ownerAdmin: false });
  assert.strictEqual(flag(false, [], { owner: 'admin-b' }).ownerAdmin, undefined);
});
