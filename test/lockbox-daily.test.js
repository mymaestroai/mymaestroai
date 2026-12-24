'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const daily = require('/tmp/lockbox-prep/lib/lockbox/daily.js');

const TODAY = new Date(2026, 10, 15, 12);
const TODAY_NAME = daily.dayOf(TODAY);

function freshHub() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lockbox-daily-'));
}

function writeDayFile(hubRoot, day, lines) {
  const dir = daily.dirOf(hubRoot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, day + '.jsonl'), lines.join('\n') + '\n');
}

test('KEEP_DAYS is 30', () => {
  assert.equal(daily.KEEP_DAYS, 30);
});

test('dirOf joins data/lockbox/daily', () => {
  assert.equal(daily.dirOf('/hub'), path.join('/hub', 'data', 'lockbox', 'daily'));
});

test('dayOf is local YYYY-MM-DD', () => {
  assert.equal(daily.dayOf(new Date(2026, 10, 15, 23, 59)), '2026-11-15');
  assert.equal(daily.dayOf(new Date(2026, 0, 5, 0, 0)), '2026-01-05');
});

test('areaOf matches first area that equals or parents p', () => {
  const areas = [['work', '/srv/work'], ['srv', '/srv']];
  assert.equal(daily.areaOf('/srv/work', areas), 'work');
  assert.equal(daily.areaOf('/srv/work/deep', areas), 'work');
  assert.equal(daily.areaOf('/srv', areas), 'srv');
  // later entry wins only if earlier ones do not match
  const areas2 = [['other', '/elsewhere'], ['home', '/home/x']];
  assert.equal(daily.areaOf('/home/x', areas2), 'home');
});

test('areaOf treats /a/bc as not under /a/b', () => {
  const areas = [['b', '/a/b']];
  assert.equal(daily.areaOf('/a/b', areas), 'b');
  assert.equal(daily.areaOf('/a/bc', areas), '/a'); // falls through, two parts -> '/a'
});

test('areaOf fallbacks', () => {
  assert.equal(daily.areaOf('@agent:42', []), '@abstract');
  assert.equal(daily.areaOf('relative/path', []), '');
  assert.equal(daily.areaOf('', []), '');
  assert.equal(daily.areaOf(null, []), '');
  assert.equal(daily.areaOf('/run/user/1000/bus', []), '/run/user');
  assert.equal(daily.areaOf('/opt/x', []), '/opt');
  assert.equal(daily.areaOf('/opt', []), '/opt');
  assert.equal(daily.areaOf('/home', []), '/home');
});

test('append then read sums places and commands', () => {
  const hub = freshHub();
  daily.append({ agent: 'builder', rule: 'no-rm', area: '/srv/work', n: 2 }, { hubRoot: hub, now: TODAY });
  daily.append({ agent: 'builder', rule: 'no-rm', area: '/srv/work', n: 3 }, { hubRoot: hub, now: TODAY });
  const rows = daily.read({ hubRoot: hub, now: TODAY });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { day: TODAY_NAME, agent: 'builder', rule: 'no-rm', area: '/srv/work', places: 5, commands: 2 });
  // the file holds one line per command
  const text = fs.readFileSync(path.join(daily.dirOf(hub), TODAY_NAME + '.jsonl'), 'utf8');
  assert.equal(text.trim().split('\n').length, 2);
  assert.deepEqual(JSON.parse(text.trim().split('\n')[0]), { a: 'builder', r: 'no-rm', p: '/srv/work', n: 2 });
});

test('two rules stay separate rows', () => {
  const hub = freshHub();
  daily.append({ agent: 'builder', rule: 'no-rm', n: 1 }, { hubRoot: hub, now: TODAY });
  daily.append({ agent: 'builder', rule: 'no-curl', n: 4 }, { hubRoot: hub, now: TODAY });
  const rows = daily.read({ hubRoot: hub, now: TODAY });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].rule, 'no-curl'); // ascending by rule: no-curl < no-rm
  assert.equal(rows[1].rule, 'no-rm');
  assert.equal(rows[0].places, 4);
  assert.equal(rows[1].places, 1);
});

test('agent filter', () => {
  const hub = freshHub();
  daily.append({ agent: 'builder', rule: 'no-rm', n: 1 }, { hubRoot: hub, now: TODAY });
  daily.append({ agent: 'sam', rule: 'no-rm', n: 2 }, { hubRoot: hub, now: TODAY });
  daily.append({ agent: 'sam', rule: 'no-curl', n: 1 }, { hubRoot: hub, now: TODAY });
  const all = daily.read({ hubRoot: hub, now: TODAY });
  assert.deepEqual(all.map((r) => r.agent), ['builder', 'sam', 'sam']);
  const onlySam = daily.read({ hubRoot: hub, agent: 'sam', now: TODAY });
  assert.equal(onlySam.length, 2);
  assert.ok(onlySam.every((r) => r.agent === 'sam'));
  const onlyBuilder = daily.read({ hubRoot: hub, agent: 'builder', now: TODAY });
  assert.equal(onlyBuilder.length, 1);
});

test('read skips bad lines', () => {
  const hub = freshHub();
  const good = JSON.stringify({ a: 'builder', r: 'no-rm', p: '', n: 2 });
  writeDayFile(hub, TODAY_NAME, [
    good,
    'not json at all',
    '{}',
    '"a string"',
    '[1,2]',
    JSON.stringify({ a: 'builder', r: 'no-rm', n: 0 }),
    JSON.stringify({ a: 'builder', r: 'no-rm', n: -3 }),
    JSON.stringify({ a: 'builder', r: 'no-rm', n: '5' }),
    JSON.stringify({ a: 7, r: 'no-rm', n: 2 }),
    JSON.stringify({ a: 'builder', n: 2 }),
  ]);
  const rows = daily.read({ hubRoot: hub, now: TODAY });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].places, 2);
  assert.equal(rows[0].commands, 1);
});

test('sweep keeps the 29-day file, removes the 30-day one, leaves other names and links', () => {
  const hub = freshHub();
  const dir = daily.dirOf(hub);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const d29 = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() - 29);
  const d30 = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() - 30);
  const n29 = daily.dayOf(d29);
  const n30 = daily.dayOf(d30);
  assert.notEqual(n29, n30);
  fs.writeFileSync(path.join(dir, n29 + '.jsonl'), '{}\n');
  fs.writeFileSync(path.join(dir, n30 + '.jsonl'), '{}\n');
  fs.writeFileSync(path.join(dir, 'misc.jsonl'), 'misc\n');
  fs.writeFileSync(path.join(dir, n30 + '.jsonl.bak'), 'bak\n');
  // symlink with an old matching name
  const target = path.join(hub, 'precious.txt');
  fs.writeFileSync(target, 'keep me');
  fs.symlinkSync(target, path.join(dir, '2026-01-02.jsonl'));

  daily.sweep({ hubRoot: hub, now: TODAY });

  assert.ok(fs.existsSync(path.join(dir, n29 + '.jsonl')), '29-day file kept');
  assert.ok(!fs.existsSync(path.join(dir, n30 + '.jsonl')), '30-day file removed');
  assert.ok(fs.existsSync(path.join(dir, 'misc.jsonl')), 'other name kept');
  assert.ok(fs.existsSync(path.join(dir, n30 + '.jsonl.bak')), '.bak kept');
  const link = fs.lstatSync(path.join(dir, '2026-01-02.jsonl'));
  assert.ok(link.isSymbolicLink(), 'symlink left alone');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep me', 'target unchanged');
});

test('sweep on a missing folder does nothing', () => {
  const hub = freshHub();
  assert.doesNotThrow(() => daily.sweep({ hubRoot: hub, now: TODAY }));
});

test('read honours the days limit', () => {
  const hub = freshHub();
  const yesterday = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() - 1);
  daily.append({ agent: 'builder', rule: 'no-rm', n: 1 }, { hubRoot: hub, now: TODAY });
  daily.append({ agent: 'builder', rule: 'no-rm', n: 1 }, { hubRoot: hub, now: yesterday });
  const both = daily.read({ hubRoot: hub, now: TODAY });
  assert.equal(both.length, 2);
  assert.equal(both[0].day, TODAY_NAME); // newest day first
  assert.equal(both[1].day, daily.dayOf(yesterday));
  const one = daily.read({ hubRoot: hub, days: 1, now: TODAY });
  assert.equal(one.length, 1);
  assert.equal(one[0].day, TODAY_NAME);
  // clamping
  const big = daily.read({ hubRoot: hub, days: 999, now: TODAY });
  assert.equal(big.length, 2);
  const zero = daily.read({ hubRoot: hub, days: 0, now: TODAY });
  assert.equal(zero.length, 1); // clamped to 1
});

test('read on a missing folder returns []', () => {
  const hub = freshHub();
  assert.deepEqual(daily.read({ hubRoot: hub, now: TODAY }), []);
});

test('append creates a 0600 file in a 0700 folder', () => {
  const hub = freshHub();
  daily.append({ agent: 'builder', rule: 'no-rm' }, { hubRoot: hub, now: TODAY });
  const dir = daily.dirOf(hub);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const file = path.join(dir, TODAY_NAME + '.jsonl');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('append refuses a symlink in place of today\'s file', () => {
  const hub = freshHub();
  const dir = daily.dirOf(hub);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(hub, 'victim.txt');
  fs.writeFileSync(target, 'untouched');
  fs.symlinkSync(target, path.join(dir, TODAY_NAME + '.jsonl'));
  assert.throws(() => daily.append({ agent: 'builder', rule: 'no-rm', n: 1 }, { hubRoot: hub, now: TODAY }));
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
  assert.ok(fs.lstatSync(path.join(dir, TODAY_NAME + '.jsonl')).isSymbolicLink());
});

test('append cuts agent and rule to 64, area to 80, n floors at 1', () => {
  const hub = freshHub();
  const longAgent = 'a'.repeat(80);
  const longRule = 'b'.repeat(80);
  const longArea = 'c'.repeat(100);
  daily.append({ agent: longAgent, rule: longRule, area: longArea, n: 0 }, { hubRoot: hub, now: TODAY });
  daily.append({ agent: 'sam', rule: 'no-rm', n: -5 }, { hubRoot: hub, now: TODAY });
  const text = fs.readFileSync(path.join(daily.dirOf(hub), TODAY_NAME + '.jsonl'), 'utf8').trim().split('\n');
  const first = JSON.parse(text[0]);
  assert.equal(first.a, 'a'.repeat(64));
  assert.equal(first.r, 'b'.repeat(64));
  assert.equal(first.p, 'c'.repeat(80));
  assert.equal(first.n, 1); // n=0 -> 1
  const second = JSON.parse(text[1]);
  assert.equal(second.n, 1); // n=-5 -> 1
});