'use strict';
// A headless browser screenshot still works in an 'enforce' box for an ordinary worker, and the box really is on:
// in the same box a connect() to a unix socket fails with EACCES.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const toolPolicy = require('../lib/tool-policy');
const lb = require('../lib/lockbox');

const SHELLS = (() => {
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    return fs.readdirSync(base).filter(n => n.startsWith('chromium_headless_shell-')).sort().reverse()
      .map(n => path.join(base, n, 'chrome-headless-shell-linux64', 'chrome-headless-shell')).filter(p => fs.existsSync(p));
  } catch { return []; }
})();

const pr = lb.probe();
const skip = !pr.ok ? 'the box is not available here: ' + pr.reason : (!SHELLS.length ? 'no headless Chrome is installed' : false);

const W = 640, H = 480;
const PAGE = '<!doctype html><html><body style="margin:0;background:#fff;font:32px sans-serif"><p>Hello box</p>'
  + '<canvas id=c width=300 height=200></canvas>'
  + '<script>var x=document.getElementById("c").getContext("2d");x.fillStyle="#2040c0";x.fillRect(0,0,300,200);x.fillStyle="#ffd000";x.fillRect(60,60,120,80);</script></body></html>';
const BLANK = '<!doctype html><html><body style="margin:0;background:#fff"></body></html>';
const PY_CONNECT = 'import socket,sys\ntry:\n s=socket.socket(socket.AF_UNIX)\n s.connect(sys.argv[1])\n print("connected")\nexcept OSError as e:\n print("errno", e.errno)\n';

function pngSize(buf) {
  assert.strictEqual(buf.subarray(1, 4).toString(), 'PNG');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function setup() {
  const real = fs.realpathSync(os.tmpdir());
  const top = fs.mkdtempSync(path.join(real, 'lockbox-browser-'));
  const hubHome = path.join(top, 'home'), hubRoot = path.join(top, 'root'), share = path.join(hubHome, 'share');
  fs.mkdirSync(share, { recursive: true });
  fs.mkdirSync(path.join(hubRoot, 'workspaces', 'builder'), { recursive: true });
  fs.mkdirSync(path.join(hubRoot, 'data'), { recursive: true });
  const agent = { name: 'builder' };
  lb.prepareAgentDirs('builder', { hubHome });
  const policy = { ...toolPolicy.policyFor(agent), roots: [path.join(hubRoot, 'workspaces', 'builder'), share] };
  const p = lb.buildProfile({ agent, policy, mode: 'enforce', tool: 'Bash', command: 'shot', hubHome, hubRoot, workspaces: ['builder'] });
  // /tmp can hold a huge number of entries and a hole inside it makes the helper list them all (limit 20000 rules), so holes in the temp folder are left out here.
  const outside = (x) => !x.startsWith(real + path.sep);
  p.readHoles = p.readHoles.filter(outside); p.writeHoles = p.writeHoles.filter(outside);
  return { top, share, profile: p };
}

function boxed(profile, argv, timeout = 60000) {
  const a = lb.argvFor(profile, argv);
  return spawnSync(a.file, a.args, { encoding: 'utf8', timeout });
}

test('headless Chrome screenshot works in an enforce box and unix sockets are refused', { skip }, () => {
  const { top, share, profile } = setup();
  assert.strictEqual(profile.mode, 'enforce');
  assert.strictEqual(profile.blockUnixSockets, true);
  fs.writeFileSync(path.join(share, 'page.html'), PAGE);
  fs.writeFileSync(path.join(share, 'blank.html'), BLANK);

  const shot = (name) => {
    const out = path.join(share, name + '.png');
    const r = boxed(profile, [SHELLS[0], '--no-sandbox', '--disable-gpu', '--hide-scrollbars', `--window-size=${W},${H}`,
      '--screenshot=' + out, 'file://' + path.join(share, name + '.html')]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(out), 'no picture: ' + r.stderr);
    return fs.readFileSync(out);
  };
  const page = shot('page');
  const blank = shot('blank');
  assert.deepStrictEqual(pngSize(page), { w: W, h: H });
  assert.deepStrictEqual(pngSize(blank), { w: W, h: H });
  assert.ok(page.length > 3000, 'picture is only ' + page.length + ' bytes');
  assert.ok(page.length > blank.length * 2, 'picture (' + page.length + ') is not larger than a blank page (' + blank.length + ')');

  // The same box refuses a unix socket: EACCES (13) from socket() itself, not "no such file".
  const sock = path.join(share, 'probe.sock');
  const r = boxed(profile, ['/usr/bin/python3', '-c', PY_CONNECT, sock]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /errno 13/, 'expected EACCES, got: ' + r.stdout + r.stderr);

  fs.rmSync(top, { recursive: true, force: true });
});
