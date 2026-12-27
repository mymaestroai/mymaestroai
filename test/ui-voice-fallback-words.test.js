'use strict';
// What stands in while a file of the speech engines cannot be had (a voice or the small model): the same words on both pages, and the
// 'changed' reason of the setup (a file changed at its publisher) in both.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');

// voiceFallbackText, from `function voiceFallbackText` to its closing brace.
const fnSrc = (src) => {
  const i = src.indexOf('function voiceFallbackText(');
  assert.ok(i >= 0, 'voiceFallbackText');
  let depth = 0, started = false;
  for (let j = src.indexOf('{', i); j < src.length; j++) {
    const c = src[j];
    if (c === '/' && src[j + 1] === '/') { while (j < src.length && src[j] !== '\n') j++; j--; continue; }   // a line comment
    if (c === "'" || c === '"' || c === '`') {   // skip a string (the texts have apostrophes)
      const q = c; j++;
      for (; j < src.length; j++) { if (src[j] === '\\') j++; else if (src[j] === q) break; }
      continue;
    }
    if (c === '{') { depth++; started = true; } else if (c === '}') { depth--; if (started && !depth) return src.slice(i, j + 1); }
  }
  assert.fail('voiceFallbackText: no closing brace');
};
const strip = (s) => s.split('\n').map((l) => l.trimEnd()).join('\n').replace(/^[ \t]+/gm, '');
const run = (src) => { const code = fnSrc(src); const ctx = {}; vm.createContext(ctx); vm.runInContext(code + '\nthis.voiceFallbackText = voiceFallbackText;', ctx); return ctx.voiceFallbackText; };
const CHANGED = "Voice isn't ready: a file of the speech engines changed at its publisher. An update of My Maestro is needed.";

test('voiceFallbackText is word for word the same on both pages (apart from its indent)', () => {
  const a = fnSrc(app), m = fnSrc(mob);
  assert.strictEqual(strip(a), strip(m), 'the two pages say it the same');
});

test('voiceFallbackText: the words for a status with a file that cannot be had', () => {
  const f = run(app), g = run(mob);
  assert.strictEqual(f({ ready: true, fallback: null }), '', 'no fallback');
  assert.strictEqual(f({ ready: true }), '', 'no fallback field');
  assert.strictEqual(f({ ready: true, fallback: { voice: '', stt: false } }), '', 'nothing missing');
  assert.strictEqual(f({ ready: true, fallback: { voice: 'default', stt: false, reason: 'changed' } }),
    'The usual voice is missing, so another one speaks for now. A file changed at its publisher, and an update of My Maestro is needed to get it.', 'the usual voice missing, a file changed');
  assert.strictEqual(f({ ready: true, fallback: { voice: 'other', stt: false, reason: 'network' } }),
    'Some of the voices are missing for now. A download did not work. It tries again by itself.', 'other voices missing, a download that did not work');
  assert.strictEqual(f({ ready: true, fallback: { voice: '', stt: true, reason: 'disk' } }),
    'Speech is recognised by the smaller, less accurate model for now. A download did not work. It tries again by itself.', 'only the small model');
  assert.strictEqual(f({ ready: true, fallback: { voice: 'default', stt: true, reason: 'damaged' } }),
    'The usual voice is missing, so another one speaks for now. Speech is recognised by the smaller, less accurate model for now. A download did not work. It tries again by itself.');
  assert.strictEqual(f({ ready: false, fallback: { voice: 'default', stt: true, reason: 'changed' } }), '', 'not ready: nothing yet');
  const both = { ready: true, fallback: { voice: 'default', stt: true, reason: 'network' } };
  for (const k of ['The usual voice is missing', 'Speech is recognised by the smaller', 'A download did not work']) {
    assert.ok(g(both).includes(k), 'mobile.js: ' + k);
  }
  assert.strictEqual(g({ ready: true, fallback: { voice: 'other', stt: false, reason: 'changed' } }),
    'Some of the voices are missing for now. A file changed at its publisher, and an update of My Maestro is needed to get it.', 'mobile.js: other voices missing, a file changed');
  assert.strictEqual(g({ ready: false, fallback: { voice: 'default', stt: true, reason: 'changed' } }), '', 'not ready: nothing yet (phone)');
});

test('the "changed" sentence of the status line is in both files, word for word', () => {
  assert.ok(app.includes(CHANGED), 'app.js');
  assert.ok(mob.includes(CHANGED), 'mobile.js');
  assert.match(app, /if \(k === 'ready'\) \{ const fb = voiceFallbackText\(st\);/, 'the ready line adds what stands in');
  assert.match(mob, /const fb = voiceFallbackText\(st\); noteText = `Voice is on and ready\./, 'the Voice sheet ready note adds what stands in');
});

test('voiceFallbackText: a file that arrived but could not be loaded', () => {
  const tail = 'The file arrived but could not be loaded. It is tried again once a day.';
  for (const [name, f] of [['app.js', run(app)], ['mobile.js', run(mob)]]) {
    assert.strictEqual(f({ ready: true, fallback: { voice: 'default', stt: false, reason: 'unusable' } }), `The usual voice is missing, so another one speaks for now. ${tail}`, name);
    assert.strictEqual(f({ ready: true, fallback: { voice: 'other', stt: false, reason: 'unusable' } }), `Some of the voices are missing for now. ${tail}`, name);
  }
});
