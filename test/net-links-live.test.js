'use strict';
// Source checks: the links_changed event reaches the Links screen on the desktop/Simple page, the settings-only frame and the phone.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('app.js listens for links_changed and calls netLinksOnEvent', () => {
  const s = read('app.js');
  assert.match(s, /addEventListener\('links_changed',[^\n]*netLinksOnEvent\(ev\)/);
  assert.match(s, /function netLinksOnEvent\(ev\)/);
  assert.ok(s.includes("'Linked with ' + name + '. Choose what to share in Settings, Links.', 6000"));
  assert.ok(s.includes('window.hubNetLinks') && /N\.onEvent\(ev\)/.test(s));
});

test('settingsOnlyMessage accepts mm-links-changed with a validated payload', () => {
  const s = read('app.js');
  const i = s.indexOf('function settingsOnlyMessage(e)');
  const body = s.slice(i, i + 2500);
  assert.ok(body.includes("e.origin !== location.origin"), 'origin check kept');
  assert.ok(body.includes("type === 'mm-links-changed'"));
  assert.ok(body.includes("ev.linkId.length <= 200") && body.includes("typeof ev.peerName === 'string'"));
  assert.ok(body.includes('netLinksOnEvent('));
});

test('mobile.js handles links_changed: frame post, else a toast for a new link', () => {
  const s = read('mobile.js');
  const i = s.indexOf("on('links_changed'");
  assert.ok(i > 0);
  const body = s.slice(i, i + 2600);
  assert.ok(body.includes("type: 'mm-links-changed'") && body.includes('location.origin'));
  assert.ok(body.includes('s.frame.contentWindow.postMessage'));
  assert.ok(body.includes("toast('Linked with ' + (peerName || 'the other Maestro') + '. Choose what to share in Settings, Links.', 6000"));
  assert.ok(body.includes("settingsSheetOpen('OPT-1110')"));
});
