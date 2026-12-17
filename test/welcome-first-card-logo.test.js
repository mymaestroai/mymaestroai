'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const welcome = fs.readFileSync(path.join(root, 'welcome.html'), 'utf8');
const login = fs.readFileSync(path.join(root, 'login.html'), 'utf8');

function startAiSlice(src) {
  const start = src.indexOf('function startAi() {');
  assert.ok(start >= 0, 'startAi() present');
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, 'closing of startAi() found');
  return src.slice(start, end);
}

function runStartAi(src, providers) {
  const slice = startAiSlice(src);
  const opened = new Map(); // id -> Set of classes
  const $ = id => {
    if (!opened.has(id)) opened.set(id, new Set());
    return { classList: { add: c => opened.get(id).add(c) }, hidden: false, disabled: false, textContent: '' };
  };
  const calls = { claude: 0, chatgpt: 0 };
  const state = { providers };
  const make = new Function('show', 'state', '$', 'claudeCheck', 'chatgptCheck', 'claudeSignIn', 'chatgptSignIn', 'paintAiRec',
    slice + '\n}\nreturn startAi;');
  const startAi = make(
    () => {}, state, $,
    () => { calls.claude += 1; },
    () => { calls.chatgpt += 1; },
    { resume() {} }, { resume() {} },
    () => {},   // paintAiRec: the recommendation line of the step (test/recommend-confirms-phone.test.js)
  );
  startAi();
  const open = id => (opened.get(id) || new Set()).has('open');
  return { open, calls };
}

test('welcome: the Claude card comes before the ChatGPT card in the page', () => {
  assert.ok(welcome.indexOf('id="o-claude"') < welcome.indexOf('id="o-chatgpt"'));
});

test('welcome: startAi always opens the Claude card first, and never opens the ChatGPT card', () => {
  const slice = startAiSlice(welcome);
  const a = slice.indexOf("$('o-claude').classList.add('open')");
  const b = slice.indexOf('if (p.claude)');
  assert.ok(a >= 0, "opens o-claude in startAi");
  assert.ok(a < b, "opens o-claude before the if (p.claude) branch");
  assert.ok(!slice.includes("$('o-chatgpt').classList.add('open')"), 'the ChatGPT card is never opened in startAi');
});

test('welcome: startAi behaviour — Claude opens in every case, ChatGPT never, checks match the provider', () => {
  const r1 = runStartAi(welcome, {});
  assert.ok(r1.open('o-claude'), 'no providers: Claude card opens');
  assert.ok(!r1.open('o-chatgpt'), 'no providers: ChatGPT card stays closed');
  assert.strictEqual(r1.calls.claude, 0);
  assert.strictEqual(r1.calls.chatgpt, 0);

  const r2 = runStartAi(welcome, { chatgpt: true });
  assert.ok(r2.open('o-claude'), 'chatgpt only: Claude card opens');
  assert.ok(!r2.open('o-chatgpt'), 'chatgpt only: ChatGPT card stays closed');
  assert.strictEqual(r2.calls.chatgpt, 1, 'chatgpt only: chatgptCheck called once');
  assert.strictEqual(r2.calls.claude, 0, 'chatgpt only: claudeCheck not called');

  const r3 = runStartAi(welcome, { claude: true, chatgpt: true });
  assert.ok(r3.open('o-claude'), 'both: Claude card opens');
  assert.ok(!r3.open('o-chatgpt'), 'both: ChatGPT card stays closed');
  assert.strictEqual(r3.calls.claude, 1, 'both: claudeCheck called once');
  assert.strictEqual(r3.calls.chatgpt, 0, 'both: chatgptCheck not called');
});

test('welcome and login: brand logo is the hub icon image, not the emoji', () => {
  for (const [name, src] of [['welcome.html', welcome], ['login.html', login]]) {
    assert.ok(src.includes('<img class="logo" src="/icons/hub-192.png" alt="My Maestro AI"'), name + ': hub icon image present');
    assert.ok(!src.includes('<div class="logo">'), name + ': no emoji div logo');
    const brandLine = src.split('\n').find(l => l.includes('class="brand"')) || '';
    assert.ok(!brandLine.includes('🧠'), name + ': no emoji on the brand line');
  }
  assert.ok(fs.existsSync(path.join(root, 'icons', 'hub-192.png')), 'icons/hub-192.png exists');
});
