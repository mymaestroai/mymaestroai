'use strict';
// Zod/JSON-schema parity for the hand-written zod tool shapes: net_share (lib/sdk-chat netShareZodShape) and the linked-agent
// tools (lib/net/link-tools zodShape) must carry every key of their JSON schema's parameters.properties, so agents see all of it.
// lib/ comes from a throwaway install (same setup as net-share-wiring.test.js); the real share-tool TOOL is used (no stub).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tool-zod-parity-');
const L = (p) => require(path.join(ISO.lib, p));

fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'zz_lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
const sdkChat = L('sdk-chat');
const { z } = require('zod');

test('net_share: the zod shape carries every key of TOOL.parameters.properties', () => {
  const { TOOL } = require(path.join(ISO.lib, 'net', 'share-tool'));
  const shape = sdkChat.__teamPlan.netShareZodShape(z, TOOL);
  const missing = Object.keys(TOOL.parameters.properties).filter((k) => !(k in shape));
  assert.deepStrictEqual(missing, [], `net_share zod shape is missing keys: ${missing.join(', ')}`);
});

test('net_share: parsing a models argument keeps add and limits (partial model limits)', () => {
  const { TOOL } = require(path.join(ISO.lib, 'net', 'share-tool'));
  const shape = sdkChat.__teamPlan.netShareZodShape(z, TOOL);
  const parsed = z.object(shape).parse({ action: 'propose', link: 'lk-1', models: { add: ['local/m1'], limits: { 'local/m1': { concurrent: 1 } } } });
  assert.deepEqual(parsed.models.add, ['local/m1']);
  assert.deepEqual(parsed.models.limits['local/m1'], { concurrent: 1 });
  assert.equal(parsed.models.remove, undefined);
});

test('linked tools: every tool zod shape carries every key of its JSON properties', () => {
  const { TOOLS, zodShape } = require(path.join(ISO.lib, 'net', 'link-tools'));
  assert.ok(TOOLS.length >= 2, 'the linked tools exist');
  for (const t of TOOLS) {
    const props = t.parameters.properties || {};
    const shape = zodShape(t.name, z);
    const missing = Object.keys(props).filter((k) => !(k in shape));
    assert.deepStrictEqual(missing, [], `${t.name} zod shape is missing keys: ${missing.join(', ')}`);
  }
});

test('board tools: every tool zod shape carries every key of its JSON properties', () => {
  const { TOOLS, zodShapes } = require(path.join(ISO.lib, 'board-tools'));
  assert.equal(TOOLS.length, 5);
  const shapes = zodShapes(z);
  for (const t of TOOLS) {
    const missing = Object.keys(t.parameters.properties || {}).filter((k) => !(k in shapes[t.name]));
    assert.deepStrictEqual(missing, [], `${t.name} zod shape is missing keys: ${missing.join(', ')}`);
  }
});
