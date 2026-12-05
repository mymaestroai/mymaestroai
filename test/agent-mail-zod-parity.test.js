'use strict';
// Zod/JSON-schema parity of the three mailbox tools, and the three places lib/sdk-chat registers them (as the wallet tools):
// the gateway tool list, the SDK tool list, and the lazy-loading category (listed up front, like the wallet).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const mailTools = require('../lib/agent-mail/tools');

const specs = mailTools.toolSpecs(() => null);

test('every tool\'s zod shape carries every key of its JSON parameters, and the required ones are required', () => {
  for (const s of specs) {
    const props = Object.keys(s.parameters.properties || {});
    const shape = s.zod(z);
    assert.deepStrictEqual(props.filter((k) => !(k in shape)), [], `${s.name}: zod shape misses keys`);
    assert.deepStrictEqual(Object.keys(shape).filter((k) => !props.includes(k)), [], `${s.name}: zod shape has keys the JSON schema lacks`);
    const required = s.parameters.required || [];
    for (const k of Object.keys(shape)) {
      const optional = shape[k].isOptional();
      assert.equal(optional, !required.includes(k), `${s.name}.${k}: optional in zod must match "required" in the JSON schema`);
    }
  }
});

test('zod accepts a normal call and refuses a missing required key', () => {
  const by = Object.fromEntries(specs.map((s) => [s.name, z.object(s.zod(z))]));
  assert.ok(by.mail_search.safeParse({ query: 'from:sender@example.org', max: 5 }).success);
  assert.ok(!by.mail_search.safeParse({}).success);
  assert.ok(by.mail_read.safeParse({ id: 'm1', saveAttachments: true }).success);
  assert.ok(by.mail_read.safeParse({ threadId: 't1' }).success);
  assert.ok(by.mail_draft.safeParse({ to: ['a@example.org'], cc: [], subject: 's', text: 't', html: '<p>t</p>', replyToId: 'm1' }).success);
  assert.ok(!by.mail_draft.safeParse({ to: ['a@example.org'], subject: 's' }).success);
  assert.ok(by.mail_send.safeParse({ to: ['a@example.org'], cc: [], subject: 's', text: 't', html: '<p>t</p>', replyToId: 'm1' }).success);
  assert.ok(!by.mail_send.safeParse({ to: ['a@example.org'], subject: 's' }).success);
});

test('lib/sdk-chat registers the mail tools in its three places', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  // 1. the gateway tool list (JSON parameters + handler), 2. the SDK tool list (zod shape), both gated on a connected mailbox, own turns only
  const gateway = /mailTools\.isMailAgent\(agentName\) && consultationDepth === 0\)\s*\?\s*mailTools\.toolSpecs\(\)\.map\(spec => \(\{ name: spec\.name, description: spec\.description, parameters: spec\.parameters, handler:/;
  const sdk = /mailTools\.isMailAgent\(agentName\) && consultationDepth === 0\)\s*\?\s*mailTools\.toolSpecs\(\)\.map\(spec => sdk\.tool\(spec\.name, spec\.description, spec\.zod\(z\),/;
  assert.match(src, gateway, 'gateway registration');
  assert.match(src, sdk, 'SDK registration');
  // 3. the category regex and the always-included list
  const cat = /^\s*mail: \/(.+)\/,$/m.exec(src);
  assert.ok(cat, 'the mail category exists');
  const re = new RegExp(cat[1]);
  for (const s of specs) assert.ok(re.test(s.name), `${s.name} is in the mail category`);
  assert.ok(re.test('mail_send') && !re.test('wallet_swap') && !re.test('mail_set_mode'));
  assert.match(src, /const ALWAYS_INCLUDE = \[[^\]]*'mail'[^\]]*\]/);
});
