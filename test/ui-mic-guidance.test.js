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
  // the two reproduced cases of round 2: an app installed from Firefox on Android, a Safari Dock app on a Mac
  androidFirefox: { platform: 'Linux armv81', userAgent: 'Mozilla/5.0 (Android 16; Mobile; rv:150.0) Gecko/150.0 Firefox/150.0', maxTouchPoints: 5, mediaDevices: md },
  macSafari: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15', maxTouchPoints: 0, mediaDevices: md },
};
const err = (name, message = 'x', extra = {}) => Object.assign(new Error(message), { name, ...extra });
const say = (e, nav, o = {}) => V.voiceMicTroubleText(e, { nav, app: false, installed: false, secure: true, ...o });

// The exact words, so the PR description and this file agree. No browser is named anywhere: the page identifies none.
const SITE = 'The microphone is blocked. Allow it for this site in your browser (the icon next to the address)';
const MAC = 'on this Mac: System Settings → Privacy & Security → Microphone → turn on your browser, then quit and reopen it.';
const WIN = 'in Windows Settings (search for Microphone), turn on microphone access for apps and for desktop apps. Then try again.';
const IOS = `${SITE}, and in the Settings app allow the microphone for your browser. Then try again.`;
const DROID = `${SITE}, and in your phone's settings allow the microphone for your browser. Then try again.`;
const WORDS = {
  macChrome: `${SITE}, and ${MAC}`,
  macFirefox: `${SITE}, and ${MAC}`,
  macSafari: `${SITE}, and ${MAC}`,
  windows: `${SITE}, and ${WIN}`,
  linux: `${SITE}, and check that this computer lets your browser use the microphone. Then try again.`,
  android: DROID,
  androidFirefox: DROID,
  iphone: IOS,
  ipadDesktop: IOS,
};
const OWN = 'The microphone is blocked. Allow it in My Maestro\'s own site settings or in those of the browser you installed it from';
const INST_IOS = 'The microphone is blocked. In the Settings app, allow the microphone for the browser you added My Maestro from, then open My Maestro again.';
const INST_DROID = `${OWN}, and in your phone's settings allow the microphone for that browser. Then open My Maestro again.`;
const INST_MAC = 'The microphone is blocked. On this Mac: System Settings → Privacy & Security → Microphone → turn on My Maestro, or the browser you installed it from, then quit and reopen My Maestro.';
const INSTALLED = {
  macChrome: INST_MAC,
  macFirefox: INST_MAC,
  macSafari: INST_MAC,
  windows: `${OWN}, and ${WIN}`,
  linux: `${OWN}, and check that this computer lets that browser use the microphone. Then try again.`,
  android: INST_DROID,
  androidFirefox: INST_DROID,
  iphone: INST_IOS,
  ipadDesktop: INST_IOS,
};

test('refused in a browser tab: the site permission and the computer\'s privacy setting, in the words of each system', () => {
  for (const name of ['NotAllowedError', 'SecurityError']) {
    for (const [k, nav] of Object.entries(NAV)) assert.strictEqual(say(err(name), nav), WORDS[k], `${name} / ${k}`);
  }
});

test('refused in an installed app (Home Screen, Dock, app window): no address bar, so My Maestro\'s own and the browser\'s settings', () => {
  const inst = (nav) => say(err('NotAllowedError'), nav, { installed: true });
  for (const [k, nav] of Object.entries(NAV)) assert.strictEqual(inst(nav), INSTALLED[k], k);
  for (const nav of Object.values(NAV)) assert.doesNotMatch(inst(nav), /next to the address/, 'never the address bar an installed app does not have');
  // Found by itself: Safari's navigator.standalone, or a display-mode media query (as mobile.js appIsInstalled)
  const saved = globalThis.window;
  try {
    globalThis.window = { matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }), isSecureContext: true };
    assert.strictEqual(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.android, app: false }), INST_DROID);
    globalThis.window = { matchMedia: () => ({ matches: false }), isSecureContext: true };
    assert.strictEqual(V.voiceMicTroubleText(err('NotAllowedError'), { nav: { ...NAV.iphone, standalone: true }, app: false }), INST_IOS);
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.iphone, app: false }), /next to the address/, 'a Safari tab');
  } finally { if (saved === undefined) delete globalThis.window; else globalThis.window = saved; }
});

test('the two reproduced cases: Firefox app on Android is not sent to Chrome; Safari Dock app on a Mac turns on My Maestro itself', () => {
  const saved = globalThis.window;
  try {
    globalThis.window = { matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }), isSecureContext: true };
    const fx = V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.androidFirefox, app: false });
    assert.strictEqual(fx, INST_DROID);
    assert.doesNotMatch(fx, /Chrome/);
    const dock = V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.macSafari, app: false });
    assert.strictEqual(dock, INST_MAC);
    assert.match(dock, /Privacy & Security → Microphone → turn on My Maestro/, 'a Safari web app has its own entry there');
  } finally { if (saved === undefined) delete globalThis.window; else globalThis.window = saved; }
});

test('guard: no refusal text, installed or in a tab, names a browser (the page never identifies one)', () => {
  const BROWSER = /\b(Chrome|Chromium|Safari|Firefox|Edge|Opera|Brave|Samsung Internet)\b/;
  const more = {
    edgeWin: { userAgentData: { platform: 'Windows' }, platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158 Edg/158', mediaDevices: md },
    firefoxWin: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0', mediaDevices: md },
    iphoneChrome: { platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) CriOS/158 Mobile Safari', mediaDevices: md },
    unknown: { mediaDevices: md },
  };
  for (const [k, nav] of Object.entries({ ...NAV, ...more })) {
    for (const installed of [false, true]) {
      for (const name of ['NotAllowedError', 'SecurityError']) {
        const t = say(err(name), nav, { installed });
        assert.doesNotMatch(t, BROWSER, `${k} installed=${installed} ${name}: ${t}`);
        if (installed) assert.doesNotMatch(t, /next to the address/, k);
      }
    }
  }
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
  // Any other second failure: the plain try's own error is the news (the first was about constraints that try dropped)
  caught = null;
  try { await C.voiceOpenMicStream(nav([err('OverconstrainedError', 'first'), err('NotFoundError', 'second')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.message, 'second');
  // A refusal on the first try ends it at once
  caught = null;
  try { await C.voiceOpenMicStream(nav([err('NotAllowedError', 'no')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.name, 'NotAllowedError');
});

// What stays matched on source text (cheap to run for real only in a browser): which page function each path calls, the
// durations the pages pass, and the in-call retry tap. The call controller's own failure and retry are run for real in
// test/ui-voice-call.test.js.
test('every path uses it: the computer\'s page, the phone\'s page and the calls on both (source text)', () => {
  const micErrSrc = app.slice(app.indexOf('function voiceMicError(e) {'), app.indexOf('async function voiceOpenMic('));
  assert.match(micErrSrc, /if \(!\(e && e\.voiceMicCapture === true\)\) return 'Microphone: '/, 'only the capture\'s own errors (test/ui-mic-review-fixes)');
  assert.match(micErrSrc, /console\.warn\('\[voice\] microphone:', voiceMicTroubleDetail\(e\)\)/);
  assert.match(micErrSrc, /return voiceMicTroubleText\(e\);/);
  assert.ok((app.match(/voiceMicError\((e|err)\)/g) || []).length >= 9, 'every desktop path and the retry');
  const voiceErrSrc = mob.slice(mob.indexOf('const voiceErr = (e) => {'), mob.indexOf('function voicePrefsNow()'));
  assert.match(voiceErrSrc, /console\.warn\('\[voice\] microphone:', voiceMicTroubleDetail\(e\)\)/);
  assert.match(voiceErrSrc, /return voiceMicTroubleText\(e\);/);
  assert.doesNotMatch(app, /microphone is blocked: allow it for this site in the browser, then tap again/);
  assert.doesNotMatch(mob, /allow it for this site in the browser settings/);
  const failLine = "return fail(capture ? voiceMicTroubleText(vadErr) : 'Could not start the microphone: ' + (vadErr.message || vadErr), true);";   // capture: only the opener's own (marked) errors (test/ui-voice-call)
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
