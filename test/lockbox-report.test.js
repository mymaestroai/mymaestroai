'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const daily = require('/tmp/lockbox-prep/lib/lockbox/daily.js');
const report = require('/tmp/lockbox-prep/scripts/lockbox-report.js');

const SCRIPT = '/tmp/lockbox-prep/scripts/lockbox-report.js';
const TODAY = new Date(2026, 10, 15, 12); // local time in tests only

function freshHub() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lockbox-report-'));
}

// Run the report as a person would. DAY_NOW is the "today" the day files
// are written for; the script uses the real clock, so tests that check the
// day window write their files for the real today.
function run(args, opts) {
  const extra = (opts && opts.nodeArgs) || [];
  const argv = [...extra, SCRIPT, ...args];
  return spawnSync(process.execPath, argv, {
    encoding: 'utf8',
    timeout: 10000,
    env: Object.assign({}, process.env, (opts && opts.env) || {}),
  });
}

// A hub with a fixed set of daily lines, agents builder and sam.
// The rules here are made-up names for the tests only.
// Day files are written for the real today, so the default window sees them.
function seedHub(hub) {
  const now = new Date();
  daily.append({ agent: 'builder', rule: 'no-ssh-read', area: '~/.claude', n: 3 }, { hubRoot: hub, now });
  daily.append({ agent: 'builder', rule: 'no-ssh-read', area: '~/.claude', n: 2 }, { hubRoot: hub, now });
  daily.append({ agent: 'builder', rule: 'no-rm', area: '/srv/work', n: 1 }, { hubRoot: hub, now });
  daily.append({ agent: 'sam', rule: 'no-curl', area: '/etc', n: 5 }, { hubRoot: hub, now });
  // a line for an older day: builder, no-ssh-read, another day
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  daily.append({ agent: 'builder', rule: 'no-ssh-read', area: '~/.claude', n: 1 }, { hubRoot: hub, now: yesterday });
}

// watch log lines, fixed data. Made-up file names and made-up command text.
const SECRET_TOKEN = 'made-up-access';
function watchLine(ts, agent, rule, p, cmd) {
  return JSON.stringify({ ts, agent, tool: 'Bash', mode: 'watch', cmd: cmd || 'cat made-up-token-file', op: 'openat', path: p, rule });
}

// Fixed watch log lines, agents builder and sam, across both files.
// watch.jsonl: two lines for the same ts+cmd+agent (one command, two places)
// plus one more command on another day, plus a sam line.
// watch.jsonl.1: one "more" count line (skipped) plus one more sam line.
function seedLogHub(hub) {
  const dir = path.join(hub, 'data', 'lockbox');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(hub, 'data', 'private-file.txt'); // inside the temp hub
  const lines1 = [
    watchLine('2026-11-15T10:00:00Z', 'builder', 'no-ssh-read', a),
    watchLine('2026-11-15T10:00:00Z', 'builder', 'no-ssh-read', a), // same ts+cmd+agent: same command, 2nd place
    watchLine('2026-11-14T09:00:00Z', 'builder', 'no-ssh-read', a), // another command, another day
    watchLine('2026-11-15T11:00:00Z', 'sam', 'no-rm', a),
  ];
  fs.writeFileSync(path.join(dir, 'watch.jsonl'), lines1.join('\n') + '\n');
  const lines2 = [
    // the "more" count line must be skipped
    JSON.stringify({ ts: '2026-11-15T10:00:02Z', agent: 'builder', rule: 'more', count: 7, cmd: 'ignored-more-cmd' }),
    watchLine('2026-11-14T12:00:00Z', 'sam', 'no-rm', a),
  ];
  fs.writeFileSync(path.join(dir, 'watch.jsonl.1'), lines2.join('\n') + '\n');
}

// ---- pure functions ----

test('parseArgs: defaults and every option', () => {
  const d = report.parseArgs([]);
  assert.equal(d.hub, path.resolve('/tmp/lockbox-prep'));
  assert.equal(d.agent, null);
  assert.equal(d.days, null);
  assert.equal(d.fromLog, false);
  assert.equal(d.json, false);

  const o = report.parseArgs(['--hub', '/tmp/x', '--agent', 'sam', '--days', '7', '--from-log', '--json']);
  assert.equal(o.hub, '/tmp/x');
  assert.equal(o.agent, 'sam');
  assert.equal(o.days, 7);
  assert.equal(o.fromLog, true);
  assert.equal(o.json, true);
});

test('parseArgs: unknown option throws with exit code 2', () => {
  assert.throws(
    () => report.parseArgs(['--nope']),
    (err) => err.exitCode === 2 && /unknown option/.test(err.message),
  );
});

test('sumRows: sums places and commands, counts distinct days, sorts by commands', () => {
  const rows = [
    { day: '2026-11-15', agent: 'builder', rule: 'no-rm', area: '', places: 1, commands: 1 },
    { day: '2026-11-15', agent: 'builder', rule: 'no-rm', area: '', places: 2, commands: 1 },
    { day: '2026-11-14', agent: 'builder', rule: 'no-rm', area: '', places: 3, commands: 1 },
    { day: '2026-11-15', agent: 'sam', rule: 'no-curl', area: '/etc', places: 5, commands: 4 },
  ];
  const out = report.sumRows(rows);
  assert.equal(out.length, 2);
  // sam/no-curl has 4 commands, first
  assert.deepEqual(out[0], { agent: 'sam', rule: 'no-curl', area: '/etc', places: 5, commands: 4, days: 1 });
  assert.deepEqual(out[1], { agent: 'builder', rule: 'no-rm', area: '', places: 6, commands: 3, days: 2 });
  // sorted by commands, highest first
  assert.ok(out[0].commands >= out[1].commands);
});

test('sumRows: empty input gives empty output', () => {
  assert.deepEqual(report.sumRows([]), []);
  assert.deepEqual(report.sumRows(null), []);
});

test('table: no counts yet', () => {
  assert.equal(report.table([]), 'No counts yet.');
});

test('table: plain table with the six columns', () => {
  const out = report.table([
    { agent: 'sam', rule: 'no-curl', area: '/etc', places: 5, commands: 4, days: 1 },
    { agent: 'builder', rule: 'no-ssh-read', area: '~/.claude', places: 6, commands: 3, days: 2 },
  ]);
  const lines = out.split('\n');
  assert.match(lines[0], /agent/);
  assert.match(lines[0], /rule/);
  assert.match(lines[0], /area/);
  assert.match(lines[0], /places/);
  assert.match(lines[0], /commands/);
  assert.match(lines[0], /days/);
  assert.match(out, /sam/);
  assert.match(out, /builder/);
  assert.match(out, /no-ssh-read/);
  // rows in the order given
  const body = lines.slice(2);
  assert.match(body[0], /sam/);
  assert.match(body[1], /builder/);
});

// ---- fromLog pure ----

test('fromLog: counts both files, dedupes commands by ts+cmd+agent, skips "more" and bad lines', () => {
  const hub = freshHub();
  seedLogHub(hub);
  const areas = [['hub data', path.join(hub, 'data')]];
  const rows = report.fromLog({ hub, areas });
  // builder/no-ssh-read: 3 lines across both files; two of them are the same
  // ts+cmd+agent, so 2 commands; the ts spans two days.
  const bsr = rows.find((r) => r.agent === 'builder' && r.rule === 'no-ssh-read');
  assert.ok(bsr, 'builder/no-ssh-read row exists');
  assert.equal(bsr.places, 3);
  assert.equal(bsr.commands, 2);
  assert.equal(bsr.area, 'hub data');
  assert.equal(bsr.days, 2);
  const sam = rows.find((r) => r.agent === 'sam');
  assert.equal(sam.places, 2);
  assert.equal(sam.commands, 2);
  // no row for the "more" rule
  assert.ok(!rows.some((r) => r.rule === 'more'), 'the more line is skipped');
});

test('fromLog: bad lines are skipped, agent filter works', () => {
  const hub = freshHub();
  const dir = path.join(hub, 'data', 'lockbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'watch.jsonl'), [
    watchLine('2026-11-15T10:00:00Z', 'builder', 'no-ssh-read', '/srv/work'),
    'not json at all',
    '{"rule":"no-ssh-read"}', // no agent or ts shape
    '"a string"',
    '', // blank line
  ].join('\n') + '\n');
  const rows = report.fromLog({ hub, areas: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'builder');
  assert.equal(rows[0].places, 1);
  const onlySam = report.fromLog({ hub, agent: 'sam', areas: [] });
  assert.equal(onlySam.length, 0);
});

test('fromLog: missing files give no rows', () => {
  const hub = freshHub();
  assert.deepEqual(report.fromLog({ hub, areas: [] }), []);
});

// ---- the script itself ----

test('default run: table of daily counts, sorted by commands', () => {
  const hub = freshHub();
  seedHub(hub);
  const res = run(['--hub', hub]);
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout;
  assert.match(out, /agent/);
  assert.match(out, /commands/);
  // builder no-ssh-read: 3 commands (two today, one yesterday) -> first
  const bIdx = out.indexOf('no-ssh-read');
  const cIdx = out.indexOf('no-curl');
  assert.ok(bIdx >= 0 && cIdx >= 0);
  assert.ok(bIdx < cIdx, 'no-ssh-read (3 commands) comes before no-curl (1 command)');
  const sshLine = out.split('\n').find((l) => l.includes('no-ssh-read'));
  const nums = sshLine.trim().split(/\s+/);
  assert.equal(nums[nums.length - 3], '6', 'places column sums to 6');
  assert.equal(nums[nums.length - 2], '3', 'commands column sums to 3');
  assert.equal(nums[nums.length - 1], '2', 'days seen is 2');
});

test('--agent filters to one agent', () => {
  const hub = freshHub();
  seedHub(hub);
  const res = run(['--hub', hub, '--agent', 'sam']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /sam/);
  assert.ok(!res.stdout.includes('builder'), 'no other agent');
  assert.ok(!res.stdout.includes('no-ssh-read'), 'builder rule gone');
  const only = run(['--hub', hub, '--agent', 'builder']);
  assert.equal(only.status, 0, only.stderr);
  assert.ok(only.stdout.includes('no-ssh-read'));
  assert.ok(!only.stdout.includes('no-curl'));
});

test('--days limits the window', () => {
  const hub = freshHub();
  seedHub(hub);
  const one = run(['--hub', hub, '--days', '1']);
  assert.equal(one.status, 0, one.stderr);
  const line = one.stdout.split('\n').find((l) => l.includes('no-ssh-read'));
  assert.ok(line, 'no-ssh-read still there today');
  const nums = line.trim().split(/\s+/);
  assert.equal(nums[nums.length - 3], '5', 'only today counts: 3+2');
  assert.equal(nums[nums.length - 1], '1', 'one day seen');
});

test('--from-log counts the watch logs across both files', () => {
  const hub = freshHub();
  seedLogHub(hub);
  const res = run(['--hub', hub, '--from-log']);
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout;
  assert.match(out, /agent/);
  assert.match(out, /commands/);
  assert.ok(!out.includes('more'), 'the more rule never shows');
  // builder/no-ssh-read: 3 lines, two of them the same command
  const line = out.split('\n').find((l) => l.includes('no-ssh-read'));
  assert.ok(line, 'no-ssh-read counted');
  const nums = line.trim().split(/\s+/);
  assert.equal(nums[nums.length - 3], '3', 'places = lines = 3');
  assert.equal(nums[nums.length - 2], '2', 'commands = 2 distinct ts+cmd+agent');
  // sam also counted: one line in each file
  const samLine = out.split('\n').find((l) => l.includes('sam'));
  assert.ok(samLine, 'sam counted');
  const samNums = samLine.trim().split(/\s+/);
  assert.equal(samNums[samNums.length - 3], '2', 'sam places = 2');
  assert.equal(samNums[samNums.length - 2], '2', 'sam commands = 2');
});

test('--from-log with an agent filter', () => {
  const hub = freshHub();
  seedLogHub(hub);
  const res = run(['--hub', hub, '--from-log', '--agent', 'sam']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /sam/);
  assert.ok(!res.stdout.includes('no-ssh-read'), 'builder rows filtered out');
});

test('--json prints the rows as JSON', () => {
  const hub = freshHub();
  seedHub(hub);
  const res = run(['--hub', hub, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed.rows));
  assert.ok(parsed.rows.length >= 2);
  const keys = Object.keys(parsed.rows[0]).sort();
  assert.deepEqual(keys, ['agent', 'area', 'commands', 'days', 'places', 'rule']);
  // sorted by commands highest first
  assert.ok(parsed.rows[0].commands >= parsed.rows[parsed.rows.length - 1].commands);
});

test('--json from-log on an empty hub: no counts yet shape', () => {
  const hub = freshHub();
  const res = run(['--hub', hub, '--from-log', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.rows, []);
});

test('nothing yet: exit 0 and "No counts yet."', () => {
  const hub = freshHub();
  const res = run(['--hub', hub]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'No counts yet.');
  const log = run(['--hub', hub, '--from-log']);
  assert.equal(log.status, 0, log.stderr);
  assert.equal(log.stdout.trim(), 'No counts yet.');
});

test('bad lines in the daily folder are skipped, not fatal', () => {
  const hub = freshHub();
  const dir = daily.dirOf(hub);
  fs.mkdirSync(dir, { recursive: true });
  const good = JSON.stringify({ a: 'builder', r: 'no-ssh-read', p: '', n: 2 });
  fs.writeFileSync(path.join(dir, daily.dayOf(new Date()) + '.jsonl'),
    [good, 'garbage {', '', '[]', '"x"'].join('\n') + '\n');
  const res = run(['--hub', hub]);
  assert.equal(res.status, 0, res.stderr);
  const line = res.stdout.split('\n').find((l) => l.includes('no-ssh-read'));
  assert.ok(line, 'the good line still counts');
  const nums = line.trim().split(/\s+/);
  assert.equal(nums[nums.length - 3], '2');
});

test('unknown option: usage line and exit 2', () => {
  const res = run(['--bogus']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage: lockbox-report\.js/);
  assert.ok(res.stdout === '' || !res.stdout.includes('No counts yet.'));
  const days = run(['--days', 'abc']);
  assert.equal(days.status, 2);
  assert.match(days.stderr, /usage:/);
});

test('no command text and no file names appear in the output', () => {
  const hub = freshHub();
  seedHub(hub);
  seedLogHub(hub);
  const plain = run(['--hub', hub]);
  assert.equal(plain.status, 0, plain.stderr);
  const asJson = run(['--hub', hub, '--json']);
  const fromLog = run(['--hub', hub, '--from-log']);
  const fromJson = run(['--hub', hub, '--from-log', '--json']);
  const all = [plain.stdout, asJson.stdout, fromLog.stdout, fromJson.stdout].join('\n');
  // made-up token and command text from the fixtures
  assert.ok(!all.includes(SECRET_TOKEN), 'no made-up token');
  assert.ok(!all.includes('made-up-token-file'), 'no command text');
  assert.ok(!all.includes('ignored-more-cmd'), 'no ignored command text');
  assert.ok(!all.includes('private-file.txt'), 'no file name');
  assert.ok(!all.includes('cat '), 'no cmd text fragment');
  assert.ok(!all.includes('openat'), 'no op text');
  assert.ok(!all.includes('Bash'), 'no tool text');
  // also check the hub path itself never leaks into from-log output
  assert.ok(!fromJson.stdout.includes(hub), 'no hub path');
});