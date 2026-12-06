'use strict';
// turn_start and turn_end carry `starter` { kind, id }. An admin viewer sees it; any other viewer only a person turn that is their own.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHubEvents } = require('../lib/hub-events');

function fakeClient(headers = {}, url = '/api/events') {
  const out = [];
  const res = { writableLength: 0, writeHead() {}, write(s) { out.push(s); return true; }, on() {}, destroy() {} };
  return { req: { headers, url }, res, out };
}
const frames = (out) => out.filter((s) => typeof s === 'string' && s.startsWith('id: ')).map((s) => JSON.parse(s.split('\ndata: ')[1]));
const turnFrames = (c) => frames(c.out).filter((f) => f.type === 'turn_start' || f.type === 'turn_end');
const viewer = (me, isAdmin = false) => ({ isAdmin, isPerson: (k) => k === me, filter: () => true, visibleAgent: () => true });
const sink = { write() { return true; } };

function run(hub, starter) {
  const tap = hub.tapTurn(sink, { agent: 'agent-a', origin: { kind: 'user' }, message: 'hi', starter });
  tap.finish();
}

test('the hub itself (and onPublish listeners) see starter on turn_start and turn_end', () => {
  const hub = createHubEvents();
  const seen = [];
  hub.onPublish((e) => seen.push(e));
  run(hub, { kind: 'token', id: 'tok-1' });
  assert.deepEqual(seen.filter((e) => e.type === 'turn_start' || e.type === 'turn_end').map((e) => e.starter), [{ kind: 'token', id: 'tok-1' }, { kind: 'token', id: 'tok-1' }]);
});

test('live: admin sees starter, a member does not, the owner of a person turn does', () => {
  const hub = createHubEvents();
  const admin = fakeClient(); hub.subscribe(admin.req, admin.res, viewer('u-admin', true));
  const sam = fakeClient(); hub.subscribe(sam.req, sam.res, viewer('u-sam'));
  const eve = fakeClient(); hub.subscribe(eve.req, eve.res, viewer('u-eve'));
  run(hub, { kind: 'person', id: 'u-sam' });
  run(hub, { kind: 'net', id: 'link-1' });
  const a = turnFrames(admin);
  assert.equal(a.length, 4);
  assert.deepEqual(a.map((f) => f.starter), [{ kind: 'person', id: 'u-sam' }, { kind: 'person', id: 'u-sam' }, { kind: 'net', id: 'link-1' }, { kind: 'net', id: 'link-1' }]);
  const s = turnFrames(sam);
  assert.equal(s.length, 4);
  assert.deepEqual(s.map((f) => f.starter), [{ kind: 'person', id: 'u-sam' }, { kind: 'person', id: 'u-sam' }, undefined, undefined]);
  const e = turnFrames(eve);
  assert.equal(e.length, 4);
  assert.ok(e.every((f) => !('starter' in f)));
  assert.ok(!eve.out.some((x) => typeof x === 'string' && (x.includes('u-sam') || x.includes('link-1'))), 'nothing of it on the wire');
});

test('replay (Last-Event-ID and ?since=) applies the same filter', () => {
  const hub = createHubEvents();
  run(hub, { kind: 'person', id: 'u-sam' });
  run(hub, { kind: 'service', id: 'agent-b' });
  for (const [url, headers] of [['/api/events?since=1', {}], ['/api/events', { 'last-event-id': '1' }]]) {
    const admin = fakeClient(headers, url); hub.subscribe(admin.req, admin.res, viewer('u-admin', true));
    const sam = fakeClient(headers, url); hub.subscribe(sam.req, sam.res, viewer('u-sam'));
    const eve = fakeClient(headers, url); hub.subscribe(eve.req, eve.res, viewer('u-eve'));
    const a = turnFrames(admin), s = turnFrames(sam), e = turnFrames(eve);
    assert.ok(a.length >= 3);
    assert.ok(a.every((f) => f.starter));
    assert.equal(s.length, a.length);
    assert.deepEqual(s.map((f) => !!f.starter), a.map((f) => f.starter.kind === 'person'));
    assert.ok(e.every((f) => !('starter' in f)));
  }
});

test('the ring entry is not changed by the filtering (a later admin replay still has starter)', () => {
  const hub = createHubEvents();
  const eve = fakeClient(); hub.subscribe(eve.req, eve.res, viewer('u-eve'));
  run(hub, { kind: 'token', id: 'tok-1' });
  assert.ok(hub.recent(0).filter((e) => e.type === 'turn_start')[0].starter);
});

test('a viewer without isPerson never gets a starter; a turn with no starter has no field', () => {
  const hub = createHubEvents();
  const v = fakeClient(); hub.subscribe(v.req, v.res, { isAdmin: false, filter: () => true, visibleAgent: () => true });
  run(hub, { kind: 'person', id: 'u-sam' });
  run(hub, null);
  const f = turnFrames(v);
  assert.equal(f.length, 4);
  assert.ok(f.every((x) => !('starter' in x)));
  assert.ok(!('starter' in hub.recent(0).filter((e) => e.type === 'turn_start')[1]));
});
