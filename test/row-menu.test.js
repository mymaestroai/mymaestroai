'use strict';
// The ⋮ menu at the end of an agent row (lib/ui-row-menu.js): the items, the button, the open menu's keys and focus, and pins on the two pages.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const M = require('../lib/ui-row-menu.js');

const AGENTS = [
  { name: 'owner', display: 'Owner', category: 'primary' },
  { name: 'lead_a', display: 'Lead A', category: 'specialist', reportsTo: 'owner' },
  { name: 'helper_a', display: 'Helper A', category: 'worker', reportsTo: 'lead_a' },
  { name: 'loner', display: 'Loner', category: 'specialist' },
  { name: 'peer', display: 'Peer', category: 'specialist', virtual: 'linked' },
];
const get = (n) => AGENTS.find((a) => a.name === n);
const ids = (n, ctx) => M.itemsFor(get(n), AGENTS, ctx).map((i) => i.id);
const ADMIN = { isAdmin: true };

test('a main agent: Add an agent to this team, no Change (main agents report to nobody); Build team only when the page says so', () => {
  assert.deepStrictEqual(ids('owner', ADMIN), ['add']);
  assert.deepStrictEqual(ids('owner', { isAdmin: true, canBuild: true }), ['add', 'build']);
  const b = M.itemsFor(get('owner'), AGENTS, { isAdmin: true, canBuild: true, building: true }).find((i) => i.id === 'build');
  assert.strictEqual(b.disabled, true, 'Build team is not pressable while it runs');
});

test('a leader with members: Change and Add an agent to this team, in that order', () => {
  assert.deepStrictEqual(ids('lead_a', ADMIN), ['change', 'add']);
  assert.deepStrictEqual(M.itemsFor(get('lead_a'), AGENTS, ADMIN).map((i) => i.label), ['Change who it reports to', 'Add an agent to this team']);
});

test('a plain worker: Change only, never Add an agent to this team (nobody reports to it)', () => {
  assert.deepStrictEqual(ids('helper_a', ADMIN), ['change']);
  assert.deepStrictEqual(ids('loner', ADMIN), ['change']);
});

test('a linked agent (another install) has nothing to change or add to', () => {
  assert.deepStrictEqual(ids('peer', { isAdmin: true, canBuild: false }), []);
});

test('a viewer who is not an admin gets no admin-only item, so no ⋮ at all', () => {
  for (const n of ['owner', 'lead_a', 'helper_a', 'loner']) {
    assert.deepStrictEqual(ids(n, { isAdmin: false, canBuild: true }), [], n);
    assert.deepStrictEqual(ids(n, undefined), [], n + ' with no context');
    assert.strictEqual(M.buttonFor(get(n), AGENTS, { isAdmin: false }), '');
  }
  for (const i of M.itemsFor(get('lead_a'), AGENTS, ADMIN)) assert.strictEqual(i.adminOnly, true);
});

test('the order is fixed and the same for every agent: change, add, build', () => {
  const order = ['change', 'add', 'build'];
  for (const n of ['owner', 'lead_a', 'helper_a', 'loner']) {
    const got = ids(n, { isAdmin: true, canBuild: true });
    assert.deepStrictEqual(got, order.filter((x) => got.includes(x)), n);
  }
  assert.deepStrictEqual(M.itemsFor(null, AGENTS, ADMIN), []);
});

test('the ⋮ is a real button: type=button, aria-label "Options for <display name>", title "Options", escaped', () => {
  const h = M.buttonHtml(get('lead_a'));
  assert.match(h, /^<button type="button" class="row-menu-btn" data-row-menu="lead_a"/);
  assert.match(h, /aria-label="Options for Lead A"/);
  assert.match(h, /title="Options"/);
  assert.match(h, />\u22EE<\/button>$/);
  const odd = M.buttonHtml({ name: 'x"y', display: '<b>Q</b>' });
  assert.ok(!odd.includes('<b>') && !odd.includes('x"y'));
  assert.strictEqual(M.buttonFor(get('lead_a'), AGENTS, ADMIN), h);
  assert.match(M.menuHtml(get('lead_a'), M.itemsFor(get('lead_a'), AGENTS, ADMIN)), /<button type="button" role="menuitem" class="row-menu-item" data-row-menu-item="change">Change who it reports to<\/button>/);
  assert.match(read('lib/ui-row-menu.js'), /\.row-menu-btn \{[^}]*width: 32px; height: 32px;/, 'a 32x32 tap target');
});

// A small fake page: enough to open the menu and press keys.
function fakePage() {
  const listeners = {};
  const mk = (tag) => {
    const el = { tag, className: '', attrs: {}, style: {}, children: [], parentNode: null, items: [], isConnected: true,
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; }, removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; },
      addEventListener(t, f) { (this.l = this.l || {})[t] = f; }, removeEventListener() {},
      contains(x) { return x === this || this.children.some((c) => c === x || (c.contains && c.contains(x))); },
      closest(sel) { return sel === '.row-menu-item' && this.className === 'row-menu-item' ? this : null; },
      querySelectorAll(sel) { return sel.startsWith('.row-menu-item') ? this.items.slice() : []; },
      focus() { doc.activeElement = this; }, getBoundingClientRect: () => ({ left: 100, right: 132, top: 10, bottom: 42 }),
      set innerHTML(h) { this.items = (h.match(/data-row-menu-item="(\w+)"/g) || []).map((m) => { const b = mk('button'); b.className = 'row-menu-item'; b.attrs['data-row-menu-item'] = m.match(/"(\w+)"/)[1]; b.parentNode = this; return b; }); this.children = this.items.slice(); } };
    return el;
  };
  const body = mk('body');
  const doc = { body, head: mk('head'), activeElement: null, getElementById: () => ({}), createElement: mk,
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); }, removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter((x) => x !== f); } };
  const anchor = mk('button'); anchor.attrs['aria-expanded'] = 'false';
  return { doc, body, anchor, listeners, mk };
}

test('open: a popover under the ⋮; Escape and a press outside close it without acting; focus goes back to the ⋮; no listener is left behind', () => {
  const p = fakePage(); const ran = [];
  const run = { change: () => ran.push('change'), add: () => ran.push('add'), build: () => ran.push('build') };
  const open = () => M.open({ doc: p.doc, win: { innerWidth: 1000, innerHeight: 800 }, anchor: p.anchor, agent: get('lead_a'), agents: AGENTS, ctx: ADMIN, run });
  let el = open();
  assert.ok(el && p.body.children.includes(el));
  assert.strictEqual(el.getAttribute('data-row-menu-for'), 'lead_a');
  assert.strictEqual(p.anchor.getAttribute('aria-expanded'), 'true');
  assert.doesNotMatch(el.className, /sheet/, 'a popover');
  assert.strictEqual(p.doc.activeElement, el.items[0], 'the first item has focus');
  p.doc.activeElement = null;
  for (const f of p.listeners.keydown) f({ key: 'Escape', preventDefault() {}, stopPropagation() {}, target: el.items[0] });
  assert.ok(!p.body.children.includes(el), 'Escape closes it');
  assert.strictEqual(p.doc.activeElement, p.anchor, 'focus back on the ⋮');
  assert.strictEqual(p.anchor.getAttribute('aria-expanded'), 'false');
  el = open(); p.doc.activeElement = null;
  for (const f of p.listeners.pointerdown) f({ target: p.mk('div') });
  assert.ok(!p.body.children.includes(el), 'a press outside closes it');
  assert.strictEqual(p.doc.activeElement, p.anchor);
  assert.deepStrictEqual(ran, [], 'nothing was done');
  assert.deepStrictEqual(Object.values(p.listeners).flat(), []);
  assert.strictEqual(open() && M.open({ doc: p.doc, anchor: p.anchor, agent: get('lead_a'), agents: AGENTS, ctx: ADMIN, run }), null, 'a second press on the ⋮ closes it');
});

test('open: arrow keys move between the items, Enter (a click) runs the item, as a bottom sheet inside a dialog host', () => {
  const p = fakePage(); const ran = [];
  const host = p.mk('dialog');
  const el = M.open({ doc: p.doc, win: {}, anchor: p.anchor, agent: get('lead_a'), agents: AGENTS, ctx: ADMIN, sheet: true, host,
    run: { change: (a) => ran.push(['change', a]), add: (a) => ran.push(['add', a]) } });
  assert.ok(host.children.includes(el), 'inside the open dialog');
  assert.match(el.className, /row-menu-sheet/);
  assert.ok(host.children.some((c) => c.className === 'row-menu-back'), 'with a backdrop');
  const [a, b] = el.items;
  const key = (k) => { let stopped = false; for (const f of p.listeners.keydown) f({ key: k, preventDefault() { stopped = true; }, stopPropagation() {}, target: p.doc.activeElement }); return stopped; };
  assert.strictEqual(p.doc.activeElement, a);
  assert.ok(key('ArrowDown')); assert.strictEqual(p.doc.activeElement, b);
  assert.ok(key('ArrowDown')); assert.strictEqual(p.doc.activeElement, a, 'wraps');
  assert.ok(key('ArrowUp')); assert.strictEqual(p.doc.activeElement, b);
  el.l.click({ target: b, preventDefault() {}, stopPropagation() {} });
  assert.deepStrictEqual(ran, [['add', p.anchor]], 'the item runs with the ⋮ as the anchor');
  assert.ok(!host.children.includes(el), 'the menu closed');
  assert.strictEqual(host.children.length, 0, 'and its backdrop');
});

test('open: nothing to offer opens nothing', () => {
  const p = fakePage();
  assert.strictEqual(M.open({ doc: p.doc, anchor: p.anchor, agent: get('peer'), agents: AGENTS, ctx: ADMIN, run: {} }), null);
  assert.strictEqual(p.body.children.length, 0);
});

// ---- the two pages ------------------------------------------------------------------------------------------------------
const slice = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i > 0 && j > i, a); return src.slice(i, j); };

test('desktop Teams row: the ⋮ replaces the Change / Add pills; the fold pill and the "!" stay; the ⋮ never opens the chat', () => {
  const app = read('app.js');
  const row = slice(app, 'function teamsRowHtml(', 'function teamsRowMenuCtx(');
  assert.match(row, /teamsRowMenuHtml\(a\)/);
  assert.doesNotMatch(row, /teamsReportsToActions|actionsHtml|rt-change|rt-add/);
  assert.match(row, /teamsPillHtml\(/, 'the fold pill stays (navigation)');
  assert.match(row, /refusalsMarkHtml\(a, true\)/, 'the red "!" stays (status)');
  assert.doesNotMatch(app, /hubReportsTo\.actionsHtml\(/);
  assert.match(app, /hubRowMenu\.buttonFor\(a, AGENTS, teamsRowMenuCtx\(a\)\)/);
  const click = slice(app, 'function teamsClick(e)', 'const fold = t.closest');
  assert.match(click, /t\.closest\('\[data-row-menu\]'\)/);
  assert.match(click, /e\.stopPropagation\(\); teamsRowMenuOpen\(rowMenuBtn\); return;/);
  const open = slice(app, 'function teamsRowMenuOpen(', 'function teamsReportsToOpen(');
  assert.match(open, /change: \(a\) => teamsReportsToOpen\(a, 'boss'\)/);
  assert.match(open, /add: \(a\) => teamsReportsToOpen\(a, 'member'\)/);
  assert.match(open, /build: \(a\) => buildTeamStart\(agent\.name/);
  assert.doesNotMatch(open, /sheet: true/, 'a popover on the desktop');
  assert.match(open, /dialog\[open\]/, 'inside an open dialog when there is one');
  const key = slice(app, "list.addEventListener('keydown'", 'sidebarViewSet(sidebarViewStored()');
  assert.match(key, /classList\.contains\('teams-row'\)/, 'the row\'s key handler only reacts to the row itself, never the ⋮ inside it');
});

test('phone Teams and list rows: the ⋮ replaces the pills, the row is a div role=button, the ⋮ goes before the chat branch', () => {
  const mob = read('mobile.js');
  const trow = slice(mob, 'function teamsRowHtml(r, secKey)', 'function teamsRowMenuCtx(');
  assert.match(trow, /teamsRowMenuHtml\(a\)/);
  assert.doesNotMatch(trow, /teamsReportsToActions|actionsHtml|rt-change|rt-add/);
  assert.match(trow, /tm-pill-btn/, 'the fold pill stays');
  const arow = slice(mob, 'function agentRowHtml(a, opts)', '// ── Build Team (admins)');
  assert.match(arow, /tm && tm\.menu \? tm\.menu : ''/);
  assert.match(arow, /tm\.hasPill \|\| tm\.menu\) \? 'div' : 'button'/);
  assert.doesNotMatch(arow, /tm\.actions|rt-change|rt-add/);
  assert.match(arow, /refusalsMark\(a, true\)/, 'the "!" stays');
  const wire = slice(mob, "$('agents-list').addEventListener('click'", "$('bg-chip')");
  assert.ok(wire.indexOf('[data-row-menu]') > 0 && wire.indexOf('[data-row-menu]') < wire.indexOf("navigate('chat', r.dataset.agent)"));
  assert.doesNotMatch(wire, /data-rt-change/);
  const open = slice(mob, 'function teamsRowMenuOpen(', 'function teamsReportsToOpen(');
  assert.match(open, /sheet: true/, 'a bottom sheet on the phone');
  assert.match(open, /dialog\[open\]/);
  assert.match(open, /change: \(an\) => teamsReportsToOpen\(an, 'boss'\)/);
  assert.match(open, /add: \(an\) => teamsReportsToOpen\(an, 'member'\)/);
});

test('Simple sheet row: the ⋮ comes after the dot, no pills, the menu opens inside the dialog and the row does not open the chat', () => {
  const mob = read('mobile.js');
  const body = slice(mob, 'function simpleAgentRow(', 'function simpleTeamsModel(');
  assert.match(body, /teamsRowMenuHtml\(a\)/);
  assert.doesNotMatch(body, /teamsReportsToActions|actionsHtml|rt-change|rt-add/);
  assert.match(body, /b\.appendChild\(w\.firstChild\)/, 'the ⋮ is the last thing in the row');
  const click = body.slice(body.indexOf("b.addEventListener('click'"));
  assert.ok(click.indexOf('[data-row-menu]') < click.indexOf('navigate('));
  assert.match(click, /beforeBuild: opts\.onPick/);
});

test('the shared file is served and loaded after ui-reports-to.js on both pages; the pills are gone from the pages\' rows', () => {
  assert.match(read('lib/static-files.js'), /\['ui-row-menu\.js', 'lib\/ui-row-menu\.js'\]/);
  for (const f of ['index.html', 'mobile.html']) {
    const h = read(f);
    assert.ok(h.indexOf('<script src="/ui-row-menu.js"></script>') > h.indexOf('<script src="/ui-reports-to.js"></script>'), f);
  }
  const R = require('../lib/ui-reports-to.js');
  assert.strictEqual(typeof R.focusTarget, 'function');
  const mv = { getAttribute: (k) => (k === 'data-row-menu' ? 'helper_a' : null), offsetParent: {} };
  assert.strictEqual(R.focusTarget({ querySelectorAll: (sel) => (sel.includes('data-row-menu') ? [mv] : []) }, 'helper_a', 'lead_a'), mv, 'after a save, focus goes to the moved agent\'s ⋮');
});

test('close after a redraw: focus goes to the replacement ⋮ of the same agent (in the dialog first, then the page); none left = nothing', () => {
  const p = fakePage(); const run = {};
  const open = (host) => M.open({ doc: p.doc, win: {}, anchor: p.anchor, agent: get('lead_a'), agents: AGENTS, ctx: ADMIN, run, host });
  const repl = p.mk('button');
  const sels = [];
  p.doc.querySelector = (sel) => { sels.push(sel); return repl; };
  open(); p.anchor.isConnected = false; p.doc.activeElement = null;   // the list was redrawn: the old ⋮ is gone
  M.close();
  assert.strictEqual(p.doc.activeElement, repl, 'focus on the new ⋮');
  assert.match(sels[0], /^\.row-menu-btn\[data-row-menu="lead_a"\]$/);
  // inside a dialog: the dialog is searched first
  const host = p.mk('dialog'); const inDialog = p.mk('button'); host.querySelector = () => inDialog;
  p.anchor.isConnected = false;
  open(host); p.doc.activeElement = null; M.close();
  assert.strictEqual(p.doc.activeElement, inDialog, 'the open dialog is searched first');
  // no replacement: nothing is focused, nothing throws
  p.doc.querySelector = () => null;
  open(); p.doc.activeElement = null; M.close();
  assert.strictEqual(p.doc.activeElement, null);
});

test('mobile.js: the row menu needs a loaded identity with admin rights (not isAdmin(), which is true when /api/me failed)', () => {
  const m = read('mobile.js');
  assert.match(m, /const meIsAdmin = \(\) => !!\(hubMe && hubMe\.isAdmin === true\);/);
  const ctx = m.slice(m.indexOf('function teamsRowMenuCtx'), m.indexOf('function teamsRowMenuHtml'));
  assert.match(ctx, /meIsAdmin\(\)/); assert.doesNotMatch(ctx, /[^e]isAdmin\(\)/);
  const open = m.slice(m.indexOf('function teamsRowMenuOpen'), m.indexOf('function teamsReportsToOpen'));
  assert.match(open, /!meIsAdmin\(\)/);
});
