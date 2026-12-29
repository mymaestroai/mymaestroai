'use strict';
// The room manager of "App rooms": one long-lived, sealed Docker container per room (an Xvfb desktop with one desktop app in it),
// driven with `docker exec <container> roomctl ...`. Patterns copied from lib/browser-box (injected docker runner that refuses real
// Docker under the test runner, install-tagged names and labels, network ensure + verify, image hash + one build at a time, pending
// removal with retry, link-free folder checks right before every mount).
//
//   const rooms = createRooms({ hubHome, installTag, run });
//   await rooms.create({ id: 'office', name: 'Office', launch: '...', size: { w: 1600, h: 1000 }, allow: ['example.com'] });
//   await rooms.ensureRunning('office'); const png = await rooms.shot('office');

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform, Writable } = require('stream');

const IMAGE_REPO = 'mm-room-box';
const DEFAULT_REPO_DIR = path.resolve(__dirname, '../../..');
const HASHED_FILES = Object.freeze(['modules/app-rooms/box/Dockerfile', 'modules/app-rooms/box/roomd', 'modules/app-rooms/box/roomctl', 'lib/browser-box/egress-proxy.js']);
const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
const RESERVED_ID = /^(proxy|inst)-/;   // 'mm-room-proxy-<id>' / 'mm-room-inst-<id>-..' must never be another room's container name
const ALLOW_RE = /^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/;
const MAX_ALLOW = 10;
const PROXY_PORT = 3128;
const MAX_FILE = 200 * 1024 * 1024;
const MAX_INSTALL = 4 * 1024 * 1024 * 1024;
const MAX_SHOT = 20 * 1024 * 1024;
const MAX_OUT = 4 * 1024 * 1024;
const MAX_ACTIONS_JSON = 256 * 1024;
const DEFAULT_SIZE = Object.freeze({ w: 1600, h: 1000 });
const LINK_ERR = 'A room folder is a link, is not a plain folder or is not owned by this user; the room will not start.';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LIMITS = Object.freeze({ tmp: '1g', run: '16m', pids: 512, shm: '512m' });
const O = fs.constants;

const txt = (x) => (Buffer.isBuffer(x) ? x.toString('utf8') : String(x == null ? '' : x));
const fail = (msg, code) => Object.assign(new Error(msg), code ? { code } : {});

function dockerEnvFrom(src) {
  const e = src || process.env, out = { PATH: e.PATH, HOME: e.HOME };
  for (const k of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) if (e[k]) out[k] = e[k];
  if (!out.DOCKER_HOST) out.DOCKER_HOST = 'unix:///var/run/docker.sock';
  return out;
}

/** The real docker runner: (args, { input, timeout, binary, maxBuffer, env }) -> { code, stdout: Buffer, stderr: string }. Never under the test runner. */
function defaultRun(args, opts = {}) {
  return new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') return resolve({ stdout: Buffer.alloc(0), stderr: 'A test tried to use the real Docker: give createRooms a run stand-in.', code: 127 });
    const child = execFile('docker', args, { timeout: opts.timeout || 60000, maxBuffer: opts.maxBuffer || MAX_OUT, env: opts.env || dockerEnvFrom(), encoding: 'buffer' }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 127)) : 0;
      resolve({ stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || '')), stderr: txt(stderr) || (err && !stderr ? err.message : ''), code });
    });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(opts.input != null ? opts.input : undefined); }
  });
}

// ── validation ──
/** One allow entry -> 'host:port' (port default 443) or throws. IP literals (v4, v6, decimal/hex forms) are refused. */
function normalizeAllowEntry(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!ALLOW_RE.test(s)) throw fail(`"${String(raw).slice(0, 80)}" is not a host name (letters, digits, dots and dashes, optionally :port).`, 'EBAD');
  const [host, portStr] = s.split(':');
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..') || host.startsWith('-') || host.endsWith('-')) throw fail(`"${s}" is not a valid host name.`, 'EBAD');
  const labels = host.split('.');
  const last = labels[labels.length - 1];
  if (/^[0-9]+$/.test(last) || /^0x[0-9a-f]*$/.test(last) || labels.every((l) => /^[0-9]+$/.test(l))) throw fail(`"${s}" is an IP address; only host names can be allowed.`, 'EBAD');
  let port = 443;
  if (portStr !== undefined) { port = Number(portStr); if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail(`"${s}" has a bad port.`, 'EBAD'); }
  return `${host}:${port}`;
}
/** The allow list -> sorted, de-duplicated array of 'host:port'. */
function normalizeAllow(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw fail('allow must be a list of host names.', 'EBAD');
  const out = [...new Set(list.map(normalizeAllowEntry))].sort();
  if (out.length > MAX_ALLOW) throw fail(`At most ${MAX_ALLOW} hosts can be allowed.`, 'EBAD');
  return out;
}
const allowKey = (list) => crypto.createHash('sha256').update(list.join(',')).digest('hex').slice(0, 16);

// ── this computer's own addresses and connected networks (copied from lib/browser-box/index.js; "public" by the egress proxy's own rule) ──
function parseV6Big(s) {
  let str = String(s).split('%')[0].toLowerCase();
  if (!str.includes(':')) return null;
  const dotted = str.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) { const o = dotted.slice(2).map(Number); if (o.some((x) => x > 255)) return null; str = dotted[1] + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16); }
  const halves = str.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [], tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) { const fill = 8 - head.length - tail.length; if (fill < 1) return null; groups = [...head, ...Array(fill).fill('0'), ...tail]; } else groups = head;
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}
function formatV6(n) {
  const g = []; for (let i = 7; i >= 0; i--) g.push(Number((n >> BigInt(i * 16)) & 0xffffn));
  let bs = -1, bl = 0;
  for (let i = 0; i < 8;) { if (g[i] !== 0) { i++; continue; } let j = i; while (j < 8 && g[j] === 0) j++; if (j - i > bl) { bs = i; bl = j - i; } i = j; }
  const h = (a) => a.map((x) => x.toString(16)).join(':');
  if (bl < 2) return h(g);
  return h(g.slice(0, bs)) + '::' + h(g.slice(bs + bl));
}
function parseV4Big(s) {
  const m = String(s).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const o = m.slice(1).map(Number); if (o.some((x) => x > 255)) return null;
  return o.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
}
const formatV4 = (n) => [24n, 16n, 8n, 0n].map((sh) => String((n >> sh) & 255n)).join('.');
const popcount = (n) => { let c = 0; while (n) { c += Number(n & 1n); n >>= 1n; } return c; };

/** A sorted, de-duplicated list of 'addr' and 'network/len' strings for the addresses of the interfaces that carry a public
 *  one (the egress proxy's own rule, classifyIp === 'public'); private, link-local, loopback and documentation addresses
 *  and their prefixes are dropped, as in lib/browser-box. */
function hostNetworks(getInterfaces = os.networkInterfaces, classifyIp = null) {
  if (!classifyIp) classifyIp = require(path.join(__dirname, '../../../lib/browser-box/egress-proxy.js')).classifyIp;
  const out = new Set();
  const isPublic = (x) => classifyIp(x) === 'public';
  let ifs; try { ifs = getInterfaces() || {}; } catch { ifs = {}; }
  for (const list of Object.values(ifs)) {
    for (const e of Array.isArray(list) ? list : []) {
      if (!e || typeof e.address !== 'string') continue;
      const addr = e.address.split('%')[0];
      const v6 = addr.includes(':');
      const bits = v6 ? 128 : 32;
      const a = v6 ? parseV6Big(addr) : parseV4Big(addr);
      if (a === null || !isPublic(addr)) continue;
      out.add(addr);
      let len = null;
      const cm = typeof e.cidr === 'string' ? e.cidr.match(/\/(\d{1,3})$/) : null;
      if (cm) len = Number(cm[1]);
      else if (typeof e.netmask === 'string') { const m = v6 ? parseV6Big(e.netmask) : parseV4Big(e.netmask); if (m !== null) len = popcount(m); }
      if (len === null || !Number.isInteger(len) || len < 0 || len > bits) continue;
      const mask = len === 0 ? 0n : (((1n << BigInt(len)) - 1n) << BigInt(bits - len));
      const net = v6 ? formatV6(a & mask) : formatV4(a & mask);
      if (!isPublic(net)) continue;   // the network address of the prefix, by the same rule
      out.add(net + '/' + len);
    }
  }
  return [...out].sort();
}
function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id) || RESERVED_ID.test(id)) throw fail('A room id is 2-31 characters: a lowercase letter, then lowercase letters, digits or dashes (not starting with "proxy-" or "inst-").', 'EBAD');
  return id;
}
const oneLine = (s) => !/[\r\n\0]/.test(s);
function normalizeFields(spec, { partial = false } = {}) {
  const o = {};
  const has = (k) => spec[k] !== undefined;
  if (!partial || has('name')) {
    if (typeof spec.name !== 'string' || spec.name.trim().length < 1 || spec.name.trim().length > 60 || !oneLine(spec.name)) throw fail('The room name is 1 to 60 characters on one line.', 'EBAD');
    o.name = spec.name.trim();
  }
  if (!partial || has('launch')) {
    const l = spec.launch == null ? '' : spec.launch;
    if (typeof l !== 'string' || l.length > 1000 || !oneLine(l)) throw fail('The launch command is 1 to 1000 characters on one line.', 'EBAD');
    o.launch = l.trim();
  }
  if (!partial || has('size')) {
    const s = spec.size == null ? DEFAULT_SIZE : spec.size;
    if (!s || !Number.isInteger(s.w) || !Number.isInteger(s.h) || s.w < 640 || s.w > 3840 || s.h < 480 || s.h > 2160) throw fail('The screen size is w 640-3840 and h 480-2160.', 'EBAD');
    o.size = { w: s.w, h: s.h };
  }
  if (!partial || has('cpus')) {
    const c = spec.cpus == null ? 2 : Number(spec.cpus);
    if (!Number.isFinite(c) || c < 0.5 || c > 4) throw fail('cpus is 0.5 to 4.', 'EBAD');
    o.cpus = Math.round(c * 100) / 100;
  }
  if (!partial || has('memoryMb')) {
    const m = spec.memoryMb == null ? 4096 : spec.memoryMb;
    if (!Number.isInteger(m) || m < 512 || m > 8192) throw fail('memoryMb is 512 to 8192.', 'EBAD');
    o.memoryMb = m;
  }
  if (!partial || has('allow')) o.allow = normalizeAllow(spec.allow);
  return o;
}

/** A file name that is safe to create: basename, [A-Za-z0-9._ -] only, at most 120 characters, no leading dot. */
function safeName(raw) {
  let n = path.posix.basename(String(raw == null ? '' : raw).replace(/\\/g, '/'));
  n = n.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^[.\s]+/, '').replace(/\s+$/, '');
  if (n.length > 120) { const ext = path.extname(n).slice(0, 16); n = n.slice(0, 120 - ext.length) + ext; }
  return n || 'file';
}
/** A name that must already be clean (get): anything else is refused, never cleaned up. */
function strictName(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._ -]{1,120}$/.test(raw) || raw.startsWith('.') || raw !== path.posix.basename(raw)) throw fail('That file name is not allowed (letters, digits, dot, dash, underscore and space only; no leading dot).', 'EBAD');
  return raw;
}

// ── pinned folders (Linux): a folder chain is opened once, component by component, each one relative to the fd of the one before it ──
// A path is looked at and then opened by name later; in between (for instance while an approval card waits) a folder the agent controls can be swapped for a link.
// Here every component is opened with O_NOFOLLOW through `/proc/self/fd/<parent fd>/<part>`, and everything afterwards (files read, created or removed) goes through
// the final folder's fd, so a swap of any name on the way changes nothing. Without /proc/self/fd (not Linux) file transfers are refused: there is no safe plain-path fallback.
const PROC_FD = '/proc/self/fd';
const NO_PROC_MSG = 'Passing files needs a system that can open folders safely (Linux); this computer cannot.';
const HAVE_PROC_FD = (() => { try { return process.platform === 'linux' && fs.statSync(PROC_FD).isDirectory(); } catch { return false; } })();
const DIR_FLAGS = O.O_RDONLY | O.O_DIRECTORY | O.O_NOFOLLOW;
const PIN_ERR = 'A folder on the way is a link, is missing or is not ours; nothing was copied.';
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch { /* ignore */ } };

/** A folder that is open: { fd, abs (the path it was reached by, for messages), proc, closed, entry(name) -> the path to use for a file in it, close() }. */
function dirHandle(fd, abs, proc) {
  const h = {
    fd, abs, proc, closed: false,
    entry: (name) => (proc && fd !== null ? `${PROC_FD}/${fd}/${name}` : path.join(abs, name)),
    close() { if (!h.closed) { h.closed = true; if (fd !== null) closeQuiet(fd); } },
  };
  return h;
}
const plainDir = (abs) => dirHandle(null, abs, false);
const partOk = (s) => typeof s === 'string' && s.length > 0 && s !== '.' && s !== '..' && !/[\/\0]/.test(s);

/** Opens <rootAbs>/<relParts...> as a pinned folder. The root is opened without following a link, must be a folder owned by `uid`; each part is then opened
 *  (O_NOFOLLOW|O_DIRECTORY) relative to the fd of its parent, which is closed afterwards; with `create` a missing part is made (mode 0700) first.
 *  `beforeOpen({stage, path})` is a test seam called right before every open. Throws (with the OS code) when anything on the way is a link, a file or missing. */
function openDirPinned(rootAbs, relParts, { create = false, uid = null, beforeOpen = null, proc = HAVE_PROC_FD, mode = 0o700 } = {}) {
  let cur = null, abs = rootAbs;
  const bad = (e) => Object.assign(new Error(PIN_ERR), { code: e && e.code });
  if (!proc) throw new Error(NO_PROC_MSG);
  try {
    if (typeof rootAbs !== 'string' || !path.isAbsolute(rootAbs) || /[\0\r\n]/.test(rootAbs)) throw new Error('bad root');
    if (!Array.isArray(relParts) || !relParts.every(partOk)) throw new Error('bad part');
    if (beforeOpen) beforeOpen({ stage: 'root', path: abs });
    cur = fs.openSync(abs, DIR_FLAGS);
    const st = fs.fstatSync(cur);
    if (!st.isDirectory() || (uid !== null && st.uid !== uid)) throw new Error('not ours');
    for (const part of relParts) {
      const next = path.join(abs, part), via = `${PROC_FD}/${cur}/${part}`;
      if (beforeOpen) beforeOpen({ stage: 'dir', path: next });
      if (create) { try { fs.mkdirSync(via, mode); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; } }
      const nfd = fs.openSync(via, DIR_FLAGS);
      closeQuiet(cur); cur = nfd; abs = next;
      if (!fs.fstatSync(cur).isDirectory()) throw new Error('not a folder');
    }
    return dirHandle(cur, abs, proc);
  } catch (e) {
    if (cur !== null) closeQuiet(cur);
    throw bad(e);
  }
}

/** A file in a pinned folder opened for reading without following a link; checked on the open file (regular, within the size cap). -> fd */
function openFilePinned(d, name, { beforeOpen = null, cap, missing = 'That file is not there.', link = 'That file cannot be read (a link or not allowed).', notFile = 'That is not a regular file.', tooBig = 'The file is larger than 200 MB.' } = {}) {
  if (!d.proc || d.fd === null) throw new Error(NO_PROC_MSG);
  if (!partOk(name)) throw new Error(link);
  if (beforeOpen) beforeOpen({ stage: 'file', path: path.join(d.abs, name) });
  let fd;
  try {
    fd = fs.openSync(d.entry(name), O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK);
  } catch (e) { throw new Error(e && e.code === 'ENOENT' ? missing : link); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(notFile);
    if (st.size > cap) throw new Error(tooBig);
  } catch (e) { closeQuiet(fd); throw e; }
  return fd;
}

/** Makes a new file in a pinned folder without ever creating the final name directly. A temporary file `.mm-part-<16 hex>` is created through the folder's fd
 *  (O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW, 0600); the caller writes into `fd`, then finish() fsyncs, sets the final mode through the fd, and publishes it with link()
 *  (which fails with EEXIST instead of replacing anything): name, then stem-1.ext ... stem-100.ext; the temporary name is then unlinked.
 *  -> { fd, name, path, finish(), cleanup() }; name and path are final only after finish(). cleanup() closes the fd and unlinks ONLY the temporary name (while the
 *  folder is still open); a final name is never unlinked, so a name that was swapped or replaced meanwhile is never touched. */
function reserve(d, name, mode, beforeOpen = null, { stage = null, link = fs.linkSync } = {}) {
  if (!d.proc || d.fd === null) throw new Error(NO_PROC_MSG);
  if (stage && (!stage.proc || stage.fd === null)) throw new Error(NO_PROC_MSG);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  if (beforeOpen) beforeOpen({ stage: 'create', path: path.join(d.abs, name) });
  // The temporary file lives in a hub-private staging folder when one is given: other writers of the destination folder (the agent's own Files folder) can
  // then never see or replace it during the copy. When link() cannot cross to the destination (EXDEV: another filesystem) the copy is refused (no fallback).
  const home = stage || d;
  const tmpName = '.mm-part-' + crypto.randomBytes(8).toString('hex'), tmpPath = home.entry(tmpName);
  let fd = fs.openSync(tmpPath, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW, 0o600), tmpLive = true;
  const closeFd = () => { if (fd !== null) { closeQuiet(fd); fd = null; } };
  const dst = {
    get fd() { return fd; },
    name, path: path.join(d.abs, name),
    cleanup() {
      closeFd();
      try { if (beforeOpen) beforeOpen({ stage: 'cleanup', path: dst.path }); } catch { /* a seam must not stop the cleanup */ }
      if (tmpLive && !home.closed) { try { fs.unlinkSync(tmpPath); } catch { /* already gone */ } }
      tmpLive = false;
    },
    finish() {
      fs.fsyncSync(fd);
      fs.fchmodSync(fd, mode);
      closeFd();
      let published = false;
      for (let i = 0; i <= 100; i++) {
        let cand = i === 0 ? name : `${stem}-${i}${ext}`;
        if (cand.length > 120) cand = stem.slice(0, 120 - ext.length - String(i).length - 1) + `-${i}` + ext;
        if (beforeOpen) beforeOpen({ stage: 'publish', path: path.join(d.abs, cand) });
        try { link(tmpPath, d.entry(cand)); }
        catch (e) {
          if (e && e.code === 'EEXIST') continue;
          if (stage && e && e.code === 'EXDEV') {
            // another filesystem: the copy cannot be published safely, so it is refused (no fallback into the destination folder)
            throw new Error("The file could not be passed: the room's folder and the destination are on different disks, so it cannot be done safely.");
          }
          throw e;
        }
        dst.name = cand; dst.path = path.join(d.abs, cand);
        published = true;
        break;
      }
      if (!published) throw new Error('Too many files with that name.');
      try { fs.unlinkSync(tmpPath); } catch { /* a leftover temporary name is harmless */ }
      tmpLive = false;
      return dst;
    },
  };
  return dst;
}

function createRooms({
  hubHome, installTag, run = defaultRun, uid, gid, now = Date.now, repoDir = DEFAULT_REPO_DIR, env = process.env,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; }, clearTimer = clearTimeout,
  log = () => {}, retryMs = 10 * 60 * 1000, buildTimeoutMs = 30 * 60 * 1000, randomHex = (n) => crypto.randomBytes(n).toString('hex'),
  getInterfaces = os.networkInterfaces, hubPort = null,
  // test seams: beforeOpen({ stage: 'root'|'dir'|'file'|'create'|'copy'|'cleanup', path }) runs right before that step of a file transfer (a test swaps a folder for a link
  // there); maxFile / maxInstall are the size caps; procFd false makes every file transfer refuse (there is no plain-path fallback).
  beforeOpen = null, maxFile = MAX_FILE, maxInstall = MAX_INSTALL, procFd = HAVE_PROC_FD,
  // link(from, to) publishes a staged file (a test makes it fail with EXDEV)
  linkFn = fs.linkSync,
} = {}) {
  if (typeof hubHome !== 'string' || !path.isAbsolute(hubHome) || /[,\r\n\0]/.test(hubHome)) throw new Error('rooms: hubHome must be an absolute path without commas or line breaks');
  const procUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid == null) uid = procUid == null ? 1000 : procUid;
  if (gid == null) gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  const tag = () => {
    const t = typeof installTag === 'function' ? installTag() : installTag;
    if (typeof t !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(t)) throw new Error('rooms: the install identity is not available');
    return t;
  };
  const dockerEnv = dockerEnvFrom(env);
  const R = (args, o) => run(args, { ...(o || {}), env: dockerEnv });
  const must = (r, what) => { if (!r || r.code) throw new Error(`rooms: could not ${what}: ` + txt(r && r.stderr).slice(0, 300)); return r; };
  function assertLocalDocker() {
    const msg = 'App rooms need Docker on this computer; a remote Docker is not used.';
    if (dockerEnv.DOCKER_HOST && !String(dockerEnv.DOCKER_HOST).startsWith('unix://')) throw new Error(msg);
    if (dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_CONTEXT !== 'default') throw new Error(msg);
  }

  const rootDir = path.join(hubHome, 'app-rooms');
  const P = (id) => { const dir = path.join(rootDir, id); return { dir, home: path.join(dir, 'home'), app: path.join(dir, 'app'), in: path.join(dir, 'in'), out: path.join(dir, 'out'), stage: path.join(dir, 'stage'), stageOut: path.join(dir, 'stage-out'), identity: path.join(dir, 'identity'), machineId: path.join(dir, 'identity', 'machine-id'), json: path.join(dir, 'room.json'), removedJson: path.join(dir, 'room.removed.json'), appNew: path.join(dir, 'app.new'), appOld: path.join(dir, 'app.old') }; };
  // every Docker name carries the first 8 characters of the install tag, so two installs on one Docker daemon never share a name
  // (room ids are at most 31 characters, so the names stay short); the labels are still checked before anything is used
  const names = (id) => { const t8 = tag().slice(0, 8); return { ctr: `mm-room-${t8}-${id}`, proxy: `mm-room-proxy-${t8}-${id}`, net: `mm-room-net-${t8}-${id}`, out: `mm-room-out-${t8}-${id}` }; };

  // ── one operation at a time per room ──
  const locks = new Map();
  function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    const p = prev.catch(() => {}).then(fn);
    const tail = p.catch(() => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return p;
  }
  // A precondition is an optional async function the caller (the chat's confirmed change) gives to create / update / remove / install. It runs INSIDE the
  // room's lock, immediately before the first change, and is handed what is true right now: { room (the room as view(), or null when there is none),
  // kept (a removed room's files are kept under this id), program() (-> 'running' | 'stopped' | 'unknown', read fresh when called) }.
  // It returns false (or throws its own plain refusal) when what the person confirmed no longer holds; false becomes CHANGED. Nothing is changed then.
  const CHANGED = 'It changed while you were answering, so nothing was done.';
  // gen: a fresh random generation id (32 hex) written by every create(); rooms made before this have none (null, never rewritten for it).
  // It is not the machine-id. It only lets a confirmed change tell "this room" from a room of the same id and settings made later.
  const GEN_RE = /^[0-9a-f]{32}$/;
  const genOf = (j) => (j && typeof j.gen === 'string' && GEN_RE.test(j.gen) ? j.gen : null);
  /** The gen kept in room.removed.json (null when there is none, it has none or it cannot be read). */
  function keptGenOf(id) {
    let fd = null;
    try {
      fd = fs.openSync(P(id).removedJson, O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || !ownedByUs(st) || st.size > 64 * 1024) return null;
      return genOf(JSON.parse(fs.readFileSync(fd, 'utf8')));
    } catch { return null; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  }
  async function checkPrecondition(id, precondition) {
    if (precondition === undefined || precondition === null) return;
    if (typeof precondition !== 'function') throw new Error('rooms: a precondition must be a function');
    let room = null, gen = null;
    try { const raw = readRoom(id); room = view(raw); gen = genOf(raw); } catch (e) { if (!e || e.code !== 'ENOROOM') throw e; }
    const kept = room === null && pathExists(P(id).removedJson);
    const keptGen = kept ? keptGenOf(id) : null;
    const ok = await precondition({ room, gen, kept, keptGen, program: () => programState(id) });
    if (ok === false) throw fail(CHANGED, 'ECHANGED');
  }

  // ── folders: no link anywhere from <hubHome>/app-rooms down, ours, resolving to itself ──
  const ownedByUs = (st) => procUid === null || st.uid === procUid;
  /** lstat (never following a link); a missing one is made with a one-level mkdir (0700) when create is true. Returns false when missing and not created. */
  function ensureRealDir(p, create = true) {
    let st;
    try { st = fs.lstatSync(p); }
    catch (e) {
      if (!e || e.code !== 'ENOENT') throw new Error(LINK_ERR);
      if (!create) return false;
      try { fs.mkdirSync(p, { mode: 0o700 }); } catch (e2) { if (!e2 || e2.code !== 'EEXIST') throw new Error(LINK_ERR); }
      try { st = fs.lstatSync(p); } catch { throw new Error(LINK_ERR); }
    }
    if (!st.isDirectory() || st.isSymbolicLink() || !ownedByUs(st)) throw new Error(LINK_ERR);
    return true;
  }
  /** The folder opened without following a link, owned by this process, and its real path is real(hubHome) + the relative path. */
  function checkResolves(p, isDir = true) {
    let fd = null;
    try {
      fd = fs.openSync(p, O.O_RDONLY | O.O_NOFOLLOW | (isDir ? O.O_DIRECTORY : O.O_NONBLOCK));
      const st = fs.fstatSync(fd);
      if ((isDir ? !st.isDirectory() : !st.isFile()) || !ownedByUs(st)) throw new Error('not ours');
      const rel = path.relative(hubHome, p);
      if (fs.realpathSync(p) !== path.join(fs.realpathSync(hubHome), rel)) throw new Error('not itself');
    } catch { throw new Error(LINK_ERR); }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  }
  /** The folder chain down to <root>/<id>; with create the missing parts are made. Returns false when the room folder is not there (create false). */
  function ensureRoomDir(id, create) {
    try { const st = fs.statSync(hubHome); if (!st.isDirectory()) throw new Error('x'); }
    catch { if (!create) return false; try { fs.mkdirSync(hubHome, { recursive: true, mode: 0o700 }); } catch { throw new Error(LINK_ERR); } }
    if (!ensureRealDir(rootDir, create)) return false;
    return ensureRealDir(P(id).dir, create);
  }
  /** Everything a mount will touch is a real folder / regular file of ours: synchronous, called right before docker run / create. */
  function verifyRoom(id) {
    const p = P(id);
    if (!ensureRoomDir(id, true)) throw new Error(LINK_ERR);
    for (const k of ['home', 'app', 'in', 'out', 'stageOut', 'identity']) { ensureRealDir(p[k], true); checkResolves(p[k]); }
    checkResolves(path.join(rootDir, id));
    let st;
    try { st = fs.lstatSync(p.machineId); } catch { throw new Error('The room identity file is missing; the room will not start.'); }
    if (!st.isFile() || st.isSymbolicLink() || !ownedByUs(st)) throw new Error(LINK_ERR);
    checkResolves(p.machineId, false);
    for (const k of ['dir', 'home', 'app', 'in', 'out', 'machineId']) if (/[,\r\n\0]/.test(p[k])) throw new Error('A room path contains a comma or a line break; the room will not start.');
    return p;
  }

  // ── room.json ──
  function readRoom(id) {
    checkId(id);
    if (!ensureRoomDir(id, false)) throw fail('There is no such room.', 'ENOROOM');
    const p = P(id);
    let fd = null, raw;
    try {
      try { fd = fs.openSync(p.json, O.O_RDONLY | O.O_NOFOLLOW); } catch (e) { if (e && e.code === 'ENOENT') throw fail('There is no such room.', 'ENOROOM'); throw new Error('The room file is a link or cannot be read.'); }
      const st = fs.fstatSync(fd);
      if (!st.isFile() || !ownedByUs(st) || st.size > 64 * 1024) throw new Error('The room file is not a plain file of ours.');
      raw = fs.readFileSync(fd, 'utf8');
    } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
    let j;
    try { j = JSON.parse(raw); } catch { throw new Error('The room file is damaged.'); }
    if (!j || j.id !== id || !j.identity || !/^[0-9a-f]{32}$/.test(j.identity.machineId || '') || !/^02(:[0-9a-f]{2}){5}$/.test(j.identity.mac || '') || j.identity.hostname !== 'room-' + id) throw new Error('The room file is damaged.');
    return { ...j, ...normalizeFields(j) };
  }
  function writeRoom(id, room) {
    const p = P(id);
    ensureRealDir(p.dir, false);
    const tmp = path.join(p.dir, 'room.json.tmp-' + randomHex(4));
    const fd = fs.openSync(tmp, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW, 0o600);
    try { fs.writeSync(fd, JSON.stringify(room, null, 2) + '\n'); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, p.json);
  }
  /** The result of create / update carries the room's gen as a property that is not listed (not in JSON, not in a comparison), for the module's undo state only. */
  const withGen = (v, raw) => Object.defineProperty(v, 'gen', { value: genOf(raw), enumerable: false });
  const view = (r) => ({ id: r.id, name: r.name, launch: r.launch, size: { ...r.size }, allow: [...r.allow], cpus: r.cpus, memoryMb: r.memoryMb, hostname: r.identity.hostname, mac: r.identity.mac, installed: r.installed || null });

  // ── the image ──
  function imageHash() {
    const h = crypto.createHash('sha256');
    for (const f of HASHED_FILES) { try { const b = fs.readFileSync(path.join(repoDir, f)); h.update(f + '\n'); h.update(b); h.update('\n'); } catch { /* not there */ } }
    return h.digest('hex').slice(0, 12);
  }
  const imageTag = () => `${IMAGE_REPO}:${imageHash()}`;
  const buildArgv = () => ['build', '-t', imageTag(), '--label', 'mm.roomimage=1', '-f', path.join(repoDir, 'modules/app-rooms/box/Dockerfile'), repoDir];
  let building = null, buildFailed = null;
  async function buildOnce(reason) {
    try { assertLocalDocker(); } catch (e) { return { ok: false, why: e.message }; }
    const hash = imageHash(), image = `${IMAGE_REPO}:${hash}`;
    if (buildFailed && buildFailed.hash === hash && now() - buildFailed.at < retryMs) return { ok: false, why: 'the last build of the room image failed; it is tried again later' };
    const v = await R(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
    if (!v || v.code) return { ok: false, why: 'Docker is not available on this computer' };
    const have = await R(['image', 'inspect', '--format', '{{.Id}}', image], { timeout: 15000 });
    if (have && have.code === 0) return { ok: true, built: false, image };
    const r = await R(buildArgv(), { timeout: buildTimeoutMs, maxBuffer: 16 * 1024 * 1024 });
    // the exit status of the docker CLI alone is not trusted: the image must be there afterwards
    const after = r && !r.code ? await R(['image', 'inspect', '--format', '{{.Id}}', image], { timeout: 15000 }) : null;
    if (!r || r.code || !after || after.code) {
      buildFailed = { hash, at: now() };
      log(`[app-rooms] the room image ${image} could not be built (${reason || 'start'}).`);
      return { ok: false, why: 'the build of the room image failed' };
    }
    buildFailed = null;
    log(`[app-rooms] built the room image ${image} (${reason || 'start'}).`);
    return { ok: true, built: true, image };
  }
  /** Builds the image when it is missing; one build at a time (callers share the promise); never throws -> { ok, built?, image?, why? }. */
  function ensureImage({ reason } = {}) {
    if (building) return building;
    building = buildOnce(reason).catch(() => ({ ok: false, why: 'the check of the room image failed' })).finally(() => { building = null; });
    return building;
  }

  // ── containers: pending removal with retry (5 s, 15 s, 60 s, then every 5 min) ──
  const RETRY_DELAYS = [5000, 15000, 60000], RETRY_LAST = 5 * 60 * 1000;
  // The set is keyed by the immutable Docker id of the object captured at the first removal ('kind:<full id>'): a retry is always by id,
  // never by name, so a later object that happens to carry the same name (another install's, or a new room's) is never touched.
  const pendingRm = new Map();   // 'kind:id' -> { attempts, timer }
  const rmArgv = (kind, objId) => (kind === 'network' ? ['network', 'rm', objId] : ['rm', '-f', objId]);
  // A name is absent ONLY when Docker's message names exactly the requested object ("No such container|object: <name>" for a container,
  // "network <name> not found" / "No such network: <name>" for a network); any other text (a missing context, no daemon, a timeout, a message about
  // a different name such as <name>2) proves nothing.
  const goneForName = (kind, name, stderr) => {
    const e = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), end = '(?![A-Za-z0-9_.-])';
    const re = kind === 'network'
      ? new RegExp('(?:network ' + e + end + ' not found|No such network: ' + e + end + ')', 'i')
      : new RegExp('No such (?:container|object): ' + e + end, 'i');
    return re.test(txt(stderr));
  };
  // An id counts as gone ONLY when Docker says exactly that this object does not exist ("No such container|network|object: <id or its first 12 chars>");
  // a generic "not found" (a missing context, a daemon error, a timeout) proves nothing and the id stays pending.
  const goneForId = (stderr, objId) => {
    const s = String(objId), short = s.slice(0, 12);
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('No such (container|network|object): (' + esc(s) + '|' + esc(short) + ')(?![A-Za-z0-9])', 'i').test(txt(stderr));
  };
  async function tryRemove(kind, objId) {
    try {
      const r = await R(rmArgv(kind, objId), { timeout: 30000 });
      if (r && (r.code === 0 || goneForId(r.stderr, objId))) return true;
      const i = await R(kind === 'network' ? ['network', 'inspect', '--format', '{{.Id}}', objId] : ['inspect', '--type', 'container', '--format', '{{.Id}}', objId], { timeout: 15000 });
      return !!i && i.code !== 0 && goneForId(i.stderr, objId);
    } catch { return false; }
  }
  function keepPending(kind, objId) {
    const key = kind + ':' + objId;
    let p = pendingRm.get(key);
    if (!p) { p = { attempts: 0, timer: null }; pendingRm.set(key, p); }
    if (p.timer) return;
    const delay = p.attempts < RETRY_DELAYS.length ? RETRY_DELAYS[p.attempts] : RETRY_LAST;
    p.timer = setTimer(async () => {
      p.timer = null; p.attempts++;
      if (await tryRemove(kind, objId)) pendingRm.delete(key); else keepPending(kind, objId);
    }, delay);
    if (p.timer && p.timer.unref) p.timer.unref();
  }
  /** Removes a container or network by its Docker id; when Docker does not confirm it is gone the id is kept and retried. Never throws. */
  async function removeById(kind, objId) {
    const ok = await tryRemove(kind, objId);
    const key = kind + ':' + objId;
    if (ok) { const p = pendingRm.get(key); if (p && p.timer) clearTimer(p.timer); pendingRm.delete(key); } else keepPending(kind, objId);
    return ok;
  }
  const OBJ_RE = /^([a-f0-9]{6,64}) (\S*) (\S*)$/;
  /** The object a name points to, identified before anything is done to it: { id } (the full immutable Docker id) when it carries this install's
   *  `mm.install` label and this room's `mm.roomid` label; null when there is no such object; throws when it belongs to someone else or Docker cannot say. */
  async function resolveObj(kind, name, roomId) {
    const net = kind === 'network';
    const fmt = net ? '{{.Id}} {{index .Labels "mm.install"}} {{index .Labels "mm.roomid"}}' : '{{.Id}} {{index .Config.Labels "mm.install"}} {{index .Config.Labels "mm.roomid"}}';
    const r = await R(net ? ['network', 'inspect', '--format', fmt, name] : ['inspect', '--type', 'container', '--format', fmt, name], { timeout: 15000 });
    if (!r || r.code) {
      if (r && goneForName(kind, name, r.stderr)) return null;
      throw new Error(`rooms: could not look at ${name}: ` + txt(r && r.stderr).slice(0, 200));
    }
    const m = OBJ_RE.exec(txt(r.stdout).replace(/[\r\n]+$/, ''));
    if (!m || m[2] !== tag() || m[3] !== roomId) throw new Error(`rooms: "${name}" exists but is not this install's object for this room; it was not touched. Remove it and try again.`);
    return { id: m[1] };
  }
  /** Removes the container or network a name points to, after the labels say it is this install's and this room's; the removal is by the Docker id.
   *  A name that Docker says is not there (naming exactly this object) is already gone; one that is not ours throws; when Docker cannot say (a missing context,
   *  no daemon, a timeout) nothing is kept (there is no id to retry): { done:false, error }. -> { done, error? } (done:false without error: removal pending by id). */
  async function removeObjResult(kind, name, roomId) {
    let o;
    try { o = await resolveObj(kind, name, roomId); }
    catch (e) { if (/is not this install's object/.test(String(e && e.message))) throw e; return { done: false, error: String((e && e.message) || e) }; }
    if (!o) return { done: true };
    return { done: await removeById(kind, o.id) };
  }
  const removeObj = async (kind, name, roomId) => (await removeObjResult(kind, name, roomId)).done;

  async function inspectObj(kind, name) {
    const args = kind === 'network' ? ['network', 'inspect', '--format', '{{json .}}', name] : ['inspect', '--type', 'container', '--format', '{{json .}}', name];
    const r = await R(args, { timeout: 15000 });
    if (r && r.code === 0) {
      try { let j = JSON.parse(txt(r.stdout).trim()); if (Array.isArray(j)) j = j[0]; if (j && typeof j === 'object') return j; } catch { /* below */ }
      throw new Error(`rooms: could not read what Docker said about ${name}`);
    }
    if (r && goneForName(kind, name, r.stderr)) return null;
    throw new Error(`rooms: could not look at ${name}: ` + txt(r && r.stderr).slice(0, 200));
  }

  // ── networks ──
  const netLabels = (id) => ['--label', 'mm.roomnet=1', '--label', 'mm.install=' + tag(), '--label', 'mm.roomid=' + id];
  const netArgv = (id) => { const n = names(id); return { internal: ['network', 'create', '--internal', ...netLabels(id), n.net], out: ['network', 'create', ...netLabels(id), n.out] }; };
  async function ensureNet(id, name, internal) {
    const j = await inspectObj('network', name);
    if (j) {
      const L = j.Labels || {};
      if ((internal && j.Internal !== true) || L['mm.roomnet'] !== '1' || L['mm.install'] !== tag() || L['mm.roomid'] !== id) throw new Error(`rooms: the network "${name}" already exists but is not this install's sealed network (${internal ? 'internal, ' : ''}labelled for this room); it was not used. Remove it and try again.`);
      return typeof j.Id === 'string' && j.Id ? j.Id : name;
    }
    const a = netArgv(id);
    must(await R(internal ? a.internal : a.out, { timeout: 20000 }), 'create the room network');
    const made = await resolveObj('network', name, id);
    if (!made) throw new Error('rooms: the room network disappeared right after it was made');
    return made.id;
  }

  // ── what a room container looks like ──
  function containerSpec(room) {
    const n = names(room.id), mem = `${room.memoryMb}m`, proxyUrl = `http://${n.proxy}:${PROXY_PORT}`;
    const envList = [`ROOM_W=${room.size.w}`, `ROOM_H=${room.size.h}`, `ROOM_LAUNCH=${room.launch || ''}`, 'DISPLAY=:1', 'HOME=/home/room'];
    if (room.allow.length) envList.push(`HTTP_PROXY=${proxyUrl}`, `HTTPS_PROXY=${proxyUrl}`, `http_proxy=${proxyUrl}`, `https_proxy=${proxyUrl}`, 'NO_PROXY=localhost,127.0.0.1');
    return { name: n.ctr, env: envList, cpus: String(room.cpus), mem };
  }
  const mount = (src, dst, ro) => ['--mount', `type=bind,src=${src},dst=${dst}${ro ? ',readonly' : ''}`];
  /** The `docker run` argv of a room container (exact; nothing else is mounted). */
  function runArgs(room, p = P(room.id)) {
    const n = names(room.id), spec = containerSpec(room), t = tag();
    const a = ['run', '-d', '--init', '--name', n.ctr, '--network', n.net, '--mac-address', room.identity.mac, '--hostname', room.identity.hostname,
      '--user', `${uid}:${gid}`, '--read-only', '--tmpfs', `/tmp:rw,nosuid,nodev,size=${LIMITS.tmp}`, '--tmpfs', `/run:size=${LIMITS.run}`,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--cpus', spec.cpus, '--memory', spec.mem, '--memory-swap', spec.mem, '--pids-limit', String(LIMITS.pids), '--shm-size', LIMITS.shm,
      '--label', 'mm.room=1', '--label', 'mm.install=' + t, '--label', 'mm.roomid=' + room.id, '--label', 'mm.roomhash=' + imageHash()];
    for (const e of spec.env) a.push('-e', e);
    a.push(...mount(p.home, '/home/room', false), ...mount(p.app, '/room/app', true), ...mount(p.in, '/room/in', true), ...mount(p.out, '/room/out', false),
      ...mount(p.machineId, '/etc/machine-id', true), ...mount(p.machineId, '/var/lib/dbus/machine-id', true), imageTag());
    return a;
  }
  const hostNetsKey = (list) => crypto.createHash('sha256').update(list.join(',')).digest('hex').slice(0, 16);
  const allowPortsOf = (allow) => [...new Set(allow.map((e) => String(e).slice(String(e).indexOf(':') + 1)))].map(Number).sort((a, b) => a - b);
  /** The `docker run` argv of the egress proxy container of a room (only when its allow list is not empty). */
  function proxyArgs(room) {
    const n = names(room.id), t = tag(), nets = hostNetworks(getInterfaces);
    const a = ['run', '--name', n.proxy, '-d', '--init', '--network', n.out, '--user', '10001:10001', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--cpus', '0.25', '--memory', '128m', '--memory-swap', '128m', '--pids-limit', '64',
      '--label', 'mm.roomproxy=1', '--label', 'mm.install=' + t, '--label', 'mm.roomid=' + room.id, '--label', 'mm.roomallow=' + allowKey(room.allow), '--label', 'mm.roomhash=' + imageHash(), '--label', 'mm.roomnets=' + hostNetsKey(nets),
      '-e', 'PROXY_PORT=' + PROXY_PORT, '-e', 'PROXY_HOST=0.0.0.0', '-e', 'ALLOW_HOSTS=' + room.allow.join(','), '-e', 'ALLOW_PORTS=' + allowPortsOf(room.allow).join(','), '-e', 'HOST_NETS=' + nets.join(',')];
    if (hubPort != null) a.push('-e', 'BLOCK_PORTS=' + hubPort);
    a.push('--entrypoint', 'node', imageTag(), '/opt/room/egress-proxy.js');
    return a;
  }
  /** `docker network connect <room network> <proxy>`; the names unless the Docker ids (already checked against the labels) are given. */
  const proxyConnectArgv = (id, netRef, proxyRef) => ['network', 'connect', netRef || names(id).net, proxyRef || names(id).proxy];

  async function ensureProxy(room, netId) {
    const n = names(room.id), t = tag();
    const have = await inspectObj('container', n.proxy);
    if (!room.allow.length) {
      if (have) await removeObj('container', n.proxy, room.id);
      if (await inspectObj('network', n.out)) await removeObj('network', n.out, room.id);
      return;
    }
    await ensureNet(room.id, n.out, false);
    if (have) {
      const L = (have.Config && have.Config.Labels) || {};
      if (L['mm.roomproxy'] !== '1' || L['mm.install'] !== t || L['mm.roomid'] !== room.id) throw new Error(`rooms: the container "${n.proxy}" already exists but is not this install's proxy; it was not used. Remove it and try again.`);
    }
    const L = (have && have.Config && have.Config.Labels) || {};
    const nets = hostNetworks(getInterfaces);
    const current = have && L['mm.roomallow'] === allowKey(room.allow) && L['mm.roomhash'] === imageHash() && L['mm.roomnets'] === hostNetsKey(nets);
    if (have && !current) { if (!(await removeObj('container', n.proxy, room.id))) throw new Error('rooms: could not replace the egress proxy of the room'); }
    if (!have || !current) must(await R(proxyArgs(room), { timeout: 60000 }), 'start the egress proxy');
    else if (!(have.State && have.State.Running)) must(await R(['start', typeof have.Id === 'string' && have.Id ? have.Id : n.proxy], { timeout: 30000 }), 'start the egress proxy');
    // the proxy is attached by its Docker id, after its labels say it is this install's and this room's
    const px = await resolveObj('container', n.proxy, room.id);
    if (!px) throw new Error('rooms: the egress proxy is not there after it was started');
    const c = await R(proxyConnectArgv(room.id, netId, px.id), { timeout: 20000 });
    if (c && c.code && !/already exists|already connected|endpoint with name/i.test(txt(c.stderr))) must(c, 'attach the proxy to the room network');
  }

  // ── in-box control ──
  /** `docker exec <container id> roomctl ...`: the container is identified by its labels first and the exec goes to its immutable id.
   *  Throws when the name belongs to another install or room; a container that is not there gives a failed result. */
  async function exec(id, args, { input, binary, timeout = 60000, maxBuffer } = {}) {
    const c = await resolveObj('container', names(id).ctr, id);
    if (!c) return { code: 1, stdout: Buffer.alloc(0), stderr: 'The room container is not there; is it running?' };
    const a = ['exec', ...(input != null ? ['-i'] : []), c.id, 'roomctl', ...args];
    return R(a, { input, binary: !!binary, timeout, maxBuffer: maxBuffer || MAX_OUT });
  }
  /** The live view: starts `docker exec -i <container id> roomctl bridge <port>` (6080 view only, 6081 control) and returns the child process
   *  (stdin and stdout are the byte stream to the room's websocket door). The container is found by its labels first, like every exec.
   *  null when the room container is not there. Only those two ports. */
  async function bridge(id, port) {
    checkId(id);
    if (port !== 6080 && port !== 6081) throw new Error('rooms: the live view bridge only uses port 6080 or 6081');
    const c = await resolveObj('container', names(id).ctr, id);
    if (!c) return null;
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') throw new Error('A test tried to use the real Docker: give the module a rooms stand-in.');
    return spawn('docker', ['exec', '-i', c.id, 'roomctl', 'bridge', String(port)], { stdio: ['pipe', 'pipe', 'ignore'], env: dockerEnv });
  }
  function jsonResult(r, what) {
    let j = null;
    try { j = JSON.parse(txt(r && r.stdout).trim()); } catch { j = null; }
    if (!r || r.code) {
      const e = new Error((j && j.error) || txt(r && r.stderr).trim().slice(0, 300) || `${what} failed`);
      if (r && r.code === 2) e.refused = true;
      throw e;
    }
    if (j === null || typeof j !== 'object') throw new Error(`${what}: the room answered something unreadable`);
    return j;
  }
  /** Whether the room's program is running: true, false, or null when it cannot be told (roomctl failed, timed out or answered something unreadable).
   *  Anything that would end a running program (replacing the container, an install, a new allow list) only goes ahead on a positive false. */
  async function appRunning(id) {
    try { const j = jsonResult(await exec(id, ['app-status'], { timeout: 20000 }), 'app-status'); return typeof j.running === 'boolean' ? j.running : null; } catch { return null; }
  }

  function configMatches(c, room) {
    const spec = containerSpec(room), envNow = (c.Config && c.Config.Env) || [];
    for (const e of spec.env) if (!envNow.includes(e)) return false;
    if (!room.allow.length && envNow.some((e) => e.startsWith('HTTP_PROXY='))) return false;
    const h = c.HostConfig || {};
    if (h.NanoCpus && h.NanoCpus !== Math.round(room.cpus * 1e9)) return false;
    if (h.Memory && h.Memory !== room.memoryMb * 1048576) return false;
    return true;
  }

  // ── sweep: orphans of this install (labels, no room.json) ──
  async function sweep() {
    const t = tag();
    let removed = 0, failed = 0;
    const known = (rid) => { try { fs.lstatSync(P(rid).json); return true; } catch (e) { return !(e && e.code === 'ENOENT'); } };
    const orphan = (rid) => !ID_RE.test(rid || '') || !known(rid);
    for (const key of ['mm.room=1', 'mm.roomproxy=1']) {
      const l = await R(['ps', '-a', '--no-trunc', '--filter', 'label=mm.install=' + t, '--filter', 'label=' + key, '--format', '{{.ID}}\t{{.Label "mm.roomid"}}'], { timeout: 15000 });
      if (!l || l.code) throw new Error('rooms: could not list the room containers: ' + txt(l && l.stderr).slice(0, 300));
      for (const line of txt(l.stdout).split('\n')) {
        const [cid, rid] = line.split('\t').map((x) => (x || '').trim());
        if (!/^[a-f0-9]{6,64}$/.test(cid || '') || !orphan(rid)) continue;
        if (await removeById('container', cid)) removed++; else failed++;
      }
    }
    const nl = await R(['network', 'ls', '--no-trunc', '--filter', 'label=mm.install=' + t, '--filter', 'label=mm.roomnet=1', '--format', '{{.ID}}\t{{.Label "mm.roomid"}}'], { timeout: 15000 });
    if (!nl || nl.code) throw new Error('rooms: could not list the room networks: ' + txt(nl && nl.stderr).slice(0, 300));
    for (const line of txt(nl.stdout).split('\n')) {
      const [nid, rid] = line.split('\t').map((x) => (x || '').trim());
      if (!/^[a-f0-9]{6,64}$/.test(nid || '') || !orphan(rid)) continue;
      if (await removeById('network', nid)) removed++; else failed++;
    }
    return { removed, failed };
  }
  let sweptOk = false, sweeping = null;
  function ensureSwept() {
    if (sweptOk) return Promise.resolve();
    if (!sweeping) sweeping = sweep().then((r) => { if (!r.failed) sweptOk = true; }).finally(() => { sweeping = null; });
    return sweeping;
  }

  // ── tree removal that never follows a link ──
  function forceRemoveTree(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
    if (st.isDirectory()) {
      try { fs.chmodSync(p, 0o700); } catch { /* ignore */ }
      for (const n of fs.readdirSync(p)) forceRemoveTree(path.join(p, n));
      fs.rmdirSync(p);
    } else fs.unlinkSync(p);
  }

  // ── create / get / list / update ──
  function create(spec = {}) {
    return withLock(String(spec.id), async () => {
      const id = checkId(spec.id);
      const t = tag();
      const f = normalizeFields(spec);
      if (!f.name) throw fail('The room needs a name.', 'EBAD');
      await checkPrecondition(id, spec.precondition);   // fresh, under the lock, before the room's folder is made
      const p = P(id);
      // fresh: the id must be new to this computer. Checked here, under the per-room lock and before the folder is made, so a removed room's kept files are never brought back.
      if (spec.fresh === true && pathExists(p.dir)) throw fail(pathExists(p.json) ? 'A room with this id already exists.' : 'That id belongs to a removed room whose files are kept; choose another id.', 'EEXISTS');
      ensureRoomDir(id, true);
      try { fs.lstatSync(p.json); throw fail('A room with this id already exists.', 'EEXISTS'); } catch (e) { if (!e || e.code !== 'ENOENT') { if (e && e.code === 'EEXISTS') throw e; throw new Error(LINK_ERR); } }
      // A room taken off the list (not wiped) keeps its folder and room.removed.json: creating the same id again brings it back with the same identity.
      let old = null;
      if (pathExists(p.removedJson)) {
        let fd = null;
        try {
          fd = fs.openSync(p.removedJson, O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK);
          const st = fs.fstatSync(fd);
          if (!st.isFile() || !ownedByUs(st) || st.size > 64 * 1024) throw new Error(LINK_ERR);
          old = JSON.parse(fs.readFileSync(fd, 'utf8'));
        } catch { throw new Error('The kept room file is damaged or a link; the room cannot be brought back.'); }
        finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
        const oi = old && old.identity;
        if (!old || old.id !== id || !oi || !/^[0-9a-f]{32}$/.test(oi.machineId || '') || !/^02(:[0-9a-f]{2}){5}$/.test(oi.mac || '') || oi.hostname !== 'room-' + id) throw new Error('The kept room file is damaged; the room cannot be brought back.');
      }
      for (const k of ['home', 'app', 'in', 'out', 'stageOut', 'identity']) ensureRealDir(p[k], true);
      let machineId;
      try {   // written once, never changed (a leftover of an interrupted create is reused, never rewritten)
        const fd = fs.openSync(p.machineId, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW, 0o444);
        machineId = randomHex(16);
        try { fs.writeSync(fd, machineId + '\n'); fs.fchmodSync(fd, 0o444); } finally { fs.closeSync(fd); }
      } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
        const st = fs.lstatSync(p.machineId);
        if (!st.isFile() || st.isSymbolicLink() || !ownedByUs(st)) throw new Error(LINK_ERR);
        machineId = fs.readFileSync(p.machineId, 'utf8').trim();
        if (!/^[0-9a-f]{32}$/.test(machineId)) throw new Error('The room identity file is damaged.');
      }
      if (old) {
        if (machineId !== old.identity.machineId) throw new Error('The room identity file does not match the kept room file; the room cannot be brought back.');
        const room = { ...old, ...f, id, gen: randomHex(16), identity: { machineId, mac: old.identity.mac, hostname: old.identity.hostname } };
        writeRoom(id, room);
        fs.unlinkSync(p.removedJson);
        return withGen(view(readRoom(id)), room);
      }
      const d = crypto.createHash('sha256').update(t + ':' + id).digest();
      const mac = '02:' + [...d.subarray(0, 5)].map((b) => b.toString(16).padStart(2, '0')).join(':');
      const room = { id, ...f, gen: randomHex(16), identity: { machineId, mac, hostname: 'room-' + id }, created: now() };
      writeRoom(id, room);
      return withGen(view(room), room);
    });
  }
  /** The generation of a room and of a kept (removed) one, read fresh: { gen, keptGen }; null where there is none. For the module's confirmed changes only; never shown. */
  async function gens(id) {
    checkId(id);
    let gen = null;
    try { gen = genOf(readRoom(id)); } catch (e) { if (!e || e.code !== 'ENOROOM') throw e; }
    return { gen, keptGen: gen === null && pathExists(P(id).removedJson) ? keptGenOf(id) : null };
  }
  /** Ids of rooms taken off the list whose folder and room.removed.json are kept (create with the same id brings them back). */
  function removedIds() {
    let entries = [];
    try { if (ensureRealDir(rootDir, false)) entries = fs.readdirSync(rootDir); } catch { return []; }
    return entries.sort().filter((id) => ID_RE.test(id) && !RESERVED_ID.test(id) && !pathExists(P(id).json) && pathExists(P(id).removedJson));
  }
  /** True when anything is at this id's room folder (a live room, a kept removed room or a leftover): the id is not fresh. */
  function folderExists(id) { return pathExists(P(checkId(id)).dir); }
  async function getRoom(id) { return view(readRoom(id)); }
  /** update(id, patch, { precondition }): the precondition (see checkPrecondition) is checked under the lock right before the room file is written. */
  function update(id, patch = {}, { precondition } = {}) {
    return withLock(id, async () => {
      const room = readRoom(id);
      const f = normalizeFields(patch, { partial: true });
      await checkPrecondition(id, precondition);
      const next = { ...room, ...f };
      writeRoom(id, next);
      return withGen(view(next), next);
    });
  }
  async function containerRunning() {
    const l = await R(['ps', '--filter', 'label=mm.room=1', '--filter', 'label=mm.install=' + tag(), '--format', '{{.Names}}'], { timeout: 15000 });
    if (!l || l.code) return new Set();
    return new Set(txt(l.stdout).split('\n').map((x) => x.trim()).filter(Boolean));
  }
  async function list() {
    let entries = [];
    try { if (ensureRealDir(rootDir, false)) entries = fs.readdirSync(rootDir); } catch { entries = []; }
    const up = await containerRunning();
    const out = [];
    for (const id of entries.sort()) {
      if (!ID_RE.test(id) || RESERVED_ID.test(id)) continue;
      let r; try { r = readRoom(id); } catch { continue; }
      const running = up.has(names(id).ctr);
      out.push({ id, name: r.name, running, appRunning: running ? await appRunning(id) : false, size: { ...r.size }, allow: [...r.allow] });
    }
    return out;
  }

  // ── running ──
  /** The room's program right now: 'running', 'stopped' (positively: no container of ours is up, or the program says it is not running) or
   *  'unknown' (Docker or roomctl could not say, or the container is not this install's). Read fresh each time; never takes the lock itself. */
  async function programState(id) {
    let c;
    try { c = await inspectObj('container', names(id).ctr); } catch { return 'unknown'; }
    if (!c) return 'stopped';
    const L = (c.Config && c.Config.Labels) || {};
    if (L['mm.room'] !== '1' || L['mm.install'] !== tag() || L['mm.roomid'] !== id) return 'unknown';
    if (!(c.State && c.State.Running)) return 'stopped';
    const ar = await appRunning(id);
    return ar === true ? 'running' : ar === false ? 'stopped' : 'unknown';
  }
  // Lock order: a room has ONE lock (withLock(id)), taken by create, update, remove, install, ensureRunning and startApp. The lock is not re-entrant, so
  // nothing that holds it may call another function that takes it: startApp holds it for its whole run and calls the unlocked body of ensureRunning.
  function ensureRunning(id) { return withLock(id, () => ensureRunningLocked(id)); }
  async function ensureRunningLocked(id) {
    checkId(id);
    assertLocalDocker();
    if (uid === 0) throw new Error('rooms: a room never runs as root');
    const room = readRoom(id);
    try { await ensureSwept(); } catch (e) { log('[app-rooms] sweep: ' + String((e && e.message) || e).slice(0, 200)); }
    const img = await ensureImage({ reason: 'room ' + id });
    if (!img.ok) throw new Error('The room image is not available: ' + img.why);
    const n = names(id);
    const netId = await ensureNet(id, n.net, true);
    await ensureProxy(room, netId);
    let imageStale = false;
    const c = await inspectObj('container', n.ctr);
    if (c) {
      const L = (c.Config && c.Config.Labels) || {};
      if (L['mm.room'] !== '1' || L['mm.install'] !== tag() || L['mm.roomid'] !== id) throw new Error(`rooms: the container "${n.ctr}" already exists but is not this install's room; it was not used. Remove it and try again.`);
      const running = !!(c.State && c.State.Running);
      const stale = L['mm.roomhash'] !== imageHash() || !configMatches(c, room);
      if (running && !stale) return { id, running: true, created: false, imageStale: false };
      // a stale container is only replaced when the program is positively NOT running; when that cannot be told (null) the container stays
      if (running && stale && (await appRunning(id)) !== false) return { id, running: true, created: false, imageStale: true };
      // not running, or stale with no app running: replaced (the identity and the folders stay)
      if (!(await removeObj('container', n.ctr, id))) throw new Error('rooms: could not replace the room container; try again shortly');
    }
    const p = verifyRoom(id);   // synchronous: nothing awaited between the check and the docker call below
    const run1 = R(runArgs(room, p), { timeout: 120000 });
    must(await run1, 'start the room');
    return { id, running: true, created: true, imageStale };
  }
  /** Brings the room up and starts its program, all under the room's lock: a removal or an install that checked "stopped" under the same lock
   *  cannot have a start slip in between its check and its change. */
  function startApp(id) {
    return withLock(id, async () => {
      const room = readRoom(id);
      if (!room.launch) throw fail('This room has no launch command; install an app or set one first.', 'EBAD');
      await ensureRunningLocked(id);
      return jsonResult(await exec(id, ['app-start']), 'app-start');
    });
  }
  async function stopApp(id) {
    checkId(id); readRoom(id);
    const c = await inspectObj('container', names(id).ctr);
    if (!c || !(c.State && c.State.Running)) return { ok: true, running: false };
    return jsonResult(await exec(id, ['app-stop'], { timeout: 30000 }), 'app-stop');
  }
  async function status(id) {
    const room = readRoom(id);
    const c = await inspectObj('container', names(id).ctr).catch(() => null);
    const cl = (c && c.Config && c.Config.Labels) || {};
    const running = !!(c && c.State && c.State.Running && cl['mm.install'] === tag() && cl['mm.roomid'] === id);   // another install's container of the same name is not this room
    const s = { id, name: room.name, running, appRunning: running ? null : false, pid: null, windows: [], size: { ...room.size }, allow: [...room.allow], hostname: room.identity.hostname, installed: room.installed || null, imageStale: false };
    if (!running) return s;
    const L = (c.Config && c.Config.Labels) || {};
    s.imageStale = L['mm.roomhash'] !== imageHash() || !configMatches(c, room);
    try { const a = jsonResult(await exec(id, ['app-status'], { timeout: 20000 }), 'app-status'); s.appRunning = typeof a.running === 'boolean' ? a.running : null; s.pid = a.pid == null ? null : a.pid; s.windows = Array.isArray(a.windows) ? a.windows.map(String).slice(0, 50) : []; } catch { /* unknown */ }
    try { const z = jsonResult(await exec(id, ['size'], { timeout: 20000 }), 'size'); if (Number.isInteger(z.w) && Number.isInteger(z.h)) s.size = { w: z.w, h: z.h }; } catch { /* the room's configured size */ }
    return s;
  }
  async function shot(id) {
    readRoom(id);
    const r = await exec(id, ['shot'], { binary: true, timeout: 30000, maxBuffer: MAX_SHOT + 1024 * 1024 });
    if (!r || r.code) throw new Error('The room could not take a picture: ' + (txt(r && r.stderr).trim().slice(0, 200) || 'is it running?'));
    const b = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout || ''), 'latin1');
    if (b.length < 8 || !b.subarray(0, 8).equals(PNG_MAGIC)) throw new Error('The room did not give a picture.');
    if (b.length > MAX_SHOT) throw new Error('The picture is too large.');
    return b;
  }
  async function input(id, actions) {
    readRoom(id);
    if (!Array.isArray(actions) || !actions.length || actions.length > 100) throw fail('Actions must be a list of 1 to 100 steps.', 'EBAD');
    const body = JSON.stringify(actions);
    if (body.length > MAX_ACTIONS_JSON) throw fail('Those actions are too long.', 'EBAD');
    const r = await exec(id, ['input'], { input: body, timeout: 120000 });
    if (r && r.code === 1 || r && r.code === 2) { try { const j = JSON.parse(txt(r.stdout).trim()); if (j && typeof j === 'object' && 'ok' in j) return j; } catch { /* below */ } }
    return jsonResult(r, 'input');
  }

  /** The controls of the room's program, from `roomctl elements [--max N]` (the same checked exec by container Id as every other call).
   *  -> { ok: true, text } (the list, one line a control, as hands.parseElementsText reads it) or { ok: false, reason: 'no-accessibility', detail }
   *  when the program shares nothing (roomctl exit 3). Any other failure throws. */
  async function elements(id, { max } = {}) {
    readRoom(id);
    if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 1500)) throw fail('max must be a whole number from 1 to 1500.', 'EBAD');
    const r = await exec(id, ['elements', ...(max !== undefined ? ['--max', String(max)] : [])], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    const json = () => { try { return JSON.parse(txt(r && r.stdout).trim()); } catch { return null; } };
    if (r && r.code === 3) {
      const j = json();
      if (j && typeof j === 'object' && j.error === 'no-accessibility') return { ok: false, reason: 'no-accessibility', detail: String(j.detail == null ? '' : j.detail).slice(0, 300) };
    }
    if (!r || r.code) { const j = json(); throw new Error((j && j.error) || txt(r && r.stderr).trim().slice(0, 300) || 'elements failed'); }
    return { ok: true, text: txt(r.stdout).replace(/\s+$/, '') };
  }

  /** What is on top at a screen point of the room, from `roomctl hit X Y` (the same checked exec by container Id): the deepest control at the point inside
   *  the one active window, then up to the control a click there would activate, as one line in the elements format and a second line `in window "title"`
   *  (both in `line`). -> { ok: true, line } or { ok: false, reason } (reason: unclear, outside-active-window, no-control, nothing, no-accessibility). Any other failure throws. */
  async function hit(id, x, y) {
    readRoom(id);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 99999 || y > 99999) throw fail('x and y must be whole numbers of the screen.', 'EBAD');
    const r = await exec(id, ['hit', String(x), String(y)], { timeout: 20000, maxBuffer: 64 * 1024 });
    const json = () => { try { return JSON.parse(txt(r && r.stdout).trim()); } catch { return null; } };
    if (r && r.code === 3) {
      const j = json();
      if (j && typeof j === 'object' && typeof j.error === 'string') return { ok: false, reason: j.error.slice(0, 40) };
    }
    if (!r || r.code) { const j = json(); throw new Error((j && j.error) || txt(r && r.stderr).trim().slice(0, 300) || 'hit failed'); }
    const line = txt(r.stdout).replace(/\s+$/, '');
    // the control line, then (as `in window "..."`) the active window; the caller reads both
    const parts = line.split('\n');
    if (!line || parts.length !== 2 ||
        !/^in window "[^"\n]*" \[w:[0-9a-f]{16}\]$/.test(parts[1])) {
      return { ok: false, reason: 'unclear' };
    }
    return { ok: true, line };
  }

  // ── files ──
  function checkDestDir(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/.test(dir)) throw new Error('The target folder must be an absolute path.');
    let st;
    try { st = fs.lstatSync(dir); } catch { throw new Error('The target folder does not exist.'); }
    if (!st.isDirectory() || st.isSymbolicLink() || !ownedByUs(st)) throw new Error('The target folder is a link or is not ours.');
    let fd = null;
    try { fd = fs.openSync(dir, O.O_RDONLY | O.O_DIRECTORY | O.O_NOFOLLOW); if (!ownedByUs(fs.fstatSync(fd))) throw new Error('x'); } catch { throw new Error('The target folder is a link or is not ours.'); }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  }
  /** Copies srcFd into the reserved temporary file and publishes it under its final name (see reserve()). A failure removes only the temporary file. */
  async function copyFd(srcFd, dst, cap, tooBig = 'The file is larger than 200 MB.') {
    let n = 0;
    try { if (beforeOpen) beforeOpen({ stage: 'copy', path: dst.path }); }
    catch (e) { closeQuiet(srcFd); dst.cleanup(); throw e; }
    const counter = new Transform({ transform(chunk, _e, cb) { n += chunk.length; if (n > cap) return cb(new Error(tooBig)); cb(null, chunk); } });
    // (the destination fd stays ours: it is synced, given its final mode and closed by dst.finish(), or closed by dst.cleanup())
    try { await pipeline(fs.createReadStream(null, { fd: srcFd, autoClose: true }), counter, fs.createWriteStream(null, { fd: dst.fd, autoClose: false })); dst.finish(); }
    catch (e) { dst.cleanup(); throw e; }
    return n;
  }
  const hubReal = () => fs.realpathSync(hubHome);
  /** A pinned folder of a room (<hubHome>/app-rooms/<id>/<sub>), opened component by component from the real hub folder. */
  const pinRoom = (id, sub) => openDirPinned(hubReal(), ['app-rooms', id, sub], { uid: procUid, beforeOpen, proc: procFd });
  /** Where a source or destination folder is pinned from: the caller's own root + parts (the agent's Files folder; the whole chain is then pinned), or the
   *  folder of an absolute path (its parent chain is resolved once, as the path stands, and the folder itself is opened without following a link). */
  function pinFrom(abs, opt, create) {
    if (opt && typeof opt.root === 'string' && Array.isArray(opt.parts)) return openDirPinned(opt.root, opt.parts, { create, uid: procUid, beforeOpen, proc: procFd });
    return openDirPinned(abs, [], { uid: null, beforeOpen, proc: procFd });   // (no owner rule here: the folder of an absolute path may be /tmp; the file itself is what is checked; a destination already passed checkDestDir)
  }
  /** put(id, srcAbs, name, { root, parts }): copies a file into <room>/in/. With root + parts (the folder chain of the source, the last part being the file) the source is
   *  found by walking from `root` through pinned folders; without them the source's own folder is pinned. */
  async function put(id, srcAbs, name, opt) {
    readRoom(id);
    if (!procFd) throw new Error(NO_PROC_MSG);
    if (typeof srcAbs !== 'string' || !path.isAbsolute(srcAbs) || /[\0\r\n]/.test(srcAbs)) throw new Error('The source must be an absolute path.');
    verifyRoom(id);
    const leaf = opt && Array.isArray(opt.parts) && opt.parts.length ? opt.parts[opt.parts.length - 1] : path.basename(srcAbs);
    let srcDir = null, inDir = null, srcFd = null, stageDir = null;
    try {
      if (opt && typeof opt.root === 'string' && Array.isArray(opt.parts) && opt.parts.length) srcDir = openDirPinned(opt.root, opt.parts.slice(0, -1), { uid: procUid, beforeOpen, proc: procFd });
      else { let real; try { real = fs.realpathSync(path.dirname(srcAbs)); } catch { throw new Error('That file is not there.'); } srcDir = pinFrom(real, null, false); }
      srcFd = openFilePinned(srcDir, leaf, { beforeOpen, cap: maxFile, tooBig: 'The file is larger than 200 MB.' });
      inDir = pinRoom(id, 'in');
      stageDir = pinRoom(id, 'stage-out');
      const dst = reserve(inDir, safeName(name == null || name === '' ? leaf : name), 0o644, beforeOpen, { stage: stageDir, link: linkFn });
      const sfd = srcFd; srcFd = null;   // the copy's streams close both fds
      const size = await copyFd(sfd, dst, maxFile);
      return { name: dst.name, size };
    } finally {
      if (srcFd !== null) closeQuiet(srcFd);
      if (srcDir) srcDir.close();
      if (inDir) inDir.close();
      if (stageDir) stageDir.close();
    }
  }
  /** getFile(id, name, destDirAbs, { root, parts }): copies <room>/out/<name> into the destination folder. With root + parts the destination is walked from `root`
   *  through pinned folders and missing ones are made; without them destDirAbs must exist and not be a link. */
  async function get_(id, name, destDirAbs, opt) {
    readRoom(id);
    if (!procFd) throw new Error(NO_PROC_MSG);
    strictName(name);
    verifyRoom(id);
    const pinned = !!(opt && typeof opt.root === 'string' && Array.isArray(opt.parts));
    if (!pinned) checkDestDir(destDirAbs);
    let outDir = null, destDir = null, srcFd = null, stageDir = null;
    try {
      outDir = pinRoom(id, 'out');
      srcFd = openFilePinned(outDir, name, { beforeOpen, cap: maxFile, tooBig: 'The file is larger than 200 MB.' });
      destDir = pinned ? pinFrom(null, opt, true) : pinFrom(destDirAbs, null, false);
      stageDir = pinRoom(id, 'stage-out');
      const dst = reserve(destDir, name, 0o600, beforeOpen, { stage: stageDir, link: linkFn });
      const sfd = srcFd; srcFd = null;
      const size = await copyFd(sfd, dst, maxFile);
      return { name: dst.name, path: dst.path, size };
    } finally {
      if (srcFd !== null) closeQuiet(srcFd);
      if (outDir) outDir.close();
      if (destDir) destDir.close();
      if (stageDir) stageDir.close();
    }
  }
  async function outList(id) {
    readRoom(id);
    const p = verifyRoom(id);
    const out = [];
    for (const n of fs.readdirSync(p.out).sort()) {
      if (!/^[A-Za-z0-9._ -]{1,120}$/.test(n) || n.startsWith('.')) continue;
      let st; try { st = fs.lstatSync(path.join(p.out, n)); } catch { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      out.push({ name: n, size: st.size, mtime: Math.round(st.mtimeMs) });
      if (out.length >= 500) break;
    }
    return out;
  }

  // ── install ──
  /** The private staging folder <room dir>/stage: a real folder of ours (0700, no links), emptied. The install copies the one file in here, and only this folder is mounted. */
  function emptyStage(p) {
    ensureRealDir(p.stage, true); checkResolves(p.stage);
    try { fs.chmodSync(p.stage, 0o700); } catch { /* ignore */ }
    for (const n of fs.readdirSync(p.stage)) forceRemoveTree(path.join(p.stage, n));
  }
  const installBase = (id, image, srcDir, appDir, script) => {
    const t = tag();
    return ['run', '--rm', '--name', `mm-room-inst-${id}-${randomHex(3)}`, '--network', 'none', '--user', `${uid}:${gid}`, '--read-only',
      '--tmpfs', `/tmp:rw,nosuid,nodev,size=${LIMITS.tmp}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', String(LIMITS.pids),
      '--label', 'mm.room=1', '--label', 'mm.install=' + t, '--label', 'mm.roomid=' + id,
      '-e', 'HOME=/tmp', ...mount(srcDir, '/src', true), ...mount(appDir, '/room/app', false),
      '--entrypoint', 'sh', image, '-c', script];
  };
  /** The shell of the one-shot extract. /src is the private stage folder with the one staged copy (mode 0700, so an AppImage runs from it as it is). */
  function installScript(type, name) {
    if (type === 'deb') return `dpkg-deb -x '/src/${name}' /room/app`;
    return `cd /room/app && '/src/${name}' --appimage-extract >/dev/null`;
  }
  /** SHA-256 (hex) of an open file, read as a stream through its fd; the fd is closed. A file that grows past `cap` while it is read is refused. */
  async function hashFd(fd, cap) {
    const h = crypto.createHash('sha256');
    let n = 0;
    const counter = new Transform({ transform(chunk, _e, cb) { n += chunk.length; if (n > cap) return cb(new Error('The file is larger than 4 GB.')); h.update(chunk); cb(null, chunk); } });
    await pipeline(fs.createReadStream(null, { fd, autoClose: true }), counter, new Writable({ write(_c, _e, cb) { cb(); } }));
    return h.digest('hex');
  }
  function install(id, { file, sha256, precondition } = {}) {
    return withLock(id, async () => {
      const room = readRoom(id);
      if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))) throw new Error('The fingerprint must be 64 lower-case hex digits.');
      await checkPrecondition(id, precondition);   // fresh, under the lock, before anything is opened, staged or changed
      if (!procFd) throw new Error(NO_PROC_MSG);
      assertLocalDocker();
      if (uid === 0) throw new Error('rooms: a room never runs as root');
      if (typeof file !== 'string' || !path.isAbsolute(file) || /[\0\r\n,]/.test(file)) throw new Error('The file must be an absolute path (no commas or line breaks).');
      // the source is opened without following a link and checked on the open file; only a COPY of it ever reaches the container
      // (the file's own folder is pinned and the file is opened through that folder's fd, so a swap of the name for a link after this point changes nothing)
      let srcFd = null, srcDir = null;
      try {
        let real; try { real = fs.realpathSync(path.dirname(file)); } catch { throw new Error('That file is not there.'); }
        srcDir = openDirPinned(real, [], { uid: null, beforeOpen, proc: procFd });
        srcFd = openFilePinned(srcDir, path.basename(file), { beforeOpen, cap: maxInstall, tooBig: 'The file is larger than 4 GB.', link: 'The file is a link or not a regular file; it was not used.', notFile: 'The file is a link or not a regular file; it was not used.' });
      } catch (e) { if (srcDir) srcDir.close(); throw e; }
      srcDir.close();   // the file is open; its folder is not needed any more
      let staged = false, p = null, stageDir = null;
      try {
        const name = path.basename(file), lower = name.toLowerCase();
        const type = lower.endsWith('.appimage') ? 'appimage' : lower.endsWith('.deb') ? 'deb' : null;
        if (!type) throw new Error('Only .AppImage and .deb files can be installed.');
        if (!/^[A-Za-z0-9._+ -]{1,200}$/.test(name)) throw new Error('The file name may only have letters, digits, dot, dash, plus, underscore and space.');
        const c = await inspectObj('container', names(id).ctr);
        if (c) { const L = (c.Config && c.Config.Labels) || {}; if (L['mm.room'] !== '1' || L['mm.install'] !== tag() || L['mm.roomid'] !== id) throw new Error(`rooms: the container "${names(id).ctr}" already exists but is not this install's room; nothing was installed. Remove it and try again.`); }
        // a running program is never replaced from under its user; when it cannot be told whether it runs (null), the install is refused too
        const mustBeStopped = async () => {
          if (!(c && c.State && c.State.Running)) return;
          const ar = await appRunning(id);
          if (ar === true) throw new Error('Stop the app in this room before installing another one.');
          if (ar === null) throw new Error('Could not tell whether the program is running; try again when it is stopped.');
        };
        await mustBeStopped();
        const img = await ensureImage({ reason: 'install ' + id });
        if (!img.ok) throw new Error('The room image is not available: ' + img.why);
        p = verifyRoom(id);
        forceRemoveTree(p.appNew); forceRemoveTree(p.appOld);
        fs.mkdirSync(p.appNew, { mode: 0o700 });
        ensureRealDir(p.appNew, false); checkResolves(p.appNew);
        // the staged copy: the only file the container can see (mounted read-only at /src), runnable by us, removed in the finally below
        emptyStage(p);
        stageDir = openDirPinned(p.stage, [], { uid: procUid, beforeOpen, proc: procFd });
        const dst = reserve(stageDir, name, 0o700, beforeOpen);
        staged = true;
        const sfd = srcFd; srcFd = -1;   // the copy's stream closes it
        await copyFd(sfd, dst, maxInstall, 'The file is larger than 4 GB.');
        if (sha256 !== undefined) {   // the confirmed fingerprint is checked on the PRIVATE copy, before any container sees it
          const hfd = openFilePinned(stageDir, dst.name, { beforeOpen, cap: maxInstall, tooBig: 'The file is larger than 4 GB.' });
          const got = await hashFd(hfd, maxInstall);
          if (got !== sha256) { try { forceRemoveTree(p.appNew); } catch { /* ignore */ } throw new Error('The file is not the one that was confirmed, so nothing was installed.'); }
        }
        stageDir.close(); stageDir = null;
        checkResolves(p.stage);
        const r = await R(installBase(id, imageTag(), p.stage, p.appNew, installScript(type, dst.name)), { timeout: 20 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 });
        const bad = !r || r.code || (type === 'appimage' && !pathExists(path.join(p.appNew, 'squashfs-root', 'AppRun')));
        if (bad) { try { forceRemoveTree(p.appNew); } catch { /* ignore */ } throw new Error('The install failed: ' + (txt(r && r.stderr).trim().slice(0, 300) || 'the app could not be unpacked')); }
        // success: the new folder replaces the old one by renames; the old one is deleted last (not while a program may be running from the old one)
        try { await mustBeStopped(); } catch (e) { try { forceRemoveTree(p.appNew); } catch { /* ignore */ } throw e; }
        p = verifyRoom(id);
        ensureRealDir(p.appNew, false); checkResolves(p.appNew);
        let hadOld = false;
        try { fs.renameSync(p.app, p.appOld); hadOld = true; fs.renameSync(p.appNew, p.app); }
        catch (e) { if (hadOld) { try { fs.renameSync(p.appOld, p.app); } catch { /* ignore */ } } try { forceRemoveTree(p.appNew); } catch { /* ignore */ } throw new Error('The new app could not be put in place; the old one was kept.'); }
        try { forceRemoveTree(p.appOld); } catch { /* a leftover app.old is removed by the next install */ }
        // a container that is still around mounts the old folder: it is replaced on the next ensureRunning
        if (c) await removeObj('container', names(id).ctr, id);
        const launch = room.launch || (type === 'appimage' ? '/room/app/squashfs-root/AppRun' : '');
        const next = { ...room, launch, installed: { name, type, at: now() } };
        writeRoom(id, next);
        return { installed: true, name, type, launch };
      } finally {
        if (srcFd !== null && srcFd >= 0) closeQuiet(srcFd);
        if (stageDir) stageDir.close();
        if (staged && p) { try { for (const n of fs.readdirSync(p.stage)) forceRemoveTree(path.join(p.stage, n)); } catch { /* the next install empties it first */ } }
      }
    });
  }
  function pathExists(p) { try { fs.lstatSync(p); return true; } catch { return false; } }

  // ── remove ──
  function remove(id, { wipe = false, precondition } = {}) {
    return withLock(id, async () => {
      checkId(id);
      await checkPrecondition(id, precondition);   // fresh, under the lock, before the first lookup or removal
      const n = names(id);
      // Every lookup comes first: when Docker cannot say whether an object exists (a missing context, no daemon, a timeout) nothing has been removed,
      // the room record stays (the room stays listed so the owner can retry) and nothing is wiped.
      const targets = [['container', n.ctr], ['container', n.proxy], ['network', n.net], ['network', n.out]];
      const found = [];
      for (const [kind, name] of targets) {
        let o;
        try { o = await resolveObj(kind, name, id); }
        catch (e) {
          if (/is not this install's object/.test(String(e && e.message))) throw e;
          return { removed: false, pending: true, wiped: false, error: 'Docker did not answer; nothing was removed yet. Try again.' };
        }
        found.push(o);
      }
      const done = [];
      for (let i = 0; i < targets.length; i++) done.push(found[i] ? await removeById(targets[i][0], found[i].id) : true);   // in order: containers before their networks
      const [a, b, c, d] = done;
      let wiped = false;
      if (wipe) {
        if (ensureRoomDir(id, false)) {   // lstat checks: the chain down to the room folder has no link
          checkResolves(path.join(rootDir, id));
          const p = P(id);
          try { forceRemoveTree(p.json); } catch { /* the folder removal below reports */ }
          forceRemoveTree(p.dir);
        }
        wiped = true;
      } else if (a && b && c && d && ensureRoomDir(id, false)) {
        // off the list but kept: room.json becomes room.removed.json (one rename inside the room folder); create() with the same id brings it back
        const p = P(id);
        if (pathExists(p.json)) fs.renameSync(p.json, p.removedJson);
      }
      return { removed: a && b && c && d, pending: !(a && b && c && d), wiped };
    });
  }

  return {
    list, removedIds, folderExists, gens, create, update, remove, install, ensureRunning, startApp, stopApp, programState, status, shot, input, elements, hit, put, outList, bridge,
    /** get(id) -> the room; get(id, name, destDirAbs) -> copies out/<name> into destDirAbs. */
    get: (id, name, destDirAbs, opt) => (name === undefined && destDirAbs === undefined ? getRoom(id) : get_(id, name, destDirAbs, opt)), getFile: get_, sweep, ensureSwept, ensureImage,
    // exact argv, for tests and for the module's own checks
    runArgs: (id) => runArgs(readRoom(id)), proxyArgs: (id) => proxyArgs(readRoom(id)), netArgv, proxyConnectArgv, buildArgv, installScript, names, imageHash, imageTag, paths: P, hostNetworks: () => hostNetworks(getInterfaces), _pending: () => [...pendingRm.keys()], _removeById: removeById,
  };
}

module.exports = { createRooms, openDirPinned, HAVE_PROC_FD, normalizeAllow, normalizeAllowEntry, safeName, strictName, defaultRun, dockerEnvFrom, ID_RE, IMAGE_REPO, PROXY_PORT, MAX_FILE, MAX_INSTALL, MAX_SHOT };
