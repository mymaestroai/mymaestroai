'use strict';
// When the microphone cannot start, every path says in plain words what to do (lib/ui-voice.js voiceMicTroubleText, carried
// by app.js and mobile.js): refused (the browser's site permission AND the computer's privacy setting for the browser, or for
// the My Maestro AI Mac app; installed from the Home Screen or as an app window there is no address bar), no device, a
// microphone that can't do what was asked, in use or interrupted, and a page that can't reach the microphone (plain http, or
// the browser offers none). The calls, tap to talk, the Settings test, the room / car checks, the microphone choice and the
// in-call retry all use it, on the computer's page and on the phone's.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../lib/ui-voice');
Object.assign(globalThis, V);   // the call file uses these helpers as globals, like the pages
const C = require('../lib/ui-voice-call');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const call = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-voice-call.js'), 'utf8');

const md = { getUserMedia() {} };
const NAV = {
  macChrome: { userAgentData: { platform: 'macOS' }, platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158', mediaDevices: md },
  macFirefox: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0', maxTouchPoints: 0, mediaDevices: md },
  windows: { userAgentData: { platform: 'Windows' }, platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158', mediaDevices: md },
  linux: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/150', mediaDevices: md },
  android: { userAgentData: { platform: 'Android' }, userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/158 Mobile', mediaDevices: md },
  iphone: { platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari', mediaDevices: md },
  ipadDesktop: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', maxTouchPoints: 5, mediaDevices: md },
};
const err = (name, message = 'x', extra = {}) => Object.assign(new Error(message), { name, ...extra });
const say = (e, nav, o = {}) => V.voiceMicTroubleText(e, { nav, app: false, installed: false, secure: true, ...o });

// The exact words, so the PR description and this file agree.
const SITE = 'The microphone is blocked. Allow it for this site in your browser (the icon next to the address)';
const MAC = 'on this Mac: System Settings → Privacy & Security → Microphone → turn on your browser, then quit and reopen it.';
const WIN = 'in Windows: Settings → Privacy & security → Microphone → turn on Microphone access and Let desktop apps access your microphone. Then try again.';
const WORDS = {
  macChrome: `${SITE}, and ${MAC}`,
  macFirefox: `${SITE}, and ${MAC}`,
  windows: `${SITE}, and ${WIN}`,
  linux: `${SITE}, and check that this computer lets your browser use the microphone. Then try again.`,
  android: `${SITE}, or in Chrome: Settings → Site settings → Microphone; and in your phone's settings, allow the microphone for your browser. Then try again.`,
  iphone: `${SITE}, and in the Settings app allow the microphone for your browser (Safari or Chrome). Then try again.`,
  ipadDesktop: `${SITE}, and in the Settings app allow the microphone for your browser (Safari or Chrome). Then try again.`,
};

test('refused in a browser tab: the site permission and the computer\'s privacy setting, in the words of each system', () => {
  for (const name of ['NotAllowedError', 'SecurityError']) {
    for (const [k, nav] of Object.entries(NAV)) assert.strictEqual(say(err(name), nav), WORDS[k], `${name} / ${k}`);
  }
});

test('refused in an installed app (Home Screen, app window): no address bar, so the browser\'s and the device\'s settings', () => {
  const inst = (nav) => say(err('NotAllowedError'), nav, { installed: true });
  assert.strictEqual(inst(NAV.iphone), 'The microphone is blocked. In the Settings app, allow the microphone for the browser you added My Maestro from (Safari or Chrome), then open My Maestro again.');
  assert.strictEqual(inst(NAV.ipadDesktop), inst(NAV.iphone));
  assert.strictEqual(inst(NAV.android), 'The microphone is blocked. In Chrome: Settings → Site settings → Microphone → allow this site; and in your phone\'s settings, allow the microphone for Chrome. Then open My Maestro again.');
  assert.strictEqual(inst(NAV.macChrome), `The microphone is blocked. Allow it for My Maestro in your browser's site settings, and ${MAC}`);
  assert.strictEqual(inst(NAV.windows), `The microphone is blocked. Allow it for My Maestro in your browser's site settings, and ${WIN}`);
  for (const nav of Object.values(NAV)) assert.doesNotMatch(inst(nav), /next to the address/, 'never the address bar an installed app does not have');
  // Found by itself: Safari's navigator.standalone, or a display-mode media query (as mobile.js appIsInstalled)
  const saved = globalThis.window;
  try {
    globalThis.window = { matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }), isSecureContext: true };
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.android, app: false }), /^The microphone is blocked\. In Chrome: Settings → Site settings/);
    globalThis.window = { matchMedia: () => ({ matches: false }), isSecureContext: true };
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: { ...NAV.iphone, standalone: true }, app: false }), /added My Maestro from/);
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.iphone, app: false }), /next to the address/, 'a Safari tab');
  } finally { if (saved === undefined) delete globalThis.window; else globalThis.window = saved; }
});

test('in the My Maestro AI Mac app: the app\'s own privacy switch, never "your browser"', () => {
  const t = say(err('NotAllowedError'), NAV.macChrome, { app: true });
  assert.strictEqual(t, 'My Maestro AI may not use the microphone. On this Mac: System Settings → Privacy & Security → Microphone → turn on My Maestro AI, then quit and reopen the app.');
  const saved = globalThis.window;
  try {
    globalThis.window = { webkit: { messageHandlers: { mmActiveAgent: {} } } };
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.macChrome, installed: false }), /^My Maestro AI may not use the microphone/);
    globalThis.window = { webkit: { messageHandlers: {} } };   // Safari: no such handler
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.macChrome, installed: false }), /^The microphone is blocked/);
  } finally { if (saved === undefined) delete globalThis.window; else globalThis.window = saved; }
});

test('no device, a microphone that can\'t do what was asked, in use, interrupted, no access to the microphone, anything else', () => {
  assert.strictEqual(say(err('NotFoundError'), NAV.macChrome), 'No microphone was found. Connect one, or choose another in the sound settings, and try again.');
  assert.strictEqual(say(err('OverconstrainedError', '', { constraint: 'deviceId' }), NAV.macChrome), 'The chosen microphone could not be used as asked. Choose another microphone, or the default one, and try again.', 'it exists: not "none was found"');
  assert.strictEqual(say(err('NotReadableError'), NAV.windows), 'The microphone could not be started: another app may be using it. Close that app and try again.');
  assert.strictEqual(say(err('AbortError'), NAV.windows), 'The microphone could not be started. Try again; if it keeps happening, close other apps that use the microphone.', 'not claimed to be another app');
  const noApi = { platform: 'MacIntel', userAgent: 'Macintosh' };
  assert.strictEqual(say(new TypeError('x'), noApi, { secure: false }), 'The microphone only works when My Maestro is open at a secure address: https:// or http://localhost, not a plain http:// network address.');
  assert.strictEqual(say(new TypeError('x'), noApi, { secure: true }), 'This browser does not offer the microphone to this page (it may be turned off for websites in its settings). Check the browser\'s settings, or try another browser.', 'https, but no capture API: not blamed on the address');
  assert.strictEqual(say(err('WeirdError', 'Something odd'), NAV.linux), 'The microphone did not start (Something odd). Try again.');
  assert.strictEqual(say(null, NAV.linux), 'The microphone did not start. Try again.');
  // For support: the name, the message and the failed constraint
  assert.strictEqual(V.voiceMicTroubleDetail(err('OverconstrainedError', 'no such device', { constraint: 'deviceId' })), 'OverconstrainedError: no such device · constraint: deviceId');
  assert.strictEqual(V.voiceMicTroubleDetail(null), 'no error');
});

test('the real opener: a refusal on the plain second try wins over the first try\'s constraint failure', async () => {
  const nav = (errors) => ({ mediaDevices: { getUserMedia: async () => { const e = errors.shift(); if (e) throw e; return { getTracks: () => [] }; } } });
  // The microphone rejects the processing constraints, then the browser denies permission on the plain try
  let caught = null;
  try { await C.voiceOpenMicStream(nav([err('OverconstrainedError', 'echoCancellation', { constraint: 'echoCancellation' }), err('NotAllowedError', 'Permission denied')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.name, 'NotAllowedError');
  assert.strictEqual(say(caught, NAV.macChrome), WORDS.macChrome, 'the person is told about the permission, not to connect a microphone');
  caught = null;
  try { await C.voiceOpenMicStream(nav([err('OverconstrainedError', 'x'), err('SecurityError', 'insecure')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.name, 'SecurityError');
  // Any other second failure: the first error is still the news (as before)
  caught = null;
  try { await C.voiceOpenMicStream(nav([err('OverconstrainedError', 'first'), err('NotFoundError', 'second')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.message, 'first');
  // A refusal on the first try ends it at once
  caught = null;
  try { await C.voiceOpenMicStream(nav([err('NotAllowedError', 'no')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.name, 'NotAllowedError');
});

// What stays matched on source text (cheap to run for real only in a browser): which page function each path calls, the
// durations the pages pass, and the in-call retry tap. The call controller's own failure and retry are run for real in
// test/ui-voice-call.test.js.
test('every path uses it: the computer\'s page, the phone\'s page and the calls on both (source text)', () => {
  assert.match(app, /function voiceMicError\(e\) \{ try \{ console\.warn\('\[voice\] microphone:', voiceMicTroubleDetail\(e\)\); \} catch \{[^}]*\} return voiceMicTroubleText\(e\); \}/);
  assert.ok((app.match(/voiceMicError\((e|err)\)/g) || []).length >= 9, 'every desktop path and the retry');
  assert.match(mob, /const voiceErr = \(e\) => \{ try \{ console\.warn\('\[voice\] microphone:', voiceMicTroubleDetail\(e\)\); \} catch \{[^}]*\} return voiceMicTroubleText\(e\); \};/);
  assert.doesNotMatch(app, /microphone is blocked: allow it for this site in the browser, then tap again/);
  assert.doesNotMatch(mob, /allow it for this site in the browser settings/);
  const failLine = "return fail(typeof voiceMicTroubleText === 'function' ? voiceMicTroubleText(vadErr) : 'Could not start the microphone: ' + (vadErr.message || vadErr), true);";
  for (const [name, src] of [['lib/ui-voice-call.js', call], ['app.js', app], ['mobile.js', mob]]) assert.ok(src.includes(failLine), name);
});

test('long enough to read: 10 s for microphone guidance, also a short one during a call, and on an in-call retry (source text)', () => {
  assert.doesNotMatch(app, /hubToast\(voiceMicError\(e\)\)/);
  assert.ok((app.match(/hubToast\(voiceMicError\(e\), 10000\)/g) || []).length >= 4);
  assert.ok((mob.match(/toast\(voiceErr\(e\), 10000\)/g) || []).length >= 8);
  assert.match(app, /toast: \(msg, o\) => hubToast\(msg, \(o && o\.long\) \|\| String\(msg\)\.length > 90 \? 10000 : 3000\)/);
  assert.match(mob, /toast: \(msg, o\) => toast\(msg, \(o && o\.long\) \|\| String\(msg\)\.length > 90 \? 10000 : 4000\)/);
  assert.match(app, /hubToast\(err \? voiceMicError\(err\) : 'Still no microphone\.', 10000\)/, 'the computer\'s retry gives the reason');
  assert.strictEqual((mob.match(/toast\(err \? voiceErr\(err\) : 'Still no microphone\.', 10000\)/g) || []).length, 2, 'both of the phone\'s retry taps');
  assert.doesNotMatch(app + mob, /hubToast\('Still no microphone\.'\)|toast\('Still no microphone\.'\)/);
});
