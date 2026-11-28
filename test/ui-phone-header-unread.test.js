'use strict';
// Phone chat header keeps the name on one line next to the buttons while busy; the Chat tab badge ignores the open chat.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');

const rule = (sel) => {
  const i = html.indexOf(sel);
  assert.ok(i >= 0, `missing CSS rule: ${sel}`);
  return html.slice(i, html.indexOf('}', i));
};

test('chat header: the name block takes the free room first, the buttons never shrink', () => {
  const title = rule('#chat-title { display: flex');
  assert.match(title, /flex: 1 1 auto/);
  assert.match(title, /min-width: 0/);
  const btns = rule('#chat-head > .iconbtn, #chat-head > .mode-toggle, #chat-head > .agent-icon');
  assert.match(btns, /flex: none/);
});

test('chat header: tight gaps, every button at least 36 px wide, stop button too', () => {
  assert.match(rule('#chat-head { gap'), /gap: 2px/);
  const w = (s) => Number(/min-width: (\d+)px/.exec(s)[1]);
  assert.ok(w(rule('#chat-head > .iconbtn:not(.stop-remote) { min-width')) >= 36);
  assert.ok(w(rule('#chat-head.has-mode-toggle .iconbtn')) >= 36);
  const m = /@media \(max-width: 430px\) \{[^}]*\}[^}]*#chat-head \.iconbtn\.stop-remote \{([^}]*)\}/.exec(html);
  assert.ok(m && w(m[1]) >= 36, 'stop button keeps 36 px or more');
  assert.match(html, /#chat-title b \{[^}]*text-overflow: ellipsis/, 'a long name still ends in an ellipsis');
});

// badge behaviour: the real markUnread and updateDots, with stubs
function harness({ screen = 'chat', current = 'helper', vis = 'visible', unread = {} } = {}) {
  const cut = (a, b) => js.slice(js.indexOf(a), js.indexOf(b, js.indexOf(a)));
  const mu = cut('function markUnread(agent) {', '// The buttons beside the message box');
  const ud = cut('function updateDots() {', '  const a = $(\'act-unread\');');
  const el = { textContent: '', on: false, classList: { toggle(_, v) { el.on = v; } } };
  const saved = [];
  const f = new Function('document', '$', 'saveJson', 'state', `
    let screen = state.screen, current = state.current, unread = state.unread;
    ${mu}
    ${ud} }
    return { markUnread, updateDots, setScreen(s, c) { screen = s; current = c; }, unread: () => unread };`)(
    { visibilityState: vis }, () => el, (k, v) => saved.push([k, { ...v }]), { screen, current, unread });
  return { f, el, saved, doc: null };
}

test('a message for the open chat on a visible page never counts as unread', () => {
  const h = harness();
  h.f.markUnread('helper');
  assert.deepStrictEqual(h.f.unread(), {});
  assert.strictEqual(h.el.textContent, '0');
  assert.strictEqual(h.el.on, false);
});

test('a hub-started reply (job result, report) for the open chat does not count either', () => {
  const h = harness();
  h.f.markUnread('helper'); h.f.markUnread('helper');
  assert.strictEqual(h.el.on, false);
});

test('another agent, a hidden page, or another screen still counts', () => {
  const a = harness(); a.f.markUnread('lead');
  assert.strictEqual(a.el.textContent, '1'); assert.strictEqual(a.el.on, true);
  const b = harness({ vis: 'hidden' }); b.f.markUnread('helper');
  assert.strictEqual(b.el.textContent, '1');
  const c = harness({ screen: 'agents' }); c.f.markUnread('helper');
  assert.strictEqual(c.el.textContent, '1');
});

test('the badge recomputes without the open agent when its chat opens', () => {
  const h = harness({ screen: 'agents', current: null, unread: { helper: 1, lead: 2 } });
  h.f.updateDots();
  assert.strictEqual(h.el.textContent, '3');
  h.f.setScreen('chat', 'helper');
  h.f.updateDots();
  assert.strictEqual(h.el.textContent, '2');
});
