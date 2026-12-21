'use strict';
// Static checks on the App rooms box image files + roomctl's input validation (no docker, no X).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BOX = path.join(__dirname, '..', 'modules', 'app-rooms', 'box');
const dockerfile = fs.readFileSync(path.join(BOX, 'Dockerfile'), 'utf8');
const roomctl = path.join(BOX, 'roomctl');

function ctl(steps, extra) {
  const r = spawnSync('python3', [roomctl, 'input', '--dry-run'].concat(extra || []), {
    input: typeof steps === 'string' ? steps : JSON.stringify(steps), encoding: 'utf8',
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* leave null */ }
  return { code: r.status, json, stderr: r.stderr };
}

test('Dockerfile: pinned base, roomd entrypoint, no root user, no ports, proxy copied', () => {
  assert.match(dockerfile, /^FROM debian:bookworm-slim@sha256:[0-9a-f]{64}$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/local\/bin\/roomd"\]$/m);
  assert.doesNotMatch(dockerfile, /^\s*USER\s+root/mi);
  assert.doesNotMatch(dockerfile, /^\s*EXPOSE\b/mi);
  assert.match(dockerfile, /COPY lib\/browser-box\/egress-proxy\.js \/opt\/room\/egress-proxy\.js/);
  assert.match(dockerfile, /COPY modules\/app-rooms\/box\/roomd modules\/app-rooms\/box\/roomctl \/usr\/local\/bin\//);
  assert.match(dockerfile, /chmod 0755 \/usr\/local\/bin\/roomd \/usr\/local\/bin\/roomctl/);
  assert.match(dockerfile, /ENV[^\n]*DISPLAY=:1/);
  for (const pkg of ['xvfb', 'xdotool', 'openbox', 'imagemagick', 'python3-tk', 'python3-pyatspi', 'nodejs', 'dbus-x11']) {
    assert.ok(dockerfile.includes(pkg), pkg + ' is installed');
  }
  assert.match(dockerfile, /--no-install-recommends/);
  assert.match(dockerfile, /: > \/etc\/machine-id/);
  assert.match(dockerfile, /: > \/var\/lib\/dbus\/machine-id/);
});

test('the egress proxy file the Dockerfile copies exists', () => {
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'lib', 'browser-box', 'egress-proxy.js')));
});

test('roomd: sh, clamps the screen size, starts Xvfb without tcp, does not start the app', () => {
  const roomd = fs.readFileSync(path.join(BOX, 'roomd'), 'utf8');
  assert.match(roomd, /^#!\/bin\/sh/);
  assert.match(roomd, /Xvfb :1 -screen 0 .*-nolisten tcp/);
  assert.match(roomd, /openbox/);
  assert.doesNotMatch(roomd, /ROOM_LAUNCH/);
  const sh = spawnSync('sh', ['-n', path.join(BOX, 'roomd')], { encoding: 'utf8' });
  assert.strictEqual(sh.status, 0, sh.stderr);
});

test('roomctl: a valid batch becomes xdotool argument lists', () => {
  const r = ctl([
    { do: 'click', x: 10, y: 20 },
    { do: 'click', x: 5, y: 6, button: 'right', double: true },
    { do: 'move', x: 1, y: 2 },
    { do: 'type', text: '-hello world' },
    { do: 'key', keys: 'ctrl+s' },
    { do: 'scroll', x: 100, y: 100, direction: 'down', amount: 3 },
    { do: 'wait', ms: 250 },
    { do: 'drag', x: 1, y: 2, x2: 30, y2: 40 },
  ]);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.json.ok, true);
  const s = r.json.steps;
  assert.strictEqual(s.length, 8);
  assert.deepStrictEqual(s[0], [['xdotool', 'mousemove', '--sync', '10', '20'], ['xdotool', 'click', '1']]);
  assert.deepStrictEqual(s[1][1], ['xdotool', 'click', '--repeat', '2', '--delay', '60', '3']);
  assert.deepStrictEqual(s[3], [['xdotool', 'type', '--delay', '12', '--', '-hello world']]);
  assert.deepStrictEqual(s[4], [['xdotool', 'key', '--clearmodifiers', 'ctrl+s']]);
  assert.deepStrictEqual(s[5][1], ['xdotool', 'click', '--repeat', '3', '--delay', '30', '5']);
  assert.deepStrictEqual(s[6], [['sleep', '0.250']]);
  assert.deepStrictEqual(s[7].map((a) => a[1]), ['mousemove', 'mousedown', 'mousemove', 'mouseup']);
});

test('roomctl: an out-of-range click is refused with its step index, nothing runs', () => {
  const r = ctl([{ do: 'move', x: 1, y: 1 }, { do: 'click', x: 1600, y: 5 }]);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.json.ok, false);
  assert.strictEqual(r.json.step, 1);
  assert.match(r.json.error, /x 1600/);
  assert.strictEqual(ctl([{ do: 'click', x: 5, y: -1 }]).json.step, 0);
  assert.strictEqual(ctl([{ do: 'click', x: 700, y: 5 }], ['--size', '640x480']).code, 2);
  assert.strictEqual(ctl([{ do: 'click', x: 1.5, y: 5 }]).code, 2);
  assert.strictEqual(ctl([{ do: 'click', x: true, y: 5 }]).code, 2);
  assert.strictEqual(ctl([{ do: 'click', x: '5', y: 5 }]).code, 2);
});

test('roomctl: bad key names are refused', () => {
  for (const keys of ['ctrl+s;rm', 'a b', '', 'ctrl-s', 'x'.repeat(65), 5]) {
    const r = ctl([{ do: 'key', keys }]);
    assert.strictEqual(r.code, 2, JSON.stringify(keys));
    assert.strictEqual(r.json.step, 0);
  }
});

test('roomctl: too much text, long waits, bad amounts, unknown actions are refused', () => {
  assert.strictEqual(ctl([{ do: 'type', text: 'a'.repeat(2001) }]).code, 2);
  const split = ctl([{ do: 'type', text: 'a'.repeat(1500) }, { do: 'type', text: 'b'.repeat(600) }]);
  assert.strictEqual(split.code, 2);
  assert.strictEqual(split.json.step, 1);
  assert.strictEqual(ctl([{ do: 'type', text: 'a'.repeat(2000) }]).code, 0);
  assert.strictEqual(ctl([{ do: 'wait', ms: 3001 }]).code, 2);
  const waits = Array.from({ length: 4 }, () => ({ do: 'wait', ms: 3000 }));
  assert.strictEqual(ctl(waits).code, 2);
  assert.strictEqual(ctl([{ do: 'scroll', x: 1, y: 1, direction: 'down', amount: 11 }]).code, 2);
  assert.strictEqual(ctl([{ do: 'scroll', x: 1, y: 1, direction: 'sideways', amount: 1 }]).code, 2);
  assert.strictEqual(ctl([{ do: 'click', x: 1, y: 1, button: 'back' }]).code, 2);
  assert.strictEqual(ctl([{ do: 'shell', cmd: 'id' }]).code, 2);
  assert.strictEqual(ctl('not json').code, 2);
  assert.strictEqual(ctl({ do: 'click' }).code, 2);
});

test('roomctl: unknown command and app-start without ROOM_LAUNCH are refused', () => {
  const env = Object.assign({}, process.env);
  delete env.ROOM_LAUNCH;
  const a = spawnSync('python3', [roomctl, 'app-start'], { encoding: 'utf8', env });
  assert.strictEqual(a.status, 2);
  assert.match(a.stdout, /ROOM_LAUNCH/);
  const b = spawnSync('python3', [roomctl, 'bogus'], { encoding: 'utf8' });
  assert.strictEqual(b.status, 2);
});
