'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('Self-check explanation is split into plain sentences', () => {
  const m = /<h4>Self-check<\/h4>\s*<div class="st-hint">([^<]*)<\/div>/.exec(app);
  assert.ok(m, 'the Self-check hint is found');
  const sentences = m[1].split(/(?<=\.)\s+/);
  assert.ok(sentences.length >= 3, 'at least three sentences');
  for (const s of sentences) assert.ok(s.split(/\s+/).length <= 40, `short sentence: ${s}`);
  assert.ok(m[1].includes('elsewhere on this computer. It also checks that one thing it must never do is refused. You hear about it only when something fails.'));
});

function boxText() {
  const src = /const stBoxWords = [^\n]*\n\s*const stSandboxText = [^\n]*/.exec(app);
  assert.ok(src);
  return new Function(`${src[0]}; return stSandboxText;`)();
}
test('Box summary says it once when members and admins match', () => {
  const t = boxText();
  assert.strictEqual(t({ member: 'container', admin: 'container' }), 'Every agent in a box');
  assert.strictEqual(t({ member: 'off', admin: 'off' }), 'No agents in a box');
  assert.strictEqual(t({}).startsWith("Members' agents in a box, admins' agents not in a box"), true);
  assert.strictEqual(t({ member: 'off', admin: 'container' }), "Members' agents not in a box, admins' agents in a box");
});

test('Free web search fallback is advice, not drawn red; only "off" is a fault', () => {
  assert.ok(app.includes("`web search: ${firstLabel}`, isOff);"));
  assert.ok(!app.includes('`web search: ${firstLabel}`, isOff || thin)'));
  assert.ok(app.includes('<span style="color:var(--warning)">Web search is using the free fallback;'), 'the advice sentence stays');
});

test('Settings time boxes follow the theme like the other inputs', () => {
  assert.match(html, /\.st-row input\[type="time"\] \{[^}]*background: var\(--bg-input\)[^}]*color: var\(--text\)/);
  assert.match(html, /\.st-row input\[type="time"\][^{]*\{ color-scheme: dark; \}/);
  assert.match(html, /html\.mm-simple\.mm-light \.st-row input\[type="time"\][^{]*\{ color-scheme: light; \}/);
  assert.match(html, /html\[data-look="quiet"\]\.mm-dark \.st-row input\[type="time"\]/);
});
