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
  assert.match(dockerfile, /echo [0-9a-f]{32} > \/etc\/machine-id/);
  assert.match(dockerfile, /echo [0-9a-f]{32} > \/var\/lib\/dbus\/machine-id/);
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

// ---------- roomctl elements (accessibility tree) ----------
const roomd = fs.readFileSync(path.join(BOX, 'roomd'), 'utf8');

test('box: packages and environment for the accessibility tree', () => {
  for (const pkg of ['python3-gi', 'gir1.2-gtk-3.0', 'gir1.2-atspi-2.0', 'python3-pyatspi', 'at-spi2-core']) {
    assert.ok(dockerfile.includes(pkg), pkg);
  }
  assert.doesNotMatch(dockerfile, /NO_AT_BRIDGE/);
  assert.match(roomd, /unset NO_AT_BRIDGE/);
  assert.match(roomd, /at-spi-bus-launcher/);
  assert.match(roomd, /QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1/);
  assert.match(roomd, /QT_ACCESSIBILITY=1/);
  assert.match(roomd, /GTK_MODULES=gail:atk-bridge/);
  const src = fs.readFileSync(roomctl, 'utf8');
  assert.match(src, /c == "elements"/);
  assert.match(src, /no-accessibility/);
  assert.match(src, /ELEMENTS_CAP = 1500/);
  assert.ok(fs.existsSync(path.join(BOX, 'testapp', 'form.py')));
});

test('roomctl elements --self-test: lines parse with the remote-computers parser; a password is never read', () => {
  const { parseElementsText } = require('../modules/remote-computers/lib/hands.js');
  const r = spawnSync('python3', [roomctl, 'elements', '--self-test'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const els = parseElementsText(r.stdout);
  const by = (n) => els.find((e) => e.name === n);
  assert.strictEqual(els.length, 6);
  assert.deepStrictEqual(els.map((e) => e.n), [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(by('Name').type, 'Edit');
  assert.strictEqual(by('Name').value, 'Ada');
  assert.strictEqual(by('Name').cx, 300);
  assert.strictEqual(by('Name').cy, 135);
  assert.deepStrictEqual([by('Name').x, by('Name').y, by('Name').w, by('Name').h], [200, 120, 200, 30]);
  assert.strictEqual(by('Secret').type, 'Edit');
  assert.strictEqual(by('Secret').value, '');
  assert.strictEqual(by('Token').value, '');          // a protected field is not read either
  assert.doesNotMatch(r.stdout, /hunter2|abc123/);
  assert.match(r.stdout, /"Secret" .* password$/m);   // the explicit mark on a password-role field and on a protected one
  assert.match(r.stdout, /"Token" .* password$/m);
  assert.doesNotMatch(r.stdout, /"(Name|Agree)" .* password/);
  const mine = require('../modules/app-rooms/lib/hands.js').parseElementsText(r.stdout);
  assert.deepStrictEqual(mine.filter((e) => e.password).map((e) => e.name), ['Secret', 'Token']);
  assert.strictEqual(mine.find((e) => e.name === 'Name').focused, true);
  assert.strictEqual(by('Agree').type, 'CheckBox');
  assert.strictEqual(by("Save 'now'").type, 'Button');   // a double quote in a name becomes a single quote
  assert.match(r.stdout, /Save 'now'" .* disabled$/m);
  assert.match(r.stdout, /"Name" \[Ada\] .* focused$/m);
  assert.doesNotMatch(r.stdout, /Hidden|Off screen|Empty/);  // not showing, off screen, empty rectangle
});

test('roomctl hit --self-test: the deepest control in the one active window; none or several active, outside the window, nothing there; a password is never read', () => {
  const { parseElementsText } = require('../modules/remote-computers/lib/hands.js');
  const r = spawnSync('python3', [roomctl, 'hit', '--self-test'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  const el = (k) => { assert.strictEqual(j[k][0], 'ok', k); return parseElementsText(j[k][1].split('\n')[0])[0]; };
  const win = (k) => j[k][1].split('\n')[1];
  assert.strictEqual(j.button[1].split('\n').length, 2);
  assert.strictEqual(el('button').type, 'Button');
  assert.strictEqual(el('button').name, 'Save');
  assert.strictEqual(win('button'), 'in window "Form" [w:a1a1a1a1a1a1a1a1]');
  // a click on the label inside the button activates the button: the line is the button's, not the label's
  assert.deepStrictEqual([el('label').type, el('label').name, el('label').x, el('label').w], ['Button', 'Save', 200, 80]);
  assert.strictEqual(win('label'), 'in window "Form" [w:a1a1a1a1a1a1a1a1]');
  // a dialog's icon-only button over Save, holding an unnamed image: the dialog's button and the dialog
  assert.deepStrictEqual([el('icon').type, el('icon').name, el('icon').x], ['Button', 'Close', 210]);
  assert.strictEqual(win('icon'), 'in window "Confirm" [w:d4d4d4d4d4d4d4d4]');
  assert.deepStrictEqual(j.nocontrol, ['error', 'no-control']);   // only a label (and the window) there
  assert.deepStrictEqual(j.bare, ['error', 'no-control']);        // the window itself is never the control
  assert.match(j.secret[1], /^1\. Edit "Secret" \(200,160 200x30\) click 300,175 password\nin window "Form" \[w:a1a1a1a1a1a1a1a1\]$/);
  assert.doesNotMatch(r.stdout, /hunter2/);
  assert.deepStrictEqual(j.outside, ['error', 'outside-active-window']);
  assert.deepStrictEqual(j.none, ['error', 'unclear']);
  assert.deepStrictEqual(j.two, ['error', 'unclear']);
  assert.deepStrictEqual(j.nothing, ['error', 'nothing']);
  assert.deepStrictEqual(j.noid, ['error', 'unclear']);   // a window with no identity: no hit answer (helper clicks off for it)
  assert.strictEqual(spawnSync('python3', [roomctl, 'hit', 'x', '5'], { encoding: 'utf8' }).status, 2);
  assert.strictEqual(spawnSync('python3', [roomctl, 'hit', '5'], { encoding: 'utf8' }).status, 2);
});

test('roomctl elements: bad --max is refused', () => {
  const r = spawnSync('python3', [roomctl, 'elements', '--max', 'x'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  const z = spawnSync('python3', [roomctl, 'elements', '--max', '0'], { encoding: 'utf8' });
  assert.strictEqual(z.status, 2);
});
