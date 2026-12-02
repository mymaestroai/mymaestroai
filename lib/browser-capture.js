'use strict';
// Captures the address a sign-in client would open in a browser, so the page can open it in its own window on the same screen.
// Per attempt: a private temp folder (0700) holding executable stand-ins for the usual browser openers (see
// lib/browser-capture-shim.sh). The client gets that folder first on its PATH and BROWSER pointing at one stand-in; each call
// appends its first http(s) argument to a capture file and opens nothing. The folder is removed when the attempt ends.
// The address is never logged; this module writes nothing to the console.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OPENERS = ['xdg-open', 'open', 'sensible-browser', 'x-www-browser', 'gnome-open', 'kde-open', 'wslview'];
const CAPTURE_FILE = 'captured-url.txt';
const POLL_MS = 250;
const SHIM = path.join(__dirname, 'browser-capture-shim.sh');
const PROVIDER_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com', 'console.anthropic.com', 'platform.claude.com', 'auth.openai.com', 'chatgpt.com', 'openai.com'];
const LOCAL_REDIRECT_RE = /redirect_uri=http(?:%3A|:)(?:%2F|\/)(?:%2F|\/)(?:localhost|127\.0\.0\.1)/i;

/** True for an http(s) address on a provider's host (or a subdomain of one), or one that redirects back to localhost / 127.0.0.1. */
function isSignInUrl(text) {
  let u;
  try { u = new URL(String(text || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  if (PROVIDER_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return true;
  return LOCAL_REDIRECT_RE.test(u.search);
}

/** The first sign-in address in the capture file's text (one address per line), or null. */
function pickUrl(text) {
  for (const line of String(text || '').split('\n')) {
    const l = line.trim();
    if (l && isSignInUrl(l)) return l;
  }
  return null;
}

/**
 * start({ platform, tmpdir, fsx }) -> { dir, env(base), poll(onUrl), stop() } or null when it cannot be set up (then the caller
 * goes on without a capture). env(base) returns a copy of `base` with the folder first on PATH and BROWSER set.
 * poll(onUrl) calls onUrl(url) once, for the first sign-in address captured; stop() ends the polling and removes the folder.
 */
function start({ platform = process.platform, tmpdir = os.tmpdir(), fsx = fs, pollMs = POLL_MS } = {}) {
  if (platform === 'win32') return null;
  let dir = null;
  try {
    dir = fsx.mkdtempSync(path.join(tmpdir, 'mm-open-'));
    fsx.chmodSync(dir, 0o700);
    const body = fsx.readFileSync(SHIM);
    for (const name of OPENERS) fsx.writeFileSync(path.join(dir, name), body, { mode: 0o755 });
    for (const name of OPENERS) fsx.chmodSync(path.join(dir, name), 0o755);
  } catch {
    if (dir) { try { fsx.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
    return null;
  }
  const file = path.join(dir, CAPTURE_FILE);
  let timer = null, stopped = false;
  const cap = {
    dir,
    file,
    env(base) {
      const b = base || process.env;
      return { ...b, PATH: dir + path.delimiter + String(b.PATH || process.env.PATH || ''), BROWSER: path.join(dir, OPENERS[0]) };
    },
    poll(onUrl) {
      if (stopped || timer) return;
      const tick = () => {
        timer = null;
        if (stopped) return;
        let url = null;
        try { url = pickUrl(fsx.readFileSync(file, 'utf8')); } catch { /* not written yet */ }
        if (url) { try { onUrl(url); } catch { /* the caller's problem */ } return; }
        timer = setTimeout(tick, pollMs);
        if (timer.unref) timer.unref();
      };
      timer = setTimeout(tick, pollMs);
      if (timer.unref) timer.unref();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      // A stand-in may still be appending to the capture file as the folder goes (ENOTEMPTY): try again a few times.
      for (let i = 0; i < 10; i++) {
        try { fsx.rmSync(dir, { recursive: true, force: true }); } catch { /* try again */ }
        let there = false;
        try { fsx.statSync(dir); there = true; } catch { /* gone */ }
        if (!there) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } catch { /* no wait */ }
      }
    },
  };
  return cap;
}

module.exports = { start, isSignInUrl, pickUrl, OPENERS, CAPTURE_FILE, PROVIDER_HOSTS };
