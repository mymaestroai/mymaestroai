'use strict';
// A module's keys folder (<data>/modules/<id>/keys/ and below) is never an agent's: file tools and shell commands that name it
// are refused for every role. Other places in the module's folder are unaffected by this rule.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tp-keys-iso-');
const tp = require(path.join(ISO.lib, 'tool-policy'));

const HUB = tp.HUB_ROOT;
const MODS = path.join(tp.HUB_HOME, 'data', 'modules');
const KEYS = path.join(MODS, 'example-addon', 'keys');
const keyFile = path.join(KEYS, 'station-ca.pem');
const worker = { name: 'helper', category: 'worker' };
const head = { name: 'biographer', category: 'primary' };
const lead = { name: 'maestro', category: 'primary', lead: true };
const member = { name: 'sam_assistant', category: 'primary', owner: 'u_sam' };
const cwd = (a) => path.join(HUB, 'workspaces', a.name);
const roles = [['worker', worker, {}], ['head', head, {}], ['lead', lead, {}], ['member agent', member, { isMemberOwned: () => true }]];

test('the Read tool (and Glob, Grep, Write, Edit) is refused inside a module keys folder, for every role', () => {
  for (const [label, agent, extra] of roles) {
    for (const [tool, input] of [
      ['Read', { file_path: keyFile }],
      ['mcp__hub__Read', { file_path: keyFile }],
      ['Read', { file_path: path.join(KEYS, 'deeper', 'x.key') }],
      ['Read', { file_path: path.relative(cwd(agent), keyFile) }],
      ['Read', { file_path: path.join(MODS, 'example-addon', 'home', '..', 'keys', 'a') }],
      ['Glob', { pattern: '*', path: KEYS }],
      ['Grep', { pattern: 'x', path: KEYS }],
      ['Write', { file_path: path.join(KEYS, 'planted.pem'), content: 'x' }],
      ['Edit', { file_path: keyFile, old_string: 'a', new_string: 'b' }],
    ]) {
      const d = tp.decide({ agent, tool, input, cwd: cwd(agent), ...extra });
      assert.strictEqual(d.decision, 'deny', `${label}: ${tool} ${JSON.stringify(input)}`);
      assert.match(d.reason, /keys folder is not available to agents/);
    }
  }
});

test('a shell command naming a module keys folder is refused for every role', () => {
  for (const [label, agent, extra] of roles) {
    for (const command of [
      `cat ${keyFile}`,
      `ls -la ${KEYS}`,
      `cp ${keyFile} /tmp/x.pem`,
      `cat "${keyFile}" | base64`,
      `cd ${path.join(MODS, 'example-addon')} && cat modules/example-addon/keys/a`,
      `tar -czf /tmp/k.tgz ${KEYS}/`,
    ]) {
      const d = tp.decide({ agent, tool: 'Bash', input: { command }, cwd: cwd(agent), ...extra });
      assert.strictEqual(d.decision, 'deny', `${label}: ${command}`);
      assert.match(d.reason, /keys folder is not available to agents/);
      const m = tp.decide({ agent, tool: 'mcp__hub__Bash', input: { command }, cwd: cwd(agent), ...extra });
      assert.strictEqual(m.decision, 'deny', `${label}: mcp__hub__Bash ${command}`);
    }
  }
});

test('an approval never opens it, and lookalike names are not caught', () => {
  const allowances = tp.createAllowances();
  assert.strictEqual(tp.decide({ agent: lead, tool: 'Read', input: { file_path: keyFile }, cwd: cwd(lead), allowances }).decision, 'deny');
  assert.strictEqual(tp.touchesModuleKeys({ tool: 'Read', input: { file_path: path.join(MODS, 'example-addon', 'keyset', 'a') }, cwd: HUB }), false);
  assert.strictEqual(tp.touchesModuleKeys({ tool: 'Read', input: { file_path: path.join(MODS, 'keys', 'a') }, cwd: HUB }), false);
  assert.strictEqual(tp.touchesModuleKeys({ tool: 'Bash', input: { command: 'ls /tmp' }, cwd: HUB }), false);
});
