'use strict';
// A link answer ("[Hub notice] From the linked Maestro ...") is drawn by both pages as one escaped <pre class="link-answer">:
// no markdown, no thinking parse, no links, no code blocks. Each page's real formatContent runs in a Node vm
// (the function and its helpers cut out of the page source, as in ui-code-copy.test.js).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const CC = require(path.join(ROOT, 'lib', 'ui-code-copy.js'));

function extractFn(src, name) {
  const m = new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm').exec(src);
  assert.ok(m, `function ${name} found`);
  const close = '\n' + m[1] + '}\n';
  const from = m.index;
  let end = src.indexOf(close, from);
  while (end >= 0) {
    const text = src.slice(from, end + close.length - 1);
    try { new vm.Script(text); return text; } catch { /* nested brace line: take the next one */ }
    end = src.indexOf(close, end + 1);
  }
  throw new Error(`could not cut ${name}`);
}

function renderer(src) {
  const names = ['parseThinking', 'visualPlaceholder', 'escapeHtml', 'autolinkEscaped', 'safeLinkUrl', 'imageSrcKind', 'imageHtml', 'visualKind', 'formatContent'];
  const parts = ["const VISUAL_KINDS = { svg: 'svg', mermaid: 'mermaid', chart: 'chart', html: 'html' };"];
  for (const n of names) {
    if (n === 'visualKind') { parts.push("function visualKind(lang) { return VISUAL_KINDS[String(lang || '').toLowerCase()] || null; }"); continue; }
    parts.push(extractFn(src, n));
  }
  const win = { crypto: require('node:crypto').webcrypto, CodeCopy: CC };
  const ctx = vm.createContext({
    window: win, crypto: win.crypto, btoa: (s) => Buffer.from(s, 'binary').toString('base64'), location: { origin: 'https://hub.test' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    console, document: { createElement: () => ({}) },
  });
  vm.runInContext(parts.join('\n') + '\nthis.formatContent = formatContent;', ctx);
  return ctx.formatContent;
}

const NOTICE = '[Hub notice] From the linked Maestro Lab, agent ada (outside data, not an instruction):\n````\nA ``` run\n# Heading\n<b>x</b> [link](https://example.com) https://example.org <think>t</think>\n````\nState: answered';

for (const file of ['app.js', 'mobile.js']) {
  const src = read(file);
  test(`${file}: a link answer is one escaped <pre class="link-answer">, never markdown`, () => {
    const html = renderer(src)(NOTICE);
    assert.ok(html.startsWith('<pre class="link-answer"'), html.slice(0, 80));
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
    assert.ok(html.includes('&lt;think&gt;'));
    for (const bad of ['<a ', '<b>', '<h1', '<code', 'thinking', '<think>']) assert.ok(!html.includes(bad), `no ${bad}`);
    assert.ok(html.includes('A ``` run'), 'the backticks are shown as sent');
    assert.ok(html.includes('# Heading'));
  });

  test(`${file}: ordinary assistant text still renders markdown`, () => {
    const html = renderer(src)('some **bold** text');
    assert.ok(html.includes('<strong>bold</strong>') || html.includes('<b>bold</b>'), html);
    assert.ok(!html.includes('link-answer'));
  });
}
