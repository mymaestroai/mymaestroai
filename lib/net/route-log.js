'use strict';
// One log line for an internal error behind an /api/net/ route that answered 500. The browser still gets only
// 'That did not work.'; this line is for whoever reads the server log. Its text comes only from the Error object
// (never the request), with invite lines, pairing codes and long hex or base32 runs cut, and a cap of 600 characters.
// At most one line per route per 10 seconds; the next line says how many were skipped.

const WINDOW_MS = 10 * 1000;
const MAX_LINE = 600;
const last = new Map();   // route -> { at, skipped }

function scrub(text) {
  return String(text || '')
    .replace(/mmnet:\/\/\S*/gi, 'mmnet://[cut]')
    .replace(/\b[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}\b/g, '[code cut]')
    .replace(/[0-9a-fA-F]{16,}/g, '[hex cut]')
    .replace(/[A-Za-z2-7]{24,}={0,6}/g, (m) => (/[2-7]/.test(m) && /[A-Za-z]/.test(m) ? '[base32 cut]' : m));
}

function describe(err) {
  const e = err && typeof err === 'object' ? err : { message: String(err) };
  const message = typeof e.message === 'string' ? e.message : String(e.message || '');
  const frames = typeof e.stack === 'string' ? e.stack.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 3).map((l) => l.trim()) : [];
  const code = e.code !== undefined && e.code !== null ? ` code=${String(e.code)}` : '';
  return `${code} ${message}${frames.length ? ' | ' + frames.join(' | ') : ''}`;
}

/** Logs one '[mmnet]' line for a 500 on `route`, rate-limited per route. Returns true when a line was written. */
function logInternal(route, err, { now = Date.now(), log = (s) => console.error(s) } = {}) {
  const key = String(route || '?');
  const prev = last.get(key);
  if (prev && now - prev.at < WINDOW_MS) { prev.skipped += 1; return false; }
  const skipped = prev ? prev.skipped : 0;
  last.set(key, { at: now, skipped: 0 });
  let line = `[mmnet] internal error on ${scrub(key)}:${scrub(describe(err))}${skipped ? ` (${skipped} more on this route in the last ${Math.round(WINDOW_MS / 1000)} s not logged)` : ''}`;
  if (line.length > MAX_LINE) line = line.slice(0, MAX_LINE - 1) + '…';
  try { log(line); } catch { /* logging never breaks a route */ }
  return true;
}

function _reset() { last.clear(); }

module.exports = { logInternal, scrub, WINDOW_MS, MAX_LINE, _reset };
