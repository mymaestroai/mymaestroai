'use strict';
// Source checks: net_share_done (the result of a confirmed share card, with Undo) and peer_shared (the other side shared with us)
// reach the desktop/Simple page, the settings-only frame and the phone.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('app.js listens for net_share_done and shows the result with Undo', () => {
  const s = read('app.js');
  assert.match(s, /addEventListener\('net_share_done',[^\n]*netShareDone\(ev\)/);
  const i = s.indexOf('function netShareDone(ev)');
  assert.ok(i > 0);
  const body = s.slice(i, s.indexOf('function hubToast', i));
  assert.ok(body.includes("'/api/net/share-changes/undo'") && body.includes("method: 'POST'") && body.includes("credentials: 'include'"));
  assert.ok(body.includes('JSON.stringify({ id: undoId })'));
  assert.ok(body.includes("'Undone.'") && body.includes("'Undo'") && body.includes('stepUp === true'));
  assert.ok(body.includes("kind: 'changed'") && body.includes('N.onEvent('));
  assert.ok(body.includes('appendSystemNotice(') && body.includes('.textContent = text'));
  assert.ok(!/innerHTML/.test(body));
});

test('app.js handles peer_shared: toast with the Links screen words, validation accepts arrays', () => {
  const s = read('app.js');
  assert.ok(s.includes("ev.kind === 'peer_shared'") && s.includes('N.peerSharedText(ev)'));
  assert.ok(s.includes("hubToast(words, 6000"));
  const i = s.indexOf('function settingsOnlyMessage(e)');
  const body = s.slice(i, i + 3500);
  assert.ok(body.includes("ev.kind === 'peer_shared'") && body.includes('Array.isArray(a)') && body.includes('x.length <= 80') && body.includes('.slice(0, 20)'));
  assert.ok(body.includes('added: names(ev.added), removed: names(ev.removed)'));
});

test('mobile.js listens for net_share_done: forwards a re-read to the frame, note or strip, Undo', () => {
  const s = read('mobile.js');
  const i = s.indexOf("on('net_share_done'");
  assert.ok(i > 0);
  const body = s.slice(i, s.indexOf("on('agent_updated'", i));
  assert.ok(body.includes("type: 'mm-links-changed'") && body.includes("kind: 'changed'") && body.includes('location.origin'));
  assert.ok(body.includes("'/api/net/share-changes/undo'") && body.includes("credentials: 'include'") && body.includes("'Undone.'") && body.includes('stepUp === true'));
  assert.ok(body.includes('addNote(text)') && body.includes('.textContent = text'));
  assert.ok(!/innerHTML/.test(body));
});

test('mobile.js handles peer_shared: validation with arrays, frame post, toast', () => {
  const s = read('mobile.js');
  const i = s.indexOf("on('links_changed'");
  const body = s.slice(i, i + 3800);
  assert.ok(body.includes("ev.kind === 'peer_shared'"));
  assert.ok(body.includes('Array.isArray(a)') && body.includes('x.length <= 80') && body.includes('.slice(0, 20)'));
  assert.ok(body.includes('...shared } }, location.origin)'));
  assert.ok(body.includes('with you: answer questions only. You can talk to it under Linked in your agent list.') && body.includes('stopped sharing'));
  assert.ok(body.includes("6000, () => settingsSheetOpen('OPT-1110')"));
});
