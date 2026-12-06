#!/usr/bin/env node
'use strict';
// A stand-in for the Codex client (`codex`), for tests. Never talks to anything.
//   login --device-auth  prints a link and a one-time code, waits FAKE_CODEX_WAIT_MS (default 300), exits 0.
//   login status         prints "Logged in using ChatGPT", exit 0.
//   login                (local sign-in) listens on 127.0.0.1 (any port) and calls the opener named by $BROWSER (else `xdg-open`
//                        from PATH) with an authorize address whose redirect_uri is its /callback; prints the address too.
//                        Once /callback is requested it prints a success line and exits 0; FAKE_CODEX_WAIT_MS (default 20000)
//                        without a request -> exit 1. FAKE_CODEX_MODE=noopen: it never calls the opener (the printed address only).
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  process.stdout.write('Logged in using ChatGPT\n');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--device-auth') {
  process.stdout.write('Open https://auth.openai.com/codex/device in your browser and enter this one-time code: ABCD-EFGH\n');
  const wait = Number(process.env.FAKE_CODEX_WAIT_MS);
  setTimeout(() => process.exit(0), Number.isFinite(wait) && wait >= 0 ? wait : 300);
} else if (args[0] === 'login' && args.length === 1) {
  const http = require('http');
  const server = http.createServer((req, res) => {
    if (!String(req.url).startsWith('/callback')) { res.statusCode = 404; res.end(); return; }
    res.end('ok');
    process.stdout.write('Successfully logged in\n');
    setTimeout(() => process.exit(0), 20);
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const redirect = encodeURIComponent(`http://127.0.0.1:${port}/callback`);
    const url = `https://auth.openai.com/oauth/authorize?client_id=standin&redirect_uri=${redirect}&state=standin`;
    process.stdout.write(`Starting local login server on http://127.0.0.1:${port}.\nIf your browser did not open, navigate to this URL to authenticate:\n\n${url}\n\n`);
    if (process.env.FAKE_CODEX_MODE !== 'noopen') {
      try { require('child_process').execFile(process.env.BROWSER || 'xdg-open', [url], () => {}); } catch { /* no opener */ }
    }
  });
  const wait = Number(process.env.FAKE_CODEX_WAIT_MS);
  setTimeout(() => process.exit(1), Number.isFinite(wait) && wait >= 0 ? wait : 20000).unref();
} else {
  process.stderr.write('unknown command\n');
  process.exit(2);
}
