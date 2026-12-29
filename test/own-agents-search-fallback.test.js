'use strict';
// The web search kept when a turn's hands could not be built (lib/provider-tools) says whose search it is too, so the
// "free services only" rule for a person's own agents (lib/own-agents) also holds there.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('the fallback WebSearch passes the agent on, and only when there is one', async () => {
  const lib = require('../lib/web-search');
  const real = lib.getWebSearch;
  const seen = [];
  lib.getWebSearch = () => ({ search: async (q, o) => { seen.push(o); return { query: q, results: [], tried: [] }; }, render: () => 'none' });
  try {
    const { BUILTIN_TOOLS } = require('../lib/provider-tools');
    await BUILTIN_TOOLS.WebSearch.handler({ query: 'a' }, { agentName: 'sam_writer' });
    await BUILTIN_TOOLS.WebSearch.handler({ query: 'a' });
  } finally { lib.getWebSearch = real; }
  assert.equal(seen[0].agent, 'sam_writer');
  assert.ok(!('agent' in seen[1]));
});

test('the turn gives that tool its agent name', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /name === 'WebSearch' \|\| name\.startsWith\('auth_http_'\)\) \{[^\n]*\n\s+handlers\.set\(name, async \(args\) => def\.handler\(args, \{ agentName \}\)\);/);
});
