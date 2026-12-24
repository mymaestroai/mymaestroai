'use strict';
// Verified figures (lib/verified-figures.js): the store, its checks, and the figure_lookup / figure_record tools on the three paths
// (gateway list and loop, the Claude client's MCP server, which the Codex bridge shares). A throwaway install and temp files only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('verified-figures-');
const TMP = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vf-t-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
let n = 0;
const newFile = () => { const f = path.join(TMP, `figs-${++n}`, 'verified-figures.json'); process.env.VERIFIED_FIGURES_FILE = f; return f; };

const AGENTS = [
  { name: 'helper-a', display: 'Helper A', model: 'claude-sdk/claude-sonnet-5-5', category: 'primary', lead: true },
  { name: 'helper-b', display: 'Helper B', model: 'claude-sdk/claude-sonnet-5-5', category: 'worker' },
  { name: 'sam-helper', display: 'Sam Helper', model: 'claude-sdk/claude-sonnet-5-5', category: 'primary', owner: 'u-sam' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS, null, 2));
const L = (p) => require(path.join(ISO.lib, p));
const vf = L('verified-figures');
const sdkChat = L('sdk-chat');
// No request leaves this test: the tool handlers read pages through this stand-in.
vf.setFetchPageForTest(async (url) => ({ url, finalUrl: url, markdown: 'The elective deferral limit is $24,500 for 2026.', via: 'fetch' }));

const pad = (x) => String(x).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dayOf(new Date());
const ago = (days) => dayOf(new Date(Date.now() - days * 86400000));
const GOV = 'https://www.irs.gov/newsroom/limits-2026';
const base = (over = {}) => ({ key: '401k-employee-limit', value: 24500, unit: 'USD', year: '2026', jurisdiction: 'federal', source: GOV, checkedOn: today(), ...over });

test('add: a new figure is stored with who checked it, 0600, and the documented shape', () => {
  const f = newFile();
  const r = vf.record(base({ note: 'elective deferral' }), 'helper-a');
  assert.strictEqual(r.status, 'added');
  assert.strictEqual(r.figure.checkedBy, 'helper-a');
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.strictEqual(doc.v, 1);
  assert.strictEqual(doc.figures.length, 1);
  const g = doc.figures[0];
  for (const k of ['key', 'year', 'jurisdiction', 'value', 'unit', 'source', 'checkedOn', 'checkedBy', 'note', 'updatedAt', 'history', 'conflicts']) assert.ok(k in g, k);
  assert.deepStrictEqual([g.history, g.conflicts], [[], []]);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, 'file mode');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(f)).filter((x) => x !== 'verified-figures.json'), [], 'no temp or lock file left');
});

test('lookup: by key, year, jurisdiction and words; at most 50 rows; carries the conflict count and newest history', () => {
  newFile();
  vf.record(base(), 'helper-a');
  vf.record(base({ year: '2025', value: 23500 }), 'helper-a');
  vf.record(base({ jurisdiction: 'NY', key: 'ny-standard-deduction', value: 8000, unit: 'USD', note: 'single filers', source: 'https://www.tax.ny.gov/pit/' }), 'helper-a');
  vf.record(base({ key: 'mileage-rate', value: 70, unit: 'cents', year: '2026-01-01', note: 'business use' }), 'helper-a');
  assert.strictEqual(vf.lookup({ key: '401k-employee-limit' }).length, 2);
  assert.strictEqual(vf.lookup({ key: '401k-employee-limit', year: 2025 })[0].value, 23500);
  assert.deepStrictEqual(vf.lookup({ jurisdiction: 'ny' }).map((x) => x.key), ['ny-standard-deduction']);
  assert.deepStrictEqual(vf.lookup({ q: 'single deduction' }).map((x) => x.key), ['ny-standard-deduction'], 'every word, in key or note');
  assert.deepStrictEqual(vf.lookup({ q: 'cents' }).map((x) => x.key), ['mileage-rate'], 'unit');
  assert.strictEqual(vf.lookup({}).length, 4);
  assert.strictEqual(vf.lookup({ q: 'nothing-like-this' }).length, 0);
  vf.record(base({ value: 99999 }), 'helper-b');   // conflict
  vf.record(base({ year: '2025', value: 24000, update: true }), 'helper-b');
  const row = vf.lookup({ key: '401k-employee-limit', year: '2026' })[0];
  assert.strictEqual(row.conflictCount, 1);
  assert.strictEqual(vf.lookup({ key: '401k-employee-limit', year: '2025' })[0].newestHistory.value, 23500);
  newFile();
  for (let i = 0; i < 60; i++) vf.record(base({ key: `k${i}` }), 'helper-a');
  assert.strictEqual(vf.lookup({}).length, 50);
  assert.match(vf.lookupText({}), /first 50/);
});

test('refresh: the same value only updates source, date and checker', () => {
  newFile();
  vf.record(base({ checkedOn: ago(30) }), 'helper-a');
  const r = vf.record(base({ source: 'https://www.irs.gov/other', checkedOn: ago(1) }), 'helper-b');
  assert.strictEqual(r.status, 'refreshed');
  assert.strictEqual(r.figure.checkedBy, 'helper-b');
  assert.strictEqual(r.figure.source, 'https://www.irs.gov/other');
  assert.strictEqual(r.figure.checkedOn, ago(1));
  assert.deepStrictEqual(r.figure.history, []);
  assert.strictEqual(vf.lookup({}).length, 1);
});

test('update: with update true the old value moves to history with who and when; without it nothing is replaced', () => {
  newFile();
  vf.record(base(), 'helper-a');
  const r = vf.record(base({ value: 25000, update: true, note: 'revised notice' }), 'helper-b');
  assert.strictEqual(r.status, 'updated');
  assert.strictEqual(r.figure.value, 25000);
  assert.strictEqual(r.figure.checkedBy, 'helper-b');
  assert.strictEqual(r.figure.history.length, 1);
  const h = r.figure.history[0];
  assert.strictEqual(h.value, 24500);
  assert.strictEqual(h.checkedBy, 'helper-a');
  assert.strictEqual(h.replacedBy, 'helper-b');
  assert.ok(!Number.isNaN(Date.parse(h.replacedAt)));
  assert.match(vf.lookupText({ key: '401k-employee-limit' }), /Before: 24500 USD/);
});

test('conflict: a different value without update is flagged, both values reported, the current value unchanged', () => {
  const f = newFile();
  vf.record(base(), 'helper-a');
  const r = vf.record(base({ value: 23000, source: 'https://www.dol.gov/x' }), 'helper-b');
  assert.strictEqual(r.status, 'conflict');
  assert.strictEqual(r.figure.value, 24500);
  assert.strictEqual(r.figure.conflicts.length, 1);
  assert.strictEqual(r.figure.conflicts[0].value, 23000);
  assert.strictEqual(r.figure.conflicts[0].checkedBy, 'helper-b');
  assert.deepStrictEqual(r.figure.history, []);
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.strictEqual(doc.figures[0].value, 24500);
  const text = vf.recordText(base({ value: 22000 }), 'helper-b');
  assert.match(text, /Conflict/); assert.match(text, /24500 USD/); assert.match(text, /22000 USD/);
  vf.record(base({ value: 22000 }), 'helper-b');
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).figures[0].conflicts.length, 2, 'the same conflicting value is not listed twice');
  assert.strictEqual(vf.record(base({ value: 24500, unit: 'EUR' }), 'helper-b').status, 'conflict', 'a different unit is a different value');
});

test('refusals: official source only, https, dates, keys, values, units; nothing is written', () => {
  const f = newFile();
  const refuse = (over, re, by = 'helper-a') => { assert.throws(() => vf.record(base(over), by), re, JSON.stringify(over)); };
  const SRC = /needs an official source/;
  refuse({ source: 'https://www.example.com/irs' }, SRC);
  refuse({ source: 'https://irs.gov.evil.com/x' }, SRC);
  refuse({ source: 'https://notgov.com/' }, SRC);
  refuse({ source: 'http://www.irs.gov/x' }, SRC);
  refuse({ source: 'ftp://www.irs.gov/x' }, SRC);
  refuse({ source: 'https://user@evil.com/' }, SRC);
  refuse({ source: 'not a link' }, SRC);
  refuse({ source: '' }, SRC);
  assert.match(vf.recordText(base({ source: 'https://www.example.com/' }), 'helper-a'), /A figure needs an official source: an https page on a government site, or on a site the owner added under Settings \(More official sites\)\./);
  refuse({ checkedOn: dayOf(new Date(Date.now() + 3 * 86400000)) }, /future/);
  refuse({ checkedOn: ago(401 + 1) }, /400 days/);
  refuse({ checkedOn: '2026-13-40' }, /YYYY-MM-DD/);
  refuse({ checkedOn: 'yesterday' }, /YYYY-MM-DD/);
  refuse({ key: 'Bad Key!' }, /key/);
  refuse({ key: '' }, /key/);
  refuse({ key: 'a'.repeat(81) }, /key/);
  refuse({ year: '26' }, /year/);
  refuse({ year: '2026-02-30' }, /year/);
  refuse({ jurisdiction: 'x' }, /jurisdiction/);
  refuse({ jurisdiction: 'new york!' }, /jurisdiction/);
  refuse({ value: 'x'.repeat(201) }, /value/);
  refuse({ value: NaN }, /value/);
  refuse({ value: '' }, /value/);
  refuse({ unit: '' }, /unit/);
  refuse({ unit: 'u'.repeat(21) }, /unit/);
  refuse({ note: 'n'.repeat(501) }, /note/);
  refuse({}, /who checked/i, '');
  assert.ok(!fs.existsSync(f), 'nothing was written');
  for (const ok of ['https://www.irs.gov/a', 'https://tax.ny.gov/a', 'https://www.dfas.mil/a', 'https://www.state.ca.us/a', 'https://www.canada.gc.ca/a', 'https://www.gov.uk/a', 'https://www.service.gov.au/a', 'https://gov.sg/a']) assert.doesNotThrow(() => vf.officialSource(ok), ok);
  assert.strictEqual(vf.record(base({ checkedOn: ago(400) }), 'helper-a').status, 'added', '400 days old is still fine');
  assert.strictEqual(vf.record(base({ key: 'k2', value: 'see table', jurisdiction: 'ca-bay' , year: '2026-07-01' }), 'helper-a').status, 'added', 'text value, short code, effective date');
});

test('source: only official government hosts are accepted (no blanket .us, no look-alikes, no punycode, no credentials)', () => {
  const SRC = /needs an official source/;
  for (const bad of [
    'https://zoom.us/x', 'https://evil.us/x', 'https://ca.us/x',
    'https://gov.evil.com/x', 'https://irs.gov.evil.com/x', 'https://irs.gov./x',
    'http://www.irs.gov/x',
    'https://user@irs.gov@evil.com/x', 'https://user:pw@irs.gov/x',
    'https://xn--rs-0ia.gov/x',
  ]) assert.throws(() => vf.officialSource(bad), SRC, bad);
  for (const ok of [
    'https://www.irs.gov/x', 'https://IRS.GOV/x', 'https://www.irs.gov:443/x',
    'https://www.tax.virginia.gov/x', 'https://www.ssa.gov/x',
    'https://www.state.va.us/x', 'https://tax.state.ny.us/x',
    'https://army.mil/x', 'https://www.nist.fed.us/x',
    'https://www.gov.uk/x', 'https://www.hmrc.gov.uk/x',
    'https://www.canada.ca/x', 'https://www.cra-arc.gc.ca/x',
  ]) assert.doesNotThrow(() => vf.officialSource(ok), ok);
  const f = newFile();
  assert.match(vf.recordText(base({ source: 'https://zoom.us/2026' }), 'helper-a'), /A figure needs an official source: an https page on a government site/);
  assert.ok(!fs.existsSync(f), 'a refused source writes nothing');
});

test('lock: a live lock is refused at once and writes nothing; a dead pid is taken over; the code has no busy-wait', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'verified-figures.js'), 'utf8');
  assert.ok(!src.includes('sleep('), 'no sleep() in the source');
  assert.ok(!src.includes('Atomics.wait'), 'no Atomics.wait in the source');
  // (a) the lock holds this process's own live pid -> busy, nothing written
  let f = newFile();
  const lock = `${f}.lock`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });
  assert.throws(() => vf.record(base(), 'helper-a'), /The figures table is busy; try again in a moment\./);
  assert.ok(!fs.existsSync(f), 'nothing was written');
  assert.ok(fs.existsSync(lock), 'a live lock is never taken');
  // (b) the lock holds a dead pid (a finished child) -> the stale lock is removed and the write goes through
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '0']);
  assert.notStrictEqual(dead.status, null, 'the child really ran and exited');
  f = newFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.lock`, String(dead.pid), { mode: 0o600 });
  const r = vf.record(base(), 'helper-a');
  assert.strictEqual(r.status, 'added');
  assert.ok(fs.existsSync(f), 'the record was saved');
  assert.ok(!fs.existsSync(`${f}.lock`), 'the stale lock is gone afterwards');
});

test('save: a short write or a failed rename never replaces the table and leaves no temp file', () => {
  const realWriteSync = fs.writeSync, realRenameSync = fs.renameSync;
  const EMPTY = JSON.stringify({ v: 1, figures: [] }, null, 2);
  try {
    // (a) the first write of the table buffer returns only part of it: the loop must keep writing until the file is complete
    const f1 = newFile();
    let short = false;
    fs.writeSync = (fd, buf, off, len) => {
      if (!short && Buffer.isBuffer(buf) && buf.length > 100) { short = true; return realWriteSync(fd, buf, off, 10); }
      return realWriteSync(fd, buf, off, len);
    };
    const r1 = vf.record(base(), 'helper-a');
    assert.strictEqual(r1.status, 'added');
    const doc1 = JSON.parse(fs.readFileSync(f1, 'utf8'));
    assert.strictEqual(doc1.figures[0].value, 24500, 'the loop finished the buffer, so the file is complete');
    fs.writeSync = realWriteSync;
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f1)).filter((x) => x.endsWith('.tmp')), [], 'no temp file left');
    // (b) the table buffer cannot be written at all: the write fails, the old table is untouched, no temp file is left
    const f2 = newFile();
    fs.mkdirSync(path.dirname(f2), { recursive: true });
    fs.writeFileSync(f2, EMPTY);
    fs.writeSync = (fd, buf, off, len) => {
      if (Buffer.isBuffer(buf) && buf.length > 100) throw new Error('no room on device');   // the pid in the lock is short: the lock still works
      return realWriteSync(fd, buf, off, len);
    };
    assert.throws(() => vf.record(base(), 'helper-a'), /no room on device/);
    fs.writeSync = realWriteSync;
    assert.strictEqual(fs.readFileSync(f2, 'utf8'), EMPTY, 'the old table is unchanged');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f2)), ['verified-figures.json'], 'the temp file was unlinked, the lock too');
    // (c) renameSync fails after a full write: same guarantees
    const f3 = newFile();
    fs.mkdirSync(path.dirname(f3), { recursive: true });
    fs.writeFileSync(f3, EMPTY);
    fs.renameSync = () => { throw new Error('rename failed'); };
    assert.throws(() => vf.record(base(), 'helper-a'), /rename failed/);
    fs.renameSync = realRenameSync;
    assert.strictEqual(fs.readFileSync(f3, 'utf8'), EMPTY, 'the old table is unchanged');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f3)), ['verified-figures.json'], 'no temp or lock file left');
  } finally {
    fs.writeSync = realWriteSync;
    fs.renameSync = realRenameSync;
  }
});

test('conflict: a value that becomes current is dropped from conflicts, the other reported values stay', () => {
  newFile();
  vf.record(base({ value: 25000 }), 'helper-a');
  assert.strictEqual(vf.record(base({ value: 26000 }), 'helper-b').status, 'conflict');
  assert.strictEqual(vf.record(base({ value: 27000 }), 'helper-c').status, 'conflict');
  const r = vf.record(base({ value: 26000, update: true }), 'helper-b');
  assert.strictEqual(r.status, 'updated');
  assert.strictEqual(r.figure.value, 26000);
  assert.strictEqual(r.figure.history.length, 1);
  assert.strictEqual(r.figure.history[0].value, 25000, 'the old current value is in history');
  assert.deepStrictEqual(r.figure.conflicts.map((c) => c.value), [27000], '26000 is no longer a conflict, 27000 stays');
  // the same removal happens on a confirm (same value again): a conflict entry at the current value goes away
  const f = newFile();
  vf.record(base({ value: 25000 }), 'helper-a');
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  doc.figures[0].conflicts.push({ value: 25000, unit: 'USD', source: 'https://www.dol.gov/x', checkedOn: today(), checkedBy: 'helper-b', note: '', at: new Date().toISOString() });
  fs.writeFileSync(f, JSON.stringify(doc, null, 2));
  const r2 = vf.record(base({ value: 25000, source: 'https://www.dol.gov/x' }), 'helper-b');
  assert.strictEqual(r2.status, 'refreshed');
  assert.deepStrictEqual(r2.figure.conflicts, [], 'the confirmed value is no longer a conflict');
  // and a refresh does not touch a different reported value
  const doc3 = JSON.parse(fs.readFileSync(f, 'utf8'));
  doc3.figures[0].conflicts.push({ value: 27000, unit: 'USD', source: 'https://www.dol.gov/x', checkedOn: today(), checkedBy: 'helper-c', note: '', at: new Date().toISOString() });
  fs.writeFileSync(f, JSON.stringify(doc3, null, 2));
  assert.deepStrictEqual(vf.record(base({ value: 25000 }), 'helper-a').figure.conflicts.map((c) => c.value), [27000], 'the refresh keeps the other reported value');
});

test('checkedBy comes from the trusted caller, never from the arguments', async () => {
  newFile();
  const r = vf.record({ ...base(), checkedBy: 'someone-else', checked_by: 'x' }, 'helper-a');
  assert.strictEqual(r.figure.checkedBy, 'helper-a');
  const deps = { agents: AGENTS, adminIds: new Set() };
  assert.match(await vf.runRecord('helper-a', { ...base({ key: 'k9' }), checkedBy: 'forged' }, deps), /Added/);
  assert.strictEqual(vf.lookup({ key: 'k9' })[0].checkedBy, 'helper-a');
  // a temporary worker counts as its parent
  assert.match(await vf.runRecord('tw-1', base({ key: 'k8' }), { ...deps, parentOf: (x) => (x === 'tw-1' ? 'helper-b' : undefined) }), /Added/);
  assert.strictEqual(vf.lookup({ key: 'k8' })[0].checkedBy, 'helper-b');
});

test('member isolation: the handlers refuse a member-owned agent, an unknown name and a check agent (fails closed)', async () => {
  const f = newFile();
  const deps = { agents: AGENTS, adminIds: new Set() };
  assert.strictEqual(await vf.runRecord('sam-helper', base(), deps), vf.ADMIN_ONLY);
  assert.strictEqual(vf.runLookup('sam-helper', {}, deps), vf.ADMIN_ONLY);
  assert.strictEqual(await vf.runRecord('nobody', base(), deps), vf.ADMIN_ONLY);
  assert.strictEqual(await vf.runRecord('tw-m', base(), { ...deps, parentOf: (x) => (x === 'tw-m' ? 'sam-helper' : undefined) }), vf.ADMIN_ONLY, "a member's temporary worker");
  assert.strictEqual(await vf.runRecord('tw-check', base(), { ...deps, parentOf: () => null }), vf.ADMIN_ONLY, 'a check agent');
  assert.strictEqual(await vf.runRecord('helper-a', base(), { ...deps, parentOf: () => { throw new Error('boom'); } }), vf.ADMIN_ONLY);
  assert.ok(!fs.existsSync(f));
  assert.match(await vf.runRecord('sam-helper', base(), { ...deps, adminIds: new Set(['u-sam']) }), /Added/, "an admin's own agent (owner is an admin) is admin-side");
});

function listed(names, n) { return names.includes(n); }

test('three paths: admin-side agents get both tools; a member-owned agent gets neither (gateway list, gateway loop, Claude/Codex MCP server)', async () => {
  newFile();
  const fakeRes = () => ({ events: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } });
  const fakeSdk = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
  const TOOLS = ['figure_lookup', 'figure_record'];
  // (a) the Claude client's MCP server, which the Codex bridge collects through the same builder
  const adminMcp = (await sdkChat.__moduleTurn.buildHubMcpServer('helper-a', fakeRes(), fakeSdk, {})).tools;
  const memberMcp = (await sdkChat.__moduleTurn.buildHubMcpServer('sam-helper', fakeRes(), fakeSdk, {})).tools;
  for (const t of TOOLS) { assert.ok(listed(adminMcp.map((x) => x.name), t), `mcp admin ${t}`); assert.ok(!listed(memberMcp.map((x) => x.name), t), `mcp member ${t}`); }
  const rec = adminMcp.find((x) => x.name === 'figure_record'), look = adminMcp.find((x) => x.name === 'figure_lookup');
  assert.strictEqual(look.description, 'Look up a verified figure (limits, rates, thresholds, statutes, benefit amounts, drug label and clinical score values) by key, year, jurisdiction, kind or words');
  assert.strictEqual(rec.description, 'Add or update a verified figure. Your Maestro opens the official page at source itself and checks that your quote is on it and contains the figure; then the figure is stored as fetched, with the date and those words. A page it cannot read is stored as agent-entered. A different value for the same key, year and place is flagged as a conflict unless update is true');
  const out = await rec.handler({ ...base({ key: 'mcp-k' }), checkedBy: 'forged' });
  assert.match(out.content[0].text, /Added mcp-k/);
  assert.strictEqual(vf.lookup({ key: 'mcp-k' })[0].checkedBy, 'helper-a');
  assert.match((await look.handler({ key: 'mcp-k' })).content[0].text, /mcp-k \| 2026 \| federal: 24500 USD/);
  // (c) the gateway list and tool loop (API and local models)
  const gw = sdkChat.__forOwner.getWorkspaceTools;
  const gwAdmin = gw('helper-a', fakeRes()), gwMember = gw('sam-helper', fakeRes());
  for (const t of TOOLS) { assert.ok(listed(gwAdmin.map((x) => x.name), t), `gateway admin ${t}`); assert.ok(!listed(gwMember.map((x) => x.name), t), `gateway member ${t}`); }
  assert.match(await gwAdmin.find((x) => x.name === 'figure_lookup').handler({ q: 'mcp' }), /mcp-k/);
  const loopAdmin = await sdkChat.__moduleTurn.buildAllTools('helper-a', fakeRes());
  const loopMember = await sdkChat.__moduleTurn.buildAllTools('sam-helper', fakeRes());
  for (const t of TOOLS) {
    assert.ok(listed(loopAdmin.openaiTools.map((x) => x.function.name), t), `loop admin ${t}`);
    assert.ok(!listed(loopMember.openaiTools.map((x) => x.function.name), t), `loop member ${t}`);
    assert.ok(!loopMember.handlers.has(t), `loop member has no handler ${t}`);
  }
  assert.match(await loopAdmin.handlers.get('figure_record')(base({ key: 'loop-k' })), /Added loop-k/);
  assert.strictEqual(vf.lookup({ key: 'loop-k' })[0].checkedBy, 'helper-a');
  // (b) the Codex path takes the same list: the source passes the collecting SDK to the same builder
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /buildHubMcpServer\(agentName, res, codexBridge\.collectingSdk/);
  assert.strictEqual((src.match(/\.\.\.\(figuresOffered\(agentName\) \? \[/g) || []).length, 2, 'gateway list and SDK server');
  assert.match(src, /function figuresOffered\(agentName\) \{\n\s+try \{ return !!figuresLib\.allowedCaller/);
});

test('policy: figure_lookup is a read, figure_record a write inside; lookups may run in parallel', () => {
  const policy = fs.readFileSync(path.join(__dirname, '..', 'lib', 'tool-policy.js'), 'utf8');
  assert.match(policy, /const HUB_READ = new Set\([^;]*'figure_lookup'/);
  assert.match(policy, /const HUB_WRITE_INSIDE = new Set\([^;]*'figure_record'/);
  const c = L('tool-concurrency');
  assert.strictEqual(c.isConcurrencySafe('figure_lookup'), true);
  assert.strictEqual(c.isConcurrencySafe('figure_record'), false);
});

test('two programs recording at once both keep their rows (lock + atomic write)', async () => {
  const f = newFile();
  const script = path.join(TMP, 'writer.js');
  // The lock is tried once and never waited on: a live lock is refused at once, so the writer (like the hub) simply
  // retries until it gets the lock. The rows are all kept because every writer retries.
  fs.writeFileSync(script, `
const vf = require(process.argv[2]);
const who = process.argv[3];
const nap = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
for (let i = 0; i < 25; i++) {
  for (;;) {
    try { vf.record({ key: who + '-' + i, value: i, unit: 'USD', year: '2026', jurisdiction: 'federal', source: 'https://www.irs.gov/x', checkedOn: process.argv[4] }, who); break; }
    catch (e) { if (String(e.message).includes('busy; try again in a moment')) { nap(5 + Math.floor(Math.random() * 10)); continue; } throw e; }
  }
}
`);
  const run = (who) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script, path.join(ISO.lib, 'verified-figures.js'), who, today()], { env: { ...process.env, VERIFIED_FIGURES_FILE: f }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${who} exited ${code}: ${err}`))));
  });
  await Promise.all([run('helper-a'), run('helper-b'), run('helper-c')]);
  const rows = vf.lookup({});
  assert.strictEqual(rows.length, 50, 'lookup caps at 50');
  const all = JSON.parse(fs.readFileSync(f, 'utf8')).figures;
  assert.strictEqual(all.length, 75, 'every row from every writer kept');
  assert.strictEqual(new Set(all.map((x) => x.key)).size, 75);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['verified-figures.json'], 'no lock or temp file left');
});

test('lock: a vanished lock (the read throws ENOENT while the path really holds a foreign lock) is never unlinked', () => {
  const f = newFile();
  const lock = `${f}.lock`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const foreign = String(process.ppid);   // an alive pid: even an honest read would refuse the lock
  fs.writeFileSync(lock, foreign, { mode: 0o600 });
  // The first read of the lock path throws ENOENT as if the lock had just been released, while the file really exists
  // and is a foreign writer's fresh lock. The waiting writer must not unlink the path (that would delete the foreign lock).
  // The waiter reads the lock through one open for reading (inode and content together): that open is the one that fails.
  const realOpen = fs.openSync;
  let patched = false;
  const enoent = new Error(`ENOENT: no such file or directory, open '${lock}'`);
  enoent.code = 'ENOENT'; enoent.errno = -2; enoent.syscall = 'open'; enoent.path = lock;
  fs.openSync = (p, flags, ...rest) => {
    if (!patched && typeof p === 'string' && path.resolve(p) === lock && flags === 'r') { patched = true; throw enoent; }
    return realOpen.call(fs, p, flags, ...rest);
  };
  try {
    assert.throws(() => vf.record(base(), 'helper-a'), /The figures table is busy; try again in a moment\./);
  } finally {
    fs.openSync = realOpen;
  }
  assert.ok(patched, 'the patched read was actually reached');
  assert.ok(fs.existsSync(lock), 'the foreign lock file is never unlinked');
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), foreign, 'the foreign lock content is untouched');
  assert.ok(!fs.existsSync(f), 'nothing was written');
});

test('lock: a dead lock another waiter moved away first is claimed normally and released (never left held)', () => {
  const f = newFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '0']);
  fs.writeFileSync(`${f}.lock`, String(dead.pid), { mode: 0o600 });
  const realRename = fs.renameSync;
  let hit = 0;
  // The other waiter wins the move: the lock path is gone by the time our rename runs.
  fs.renameSync = (from, to) => {
    if (from === `${f}.lock` && !hit) { hit++; fs.unlinkSync(from); const e = new Error('gone'); e.code = 'ENOENT'; throw e; }
    return realRename(from, to);
  };
  try {
    assert.strictEqual(vf.record(base(), 'helper-a').status, 'added');
  } finally { fs.renameSync = realRename; }
  assert.strictEqual(hit, 1, 'the move race was exercised');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['verified-figures.json'], 'the lock was released, no side file');
});

test('lock: two waiters of one dead lock both keep their rows, and no lock or .stale- file is left', async () => {
  const f = newFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '0']);
  assert.notStrictEqual(dead.status, null, 'the child really ran and exited');
  fs.writeFileSync(`${f}.lock`, String(dead.pid), { mode: 0o600 });
  const script = path.join(TMP, 'waiter.js');
  // Each waiter records one row and retries on busy, bounded: at most 200 tries with a 5 ms nap between them.
  fs.writeFileSync(script, `
const vf = require(process.argv[2]);
const who = process.argv[3];
const nap = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
for (let i = 0; i < 200; i++) {
  try { vf.record({ key: who + '-row', value: 1, unit: 'USD', year: '2026', jurisdiction: 'federal', source: 'https://www.irs.gov/x', checkedOn: process.argv[4] }, who); process.exit(0); }
  catch (e) { if (String(e.message).includes('busy; try again in a moment')) { nap(5); continue; } process.exit(2); }
}
process.exit(3);
`);
  const run = (who) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script, path.join(ISO.lib, 'verified-figures.js'), who, today()], { env: { ...process.env, VERIFIED_FIGURES_FILE: f }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`waiter ${who} exited ${code}: ${err}`))));
  });
  await Promise.all([run('waiter-a'), run('waiter-b')]);
  const all = JSON.parse(fs.readFileSync(f, 'utf8')).figures;
  assert.deepStrictEqual(all.map((x) => x.key).sort(), ['waiter-a-row', 'waiter-b-row'], 'both rows land, none lost');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['verified-figures.json'], 'no lock and no .stale- file left');
});

test('an unreadable file is never overwritten', () => {
  const f = newFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{ not json');
  assert.match(vf.recordText(base(), 'helper-a'), /cannot be read, so nothing was changed/);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{ not json');
  assert.match(vf.lookupText({}), /cannot be read/);
});
