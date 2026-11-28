'use strict';
// An event that names one person (onlyPerson: an account id, or 'owner' on a hub without accounts) goes only to that person's pages,
// without the field; push (onPublish) and the hub's own subscriber still see it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHubEvents } = require('../lib/hub-events');
const { personKeyMatches } = require('../lib/push');

const ROOT = path.join(__dirname, '..');

function fakeClient(headers = {}, url = '/api/events') {
  const out = [];
  const handlers = {};
  const res = {
    writableLength: 0,
    writeHead(code, h) { out.push({ head: code, h }); },
    write(s) { out.push(s); return true; },
    on(ev, fn) { handlers[ev] = fn; },
    destroy() { handlers.close?.(); },
  };
  return { req: { headers, url }, res, out, close: () => handlers.close?.() };
}
const frames = out => out.filter(s => typeof s === 'string' && s.startsWith('id: ')).map(s => JSON.parse(s.split('\ndata: ')[1]));
const forOwner = out => frames(out).filter(f => f.type === 'for_owner');
const person = (me) => ({ isAdmin: false, isPerson: (k) => k === me, filter: () => true, visibleAgent: () => true });
const REQ = { agent: 'zz', reason: 'Job finished', turnId: 't1', origin: { kind: 'user' }, requested: true, onlyPerson: 'u-1' };

function threePages(hub) {
  const u1 = fakeClient(); hub.subscribe(u1.req, u1.res, person('u-1'));
  const u2 = fakeClient(); hub.subscribe(u2.req, u2.res, person('u-2'));
  const u3 = fakeClient(); hub.subscribe(u3.req, u3.res, { ...person('u-3'), isAdmin: true });
  return { u1, u2, u3 };
}

test('live: only the requester gets the for_owner frame, and it has no onlyPerson', () => {
  const hub = createHubEvents();
  const { u1, u2, u3 } = threePages(hub);
  hub.publish('for_owner', REQ);
  const got = forOwner(u1.out);
  assert.equal(got.length, 1);
  assert.equal(got[0].requested, true);
  assert.equal(got[0].reason, 'Job finished');
  assert.equal('onlyPerson' in got[0], false);
  assert.ok(!u1.out.some(s => typeof s === 'string' && s.includes('onlyPerson')), 'the field is nowhere in the wire text');
  assert.equal(forOwner(u2.out).length, 0);
  assert.equal(forOwner(u3.out).length, 0);
  assert.ok(!u2.out.concat(u3.out).some(s => typeof s === 'string' && (s.includes('u-1') || s.includes('onlyPerson'))), 'nothing of it reaches the others');
});

test('replay: ?since= and Last-Event-ID follow the same rule', () => {
  const hub = createHubEvents();
  hub.publish('turn_start', { agent: 'zz' });
  hub.publish('for_owner', REQ);
  for (const mk of [() => ['/api/events?since=1', {}], () => ['/api/events', { 'last-event-id': '1' }]]) {
    const [url, headers] = mk();
    const mine = fakeClient(headers, url); hub.subscribe(mine.req, mine.res, person('u-1'));
    const other = fakeClient(headers, url); hub.subscribe(other.req, other.res, person('u-2'));
    const admin = fakeClient(headers, url); hub.subscribe(admin.req, admin.res, { ...person('u-3'), isAdmin: true });
    const got = forOwner(mine.out);
    assert.equal(got.length, 1, url);
    assert.equal('onlyPerson' in got[0], false);
    assert.equal(forOwner(other.out).length, 0);
    assert.equal(forOwner(admin.out).length, 0);
    assert.ok(!other.out.concat(admin.out).some(s => typeof s === 'string' && s.includes('onlyPerson')));
  }
});

test('the hub service subscriber (no opts) keeps the field, live and replayed', () => {
  const hub = createHubEvents();
  const svc = fakeClient(); hub.subscribe(svc.req, svc.res);
  hub.publish('for_owner', REQ);
  assert.equal(forOwner(svc.out)[0].onlyPerson, 'u-1');
  hub.publish('turn_start', { agent: 'zz' });
  hub.publish('for_owner', { ...REQ, turnId: 't2' });
  const r2 = fakeClient({ 'last-event-id': '1' }); hub.subscribe(r2.req, r2.res);   // the hub itself, replayed
  assert.equal(forOwner(r2.out).length, 1);
  assert.equal(forOwner(r2.out)[0].onlyPerson, 'u-1');
});

test('onPublish listeners (push) still see onlyPerson, and the ring entry keeps it', () => {
  const hub = createHubEvents();
  const seen = [];
  hub.onPublish(ev => seen.push(ev));
  const { u1 } = threePages(hub);
  const ev = hub.publish('for_owner', REQ);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].onlyPerson, 'u-1');
  assert.equal(ev.onlyPerson, 'u-1');
  assert.equal(hub.recent(0).find(e => e.type === 'for_owner').onlyPerson, 'u-1');
  assert.equal('onlyPerson' in forOwner(u1.out)[0], false);
  assert.equal(seen[0].onlyPerson, 'u-1', 'the shared event is not mutated by the stream');
});

test('events without onlyPerson go to everyone as before', () => {
  const hub = createHubEvents();
  const { u1, u2, u3 } = threePages(hub);
  hub.publish('for_owner', { agent: 'zz', reason: 'q', turnId: 't', origin: { kind: 'user' }, asks: true });
  hub.publish('turn_end', { agent: 'zz', turnId: 't', ok: true });
  for (const c of [u1, u2, u3]) {
    assert.deepEqual(frames(c.out).map(f => f.type), ['for_owner', 'turn_end']);
  }
  // an empty onlyPerson is no restriction (and is not sent)
  hub.publish('for_owner', { agent: 'zz', reason: 'x', turnId: 't3', origin: { kind: 'user' }, requested: true, onlyPerson: '' });
  for (const c of [u1, u2, u3]) { const f = forOwner(c.out); assert.equal(f.length, 2); assert.equal('onlyPerson' in f[1], false); }
});

test('a subscriber with no isPerson, or one that throws, gets nothing for an onlyPerson event, but everything else', () => {
  const hub = createHubEvents();
  const none = fakeClient(); hub.subscribe(none.req, none.res, { isAdmin: true, filter: () => true });
  const boom = fakeClient(); hub.subscribe(boom.req, boom.res, { isAdmin: true, isPerson: () => { throw new Error('x'); }, filter: () => true });
  hub.publish('for_owner', REQ);
  hub.publish('turn_end', { agent: 'zz' });
  for (const c of [none, boom]) assert.deepEqual(frames(c.out).map(f => f.type), ['turn_end']);
  assert.equal(hub.clientCount(), 2, 'the connection stays');
  const late1 = fakeClient({ 'last-event-id': '0', }, '/api/events?since=1'); hub.subscribe(late1.req, late1.res, { isAdmin: true, filter: () => true });
  assert.equal(forOwner(late1.out).length, 0, 'replay too');
});

test('a member with a redactor: the frame is the redacted one, without onlyPerson', () => {
  const hub = createHubEvents();
  const redact = (ev) => ({ ...ev, reason: 'REDACTED', origin: { kind: 'x' } });
  const mine = fakeClient(); hub.subscribe(mine.req, mine.res, { ...person('u-1'), redact });
  const other = fakeClient(); hub.subscribe(other.req, other.res, { ...person('u-2'), redact });
  hub.publish('for_owner', REQ);
  const f = forOwner(mine.out);
  assert.equal(f.length, 1);
  assert.equal(f[0].reason, 'REDACTED');
  assert.equal('onlyPerson' in f[0], false);
  assert.equal(forOwner(other.out).length, 0);
  // a redactor that returns the same event object: still stripped on the wire, the ring entry intact
  const same = fakeClient(); hub.subscribe(same.req, same.res, { ...person('u-1'), redact: (e) => e });
  hub.publish('for_owner', { ...REQ, turnId: 't9' });
  assert.equal(forOwner(same.out).length, 1);
  assert.equal('onlyPerson' in forOwner(same.out)[0], false);
  assert.equal(hub.recent(0).filter(e => e.type === 'for_owner').every(e => e.onlyPerson === 'u-1'), true);
  // replay through the redactor
  const rr = fakeClient({}, '/api/events?since=1'); hub.subscribe(rr.req, rr.res, { ...person('u-1'), redact });
  assert.ok(forOwner(rr.out).length >= 1 && forOwner(rr.out).every(x => x.reason === 'REDACTED' && !('onlyPerson' in x)));
});

test('isPerson gets the event; a session revoked after connect gets nothing live and nothing on replay', () => {
  const hub = createHubEvents();
  const seen = [];
  let stands = true;
  const mine = fakeClient();
  hub.subscribe(mine.req, mine.res, { isAdmin: false, filter: () => true, visibleAgent: () => true, isPerson: (k, ev) => { seen.push([k, ev && ev.agent, ev && ev.turnId]); return stands && k === 'u-1'; } });
  hub.publish('for_owner', REQ);
  assert.deepEqual(seen[0], ['u-1', 'zz', 't1'], 'the key and the event');
  assert.equal(forOwner(mine.out).length, 1);
  stands = false;   // signed out / revoked / disabled / access removed after connect
  hub.publish('for_owner', { ...REQ, turnId: 't2' });
  assert.equal(forOwner(mine.out).length, 1, 'nothing more live');
  assert.equal(hub.clientCount(), 1, 'the connection itself stays (only the person-scoped notice is withheld)');
  const again = fakeClient({}, '/api/events?since=0');
  hub.subscribe(again.req, again.res, { isAdmin: false, filter: () => true, visibleAgent: () => true, isPerson: () => stands });
  assert.equal(forOwner(again.out).length, 0, 'replay: same decision');
  // a one-argument isPerson keeps working
  const one = fakeClient(); hub.subscribe(one.req, one.res, { isAdmin: false, filter: () => true, isPerson: (k) => k === 'u-1' });
  hub.publish('for_owner', { ...REQ, turnId: 't3' });
  assert.equal(forOwner(one.out).length, 1);
});

test('personKeyMatches: one rule for pages and push', () => {
  // no accounts: owner is the one person: no user, or the legacy password identity
  assert.equal(personKeyMatches('owner', null, true), true);
  assert.equal(personKeyMatches('owner', undefined, true), true);
  assert.equal(personKeyMatches('owner', { id: 'legacy' }, true), true);
  assert.equal(personKeyMatches('owner', { id: 'u-1' }, true), false);
  // accounts on: nobody is owner
  assert.equal(personKeyMatches('owner', null, false), false);
  assert.equal(personKeyMatches('owner', { id: 'legacy' }, false), false);
  assert.equal(personKeyMatches('owner', { id: 'owner' }, false), false);
  // account keys compare by String(id)
  assert.equal(personKeyMatches('u-1', { id: 'u-1' }, false), true);
  assert.equal(personKeyMatches('1', { id: 1 }, false), true);
  assert.equal(personKeyMatches('1', { id: '1' }, false), true);
  assert.equal(personKeyMatches('2', { id: 1 }, false), false);
  assert.equal(personKeyMatches('u-1', null, false), false);
  assert.equal(personKeyMatches('u-1', undefined, true), false);
  assert.equal(personKeyMatches('u-1', { id: 'u-2' }, false), false);
  assert.equal(personKeyMatches('', null, true), false);
  assert.equal(personKeyMatches(null, null, true), false);
});

test('source pins: /api/events passes isPerson from personKeyMatches; push uses the same function', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const i = server.indexOf("pathname === '/api/events' && req.method === 'GET'");
  assert.ok(i > 0);
  const route = server.slice(i, i + 4000);
  assert.match(route, /isPerson: personAtDelivery,/);
  const pd = route.slice(route.indexOf('const personAtDelivery'), route.indexOf('return require(\'./lib/hub-events\').events.subscribe(req, res, {'));
  assert.match(pd, /\(key, ev\) =>/, 'the event is passed in');
  assert.match(pd, /hubAuth\.sessionStillValid\(streamSessionId, streamUser\.id\)/, 'the sign-in is re-resolved at delivery');
  assert.match(pd, /hubAuth\.getUser\(streamUser\.id\)/, 'the account is read now');
  assert.match(pd, /current\.disabled/);
  assert.match(pd, /access\.canAccessAgent\(current, ev\.agent, \{ agents: require\('\.\/lib\/agents'\)\.getAgentsSync\(\)/, 'the roster as it is now');
  assert.match(pd, /personKeyMatches\(key, current, !hubAuth\.hasUsers\(\)\)/);
  assert.match(pd, /catch \{ return false; \}/, 'any error is no');
  assert.match(route, /const streamUser = .*!req\.hubPendingTotp.*!req\.hubToken/);
  assert.match(route, /if \(req\.hubService\) return require\('\.\/lib\/hub-events'\)\.events\.subscribe\(req, res\);/, 'the service branch is unchanged');
  const push = fs.readFileSync(path.join(ROOT, 'lib/push.js'), 'utf8');
  assert.match(push, /const isThem = \(sub\) => !only \|\| personKeyMatches\(only, sub\.user, noAccounts\(\)\);/);
  const events = fs.readFileSync(path.join(ROOT, 'lib/hub-events.js'), 'utf8');
  assert.doesNotMatch(events, /delete ev\.onlyPerson/, 'the shared event is never stripped in place');
});
