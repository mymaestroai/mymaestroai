'use strict';
// 'Read short extra parts aloud' (detailsReadWords): this install's default (GET /api/voice/status callDetailsDefault: 300 or 40)
// applies until the person chooses a value on this device. Precedence: the person's choice, else the install default.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../lib/ui-voice');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const I300 = V.voiceInstallDefaults({ callDetailsDefault: 300 });
const I40 = V.voiceInstallDefaults({ callDetailsDefault: 40 });
const eff = (prefs, inst, agent) => V.voiceEffectivePrefs(prefs, agent || null, inst);

test('voiceInstallDefaults: 300 only when the server says 300; a missing field or an old server is 40', () => {
  assert.deepStrictEqual(V.voiceInstallDefaults({ callDetailsDefault: 300 }), { detailsReadWords: 300 });
  assert.deepStrictEqual(V.voiceInstallDefaults({ callDetailsDefault: 40 }), { detailsReadWords: 40 });
  assert.deepStrictEqual(V.voiceInstallDefaults({ enabled: true }), { detailsReadWords: 40 });
  assert.deepStrictEqual(V.voiceInstallDefaults(null), { detailsReadWords: 40 });
  assert.deepStrictEqual(V.voiceInstallDefaults(undefined), { detailsReadWords: 40 });
});

test('no status field or callDetailsDefault 40: an untouched pref reads 40', () => {
  const p = { ...V.VOICE_DEFAULT_PREFS };
  assert.strictEqual(eff(p, V.voiceInstallDefaults({})).detailsReadWords, 40);
  assert.strictEqual(eff(p, I40).detailsReadWords, 40);
  assert.strictEqual(eff(p).detailsReadWords, 40);   // no third argument: as before
});

test('callDetailsDefault 300: an untouched pref reads 300', () => {
  assert.strictEqual(eff({ ...V.VOICE_DEFAULT_PREFS }, I300).detailsReadWords, 300);   // saved earlier: 40, not marked
  const none = { ...V.VOICE_DEFAULT_PREFS }; delete none.detailsReadWords;
  assert.strictEqual(eff(none, I300).detailsReadWords, 300);
  assert.strictEqual(eff({ ...V.VOICE_DEFAULT_PREFS, chosen: ['endPause'] }, I300).detailsReadWords, 300);   // another key chosen: 40 is still untouched
});

test('an explicit choice is kept with the install default at 300', () => {
  assert.strictEqual(eff({ ...V.VOICE_DEFAULT_PREFS, detailsReadWords: 40, chosen: ['detailsReadWords'] }, I300).detailsReadWords, 40);
  for (const n of [20, 80, 0]) {
    assert.strictEqual(eff({ ...V.VOICE_DEFAULT_PREFS, detailsReadWords: n }, I300).detailsReadWords, n, 'unmarked ' + n);
    assert.strictEqual(eff({ ...V.VOICE_DEFAULT_PREFS, detailsReadWords: n, chosen: ['detailsReadWords'] }, I300).detailsReadWords, n, 'chosen ' + n);
  }
  assert.strictEqual(eff({ ...V.VOICE_DEFAULT_PREFS, detailsReadWords: 300, chosen: ['detailsReadWords'] }, I40).detailsReadWords, 300);
});

test('voiceDetailsChosen: marked, or a valid value other than 40', () => {
  assert.strictEqual(V.voiceDetailsChosen({ detailsReadWords: 40 }), false);
  assert.strictEqual(V.voiceDetailsChosen({}), false);
  assert.strictEqual(V.voiceDetailsChosen(null), false);
  assert.strictEqual(V.voiceDetailsChosen({ detailsReadWords: 40, chosen: ['endPause'] }), false);
  assert.strictEqual(V.voiceDetailsChosen({ detailsReadWords: 40, chosen: ['detailsReadWords'] }), true);
  for (const n of [0, 20, 80, 300]) assert.strictEqual(V.voiceDetailsChosen({ detailsReadWords: n }), true, String(n));
  assert.strictEqual(V.voiceDetailsChosen({ detailsReadWords: 55 }), false);   // not a valid choice
});

test('back to 40: the untouched pref reads 40 again and the stored prefs are not rewritten', () => {
  const stored = { ...V.VOICE_DEFAULT_PREFS };
  const before = JSON.stringify(stored);
  assert.strictEqual(eff(stored, I300).detailsReadWords, 300);
  assert.strictEqual(JSON.stringify(stored), before);
  assert.strictEqual(eff(stored, I40).detailsReadWords, 40);
  assert.strictEqual(JSON.stringify(stored), before);
});

test('the agent-default keys behave exactly as before; the third argument does not touch them', () => {
  const ag = { endPause: 2000, voiceSpeed: 0.9 };
  const a = V.voiceEffectivePrefs({ ...V.VOICE_DEFAULT_PREFS }, ag);
  const b = V.voiceEffectivePrefs({ ...V.VOICE_DEFAULT_PREFS }, ag, I300);
  assert.strictEqual(a.endPause, 2000);
  assert.strictEqual(b.endPause, 2000);
  assert.strictEqual(b.voiceSpeed, 0.9);
  const { detailsReadWords: _x, ...restB } = b, { detailsReadWords: _y, ...restA } = a;
  assert.deepStrictEqual(restB, restA);
  const chosen = V.voiceEffectivePrefs({ ...V.VOICE_DEFAULT_PREFS, endPause: 1200, chosen: ['endPause'] }, ag, I300);
  assert.strictEqual(chosen.endPause, 1200);
  assert.deepStrictEqual(V.VOICE_AGENT_DEFAULT_KEYS, ['endPause', 'continueWait', 'interruptSensitivity', 'voiceSpeed']);
});

test('the cleaner keeps detailsReadWords in chosen; voiceMarkChosen adds it', () => {
  assert.ok(V.VOICE_CHOSEN_KEYS.includes('detailsReadWords'));
  const cleaned = V.voiceCleanPrefs({ chosen: ['detailsReadWords', 'endPause', 'bogus'] });
  assert.deepStrictEqual([...cleaned.chosen].sort(), ['detailsReadWords', 'endPause']);
  assert.deepStrictEqual(V.voiceMarkChosen({}, ['detailsReadWords']).chosen, ['detailsReadWords']);
  assert.deepStrictEqual(V.voiceMarkChosen({ chosen: ['endPause'] }, ['detailsReadWords']).chosen.sort(), ['detailsReadWords', 'endPause']);
  assert.deepStrictEqual(V.voiceMarkChosen({ chosen: ['detailsReadWords'] }, ['voiceSpeed']).chosen.sort(), ['detailsReadWords', 'voiceSpeed']);
});

test('both pages pass the install defaults in voiceEffNow', () => {
  for (const f of ['mobile.js', 'app.js']) {
    const m = read(f).match(/function voiceEffNow\(agent\) \{[^\n]*\}/);
    assert.ok(m, f);
    assert.match(m[0], /voiceEffectivePrefs\(voicePrefsNow\(\), voiceAgentDefaultsOf\(agent\), voiceInstallDefaults\(voiceStatus\)\)/, f);
  }
});

test('the three controls mark the key chosen on change and carry the same Following line', () => {
  const mob = read('mobile.js'), app = read('app.js'), html = read('mobile.html');
  const LINE = "Following your Maestro's default: ";
  // phone: sheet and panel both save through voicePrefsSave, which marks detailsReadWords chosen whenever it is in the patch
  assert.match(mob, /if \('detailsReadWords' in patch\) changed\.push\('detailsReadWords'\)/);
  assert.match(mob, /\.vs-details'\);\s*\n\s*details\.addEventListener\('change', \(\) => \{ voicePrefsSave\(\{ detailsReadWords: Number\(details\.value\) \}\)/);
  assert.match(mob, /details\?\.addEventListener\('change', \(\) => save\(\{ detailsReadWords: Number\(details\.value\) \}\)\)/);
  assert.match(mob, /const save = \(patch\) => \{ voicePrefsSave\(patch\)/);
  assert.ok(mob.includes('vs-follow-details'));
  assert.match(html, /id="vp-follow-detailsReadWords" hidden/);
  assert.ok(mob.includes("$('vp-follow-detailsReadWords')"));
  assert.ok(mob.includes(LINE + "' + (voiceInstallDefaults(voiceStatus).detailsReadWords === 300 ? 'All plain speech' : 'Up to 40 words')") || mob.includes('"' + LINE + '"'));
  // desktop
  assert.ok(app.includes(`id="st-voice-details" onchange="voiceSettingsSavePrefs('detailsReadWords')"`));
  assert.match(app, /VOICE_CHOSEN_KEYS\.includes\(changed\)\) prefs = voiceMarkChosen\(prefs, \[changed\]\)/);
  assert.ok(app.includes('st-voice-details-follow'));
  assert.ok(app.includes(LINE));
  // same words on all three
  for (const src of [mob, app]) {
    assert.ok(src.includes("'All plain speech' : 'Up to 40 words'"));
    assert.ok(src.includes('"Following your Maestro\'s default: "'));
  }
});

test('the phone and the desktop show the value in force (install default when not chosen)', () => {
  const mob = read('mobile.js'), app = read('app.js');
  assert.ok(mob.includes('const detailsEff = voiceEffNow(current).detailsReadWords'));
  assert.ok(mob.includes("set('vp-details', detailsEff == null ? 40 : detailsEff)"));
  assert.ok(mob.includes("detailsEl.value = String(detailsEff == null ? 40 : detailsEff)"));
  assert.ok(app.includes("voiceEffNow('').detailsReadWords"));
});
