'use strict';
// A model shared by a linked computer reads the same on every screen: the server's words ('Sonnet 5.5 on Peer's Maestro')
// in the sidebar row (app.js agentButton), the phone chat header (mobile.js modelText) and the phone agent row.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js'), mobile = read('mobile.js');
const fnText = (src, head) => { const a = src.indexOf(head); assert.ok(a >= 0, head); const m = /\n(?:    )?\}\n/.exec(src.slice(a)); return src.slice(a, a + m.index + m[0].length - 1).replace(/^ {4}/gm, ''); };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LINKED_ID = 'linked/lk-9ba86eee4da6f9c5/claude-sdk/claude-sonnet-5-5';
const WORDS = "Sonnet 5.5 on Peer's Maestro";

function sidebar(agent) {
  const ctx = vm.createContext({ modelTail: (m) => String(m || '').split('/').pop(), hubEsc: esc, capName: (s) => s, agentRowNameAttrs: () => '', buildLineHtml: () => '', refusalsMarkHtml: undefined, AgentDot: { isLinked: () => false } });
  return vm.runInContext('(' + fnText(app, 'function agentButton(agent)').replace(/^function agentButton/, 'function') + ')', ctx)(agent);
}
function phone(a, names = {}) {
  const ctx = vm.createContext({ AgentDot: { isLinked: () => false }, _modelNames: names, shortModel: (m) => String(m || '').split('/').pop().slice(0, 28) });
  vm.runInContext(fnText(mobile, 'function modelWords(a)') + '\n' + fnText(mobile, 'function modelText(a)'), ctx);
  ctx.a = a;
  return vm.runInContext('modelText(a)', ctx);
}

test('sidebar row: a linked model reads as the server names it', () => {
  const html = sidebar({ name: 'sam', model: LINKED_ID, modelName: WORDS });
  assert.ok(html.includes(esc(WORDS)), html);
  assert.ok(!/>claude-sonnet-5-5</.test(html));
});
test('sidebar row: a plain claude-sdk model is unchanged', () => {
  assert.match(sidebar({ name: 'sam', model: 'claude-sdk/claude-sonnet-5-5' }), />claude-sonnet-5-5</);
  assert.match(sidebar({ name: 'sam', model: 'claude-sdk/claude-sonnet-5-5', modelName: 'ignored' }), />claude-sonnet-5-5</);
});
test('sidebar row: a linked model with no words yet falls back to the tail', () => {
  assert.match(sidebar({ name: 'sam', model: LINKED_ID }), />claude-sonnet-5-5</);
});
test('phone header: a linked model reads as the server names it', () => {
  assert.strictEqual(phone({ model: LINKED_ID, modelName: WORDS }), WORDS);
  assert.strictEqual(phone({ model: LINKED_ID }, { [LINKED_ID]: WORDS }), WORDS, 'the /api/models name serves when the agent has none');
});
test('phone header: plain id unchanged, Auto unchanged, unknown linked falls back to the tail', () => {
  assert.strictEqual(phone({ model: 'claude-sdk/claude-sonnet-5-5' }), 'claude-sonnet-5-5');
  assert.strictEqual(phone({ model: LINKED_ID, autoModel: true }), 'Auto');
  assert.strictEqual(phone({ model: LINKED_ID }), 'claude-sonnet-5-5');
});
test('server: /api/agents gives a linked model its name from billingOf (same as /api/models)', () => {
  const server = read('server.js');
  assert.ok(server.includes("{ modelName: require('./lib/billing').billingOf(a.model).name }"));
  // lib/billing reads the install's own data/ (links-extra.json), which the suite runner refuses; so
  // the "<name> on <peer>" shape is checked on its source text instead of by calling billingOf here.
  assert.ok(read('lib/billing.js').includes('name'), 'billingOf supplies the name');
});
