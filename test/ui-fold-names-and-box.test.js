'use strict';
// Easel round 2: the folded line of hub-started turns names agents by their display name, and the phone's empty
// message box takes the height of its placeholder at once.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('folded line: "1 task from Helper", the display name, when the page knows the agent; the id otherwise', () => {
  const V = require('../lib/ui-chat-view');
  const run = { role: 'hidden_run', turns: 1, kinds: [{ kind: 'hand_off', from: 'helper', n: 1 }], ts: '2026-11-28T15:55:00Z', last_ts: '2026-11-28T15:55:00Z' };
  const fmt = () => '10:55 AM';
  assert.match(V.chatViewRunText(run, fmt), /^1 task from helper · /);
  global.displayName = (id) => (id === 'helper' ? 'Helper' : id);
  try { assert.match(V.chatViewRunText(run, fmt), /^1 task from Helper · /); } finally { delete global.displayName; }
  for (const f of ['app.js', 'mobile.js', 'lib/ui-chat-view.js']) {
    assert.ok(read(f).includes("const who = w[2] && x.from ? ` from ${typeof agentDisplayName === 'function' ? agentDisplayName(x.from) : typeof displayName === 'function' ? (displayName(x.from) || x.from) : x.from}` : '';"), f);
  }
});

test('phone: an empty message box takes the height of its placeholder; a box with text is left alone', () => {
  const src = read('mobile.js');
  const start = src.indexOf('function fitEmptyBox(input) {');
  assert.ok(start > 0);
  const end = src.indexOf('\n}\n', start) + 3;
  const ctx = {};
  vm.runInNewContext(src.slice(start, end) + '\nthis.fitEmptyBox = fitEmptyBox;', ctx);
  // a fake textarea: one line is 20 px, every 30 characters wrap to a new line
  const box = (value, placeholder) => ({ value, placeholder, style: {}, get scrollHeight() { return 20 * Math.max(1, Math.ceil(this.value.length / 30)); } });
  const b = box('', 'Lead is busy. Your message waits its turn.');
  ctx.fitEmptyBox(b);
  assert.strictEqual(b.style.height, '40px', 'two lines for the two-line note');
  assert.strictEqual(b.value, '', 'the box stays empty');
  const t = box('typed words', 'Lead is busy. Your message waits its turn.');
  ctx.fitEmptyBox(t);
  assert.strictEqual(t.style.height, undefined, 'a box with text keeps its own size');
  assert.strictEqual(t.value, 'typed words');
  // called where the box is emptied after a send, and where the placeholder changes
  assert.strictEqual((src.match(/if \(typeof fitEmptyBox === 'function'\) fitEmptyBox\(input\);/g) || []).length, 3);
});
