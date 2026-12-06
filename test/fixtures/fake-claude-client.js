#!/usr/bin/env node
'use strict';
// A stand-in for the Claude client (`claude`), for tests and for the proof on a running copy. Never talks to anything.
//   auth status --json   prints {"loggedIn": <credentials file exists>, "authMethod": "claude.ai"}; exit 0 when signed in, 1 when not.
//                        The credentials file is $CLAUDE_CONFIG_DIR/.credentials.json.
//   auth login --claudeai  prints the browser line, the link line and the prompt, then reads one line from standard input:
//                        "GOOD-CODE-12345" -> writes the credentials file (a dummy token), prints "Login successful", exit 0;
//                        anything else -> "OAuth error: Invalid code. Please make sure the full code was copied", exit 1.
// FAKE_CLAUDE_MODE=network  login prints "Failed to connect to api: getaddrinfo ENOTFOUND platform.claude.com", exit 1.
// FAKE_CLAUDE_MODE=hang     login prints nothing and waits.
// FAKE_CLAUDE_MODE=stay     a wrong code prints the "Invalid code" line but the client stays alive.
const fs = require('fs');
const path = require('path');

// Resolve the nearest existing parent before creating missing directories.
function fixtureDir(raw, temp = require('node:os').tmpdir()) {
  if (!raw || !path.isAbsolute(raw)) throw new Error('private CLAUDE_CONFIG_DIR required');
  const root = fs.realpathSync(temp);
  let parent = path.resolve(raw);
  const missing = [];
  for (;;) {
    try { fs.lstatSync(parent); break; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.unshift(path.basename(parent));
      parent = path.dirname(parent);
    }
  }
  const target = path.join(fs.realpathSync(parent), ...missing);
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    throw new Error('private CLAUDE_CONFIG_DIR required');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  return target;
}

function writeDummy(dir) {
  const stage = fs.mkdtempSync(path.join(dir, '.fake-auth-'));
  try {
    const file = path.join(stage, 'credentials');
    fs.writeFileSync(file, JSON.stringify({ token: 'dummy-token' }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(file, path.join(dir, '.credentials.json'));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

// Local sign-in: an http server on 127.0.0.1 (any port); the opener gets an authorize address whose redirect_uri is that server's
// /callback; a request to /callback finishes the sign-in. FAKE_CLAUDE_WAIT_MS (default 20000) without one -> exit 1.
function listenAndOpen(dir) {
  const http = require('http');
  const server = http.createServer((req, res) => {
    if (!String(req.url).startsWith('/callback')) { res.statusCode = 404; res.end(); return; }
    res.end('ok');
    writeDummy(dir);
    process.stdout.write('\nLogin successful\n');
    setTimeout(() => process.exit(0), 20);
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const redirect = encodeURIComponent(`http://127.0.0.1:${port}/callback`);
    const url = `https://claude.com/cai/oauth/authorize?client_id=standin&redirect_uri=${redirect}&state=standin`;
    const opener = process.env.BROWSER || 'xdg-open';
    try { require('child_process').execFile(opener, [url], () => {}); } catch { /* no opener */ }
  });
  const wait = Number(process.env.FAKE_CLAUDE_WAIT_MS);
  setTimeout(() => process.exit(1), Number.isFinite(wait) && wait >= 0 ? wait : 20000).unref();
}

function main() {
  const dir = fixtureDir(process.env.CLAUDE_CONFIG_DIR);
  const creds = path.join(dir, '.credentials.json');
  const args = process.argv.slice(2);

  if (args[0] === 'auth' && args[1] === 'status') {
    const loggedIn = fs.existsSync(creds);
    process.stdout.write(JSON.stringify({ loggedIn, authMethod: 'claude.ai' }) + '\n');
    process.exit(loggedIn ? 0 : 1);
  } else if (args[0] === 'auth' && args[1] === 'login') {
    const mode = process.env.FAKE_CLAUDE_MODE || '';
    if (mode === 'network') {
      process.stdout.write('Failed to connect to api: getaddrinfo ENOTFOUND platform.claude.com\n');
      process.exit(1);
    }
    if (mode === 'hang') {
      setInterval(() => {}, 1000);
    } else {
      process.stdout.write('Opening browser to sign in…\n');
      // FAKE_CLAUDE_MODE=latemanual: the manual address is printed 600 ms late (the captured one wins first);
      // evilmanual: it is a look-alike host; evilmanual-late: the same, late.
      const manual = /^evilmanual/.test(mode) ? 'https://claude.com.evil.example/cai/oauth/authorize?code=true&state=standin' : 'https://claude.com/cai/oauth/authorize?code=true&state=standin';
      const printManual = () => {
        process.stdout.write("If the browser didn't open, visit:\n");
        process.stdout.write(manual + '\n');
        process.stdout.write('Paste code here if prompted > ');
      };
      if (/late$/.test(mode) || mode === 'latemanual') setTimeout(printManual, 600); else printManual();
      // Like the real client: when a browser opener is named ($BROWSER, else xdg-open from PATH) it also listens on a local
      // address and finishes by itself once that address is requested. FAKE_CLAUDE_MODE=nocapture: it never calls the opener.
      if (process.env.BROWSER && mode !== 'nocapture') listenAndOpen(dir);
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) return;
        const line = buf.slice(0, i).trim();
        if (line === 'GOOD-CODE-12345') {
          writeDummy(dir);
          process.stdout.write('\nLogin successful\n');
          process.exit(0);
        }
        process.stdout.write('\nOAuth error: Invalid code. Please make sure the full code was copied\n');
        if (mode === 'stay') { buf = ''; return; }   // the client stays alive and asks again
        process.exit(1);
      });
      process.stdin.on('end', () => process.exit(1));
    }
  } else {
    process.stderr.write('fake claude client: unsupported arguments\n');
    process.exit(2);
  }
}
if (require.main === module) main();
module.exports = { fixtureDir, writeDummy };
