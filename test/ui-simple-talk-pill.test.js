'use strict';
// Desktop Simple names the agent of the open chat (the owner: "it doesn't identify the agent selected at all"):
// the "Talking to: <icon> <agent>" pill at the top left of the chat (the phone's words), an opaque top bar, the open
// chat's sidebar row marked, and the agent above the empty chat's greeting. The real functions of app.js run against a
// small fake DOM; the CSS is checked as text.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js');
const html = read('index.html');
const css = html.slice(html.indexOf('<style id="simple-mode-css">'), html.indexOf('</style>', html.indexOf('<style id="simple-mode-css">')));

function fnSource(src, name) {
  const i = src.search(new RegExp('(async )?function ' + name + '\\('));
  assert.ok(i >= 0, name);
  let depth = 0; let j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (!depth) break; } }
  return src.slice(i, j + 1);
}

// ── a tiny DOM: elements with classes, children, attributes, innerHTML of plain <span class="..."> children ──
function makeDom() {
  const byId = new Map();
  function el(tag) {
    const cls = new Set(); const attrs = {}; const listeners = {};
    const e = {
      tagName: String(tag).toUpperCase(), children: [], parentNode: null, hidden: false, title: '', type: '', _text: '', listeners, attrs,
      get id() { return attrs.id || ''; }, set id(v) { attrs.id = v; byId.set(v, e); },
      get className() { return [...cls].join(' '); }, set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); },
      classList: { contains: (c) => cls.has(c), add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => { if (on === undefined ? !cls.has(c) : on) cls.add(c); else cls.delete(c); return cls.has(c); } },
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; }, hasAttribute(k) { return k in attrs; }, removeAttribute(k) { delete attrs[k]; },
      addEventListener(t, f) { listeners[t] = f; },
      get firstChild() { return e.children[0] || null; },
      get textContent() { return e.children.length ? e.children.map((c) => c.textContent).join('') : e._text; }, set textContent(v) { e.children = []; e._text = String(v); },
      appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = e; e.children.push(c); return c; },
      append(...cs) { cs.forEach((c) => e.appendChild(c)); },
      insertBefore(c, ref) { if (c.parentNode) c.remove(); c.parentNode = e; const i = ref ? e.children.indexOf(ref) : -1; if (i < 0) e.children.push(c); else e.children.splice(i, 0, c); return c; },
      remove() { const p = e.parentNode; if (p) { p.children.splice(p.children.indexOf(e), 1); e.parentNode = null; } if (attrs.id && byId.get(attrs.id) === e) byId.delete(attrs.id); },
      set innerHTML(h) {
        e.children = [];
        const re = /<span class="([^"]+)"[^>]*>([^<]*)<\/span>/g; let m;
        while ((m = re.exec(h))) { const s = el('span'); s.className = m[1]; s._text = m[2]; e.appendChild(s); }
        e._html = h;
      },
      get innerHTML() { return e._html || ''; },
      matches(sel) { return sel.startsWith('.') ? cls.has(sel.slice(1)) : sel.startsWith('#') ? attrs.id === sel.slice(1) : e.tagName === sel.toUpperCase(); },
      closest(sel) { for (let n = e; n; n = n.parentNode) if (n.matches && n.matches(sel)) return n; return null; },
      querySelector(sel) { for (const c of e.children) { if (c.matches(sel)) return c; const d = c.querySelector(sel); if (d) return d; } return null; },
      querySelectorAll(sel) { const out = []; const walk = (n) => n.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); }); walk(e); return out; },
    };
    return e;
  }
  return { el, byId };
}

function makePage({ folded = false, chats, agents, active = 'c1', cardOk = true } = {}) {
  const dom = makeDom();
  const main = dom.el('div'); main.className = 'main';
  const ctl = dom.el('div'); ctl.id = 'simple-top-ctl'; main.appendChild(ctl);
  const tasks = dom.el('button'); tasks.className = 'simple-tasks-btn'; ctl.appendChild(tasks);
  const calls = { card: [], toggles: 0, toasts: [] };
  const ctx = {
    on: true, folded, activeId: active,
    chats: chats || { c1: { agent: 'household', display: 'household' }, g1: { isGroup: true, agent: '' } },
    AGENTS: agents || [{ name: 'household', display: 'Household Operations Coordinator', icon: '🏠' }],
    capName: (s) => s.charAt(0).toUpperCase() + s.slice(1),
    isMobile: () => ctx.folded,
    toggleSidebar: () => { calls.toggles++; },
    openAgentCard: (n) => { calls.card.push(n); return cardOk; },
    hubToast: (t) => calls.toasts.push(t),
    document: {
      getElementById: (id) => dom.byId.get(id) || null,
      querySelector: (sel) => (sel === '#chat-panels .chat-container.active' && ctx.activeId ? { id: 'panel-' + ctx.activeId } : null),
      createElement: (t) => dom.el(t),
    },
  };
  vm.createContext(ctx);
  vm.runInContext('function simpleOn() { return on; }\n' + ['simpleTalkInfo', 'simpleSideFolded', 'simpleTalkPress', 'simpleTalkPaint'].map((n) => fnSource(app, n)).join('\n')
    + '\nthis.paint = simpleTalkPaint; this.info = simpleTalkInfo;', ctx);
  return { ctx, ctl, tasks, calls, pill: () => dom.byId.get('simple-talk') || null };
}
const press = (pill, cls) => pill.querySelector(cls).listeners.click({});

test('the pill: "Talking to:", the agent\'s icon and display name from the agent list, first in the top bar, full name in title and aria-label', () => {
  const p = makePage();
  p.ctx.paint();
  const pill = p.pill();
  assert.ok(pill, 'created');
  assert.strictEqual(pill.getAttribute('role'), 'group');
  assert.strictEqual(pill.getAttribute('aria-label'), 'Talking to Household Operations Coordinator');
  assert.strictEqual(p.ctl.firstChild, pill, 'left of Tasks, in the same row');
  assert.strictEqual(p.ctl.children[1], p.tasks);
  const main = pill.querySelector('.st-main');
  assert.strictEqual(main.tagName, 'BUTTON', '"Talking to: <icon> <name>" is one real button');
  assert.strictEqual(main.querySelector('.st-to').textContent, 'Talking to:');
  assert.strictEqual(main.querySelector('.st-pic').textContent, '🏠');
  assert.strictEqual(main.querySelector('.st-pname').textContent, 'Household Operations Coordinator', 'the display name, not the id');
  assert.strictEqual(main.getAttribute('aria-label'), 'Talking to Household Operations Coordinator. Open its card.');
  assert.strictEqual(main.title, 'Talking to Household Operations Coordinator');
  const chev = pill.querySelector('.st-chev');
  assert.strictEqual(chev.tagName, 'BUTTON', 'the ⌄ is its own button (CSS shows it only while the sidebar is folded), so a keyboard reaches it');
  assert.strictEqual(chev.getAttribute('aria-label'), 'Open the agent list');
  assert.strictEqual(pill.hidden, false);
});

test('the pill: "Talking to: <icon> <name>" opens the agent\'s card, sidebar showing or folded; never the drawer', () => {
  for (const folded of [false, true]) {
    const p = makePage({ folded });
    p.ctx.paint();
    press(p.pill(), '.st-main');
    assert.deepStrictEqual(p.calls.card, ['household'], `folded ${folded}`);
    assert.strictEqual(p.calls.toggles, 0, 'never the drawer');
  }
});

test('the pill: the ⌄ button opens the sidebar drawer, as the ☰ does', () => {
  const p = makePage({ folded: true });
  p.ctx.paint();
  press(p.pill(), '.st-chev');
  assert.strictEqual(p.calls.toggles, 1, 'toggleSidebar, the ☰\'s own handler');
  assert.deepStrictEqual(p.calls.card, []);
});

test('the pill: no press does nothing (a card that cannot open falls back)', () => {
  const f = makePage({ folded: true, cardOk: false }); f.ctx.paint();
  press(f.pill(), '.st-main'); assert.strictEqual(f.calls.toggles, 1, 'folded: the drawer');
  const w = makePage({ folded: false, cardOk: false }); w.ctx.paint();
  press(w.pill(), '.st-main'); assert.strictEqual(w.calls.toasts.length, 1, 'wide: says so');
});

test('the pill follows the open chat and a rename; hidden for a group chat; gone when Simple is off', () => {
  const p = makePage({ chats: { c1: { agent: 'household' }, c2: { agent: 'scout' }, g1: { isGroup: true } }, agents: [{ name: 'household', display: 'Household Operations Coordinator', icon: '🏠' }, { name: 'scout' }] });
  p.ctx.paint();
  p.ctx.activeId = 'c2'; p.ctx.paint();
  assert.strictEqual(p.pill().querySelector('.st-pname').textContent, 'Scout', 'no display: the capitalised name, as the sidebar row');
  assert.strictEqual(p.pill().querySelector('.st-pic').textContent, '🤖', 'no icon: the sidebar row\'s default');
  p.ctx.AGENTS[1].display = 'Field Scout'; p.ctx.AGENTS[1].icon = '🧭'; p.ctx.paint();
  assert.strictEqual(p.pill().querySelector('.st-pname').textContent, 'Field Scout');
  assert.strictEqual(p.pill().querySelector('.st-pic').textContent, '🧭');
  assert.strictEqual(p.ctl.children.filter((c) => c.id === 'simple-talk').length, 1, 'one pill, repainted in place');
  p.ctx.activeId = 'g1'; p.ctx.paint();
  assert.strictEqual(p.pill().hidden, true, 'a group chat: no single agent to name');
  p.ctx.on = false; p.ctx.paint();
  assert.strictEqual(p.pill(), null, 'Simple off: removed');
});

test('the pill is painted from simpleTopSync and on every chat switch, list reload, rename and fold change', () => {
  assert.match(fnSource(app, 'simpleTopSync'), /simpleTalkPaint\(\);/);
  const boot = fnSource(app, 'simpleBoot');
  assert.match(boot, /switchToChat = function \(chatId\) \{[^\n]*simpleTalkPaint\(\)/);
  assert.match(boot, /loadAgents = async function \(\) \{[^\n]*simpleTalkPaint\(\)/);
  assert.match(boot, /for \(const ev of \['agent_updated', 'agent_renamed'\]\) agentCardSubscribe\(ev,/);
  assert.match(boot, /window\.matchMedia\(`\(max-width: \$\{MOBILE_BP\}px\)`\)/);
  assert.match(app, /const MOBILE_BP = 1024;/, 'the width the sidebar folds at (the CSS max-width: 1024px)');
});

test('CSS: the pill sits left in the top bar row, right of the ☰ when folded; only the name is cut; the ⌄ only when folded', () => {
  assert.match(css, /html\.mm-simple #simple-top-ctl \{ position: absolute; top: 8px; right: 16px;[^}]*left: 16px; justify-content: flex-end;/);
  assert.match(css, /html\.mm-simple #simple-top-ctl > \* \{ flex: none; \}/);
  assert.match(css, /html\.mm-simple #simple-top-ctl > #simple-talk \{ flex: 0 1 auto; min-width: 0; margin-right: auto;/);
  assert.match(css, /html\.mm-simple #simple-talk \.st-to \{ flex: none;/);
  assert.match(css, /html\.mm-simple #simple-talk \.st-pname \{ flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/);
  assert.match(css, /html\.mm-simple #simple-talk \.st-main \{ flex: 0 1 auto; min-width: 0;/, 'the card button may shrink (its name is cut, not "Talking to:")');
  assert.match(css, /html\.mm-simple #simple-talk \.st-chev \{ display: none;/);
  const folded = /@media \(max-width: 1024px\) \{([\s\S]*?)\n    \}/.exec(css);
  assert.ok(folded, 'a folded-sidebar block at the page\'s 1024px');
  assert.match(folded[1], /html\.mm-simple #simple-top-ctl \{ left: 52px; \}/, 'right of the ☰ (fixed at left 10px, 34px wide)');
  assert.match(folded[1], /html\.mm-simple #simple-talk \.st-chev \{ display: inline-flex; \}/);
  assert.match(html, /\.sidebar-toggle \{\n\s+display: none; position: fixed; top: calc\(10px \+ var\(--banner-h, 0px\)\); left: 10px;[^}]*width: 34px;/);
});

test('CSS: an opaque top bar of the page colour; the chat starts under it, so nothing passes behind the pill or the buttons', () => {
  assert.match(css, /html\.mm-simple \.main:has\(> #simple-top-ctl\)::before \{ content: ''; position: absolute; top: 0; left: 0; right: 0; height: 52px; background: var\(--sm-page\); z-index: 29;/);
  assert.match(css, /html\.mm-simple \.main:has\(> #simple-top-ctl\) > #chat-panels \{ margin-top: 52px; \}/);
  assert.match(css, /html\.mm-simple #simple-top-ctl \{[^}]*z-index: 30;/, 'the buttons above the band');
  assert.match(css, /html\.mm-simple \.main:has\(> #simple-top-ctl\) \.chat-actions \{ position: absolute; top: 56px;/, 'Stop floats under the band');
});

test('the open chat\'s sidebar row: marked simple-sel (a tint and a bold name); the busy / unread dot untouched', () => {
  const s = fnSource(app, 'simpleAgentsSync');
  assert.match(s, /b\.classList\.toggle\('simple-sel', on\)/);
  assert.match(s, /setAttribute\('aria-current', 'true'\)/);
  assert.match(css, /html\.mm-simple \.agent-btn\.simple-sel, html\.mm-simple \.agent-btn\.simple-sel:hover \{ background: linear-gradient\(var\(--sm-sel\), var\(--sm-sel\)\), var\(--sm-sel\);/);
  assert.match(css, /html\.mm-simple \.agent-btn\.simple-sel \.name, html\.mm-simple \.agent-btn\.simple-sel \.name-text \{ font-weight: 700; \}/);
  assert.ok(!/classList\.(add|toggle)\('active'/.test(s), 'the Advanced .active class is not used (its look would follow into Advanced)');
});

test('the empty chat: the agent\'s icon and name above the greeting (small, muted, centred)', () => {
  const s = fnSource(app, 'simpleScan');
  assert.match(s, /const who = simpleTalkInfo\(chatId\);/);
  assert.match(s, /w\.className = 'simple-who'/);
  assert.ok(s.indexOf("w.className = 'simple-who'") < s.indexOf("g.className = 'simple-greet'"), 'above the greeting');
  assert.match(css, /html\.mm-simple \.simple-who \{ display: flex; align-items: center; justify-content: center;[^}]*font-size: 14px; color: var\(--sm-muted\);/);
});
