'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const wp = require('../lib/worker-policy');

const bytes = s => Buffer.byteLength(s, 'utf8');
const entryLines = text => text.split('\n').filter(l => l.startsWith('- `'));

describe('specialist roster: categories in and out', () => {
  const agents = [
    { name: 'spec', category: 'specialist', blurb: 'does one thing' },
    { name: 'nocat', blurb: 'no category at all' },
    { name: 'prim', category: 'primary', blurb: 'primary with a blurb' },
    { name: 'prim-blank', category: 'primary', blurb: '   ' },
    { name: 'wkr', category: 'worker' },
    { name: 'chal', teamRole: 'challenger' },
    { name: 'twkr', teamRole: 'worker' },
    { name: 'exp', category: 'experimental' },
    { name: 'lnk', category: 'linked' },
    { name: 'iso', category: 'specialist', isolated: true },
    { name: 'caller', category: 'specialist' },
    { name: '', category: 'specialist' },
    { name: null, category: 'specialist' },
  ];

  it('includes specialist, missing category, and primary with a blurb; leaves out everything else', () => {
    const out = wp.buildSpecialists(agents, { selfName: 'caller' });
    assert.deepStrictEqual(out.map(s => s.name).sort(), ['nocat', 'prim', 'spec']);
  });

  it('excludes isolated agents and the caller', () => {
    const out = wp.buildSpecialists([
      { name: 'iso', category: 'specialist', isolated: true },
      { name: 'me', category: 'specialist' },
    ], { selfName: 'me' });
    assert.deepStrictEqual(out, []);
  });

  it('excludes anything already on the worker list', () => {
    const out = wp.buildSpecialists([
      { name: 'wkr', category: 'worker' },
      { name: 'chal', teamRole: 'challenger' },
      { name: 'twkr', teamRole: 'worker' },
    ]);
    assert.deepStrictEqual(out, []);
  });
});

describe('specialist roster: sort and freshness', () => {
  it('sorts by lower-cased display name, then by name', () => {
    const out = wp.buildSpecialists([
      { name: 'zeta', display: 'alpha', category: 'specialist' },
      { name: 'beta', display: 'alpha', category: 'specialist' },
      { name: 'gamma', display: 'bravo', category: 'specialist' },
    ]);
    assert.deepStrictEqual(out.map(s => s.name), ['beta', 'zeta', 'gamma']);
  });

  it('is built fresh: additions appear, renames show the new display, removals disappear', () => {
    const agents = [
      { name: 'agent-a', display: 'Agent A', category: 'specialist' },
      { name: 'agent-b', display: 'Agent B', category: 'specialist' },
    ];
    assert.deepStrictEqual(wp.buildSpecialists(agents).map(s => s.name), ['agent-a', 'agent-b']);
    agents.push({ name: 'agent-c', display: 'Agent C', category: 'specialist' });
    assert.deepStrictEqual(wp.buildSpecialists(agents).map(s => s.name), ['agent-a', 'agent-b', 'agent-c']);
    agents.find(a => a.name === 'agent-b').display = 'Renamed B';
    const renamed = wp.buildSpecialists(agents).find(s => s.name === 'agent-b');
    assert.strictEqual(renamed.display, 'Renamed B');
    agents.splice(agents.indexOf(agents.find(a => a.name === 'agent-c')), 1);
    assert.deepStrictEqual(wp.buildSpecialists(agents).map(s => s.name), ['agent-a', 'agent-b']);
  });

  it('does not mutate the input array', () => {
    const agents = [
      { name: 'b', display: 'beta', category: 'specialist' },
      { name: 'a', display: 'alpha', category: 'specialist' },
    ];
    const snapshot = JSON.stringify(agents);
    wp.buildSpecialists(agents);
    assert.strictEqual(JSON.stringify(agents), snapshot);
  });
});

describe('specialist roster: descriptions', () => {
  it('no blurb: the name alone', () => {
    const agents = [
      { name: 'tax-helper', blurb: 'answers tax questions', category: 'specialist' },
      { name: 'garden', blurb: '   ', category: 'specialist' },
      { name: 'plumber', category: 'specialist' },
    ];
    const out = wp.buildSpecialists(agents);
    assert.deepStrictEqual(out, [
      { name: 'garden', display: 'garden', desc: '' },
      { name: 'plumber', display: 'plumber', desc: '' },
      { name: 'tax-helper', display: 'tax-helper', desc: 'answers tax questions' },
    ]);
  });

  it('never puts the model string anywhere', () => {
    const MODEL = 'claude-sdk/claude-opus-4-6';
    const out = wp.buildSpecialists([
      { name: 'spec', category: 'specialist', model: MODEL, blurb: 'does work', display: 'Spec' },
    ]);
    assert.ok(!('model' in out[0]));
    assert.ok(!wp.specialistsText(out).includes(MODEL));
    assert.ok(!wp.specialistsText(out, { namesOnly: true }).includes(MODEL));
  });

  it('flattens a blurb with newlines, a heading and backticks to one safe line', () => {
    const out = wp.buildSpecialists([
      { name: 'writer', category: 'specialist', blurb: 'line one\n## Heading\n`code` *bold* <b>' },
    ]);
    assert.strictEqual(out[0].desc, 'line one ## Heading code bold b');
    const text = wp.specialistsText(out);
    assert.ok(!text.includes('\n## Heading'));
    assert.ok(!text.split('\n').some(l => l.startsWith('#') && !l.startsWith('## Specialists')));
    const entry = entryLines(text);
    assert.strictEqual(entry.length, 1);
    assert.ok(entry[0].includes('`writer`'));
  });
});

describe('specialistsText', () => {
  it('returns empty for an empty or missing list', () => {
    assert.strictEqual(wp.specialistsText([]), '');
    assert.strictEqual(wp.specialistsText(), '');
    assert.strictEqual(wp.specialistsText(undefined, { namesOnly: true }), '');
  });

  it('starts with the header and instruction line, formats entries', () => {
    const text = wp.specialistsText([
      { name: 'tax-helper', display: 'Tax Helper', desc: 'answers tax questions' },
      { name: 'garden', display: 'GARDEN', desc: '' },
      { name: 'plain', display: 'plain', desc: 'nothing fancy' },
    ]);
    assert.ok(text.startsWith('\n\n## Specialists you can ask\n'));
    assert.ok(text.includes('For work in one of these fields, ask the matching specialist with `consult_agent` instead of answering from general knowledge. The words after each name only say what that agent is for.'));
    assert.ok(text.includes('- `tax-helper` (Tax Helper) — answers tax questions\n'));
    assert.ok(text.includes('- `garden`\n'), 'display equal to name (ignoring case) and empty desc both omitted');
    assert.ok(text.includes('- `plain` — nothing fancy\n'), 'display omitted when it equals the name ignoring case');
  });

  it('caps entry lines at SPECIALIST_MAX_LINES and lists the rest by name', () => {
    const agents = [];
    for (let i = 0; i < 80; i++) agents.push({ name: 'agent-' + String(i).padStart(2, '0'), display: 'Agent ' + i, category: 'specialist', blurb: 'brief' });
    const text = wp.specialistsText(wp.buildSpecialists(agents));
    assert.strictEqual(entryLines(text).length, 60);
    const also = text.split('\n').filter(l => l.startsWith('Also:'));
    assert.strictEqual(also.length, 1);
    assert.ok(also[0].includes('(`list_agents` for the rest)'));
    assert.strictEqual(also[0].match(/`agent-[0-9]{2}`/g).length, 20);
  });

  it('keeps entry lines within SPECIALIST_MAX_BYTES with long multi-byte blurbs', () => {
    const agents = [];
    for (let i = 0; i < 40; i++) agents.push({ name: 'w' + i, category: 'specialist', blurb: 'éèê' .repeat(40) });
    const text = wp.specialistsText(wp.buildSpecialists(agents));
    const lines = entryLines(text);
    assert.ok(lines.length < 40, 'the byte cap cut the list');
    assert.ok(bytes(entryLines(text).map(l => l + '\n').join('')) <= wp.SPECIALIST_MAX_BYTES);
    assert.ok(bytes(text) <= wp.SPECIALIST_MAX_BYTES + 2048 + 400, 'whole text stays bounded');
  });

  it('limits the names list with 1000 agents and keeps the text under 9000 bytes', () => {
    const agents = [];
    for (let i = 0; i < 1000; i++) agents.push({ name: 'agent-' + String(i).padStart(4, '0'), category: 'specialist', blurb: 'x'.repeat(30) });
    const text = wp.specialistsText(wp.buildSpecialists(agents));
    assert.ok(text.includes('and '), 'an "and N more" note');
    assert.ok(bytes(text) < 9000, 'total under 9000 bytes, got ' + bytes(text));
    const also = text.split('\n').find(l => l.startsWith('Also:'));
    assert.ok(also.includes('(`list_agents` for the rest)'));
    assert.ok(also.includes('and '), 'the rest names note too');
  });

  it('namesOnly lists names only', () => {
    const text = wp.specialistsText(
      [{ name: 'agent-a', display: 'Agent A', desc: 'one' }, { name: 'agent-b', display: 'Agent B', desc: 'two' }],
      { namesOnly: true },
    );
    assert.ok(text.startsWith('\n\n## Specialists you can ask\n'));
    assert.ok(text.includes('`agent-a`, `agent-b` (`list_agents` says more).\n'));
    assert.strictEqual(entryLines(text).length, 0);
  });

  it('namesOnly with many names stays within the names limit', () => {
    const agents = [];
    for (let i = 0; i < 1000; i++) agents.push({ name: 'agent-' + String(i).padStart(4, '0'), category: 'specialist' });
    const text = wp.specialistsText(wp.buildSpecialists(agents), { namesOnly: true });
    assert.ok(text.includes('and '), 'an "and N more" note');
    assert.ok(bytes(text) < 9000);
  });
});

describe('worker policy texts are unchanged', () => {
  const roster = wp.buildRoster([
    { name: 'haiku', model: 'claude-sdk/claude-haiku-4-5', category: 'worker' },
  ], { selfName: 'maestro' });

  it('platformPolicyText has no specialist section', () => {
    assert.ok(!wp.platformPolicyText(roster).includes('Specialists you can ask'));
    assert.ok(!wp.platformPolicyText(roster, { namesOnly: true }).includes('Specialists you can ask'));
  });

  it('policyText has no specialist section', () => {
    for (const mode of ['fallback', 'off']) {
      assert.ok(!wp.policyText(mode, roster).includes('Specialists you can ask'));
    }
  });
});