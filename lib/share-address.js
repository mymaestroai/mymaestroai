'use strict';
/**
 * The address other people should open when you hand them a link (an invite today): shareAddresses({ req, publicUrl, port, bindHost, tailscale })
 *   -> { addresses: [{ url, label, kind }], localOnly }
 * kind: 'setting' (Settings > the address others use) | 'tailscale-serve' (an https Tailscale Serve address that forwards to this hub's port) |
 * 'tailscale' (http://<this computer's Tailscale name>:<port>, only when the hub listens on all interfaces or on its Tailscale address) |
 * 'request' (the address this very request came in on, when it is not loopback) | 'local' (this computer only).
 * Best first, one entry per origin. localOnly is true when nothing others can reach was found; addresses is then the request's own base.
 *
 * Order when the request came over loopback: setting, serve, tailscale. Over a reachable host: setting, request, serve, tailscale.
 * Nothing here throws, runs as root or uses the network itself: the Tailscale look-up asks the local `tailscale` program (3 s limit, injectable
 * for tests): an answer is kept 60 s, a failed look 15 s.
 */
const { parseTailscaleServe } = require('./tailscale-serve');

const OK_MS = 60000;
const FAIL_MS = 15000;
const LOOKUP_TIMEOUT_MS = 3000;

const isLoopbackName = (h) => {
  const v = String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return v === 'localhost' || v === '::1' || v === '0.0.0.0' || v === '::' || /^127(\.\d{1,3}){3}$/.test(v) || /^::ffff:127\./.test(v) || v.endsWith('.localhost');
};
const hostOf = (hostHeader) => String(hostHeader || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');

/** { value } (an origin like https://maestro.example.ts.net, or '' = none) or { error } for the publicUrl setting: http or https, host only, optional port. */
function cleanPublicUrl(v) {
  if (v === null || v === undefined || v === '') return { value: '' };
  if (typeof v !== 'string') return { error: 'publicUrl must be a web address like https://maestro.example.ts.net' };
  const s = v.trim();
  if (!s) return { value: '' };
  const bad = { error: 'publicUrl must be a web address like https://maestro.example.ts.net: http:// or https://, the name (and port) only, no path' };
  if (s.length > 200 || /[\s\u0000-\u001f\u007f]/.test(s) || !/^https?:\/\//i.test(s)) return bad;
  let u;
  try { u = new URL(s); } catch { return bad; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname) return bad;
  if (u.username || u.password) return { error: 'publicUrl must not hold a user name or password' };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash || /[?#]/.test(s)) return bad;
  if (isLoopbackName(u.hostname)) return { error: 'publicUrl must be an address other people can reach, not this computer\'s own (localhost)' };
  return { value: u.origin };
}

/** The origin of the request: x-forwarded-proto (or the socket) + Host. null when the Host is missing or not a plain host[:port]. */
function requestBase(req) {
  const host = String((req && req.headers && req.headers.host) || '').trim();
  if (!host || !/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/.test(host)) return null;
  const h = req.headers || {};
  const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const scheme = proto === 'https' || proto === 'http' ? proto : (req.socket && req.socket.encrypted ? 'https' : 'http');
  return { url: `${scheme}://${host}`, host: hostOf(host) };
}

/** `tailscale serve status --json` -> [{ url, port }] for every Serve address and the local port it forwards to. Text output is read too. Never throws. */
function readServe(stdout) {
  const out = [];
  const text = String(stdout || '').trim();
  if (!text) return out;
  if (text[0] === '{') {
    let j; try { j = JSON.parse(text); } catch { return out; }
    const web = j && typeof j === 'object' && j.Web && typeof j.Web === 'object' ? j.Web : {};
    const tcp = j && typeof j === 'object' && j.TCP && typeof j.TCP === 'object' ? j.TCP : {};
    for (const [hp, conf] of Object.entries(web)) {
      const m = /^(.+):(\d+)$/.exec(hp);
      if (!m || !conf || typeof conf !== 'object') continue;
      const [, name, p] = m;
      const t = tcp[p] && typeof tcp[p] === 'object' ? tcp[p] : {};
      const scheme = t.HTTPS ? 'https' : (t.HTTP ? 'http' : (p === '443' ? 'https' : 'http'));
      const defPort = scheme === 'https' ? '443' : '80';
      const url = `${scheme}://${name}${p === defPort ? '' : ':' + p}`;
      const handlers = conf.Handlers && typeof conf.Handlers === 'object' ? conf.Handlers : {};
      for (const h of Object.values(handlers)) {
        const px = h && typeof h.Proxy === 'string' ? /:(\d+)(\/|$)/.exec(h.Proxy) : null;
        if (px) out.push({ url, port: parseInt(px[1], 10) });
      }
    }
    return out;
  }
  for (const s of parseTailscaleServe(text)) if (s.target && s.target.port) out.push({ url: s.url.replace(/\/+$/, ''), port: s.target.port });
  return out;
}

const withTimeout = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
});

/**
 * The Tailscale look-up: createTailscaleLookup({ facts, run, now, timeoutMs }) -> async () => { ok, host, ips, serves: [{ url, port }] }.
 * facts: an object with get() like lib/install-facts (its tailscale.cli/host/ips/state are used); run(file, args, { timeout }) like install-facts' run.
 * Only `serve status --json` is run here, and only when Tailscale is running. An answer is cached 60 s, a failure 15 s; concurrent calls share one look.
 */
function createTailscaleLookup({ facts, run, now = Date.now, timeoutMs = LOOKUP_TIMEOUT_MS, okMs = OK_MS, failMs = FAIL_MS } = {}) {
  let cache = null, pending = null;
  const none = { ok: false, host: '', ips: [], serves: [] };
  async function look() {
    const f = await facts.get();
    const ts = f && f.tailscale;
    if (!ts || ts.state !== 'running' || !ts.host) return none;
    const ips = Array.isArray(ts.ips) ? ts.ips.slice() : [];
    let serves = [];
    if (ts.cli && typeof run === 'function') {
      try {
        const r = await run(ts.cli, ['serve', 'status', '--json'], { timeout: timeoutMs });
        if (r && !r.missing && !r.timedOut && r.code === 0) serves = readServe(r.stdout);
      } catch { serves = []; }
    }
    return { ok: true, host: String(ts.host), ips, serves };
  }
  return async function lookup() {
    try {
      if (cache && now() - cache.at < cache.ttl) return cache.value;
      if (!pending) {
        pending = withTimeout(look(), timeoutMs).then((v) => {
          const value = v && v.ok ? v : none;
          cache = { at: now(), value, ttl: value.ok ? okMs : failMs };
          return value;
        }).finally(() => { pending = null; });
      }
      return await pending;
    } catch { return none; }
  };
}

let defaultLookup = null;
function realLookup() {
  if (!defaultLookup) {
    const { createInstallFacts, defaultRun } = require('./install-facts');
    defaultLookup = createTailscaleLookup({ facts: createInstallFacts(), run: defaultRun || undefined });
  }
  return defaultLookup;
}

const ALL_INTERFACES = new Set(['', '0.0.0.0', '::', '*']);
/** True when a listener on bindHost takes connections arriving on the Tailscale address (all interfaces, or exactly one of its Tailscale addresses). */
function listensOnTailscale(bindHost, ips) {
  const h = String(bindHost == null ? '' : bindHost).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (bindHost == null || isLoopbackName(h) && !ALL_INTERFACES.has(h)) return false;   // unknown or loopback only
  if (ALL_INTERFACES.has(h)) return true;
  return (ips || []).includes(h);
}

/**
 * req: the incoming request (headers.host, x-forwarded-proto, socket.encrypted); publicUrl: the setting's raw value; port: the hub's port;
 * bindHost: the address the hub listens on (lib/bind-host resolveBindHost().host); tailscale: async () => { host, ips, serves } (default: the real look-up).
 */
async function shareAddresses({ req, publicUrl, port, bindHost, tailscale } = {}) {
  const list = [];
  const seen = new Set();
  const add = (url, label, kind) => {
    let origin; try { origin = new URL(url).origin; } catch { return; }
    if (seen.has(origin)) return;
    seen.add(origin); list.push({ url: origin, label, kind });
  };
  const hubPort = Number.isInteger(Number(port)) ? Number(port) : null;
  const base = requestBase(req);
  const reachable = !!(base && !isLoopbackName(base.host));

  const pub = cleanPublicUrl(publicUrl);
  if (pub.value) add(pub.value, 'Address set in Settings', 'setting');
  if (reachable) add(base.url, 'The address you are using now', 'request');

  let ts = null;
  try { ts = await (typeof tailscale === 'function' ? tailscale() : realLookup()()); } catch { ts = null; }
  if (ts && ts.ok !== false) {
    for (const s of Array.isArray(ts.serves) ? ts.serves : []) {
      if (s && typeof s.url === 'string' && /^https:\/\//i.test(s.url) && hubPort !== null && s.port === hubPort) add(s.url, 'Tailscale address', 'tailscale-serve');
    }
    if (ts.host && hubPort !== null && listensOnTailscale(bindHost, ts.ips)) add(`http://${ts.host}:${hubPort}`, 'Tailscale address (direct)', 'tailscale');
  }

  if (list.length) return { addresses: list, localOnly: false };
  const local = base ? base.url : `http://localhost:${hubPort || 80}`;
  return { addresses: [{ url: new URL(local).origin, label: 'This computer only', kind: 'local' }], localOnly: true };
}

module.exports = { shareAddresses, cleanPublicUrl, createTailscaleLookup, readServe, requestBase, listensOnTailscale, OK_MS, FAIL_MS, LOOKUP_TIMEOUT_MS };
