'use strict';
// The agent mailbox tools in the tool policy: mail_search and mail_read bring text written by outsiders into the turn (class web,
// and the turn is tainted afterwards like after WebFetch); mail_draft is a write that does not leave the computer by itself.
// Kept apart from test/tool-policy.test.js so it can be judged on its own.
const { test } = require('node:test');
const assert = require('node:assert');
const tp = require('../lib/tool-policy');
const settingsTool = require('../lib/settings-tool');
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const worker = { name: 'haiku', category: 'worker' };
const cls = (tool, input = {}) => tp.classifyTool({ tool, input, agentName: 'haiku', policy: tp.policyFor(worker) }).cls;

test('mail_search and mail_read are class web, under every name the tool can arrive by', () => {
  for (const t of ['mail_search', 'mail_read', 'mcp__agent-hub__mail_search', 'mcp__agent-hub__mail_read']) assert.strictEqual(cls(t, { query: 'x', id: 'm1' }), 'web', t);
  assert.strictEqual(cls('mail_search'), cls('WebFetch', { url: 'https://example.org/' }), 'same class as fetching a page');
});

test('mail_draft is a write inside, not a send', () => {
  for (const t of ['mail_draft', 'mcp__agent-hub__mail_draft']) {
    const r = tp.classifyTool({ tool: t, input: { to: ['a@example.org'], subject: 's', text: 't' }, agentName: 'haiku', policy: tp.policyFor(worker) });
    assert.strictEqual(r.cls, 'write_inside', t);
  }
});

test('a turn is tainted after mail_search and mail_read, as after WebFetch; mail_draft is not on the untainted list either', () => {
  for (const t of ['mail_search', 'mail_read', 'mail_draft', 'mcp__agent-hub__mail_read', 'WebFetch']) assert.strictEqual(settingsTool.taintsTurn(t), true, t);
  const turn = { tainted: false };
  settingsTool.noteTool(turn, 'mcp__agent-hub__mail_search');
  assert.strictEqual(settingsTool.isTainted(turn), true);
});

test('the web rule decides mail reads: the same decision as WebFetch for a worker and for a primary agent', () => {
  for (const agent of [worker, { name: 'haiku', category: 'primary' }]) {
    const m = tp.decide({ agent, tool: 'mail_read', input: { id: 'm1' }, cwd: '/tmp' });
    const w = tp.decide({ agent, tool: 'WebFetch', input: { url: 'https://example.org/' }, cwd: '/tmp' });
    assert.strictEqual(m.cls, 'web');
    assert.strictEqual(m.decision, w.decision, agent.category);
  }
});
