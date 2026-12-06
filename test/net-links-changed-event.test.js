'use strict';
// lib/net/index.js tells open pages (event 'links_changed', admin only) when a link is made, changed or removed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createNet, cleanPeerName, linkEventFor } = require(path.join(__dirname, '..', 'lib', 'net', 'index'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-lce-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
let counter = 0;
function freshDir() {
  const dir = path.join(root, `d${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function makeNet(publishEvent) {
  const links = Object.assign(new EventEmitter(), { list: () => [], get: () => null, update() {}, create() {}, remove() {} });
  const n = createNet({ dataDir: freshDir(), isOn: () => false, links, publishEvent });
  return { n, links };
}

test('cleanPeerName: control characters out, trimmed, 80 at most, non-strings empty', () => {
  assert.strictEqual(cleanPeerName('  Ann\u0000\n\u007f '), 'Ann');
  assert.strictEqual(cleanPeerName('x'.repeat(200)).length, 80);
  assert.strictEqual(cleanPeerName(undefined), '');
  assert.strictEqual(cleanPeerName(5), '');
});

test('linkEventFor: remove/forget -> removed, update -> changed, create and junk -> nothing', () => {
  assert.deepStrictEqual(linkEventFor({ type: 'remove', id: 'a' }), { kind: 'removed', linkId: 'a' });
  assert.deepStrictEqual(linkEventFor({ type: 'forget', id: 'a' }), { kind: 'removed', linkId: 'a' });
  assert.deepStrictEqual(linkEventFor({ type: 'update', id: 'a' }), { kind: 'changed', linkId: 'a' });
  assert.strictEqual(linkEventFor({ type: 'create', id: 'a' }), null);
  assert.strictEqual(linkEventFor({ type: 'update' }), null);
  assert.strictEqual(linkEventFor(null), null);
});

test('onLinked publishes exactly one linked event with a cleaned name and only the contract keys', async () => {
  const calls = [];
  const { n } = makeNet((t, d) => calls.push([t, d]));
  n.onLinked({ linkId: 'lk-1', role: 'dialer', peerName: ' Bob\u0007' + 'y'.repeat(100), secret: 'S', address: '1.2.3.4' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], 'links_changed');
  assert.deepStrictEqual(calls[0][1], { kind: 'linked', linkId: 'lk-1', peerName: ('Bob' + 'y'.repeat(100)).slice(0, 80), role: 'dialer' });
  n.onLinked({ linkId: 'lk-2', role: 'listener' });
  assert.deepStrictEqual(calls[1][1], { kind: 'linked', linkId: 'lk-2', peerName: '', role: 'listener' });
  await n.stop();
});

test('links changes: create says nothing, update -> changed, remove -> removed; a throwing publisher breaks nothing', async () => {
  const calls = [];
  const a = makeNet((t, d) => { if (t === 'links_changed') calls.push(d); });   // agents_changed is published too (agents on a shared model go OFFLINE)
  a.n.hookForTest();
  a.links.emit('changed', { type: 'create', id: 'lk-1' });
  assert.strictEqual(calls.length, 0);
  a.links.emit('changed', { type: 'update', id: 'lk-1' });
  a.links.emit('changed', { type: 'remove', id: 'lk-1' });
  assert.deepStrictEqual(calls, [{ kind: 'changed', linkId: 'lk-1' }, { kind: 'removed', linkId: 'lk-1' }]);
  await a.n.stop();
  const b = makeNet(() => { throw new Error('bus down'); });
  b.n.hookForTest();
  assert.doesNotThrow(() => b.links.emit('changed', { type: 'update', id: 'lk-9' }));
  assert.doesNotThrow(() => b.n.onLinked({ linkId: 'lk-9', role: 'listener', peerName: 'x' }));
  await b.n.stop();
});

test('a connection opening or closing publishes changed for that link; a throwing publisher breaks nothing', async () => {
  const calls = [];
  const a = makeNet((t, d) => calls.push([t, d]));
  const m = a.n.connections;
  m.emit('connection', { linkId: 'lk-7' });
  m.emit('closed', { linkId: 'lk-7' }, 'gone');
  const ch = calls.filter((c) => c[0] === 'links_changed' && c[1].kind === 'changed' && c[1].linkId === 'lk-7');
  assert.strictEqual(ch.length, 2);
  await a.n.stop();
  const b = makeNet(() => { throw new Error('bus down'); });
  assert.doesNotThrow(() => b.n.connections.emit('connection', { linkId: 'lk-8' }));
  assert.doesNotThrow(() => b.n.connections.emit('closed', { linkId: 'lk-8' }, 'x'));
  await b.n.stop();
});
