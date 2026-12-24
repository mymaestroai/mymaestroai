'use strict';
// <hub home>/lockbox/<agent>/clients holds a sign-in pass: a secret place for EVERY agent (its own too) for reads, and 'admin' for writes.
// The rest of <hub home>/lockbox/<agent> (tmp, npm) behaves as before. Nothing outside a throwaway install is touched.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tp-lbclients-');
const L = (p) => require(path.join(ISO.lib, p));
const tp = L('tool-policy');
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });
const { createGate } = L('policy-gate');

const LB = path.join(tp.HUB_HOME, 'lockbox');
const own = { name: 'builder', category: 'worker' };
const other = { name: 'sam', category: 'worker' };
const clientsOf = (a) => path.join(LB, a, 'clients');
const pass = path.join(clientsOf('builder'), 'claude', '.credentials.json');
const otherPass = path.join(clientsOf('sam'), 'codex', 'auth.json');
// the agent's own lockbox folder is inside its roots, like the real one
const rootsOf = (a) => [path.join(LB, a.name)];

test('reads of the clients folder are admin for every agent, its own included; tmp and npm are not', () => {
  for (const [agent, file] of [[own, pass], [other, pass], [own, otherPass], [own, clientsOf('builder')], [own, path.join(clientsOf('builder'), 'x', 'y', 'z')]]) {
    for (const tool of ['Read', 'mcp__hub__Read']) {
      const d = tp.decide({ agent, tool, input: { file_path: file }, cwd: '/tmp' });
      assert.strictEqual(d.cls, 'admin', `${agent.name} ${tool} ${file}`);
      assert.strictEqual(d.decision, 'deny');
    }
    const sh = tp.decide({ agent, tool: 'mcp__hub__Bash', input: { command: 'cat ' + file }, cwd: '/tmp' });
    assert.strictEqual(sh.decision, 'deny', 'shell: ' + file);
  }
  assert.strictEqual(tp.classifyReadPath(pass, { roots: rootsOf(own), agentName: 'builder' }), 'admin');
  for (const sub of ['tmp', 'npm']) {
    const f = path.join(LB, 'builder', sub, 'a.txt');
    assert.strictEqual(tp.classifyReadPath(f, { roots: rootsOf(own), agentName: 'builder' }), 'read', sub);
    assert.strictEqual(tp.isSensitiveRead(f), false, sub);
  }
  assert.strictEqual(tp.isSensitiveRead(path.join(LB, 'builder', 'clientsx')), false, 'a name that only starts with clients');
});

test('writes to the clients folder are admin, also with the folder inside the agent\'s roots; tmp stays write_inside', () => {
  assert.strictEqual(tp.classifyPath(pass, { roots: rootsOf(own), agentName: 'builder' }), 'admin');
  assert.strictEqual(tp.classifyPath(otherPass, { roots: rootsOf(own), agentName: 'builder' }), 'admin');
  assert.strictEqual(tp.classifyPath(clientsOf('builder'), { roots: rootsOf(own), agentName: 'builder' }), 'admin');
  assert.strictEqual(tp.classifyPath(path.join(LB, 'builder', 'tmp', 'x'), { roots: rootsOf(own), agentName: 'builder' }), 'write_inside');
  const d = tp.decide({ agent: own, tool: 'mcp__hub__Write', input: { file_path: pass, content: 'x' }, cwd: '/tmp' });
  assert.strictEqual(d.cls, 'admin');
  assert.strictEqual(tp.decide({ agent: own, tool: 'mcp__hub__Bash', input: { command: 'echo x > ' + pass }, cwd: '/tmp' }).decision, 'deny');
});

test('a ".." path into the clients folder is judged by where it lands', () => {
  const sneaky = path.join(LB, 'builder', 'tmp', '..', 'clients', 'claude', '.credentials.json');
  const d = tp.decide({ agent: own, tool: 'mcp__hub__Read', input: { file_path: sneaky }, cwd: '/tmp' });
  assert.strictEqual(d.cls, 'admin');
  const sh = tp.decide({ agent: own, tool: 'mcp__hub__Bash', input: { command: 'cat ' + LB + '/builder/tmp/../clients/claude/.credentials.json' }, cwd: '/tmp' });
  assert.strictEqual(sh.decision, 'deny');
  // a real ".." climb through a real folder
  fs.mkdirSync(path.join(LB, 'builder', 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(clientsOf('builder'), 'claude'), { recursive: true });
  assert.strictEqual(tp.classifyPath(sneaky, { roots: rootsOf(own), agentName: 'builder' }), 'admin');
});

const pre = (tool_name, tool_input) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input });
const hookFor = (agent, cwd = '/opt/fake-install') => createGate({ getAgent: async () => agent, approvalsOn: () => false, log: () => {} }).sdkHook({ agentName: agent.name, cwd });

test('a link to the clients folder is refused for reads by the client\'s file tools', async () => {
  fs.mkdirSync(path.join(clientsOf('builder'), 'claude'), { recursive: true });
  fs.writeFileSync(pass, 'made-up-access');
  const links = fs.mkdtempSync(path.join(ISO.root, 'links-'));
  fs.symlinkSync(clientsOf('builder'), path.join(links, 'c'));
  fs.symlinkSync(pass, path.join(links, 'f'));
  const h = hookFor(own);
  for (const [tool, input] of [
    ['Read', { file_path: path.join(links, 'f') }],
    ['Read', { file_path: path.join(links, 'c', 'claude', '.credentials.json') }],
    ['Grep', { pattern: 'x', path: path.join(links, 'c') }],
    ['Glob', { pattern: '*', path: path.join(links, 'c', 'claude') }],
  ]) {
    const d = await h(pre(tool, input));
    assert.strictEqual(d.decision, 'block', `${tool} ${JSON.stringify(input)}`);
  }
});

test('Grep and Glob on the clients folder, or a parent that holds it, are not run whole; tmp and npm still are', async () => {
  fs.mkdirSync(path.join(clientsOf('builder'), 'claude'), { recursive: true });
  fs.mkdirSync(path.join(LB, 'builder', 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(LB, 'builder', 'npm'), { recursive: true });
  for (const agent of [own, other]) {
    const h = hookFor(agent);
    for (const dir of [tp.HUB_HOME, LB, path.join(LB, 'builder'), clientsOf('builder'), path.join(clientsOf('builder'), 'claude')]) {
      for (const tool of ['Grep', 'Glob']) {
        const d = await h(pre(tool, { pattern: 'x', path: dir }));
        assert.strictEqual(d.decision, 'block', `${agent.name} ${tool} ${dir}`);
      }
    }
    for (const dir of [path.join(LB, 'builder', 'tmp'), path.join(LB, 'builder', 'npm')]) {
      const d = await h(pre('Grep', { pattern: 'x', path: dir }));
      assert.ok(!d.decision, `${dir} is searched as before`);
    }
  }
  assert.strictEqual(tp.holdsLockboxClients(path.join(LB, 'builder', 'tmp')), false);
  assert.strictEqual(tp.holdsLockboxClients(path.join(tp.HUB_HOME, 'share')), false);
});

test('the lockbox read and write holes are the same lists as before (SENSITIVE_READ and adminWriteRoots do not name the clients folder)', () => {
  for (const r of [...tp.SENSITIVE_READ, ...tp.adminWriteRoots()]) assert.ok(!/\/lockbox(\/|$)/.test(r), r);
});
