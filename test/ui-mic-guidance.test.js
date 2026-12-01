'use strict';
// When the microphone cannot start, every path says in plain words what to do (lib/ui-voice.js voiceMicTroubleText, carried
// by app.js and mobile.js): refused (the browser's site permission AND the computer's privacy setting for the browser, or for
// the My Maestro AI Mac app), no device, in use, and an address that is not secure. The calls, tap to talk, the Settings
// test, the room / car checks and the microphone choice all use it, on the computer's page and on the phone's.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../lib/ui-voice');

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
const err = (name, message = 'x') => Object.assign(new Error(message), { name });
const say = (e, nav, app = false) => V.voiceMicTroubleText(e, { nav, app });

test('refused: both the site permission and the computer\'s privacy setting, in the words of each system', () => {
  const site = /^The microphone is blocked\. Allow it for this site in your browser \(the icon next to the address\)/;
  for (const name of ['NotAllowedError', 'SecurityError']) {
    for (const [k, nav] of Object.entries(NAV)) assert.match(say(err(name), nav), site, `${name} / ${k}`);
  }
  assert.match(say(err('NotAllowedError'), NAV.macChrome), /on this Mac: System Settings → Privacy & Security → Microphone → turn on your browser, then quit and reopen it\.$/);
  assert.match(say(err('NotAllowedError'), NAV.macFirefox), /on this Mac: System Settings → Privacy & Security → Microphone/, 'Firefox on a Mac (no userAgentData)');
  assert.match(say(err('NotAllowedError'), NAV.windows), /in Windows: Settings → Privacy & security → Microphone → let your browser use it\. Then try again\.$/);
  assert.match(say(err('NotAllowedError'), NAV.android), /in Android Settings → Apps → your browser → Permissions → Microphone → Allow\. Then try again\.$/);
  assert.match(say(err('NotAllowedError'), NAV.iphone), /in the Settings app → your browser \(Safari or Chrome\) → Microphone\. Then try again\.$/);
  assert.match(say(err('NotAllowedError'), NAV.ipadDesktop), /Settings app/, 'an iPad asking for the desktop site is not taken for a Mac');
  assert.match(say(err('NotAllowedError'), NAV.linux), /check that this computer lets your browser use the microphone\. Then try again\.$/, 'neutral where the page cannot tell');
});

test('in the My Maestro AI Mac app: the app\'s own privacy switch, never "your browser"', () => {
  const t = say(err('NotAllowedError'), NAV.macChrome, true);
  assert.strictEqual(t, 'My Maestro AI may not use the microphone. On this Mac: System Settings → Privacy & Security → Microphone → turn on My Maestro AI, then quit and reopen the app.');
  assert.doesNotMatch(t, /browser/);
  // Found by itself: the app's page has window.webkit.messageHandlers.mmActiveAgent (PageScripts.swift); browsers don't
  const saved = globalThis.window;
  try {
    globalThis.window = { webkit: { messageHandlers: { mmActiveAgent: {} } } };
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.macChrome }), /^My Maestro AI may not use the microphone/);
    globalThis.window = { webkit: { messageHandlers: {} } };   // Safari: no such handler
    assert.match(V.voiceMicTroubleText(err('NotAllowedError'), { nav: NAV.macChrome }), /^The microphone is blocked/);
  } finally { if (saved === undefined) delete globalThis.window; else globalThis.window = saved; }
});

test('no device, in use, an address that is not secure, and anything else', () => {
  for (const name of ['NotFoundError', 'OverconstrainedError']) assert.strictEqual(say(err(name), NAV.macChrome), 'No microphone was found. Connect one, or choose another in the sound settings, and try again.');
  for (const name of ['NotReadableError', 'AbortError']) assert.strictEqual(say(err(name), NAV.windows), 'The microphone could not be started: another app may be using it. Close that app and try again.');
  const insecure = 'The microphone only works when My Maestro is open at a secure address: https:// or http://localhost, not a plain http:// network address.';
  assert.strictEqual(say(new TypeError("Cannot read properties of undefined (reading 'getUserMedia')"), { platform: 'MacIntel', userAgent: 'Macintosh' }), insecure, 'no mediaDevices: a plain http:// address');
  assert.strictEqual(say(err('NotAllowedError'), { userAgent: 'x', mediaDevices: undefined }), insecure, 'whatever the error, without the API the address is the cause');
  assert.strictEqual(say(err('WeirdError', 'Something odd'), NAV.linux), 'The microphone did not start (Something odd). Try again.', 'unknown: the browser\'s words kept as a detail');
  assert.strictEqual(say(null, NAV.linux), 'The microphone did not start. Try again.');
});

test('every path uses it: the computer\'s page, the phone\'s page and the calls on both', () => {
  // The computer's page: one function for tap to talk, the Settings test, the call bar and the microphone choice
  assert.match(app, /function voiceMicError\(e\) \{ return voiceMicTroubleText\(e\); \}/);
  const uses = app.match(/voiceMicError\(e\)/g) || [];
  assert.ok(uses.length >= 8, `voiceMicError used on every path (${uses.length})`);
  assert.doesNotMatch(app, /microphone is blocked: allow it for this site in the browser, then tap again/, 'the old one-cause wording is gone');
  // The phone's page
  assert.match(mob, /const voiceErr = \(e\) => voiceMicTroubleText\(e\);/);
  assert.doesNotMatch(mob, /allow it for this site in the browser settings/);
  // Calls (the shared call controller, carried by both pages): the same guidance, not "Could not start the microphone: <raw>"
  const failLine = "if (vadErr) return fail(typeof voiceMicTroubleText === 'function' ? voiceMicTroubleText(vadErr) : 'Could not start the microphone: ' + (vadErr.message || vadErr));";
  for (const [name, src] of [['lib/ui-voice-call.js', call], ['app.js', app], ['mobile.js', mob]]) assert.ok(src.includes(failLine), name);
});

test('the guidance stays up long enough to read (10 s) on both pages', () => {
  assert.doesNotMatch(app, /hubToast\(voiceMicError\(e\)\)/, 'no 3 s default left');
  assert.ok((app.match(/hubToast\(voiceMicError\(e\), 10000\)/g) || []).length >= 4);
  assert.doesNotMatch(mob, /toast\(voiceErr\(e\), 4500\)/);
  assert.ok((mob.match(/toast\(voiceErr\(e\), 10000\)/g) || []).length >= 8);
});
