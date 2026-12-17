'use strict';
// A member an agent is only SHARED with may use it and change nothing about it: every route that changes an agent's files,
// Records, name, icon, model, settings or compression, or deletes it, asks agentChangeRefused (server.js) first, which asks
// lib/access mayChangeAgent (an admin, or the member who owns the agent). The central gate (memberMayUse) still decides use and reads.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const access = require('../lib/access');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const admin = { id: 'u-admin', role: 'admin' };
const owner = { id: 'u-owner', role: 'member' };
const sam = { id: 'u-sam', role: 'member' };      // the agent is shared with sam
const other = { id: 'u-other', role: 'member' };  // not shared, not owner
const ownedShared = { name: 'helper', owner: 'u-owner', sharedWith: ['u-sam'] };
const infraShared = { name: 'family', owner: null, sharedWith: ['u-sam'] };

test('mayChangeAgent: an admin and the owning member may change; a member it is only shared with, or a stranger, may not', () => {
  assert.strictEqual(access.mayChangeAgent(admin, ownedShared), true);
  assert.strictEqual(access.mayChangeAgent(admin, infraShared), true);
  assert.strictEqual(access.mayChangeAgent(owner, ownedShared), true);
  assert.strictEqual(access.mayChangeAgent(sam, ownedShared), false, 'shared, not the owner');
  assert.strictEqual(access.mayChangeAgent(sam, infraShared), false, 'an admin-made agent shared with a member');
  assert.strictEqual(access.mayChangeAgent(other, ownedShared), false);
  assert.strictEqual(access.mayChangeAgent(sam, null), false, 'an unknown agent');
  assert.strictEqual(access.mayChangeAgent(null, ownedShared), false);
  // use is unchanged: the shared member still passes the gate's use test
  assert.strictEqual(access.memberMayUse(sam, ownedShared), true);
});

test('mayChangeAgent: a link account (MyMaestroNet) never changes an agent, not even one it owns or as an admin-shaped record', () => {
  const agent = { name: 'linked', owner: 'link-1' };
  assert.strictEqual(access.mayChangeAgent({ id: 'link-1', kind: 'link', role: 'member' }, agent), false);
  assert.strictEqual(access.mayChangeAgent({ id: 'link-1', kind: 'link', role: 'admin' }, agent), false);
  assert.strictEqual(access.mayChangeAgent({ id: 'link-1', role: 'member' }, agent), true);
});

test('the refusal sentence is one plain sentence', () => {
  assert.strictEqual(access.OWNER_ONLY_CHANGE, "Only this agent's owner or an admin can change it.");
});

function sliceFn(src, header) {
  const at = src.indexOf(header);
  assert.ok(at >= 0, header);
  let depth = 0, i = src.indexOf('{', at);
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(at, i + 1);
}

test('agentChangeRefused (the real function): refuses only a member who does not own the agent; admins, the hub service and a hub without accounts pass', async () => {
  const ctx = { access, getAgents: async () => [ownedShared, infraShared], decodeURIComponent, String };
  vm.createContext(ctx);
  vm.runInContext(sliceFn(server, 'async function agentChangeRefused(req, name)') + '\nthis.agentChangeRefused = agentChangeRefused;', ctx);
  const f = ctx.agentChangeRefused;
  assert.strictEqual(await f({ hubUser: sam }, 'helper'), true);
  assert.strictEqual(await f({ hubUser: sam }, 'family'), true);
  assert.strictEqual(await f({ hubUser: owner }, 'helper'), false);
  assert.strictEqual(await f({ hubUser: admin }, 'family'), false);
  assert.strictEqual(await f({ hubUser: other }, 'helper'), true);
  assert.strictEqual(await f({ hubUser: sam }, 'nobody'), true, 'an unknown agent is never changed by a member');
  assert.strictEqual(await f({}, 'helper'), false, 'a hub without accounts: unchanged');
  assert.strictEqual(await f({ hubUser: sam, hubService: true }, 'helper'), false, 'the hub\'s own service calls: unchanged');
  assert.strictEqual(await f({ hubUser: sam }, encodeURIComponent('helper')), true, 'an encoded name is decoded');
});

// Each route that changes an agent: the check comes first in its handler, before the body is read or anything is written.
const ROUTES = [
  ['PUT files/<file>', "/^\\/api\\/agents\\/([^/]+)\\/files\\/([^/]+)$/.test(pathname) && req.method === 'PUT'", 'saveAgentFile('],
  ['POST display', "/^\\/api\\/agents\\/([^/]+)\\/display$/.test(pathname) && req.method === 'POST'", 'setAgentDisplay('],
  ['POST icon', "/^\\/api\\/agents\\/([^/]+)\\/icon$/.test(pathname) && req.method === 'POST'", 'setAgentIcon('],
  ['POST model', "/^\\/api\\/agents\\/([^/]+)\\/model$/.test(pathname) && req.method === 'POST'", 'readBody(req)'],
  ['PATCH agent', "/^\\/api\\/agents\\/([^/]+)$/.test(pathname) && req.method === 'PATCH'", 'readBody(req)'],
  ['DELETE agent', "/^\\/api\\/agents\\/([^/]+)$/.test(pathname) && req.method === 'DELETE'", 'deleteAgent('],
  ['POST compaction/run', "if (req.method === 'POST' && cm[2] === 'run') {", 'comp.run('],
  ['PUT/DELETE records/<file>', "const rm = pathname.match(/^\\/api\\/agents\\/([^/]+)\\/records(?:\\/([^/]+))?$/);", 'records.remove('],
];
for (const [label, marker, firstEffect] of ROUTES) {
  test(`route ${label}: asks agentChangeRefused before it changes anything, and answers with ownerOnlyChange`, () => {
    const at = server.indexOf(marker);
    assert.ok(at >= 0, `route found: ${label}`);
    const body = server.slice(at, server.indexOf(firstEffect, at) + firstEffect.length);
    assert.ok(server.indexOf(firstEffect, at) > at, `effect found: ${label}`);
    assert.match(body, /await agentChangeRefused\(req, [a-zA-Z]+\)\) return ownerOnlyChange\(res\);/, `${label}: the check comes before ${firstEffect}`);
  });
}

test('ownerOnlyChange answers 403 with the plain sentence as error and detail', () => {
  const f = sliceFn(server, 'function ownerOnlyChange(res)');
  assert.match(f, /jsonResponse\(res, 403, \{[^}]*error: access\.OWNER_ONLY_CHANGE, detail: access\.OWNER_ONLY_CHANGE, code: 'owner_only' \}\)/);
});

test('reads, chat and the Files folder upload are not behind the change check', () => {
  for (const marker of ["/^\\/api\\/agents\\/([^/]+)\\/files$/.test(pathname) && req.method === 'GET'", "if (pathname === '/api/files/upload' && req.method === 'POST') {", "if (pathname === '/api/chat/stream' && req.method === 'POST') {"]) {
    const at = server.indexOf(marker);
    assert.ok(at >= 0, marker);
    const next = server.indexOf('\n    if (', at + marker.length);   // the handler ends where the next route of the same level starts
    assert.doesNotMatch(server.slice(at, next > at ? next : at + 600), /agentChangeRefused/, marker);
  }
});
