'use strict';
// The phone's Narrate button (mobile.js narrate* block, lib/ui-reason-narrate.js): static checks on the page sources.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'mobile.html'), 'utf8');
const fn = (name) => {
  const i = js.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' exists');
  const next = js.indexOf('\nfunction ', i + 10);
  return js.slice(i, next < 0 ? undefined : next);
};

test('mobile.html loads the shared module before mobile.js', () => {
  const m = html.indexOf('<script src="/ui-reason-narrate.js"></script>');
  assert.ok(m > 0);
  assert.ok(m > html.indexOf('<script src="/ui-code-copy.js"></script>'));
  const mobile = html.search(/<script[^>]*src="\/?mobile\.js/);
  if (mobile >= 0) assert.ok(m < mobile);
});

test('mobile.html styles the buttons for a finger (the Narrate button 36px, the others 32px) with the phone variables', () => {
  for (const sel of ['.rs-narrate', '.rs-narrate-rate', '.rs-narrate-go', '.rs-narrate-speed', '.rs-narrate-note']) assert.ok(new RegExp(sel.replace('.', '\\.') + '[ ,{]').test(html), sel);
  assert.match(html, /\.rs-narrate \{[^}]*min-height: 36px/);
  assert.match(html, /\.rs-narrate-rate \{[^}]*min-height: 32px/);
  assert.match(html, /\.rs-narrate \+ \.rsn-full, \.rs-narrate \+ \.rsn-sheet-close \{ margin-left: 0; \}/);
});

test('the three paint hooks and the feed hook exist', () => {
  assert.match(fn('reasoningSchedule'), /narrateFeed\(holder, r\)/);
  assert.match(fn('paintReasoning'), /narratePaintAt\(holder, box\.querySelector\('\.rsn-head'\), box\.querySelector\('\.rsn-head \.rsn-full'\)\)/);
  assert.match(fn('paintReasoningSheet'), /narratePaintAt\(rsnSheetFor, sh\.querySelector\('\.rsn-sheet-head'\), sh\.querySelector\('\.rsn-sheet-close'\)\)/);
  assert.match(fn('simpleThinkPaint'), /narratePaintAt\(holder, box\.querySelector\('\.st-lab'\), null\)/);
});

test('speech goes through the phone\'s own read-aloud, with no tts request of its own', () => {
  const a = js.indexOf('let narrator = null'), b = js.indexOf('function addSpeakButton(');
  assert.ok(a > 0 && b > a);
  const block = js.slice(a, b);
  assert.match(block, /voiceSpeak\(text, agent, null\)/);
  assert.match(block, /stopPlayback: \(\) => voiceStopPlayback\(\)/);
  assert.match(block, /inCall: \(\) => !!voiceCall/);
  assert.match(block, /openVoiceSheet\(\)/);
  assert.match(block, /ReasonNarrate\.maxSpeedFor\('device'\)/);
  assert.doesNotMatch(block, /\/api\/voice\/tts|fetch\(|api\(/);
  assert.equal((js.match(/api\('\/api\/voice\/tts'/g) || []).length, 1, 'only the existing voiceTtsBlob asks the hub for speech');
});

test('voiceSpeedFor\'s narration rate is token-guarded and the old line is kept', () => {
  const f = fn('voiceSpeedFor');
  assert.match(f, /if \(voiceNarrateRate\.rate && voicePlay\.token === voiceNarrateRate\.token\) return voiceNarrateRate\.rate;/);
  assert.ok(f.includes('const v = voiceEffNow(agent).voiceSpeed; return voiceCleanSpeed(v == null ? 1 : v);'));
  assert.ok(f.indexOf('voiceNarrateRate') < f.indexOf('voiceEffNow'));
  // the rate is set for the token voiceSpeak's first step (voiceStopPlayback) is about to make
  assert.match(js, /voiceNarrateRate = \{ token: voicePlay\.token \+ 1, rate: speed \|\| 0 \};/);
  // behaviour
  const make = new Function('voicePlay', 'voiceEffNow', 'voiceCleanSpeed', 'let voiceNarrateRate = { token: -1, rate: 0 };\n' + f + '\nreturn { voiceSpeedFor, set: (v) => { voiceNarrateRate = v; } };');
  const play = { token: 5 };
  const o = make(play, () => ({ voiceSpeed: 1 }), (v) => v);
  assert.equal(o.voiceSpeedFor('a'), 1);
  o.set({ token: 5, rate: 1.6 });
  assert.equal(o.voiceSpeedFor('a'), 1.6);
  play.token = 6;   // any other playback ends the override
  assert.equal(o.voiceSpeedFor('a'), 1);
});

test('the capture-phase click and key listeners keep the header from toggling', () => {
  assert.match(js, /document\.addEventListener\('click', \(e\) => \{\s*const b = e\.target\.closest && e\.target\.closest\('\.rs-narrate'\);[\s\S]*?\}, true\);/);
  assert.match(js, /closest\('\.rs-narrate, \.rs-narrate-rate, \.rs-narrate-go'\)\) e\.stopPropagation\(\);[\s\S]{0,200}\}, true\);/);
  assert.match(js, /e\.preventDefault\(\); e\.stopPropagation\(\);\s*const holder = narrateHolders/);
});

test('the narrator is made lazily with the desktop deps and words', () => {
  assert.match(js, /ReasonNarrate\.createNarrator\(\{/);
  assert.match(js, /Voice is off, so the reasoning cannot be read aloud\./);
  assert.match(js, /Voice is off on this Maestro, so the reasoning cannot be read aloud\. Ask \$\{voiceAdminLabel\(\)\} to turn it on\./);
  assert.match(js, /Voice is not ready yet, so the reasoning cannot be read aloud\./);
  assert.match(js, /label: 'Open Voice settings'/);
  assert.match(js, /storage: localStorage, tabStorage: tab, who: /);
});

test('phone reasoning header: the label never wraps or shrinks, the count gives way whole, Narrate keeps its words and a 36px tap height', () => {
  const fs = require('fs'), path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
  const rule = (sel) => { const m = html.match(new RegExp('\\n\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\{([^}]*)\\}')); assert.ok(m, sel); return m[1]; };
  const label = rule('.rsn-label');
  assert.match(label, /white-space: nowrap/); assert.match(label, /flex-shrink: 0/);
  const count = rule('.rsn-count');
  assert.match(count, /flex: 1 1 0/); assert.match(count, /min-width: 0/); assert.match(count, /overflow: hidden/); assert.match(count, /height: 1\.4em/);
  assert.doesNotMatch(count, /text-overflow: ellipsis/, 'never cut mid-word');
  assert.match(rule('.rsn-head'), /flex-wrap: wrap/, 'buttons may go to a second line, never the label');
  const btn = rule('.rs-narrate');
  assert.match(btn, /min-height: 36px/); assert.match(btn, /white-space: nowrap/); assert.match(btn, /flex-shrink: 0/);
  // "N words" is one unbreakable piece after a zero-width break; "thinking…" is a separate piece after it
  assert.match(js, /textContent = `\\u200b·\\u00a0\$\{rsnCount\(r\)\.replace\(\/ \/g, '\\u00a0'\)\}\$\{r\.live \? '\\u200b ·\\u00a0thinking…' : ''\}`;/);
  const RN = require('../lib/ui-reason-narrate');
  assert.equal(RN.LABEL_OFF, 'Narrate'); assert.equal(RN.LABEL_ON, 'Stop narrating');
});
