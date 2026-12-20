'use strict';
// One view-only screenshot of a computer through MeshCentral's remote-desktop (KVM) relay.
// The caller opens the websocket; this file speaks the viewer side of the protocol and
// NEVER sends keyboard, mouse, touch or clipboard messages. The only things it sends are:
// the text '2', the compression command, the unpause command, get-displays (11), SETDISPLAY and (observe mode) REFRESH.
// In observe mode (a person already views the desktop) it sends only '2', REFRESH and get-displays.

const jpegjs = require('jpeg-js');

const CMD = Object.freeze({
  TILE: 3,
  COPYRECT: 4,
  COMPRESSION: 5,
  REFRESH: 6,
  SCREEN: 7,
  PAUSE: 8,
  DISPLAYS: 11,
  SETDISPLAY: 12,
  JUMBO: 27,
  DISPLAY_INFO: 82,
});
const ALL_DISPLAYS = 65535;
// Memory: the canvas is 4 bytes a pixel (4*P), the coverage map 1 byte (P), and one tile decode
// (with 4:4:4 colour about 12 B/px of coefficients, 3 B/px of colour planes and 4 B/px of RGBA output) stays within
// 24 B/px of that tile, and a tile is at most (w + 64) x (h + 64) (edge padding, see edgePad). So with P <= 16.8 MP the
// worst case (one full-screen 4:4:4 tile, with up to about 2 MP of padding on a very wide or tall screen) is about 515 MB;
// a typical 1920x1080 frame (one 4:2:0 tile) needs
// about 60 MB. A dual 4K screen (7680x2160 = 16.6 MP) and 5K (5120x2880) fit; 8K does not.
const LIMITS = Object.freeze({
  maxSide: 16384,
  maxPixels: 16800000,
  maxBytes: 128 * 1024 * 1024,
  maxTiles: 50000,       // the least; a screen may allow more (see tileLimit)
  areaSlack: 4 * 1024 * 1024,
  // A tile may reach past the right or bottom edge by less than this: the agent encodes its padded capture buffer (a real 1920x1080
  // screen came as one 1920x1088 JPEG), so the extra rows or columns are cropped away. Anything further out is refused.
  edgePad: 64,
});
// Claimed tile area allowed since the latest SCREEN, and tiles allowed per SCREEN.
const MAX_RESETS = 4;   // frame resets allowed in one capture
const areaLimit = (w, h) => 4 * w * h + LIMITS.areaSlack;
const tileLimit = (w, h) => Math.max(LIMITS.maxTiles, 2 * Math.ceil(w / 16) * Math.ceil(h / 16));

class KvmError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'KvmError';
    this.code = code;
  }
}

// ---------- small builders ----------
function buildCompression(quality) {
  return Buffer.from([0x00, CMD.COMPRESSION, 0x00, 0x0a, 1, quality & 255, 0x04, 0x00, 0x00, 100]);
}
function buildUnpause() {
  return Buffer.from([0x00, CMD.PAUSE, 0x00, 0x05, 0x00]);
}
function buildSetDisplay(id) {
  return Buffer.from([0x00, CMD.SETDISPLAY, 0x00, 0x06, (id >> 8) & 255, id & 255]);
}
function buildGetDisplays() {
  return Buffer.from([0x00, CMD.DISPLAYS, 0x00, 0x04]);
}
function buildRefresh() {
  return Buffer.from([0x00, CMD.REFRESH, 0x00, 0x04]);
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return Buffer.concat(data.map(toBuffer));
  return Buffer.alloc(0);
}

// ---------- command framing ----------
// push(message) -> array of { cmd, size, data } where data is exactly `size` bytes.
class CommandReader {
  constructor() {
    this.chunks = null;
    this.have = 0;
    this.need = 0;
  }

  get pending() {
    return this.need > 0;
  }

  _finish(buf) {
    return { cmd: buf.readUInt16BE(0), size: buf.length, data: buf };
  }

  push(input) {
    const msg = toBuffer(input);
    if (this.need > 0) {
      this.chunks.push(msg);
      this.have += msg.length;
      if (this.have < this.need) return [];
      const all = Buffer.concat(this.chunks);
      const cmd = all.subarray(0, this.need);
      this.chunks = null;
      this.have = 0;
      this.need = 0;
      return [this._finish(cmd)];
    }
    if (msg.length < 4) return [];
    let data = msg;
    let need = msg.readUInt16BE(2);
    if (msg.readUInt16BE(0) === CMD.JUMBO && need === 8) {
      if (msg.length < 8) return [];
      need = (msg[5] << 16) | (msg[6] << 8) | msg[7];
      data = msg.subarray(8);
    }
    if (need < 4) return [];
    if (data.length >= need) return [this._finish(data.subarray(0, need))];
    this.chunks = [data];
    this.have = data.length;
    this.need = need;
    return [];
  }
}

// Convenience for tests and tools: one message or a list of messages -> commands.
function parseCommands(messages) {
  const reader = new CommandReader();
  const list = Array.isArray(messages) ? messages : [messages];
  const out = [];
  for (const m of list) out.push(...reader.push(m));
  return out;
}

// ---------- JPEG header ----------
// { width, height } read from the SOF marker without decoding, or null.
function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    while (i < buf.length && buf[i] === 0xff) i++; // fill bytes
    if (i >= buf.length) return null;
    const marker = buf[i++];
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // no length
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / scan before any frame header
    if (i + 2 > buf.length) return null;
    const len = buf.readUInt16BE(i);
    if (len < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (len < 8 || i + 7 > buf.length) return null;
      const height = buf.readUInt16BE(i + 3);
      const width = buf.readUInt16BE(i + 5);
      if (!width || !height) return null;
      return { width, height };
    }
    i += len;
  }
  return null;
}

// ---------- picture ----------
// Area-average (box) scale of an RGBA buffer.
function boxScale(src, w, h, ow, oh) {
  const out = Buffer.alloc(ow * oh * 4);
  const acc = new Float32Array(w * 4);
  const xs = w / ow;
  const ys = h / oh;
  const norm = xs * ys;
  for (let oy = 0; oy < oh; oy++) {
    const y0 = oy * ys;
    const y1 = Math.min(h, (oy + 1) * ys);
    acc.fill(0);
    for (let sy = Math.floor(y0); sy < Math.ceil(y1) && sy < h; sy++) {
      const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
      if (wy <= 0) continue;
      const row = sy * w * 4;
      for (let k = 0; k < w * 4; k++) acc[k] += src[row + k] * wy;
    }
    for (let ox = 0; ox < ow; ox++) {
      const x0 = ox * xs;
      const x1 = Math.min(w, (ox + 1) * xs);
      let r = 0, g = 0, b = 0, a = 0;
      for (let sx = Math.floor(x0); sx < Math.ceil(x1) && sx < w; sx++) {
        const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
        if (wx <= 0) continue;
        const p = sx * 4;
        r += acc[p] * wx;
        g += acc[p + 1] * wx;
        b += acc[p + 2] * wx;
        a += acc[p + 3] * wx;
      }
      const o = (oy * ow + ox) * 4;
      out[o] = Math.round(r / norm);
      out[o + 1] = Math.round(g / norm);
      out[o + 2] = Math.round(b / norm);
      out[o + 3] = Math.round(a / norm);
    }
  }
  return out;
}

// Decode one tile JPEG with limits taken from its own header size.
function decodeTile(jpeg, size, decode) {
  const area = size.width * size.height;
  const opts = {
    useTArray: true,
    formatAsRGBA: true,
    maxResolutionInMP: Math.max(0.01, Math.ceil(area / 10000) / 100),
    maxMemoryUsageInMB: Math.ceil((area * 24) / 1048576) + 16,
  };
  try {
    return decode(jpeg, opts);
  } catch (e) {
    throw new KvmError('EKVMTILE', 'A piece of the screen could not be decoded.');
  }
}

// Draw a decoded tile into the RGBA canvas at (x, y), clipped to the screen. Returns the clipped size.
function drawTile(canvas, width, height, x, y, img, maxW, maxH) {
  const cw = Math.max(0, Math.min(img.width, maxW, width - x));
  const ch = Math.max(0, Math.min(img.height, maxH, height - y));
  for (let row = 0; row < ch; row++) {
    const from = row * img.width * 4;
    const to = ((y + row) * width + x) * 4;
    Buffer.from(img.data.buffer, img.data.byteOffset + from, cw * 4).copy(canvas, to);
  }
  return { cw, ch };
}

// canvas: the finished RGBA screen. Scales (box filter) to maxWidth and encodes. Returns { width, height, jpeg }.
function scaleAndEncode(canvas, width, height, { maxWidth, quality, encode }) {
  const outWidth = Math.min(width, maxWidth);
  const outHeight = Math.max(1, Math.round((height * outWidth) / width));
  const pixels = outWidth === width && outHeight === height ? canvas : boxScale(canvas, width, height, outWidth, outHeight);
  let enc;
  try {
    enc = encode({ data: pixels, width: outWidth, height: outHeight }, quality);
  } catch (e) {
    throw new KvmError('EKVMENCODE', 'The screenshot could not be encoded.');
  }
  return { width: outWidth, height: outHeight, jpeg: Buffer.from(enc.data) };
}

// ---------- which display is Windows' main one ----------
// MeshCentral's display geometry (cmd 82) is moved so its top-left is 0,0: when the main monitor is not the leftmost or topmost one, no entry sits at 0,0.
// entries: [{ id, x, y, w, h }] as the agent sent them (units unknown). monitors: Windows' own list [{ name, primary, x, y, w, h, logical?: { x, y, w, h } }],
// x/y/w/h in physical pixels, `logical` the same monitor in scaled (DPI) units. Both sets are moved to their own top-left and compared in three unit sets:
// physical, logical, and one uniform scale (entries' total width over the monitors' total width). Returns the entry id of the Windows main monitor, or null
// when nothing matches one to one, more than one answer is possible, or Windows has no (or more than one) main monitor. Never guesses.
const MATCH_TOLERANCE = 2;
const MATCH_MAX = 8;
function matchPrimary(entries, monitors) {
  if (!Array.isArray(entries) || !Array.isArray(monitors)) return null;
  const n = entries.length;
  if (n < 1 || n > MATCH_MAX || monitors.length !== n) return null;
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const rectOk = (r) => r && num(r.x) && num(r.y) && num(r.w) && num(r.h) && r.w > 0 && r.h > 0;
  if (!entries.every((e) => rectOk(e) && Number.isInteger(e.id))) return null;
  if (!monitors.every(rectOk)) return null;
  const primaries = monitors.map((m, i) => (m.primary === true ? i : -1)).filter((i) => i >= 0);
  if (primaries.length !== 1) return null;
  const norm = (list) => {
    const mx = Math.min(...list.map((r) => r.x));
    const my = Math.min(...list.map((r) => r.y));
    return list.map((r) => ({ x: r.x - mx, y: r.y - my, w: r.w, h: r.h }));
  };
  const width = (list) => Math.max(...list.map((r) => r.x + r.w));
  const ents = norm(entries);
  const sets = [norm(monitors)];
  if (monitors.every((m) => rectOk(m.logical))) sets.push(norm(monitors.map((m) => m.logical)));
  const phys = sets[0];
  const sc = width(ents) / width(phys);
  if (Number.isFinite(sc) && sc > 0) sets.push(phys.map((r) => ({ x: r.x * sc, y: r.y * sc, w: r.w * sc, h: r.h * sc })));
  const same = (a, b) => Math.abs(a.x - b.x) <= MATCH_TOLERANCE && Math.abs(a.y - b.y) <= MATCH_TOLERANCE && Math.abs(a.w - b.w) <= MATCH_TOLERANCE && Math.abs(a.h - b.h) <= MATCH_TOLERANCE;
  const found = new Set();
  for (const set of sets) {
    const used = new Array(n).fill(false);
    const pick = (k, primaryEntry) => {   // entry k takes any unused monitor it matches
      if (k === n) { found.add(primaryEntry); return; }
      for (let m = 0; m < n; m++) {
        if (used[m] || !same(ents[k], set[m])) continue;
        used[m] = true;
        pick(k + 1, m === primaries[0] ? entries[k].id : primaryEntry);
        used[m] = false;
      }
    };
    pick(0, null);
  }
  return found.size === 1 ? [...found][0] : null;
}

// ---------- capture ----------
function captureDesktop(ws, options) {
  const o = options || {};
  const maxWidth = o.maxWidth === undefined ? 1600 : o.maxWidth;
  const quality = o.quality === undefined ? 70 : o.quality;
  const timeoutMs = o.timeoutMs === undefined ? 25000 : o.timeoutMs;
  const infoGraceMs = o.infoGraceMs === undefined ? 700 : o.infoGraceMs;
  // How long a new frame may take after SETDISPLAY before the capture ends with EKVMSWITCH.
  const switchGraceMs = o.switchGraceMs === undefined ? infoGraceMs : o.switchGraceMs;
  // The main display's id when the geometry itself does not say (no entry at 0,0): primaryId, or primaryHint(entries) -> id (a function, sync or async). Used only then.
  const hintFn = typeof o.primaryHint === 'function' ? o.primaryHint : null;
  const hintId = Number.isInteger(o.primaryId) ? o.primaryId : null;
  // observe: true, or a function asked before each send that would change what a person sees (true = observe from then on)
  const observeFn = typeof o.observe === 'function' ? o.observe : null;
  let observing = o.observe === true;   // join a desktop a person already views: never change what they see
  let refreshSent = false;              // REFRESH goes out once, when observing starts
  const decode = o.decode || jpegjs.decode;
  const encode = o.encode || jpegjs.encode;
  const setT = o.setTimeout || global.setTimeout;
  const clearT = o.clearTimeout || global.clearTimeout;
  // onStage(name, extra): timing marks only; it never throws into the capture. Each name is reported once.
  const onStage = typeof o.onStage === 'function' ? o.onStage : null;
  const stageSeen = new Set();
  const stage = (name, extra) => {
    if (!onStage || stageSeen.has(name)) return;
    stageSeen.add(name);
    try { onStage(name, extra); } catch (e) { /* timing must never break a capture */ }
  };

  if (!Number.isInteger(maxWidth) || maxWidth < 320 || maxWidth > 1920) {
    return Promise.reject(new KvmError('EBADARG', 'maxWidth must be a whole number from 320 to 1920.'));
  }
  if (!Number.isInteger(quality) || quality < 10 || quality > 100) {
    return Promise.reject(new KvmError('EBADARG', 'quality must be a whole number from 10 to 100.'));
  }

  if (typeof ws.readyState === 'number' && ws.readyState > 1) {
    return Promise.reject(new KvmError('EKVMCLOSED', 'The remote screen connection was already closed.'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let handshake = false;
    const reader = new CommandReader();
    let totalBytes = 0;
    let tileCount = 0;   // since the latest SCREEN

    // frame
    let screen = null; // { w, h }
    let canvas = null; // RGBA, filled tile by tile as they arrive
    let cov = null;
    let covered = 0;
    let resets = 0;    // frame resets in this capture
    let area = 0;      // claimed tile area (header size, before clipping) since the latest SCREEN
    let discard = false; // after SETDISPLAY: ignore the old display until the next 7

    // displays
    let ids = null; // from 11 (valid messages only)
    let infoSeen = false; // a valid 82 arrived
    let displaysAsked = false;
    let selected; // from 11 (or the one we switched to)
    let primary; // from 82
    let entryCount = 0;
    let entries = []; // the parsed 82 entries { id, x, y, w, h }
    let hintAsked = false;
    let hintPending = false;
    let switchSent = false;
    let switchTimer = null;

    let graceTimer = null;
    let graceExpired = false;
    let overallTimer = null;

    const onMessage = (data, isBinary) => guard(() => handleMessage(data, isBinary));
    const onClose = () => fail(new KvmError('EKVMCLOSED', 'The remote screen connection closed before a picture arrived.'));
    const onError = () => fail(new KvmError('EKVMCLOSED', 'The remote screen connection failed before a picture arrived.'));
    const noop = () => {};

    function cleanup() {
      const off = typeof ws.removeListener === 'function' ? 'removeListener' : 'off';
      try {
        ws[off]('message', onMessage);
        ws[off]('close', onClose);
        ws[off]('error', onError);
        // A later socket error (for example while closing) must not crash the process.
        ws.on('error', noop);
      } catch (e) { /* ignore */ }
      if (overallTimer) clearT(overallTimer);
      if (graceTimer) clearT(graceTimer);
      if (switchTimer) clearT(switchTimer);
      overallTimer = null;
      graceTimer = null;
      switchTimer = null;
      try { ws.close(); } catch (e) { /* ignore */ }
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }
    function succeed(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }
    function guard(fn) {
      if (settled) return;
      try {
        fn();
      } catch (e) {
        // An unexpected error keeps a fixed sentence (it reaches the agent); its own text goes only to `detail`, for the log.
        fail(e instanceof KvmError ? e : Object.assign(new KvmError('EKVMFAIL', 'The screen capture failed.'), { detail: String((e && e.message) || 'unknown error').slice(0, 200) }));
      }
    }
    function send(data) {
      try {
        ws.send(data);
      } catch (e) {
        throw new KvmError('EKVMCLOSED', 'Could not send to the remote screen connection.');
      }
    }

    // True when the capture must not change what a person sees; asked right before such a send.
    // Observing starts at the handshake or later; either way the agent is asked once to resend the whole screen (harmless to other viewers).
    function observeNow() {
      if (!observing && observeFn && observeFn() === true) { observing = true; if (handshake) sendRefreshOnce(); }
      return observing;
    }
    function sendRefreshOnce() {
      if (refreshSent) return;
      refreshSent = true;
      send(buildRefresh());
    }
    // A new frame: the canvas and the coverage map are allocated at its first tile, not here.
    function resetFrame(w, h) {
      resets++;
      if (resets > MAX_RESETS) throw new KvmError('EKVMBIG', 'The remote screen changed size too often.');
      screen = w ? { w, h } : null;
      canvas = null;
      cov = null;
      covered = 0;
      area = 0;
      tileCount = 0;
    }
    function realCount() {
      return Math.max(ids ? ids.filter((i) => i !== ALL_DISPLAYS).length : 0, entryCount);
    }
    // One display proven by the agent itself: a valid list naming at most one real display, or a valid 82 with one entry.
    function singleProven() {
      if (realCount() > 1) return false;
      return (ids !== null) || (infoSeen && entryCount === 1);
    }
    function startGrace() {
      if (graceTimer || graceExpired) return;
      graceTimer = setT(() => {
        graceTimer = null;
        graceExpired = true;
        guard(evaluate);
      }, infoGraceMs);
    }

    // Send SETDISPLAY(primary) once when the selected display is not the primary.
    function checkSwitch() {
      if (observing || switchSent || primary === undefined || selected === undefined || selected === primary) return false;
      if (realCount() <= 1) return false;   // one display (or a list that names none): nothing to switch, and a switch might never be answered
      if (observeNow()) return false;
      switchSent = true;
      const target = primary;
      selected = target;
      discard = true;
      resetFrame(0, 0);
      send(buildSetDisplay(target));
      stage('setdisplay');
      stageSeen.delete('frame');   // the picture after the switch is the one that counts
      // A switch that is never answered must end the capture with a clear error, not wait for the overall timeout.
      if (switchTimer) clearT(switchTimer);
      switchTimer = setT(() => {
        switchTimer = null;
        if (discard) fail(new KvmError('EKVMSWITCH', 'the screen did not switch in time'));
      }, switchGraceMs);
      return true;
    }

    function evaluate() {
      if (settled || !screen || discard || covered < screen.w * screen.h) return;
      stage('frame', { tiles: tileCount, px: screen.w * screen.h });
      if (hintPending) return;   // waiting for the main display's id (the overall timeout still ends the capture)
      if (checkSwitch()) return;
      const count = realCount();
      const multi = count > 1;
      let ready;
      const single = singleProven();
      if (selected === undefined) ready = single || graceExpired;
      else if (!multi || primary !== undefined) ready = true;
      else if (graceExpired) {
        if (selected === ALL_DISPLAYS && !observing) {
          throw Object.assign(new KvmError('EKVMPRIMARY', 'Could not tell which display is the main one on this computer.'), { displays: entries.map((e) => ({ ...e })) });
        }
        ready = true;
      } else ready = false;
      if (!ready) {
        startGrace();
        return;
      }
      stage('main');
      const picture = scaleAndEncode(canvas, screen.w, screen.h, { maxWidth, quality, encode });
      if (!picture.jpeg || !picture.jpeg.length) throw new KvmError('EKVMENCODE', 'The screenshot could not be encoded.');
      stage('encode', { bytes: picture.jpeg.length });
      // No list and no info at all is UNKNOWN: the picture is returned, but never as proven main screen.
      const selectedIsPrimary = primary !== undefined && selected === primary;
      const onPrimary = single || selectedIsPrimary;
      succeed({
        width: picture.width,
        height: picture.height,
        screenWidth: screen.w,
        screenHeight: screen.h,
        jpeg: picture.jpeg,
        primaryKnown: observing ? onPrimary : (single || primary !== undefined),
        onPrimary,
        display: selected === undefined ? null : selected,
        displays: entries.map((e) => ({ ...e })),
        tiles: tileCount,
      });
    }

    function handleScreen(c) {
      if (c.data.length < 8) return;
      const w = c.data.readUInt16BE(4);
      const h = c.data.readUInt16BE(6);
      if (w < 1 || h < 1 || w > LIMITS.maxSide || h > LIMITS.maxSide || w * h > LIMITS.maxPixels) {
        throw new KvmError('EKVMSIZE', 'The remote screen size is not usable (' + w + 'x' + h + ').');
      }
      if (screen && !discard && screen.w === w && screen.h === h) return;   // same size while collecting: ignored, as MeshCentral's viewer does (no ping-pong)
      stage('screen', { w, h });
      discard = false;
      if (switchTimer) clearT(switchTimer);
      switchTimer = null;
      if (graceTimer) clearT(graceTimer);
      graceTimer = null;
      graceExpired = false;
      resetFrame(w, h);
      if (!observeNow()) {
        send(buildCompression(quality));
        if (!observeNow()) send(buildUnpause());
      }
      if (!displaysAsked) {   // like MeshCentral's viewer: ask for the display list once; it only asks
        displaysAsked = true;
        send(buildGetDisplays());
      }
      checkSwitch();
    }

    function handleTile(c) {
      if (!screen || discard) {
        tileCount++;
        if (tileCount > LIMITS.maxTiles) throw new KvmError('EKVMBIG', 'The remote screen sent too many pieces.');
        return;
      }
      tileCount++;
      if (tileCount > tileLimit(screen.w, screen.h)) throw new KvmError('EKVMBIG', 'The remote screen sent too many pieces.');
      if (c.data.length < 9) throw new KvmError('EKVMTILE', 'A piece of the screen was empty.');
      const x = c.data.readUInt16BE(4);
      const y = c.data.readUInt16BE(6);
      const jpeg = c.data.subarray(8);
      const size = jpegSize(jpeg);
      if (!size) throw new KvmError('EKVMTILE', 'A piece of the screen was not a readable picture.');
      if (x >= screen.w || y >= screen.h) throw new KvmError('EKVMTILE', 'A piece of the screen was outside the screen.');
      // Edge padding (less than edgePad past the right or bottom edge) is cropped when drawn; a tile reaching further is refused before
      // any budget or decode, which also keeps every tile within (w + edgePad) x (h + edgePad).
      if (x + size.width >= screen.w + LIMITS.edgePad || y + size.height >= screen.h + LIMITS.edgePad) {
        throw new KvmError('EKVMTILE', 'A piece of the screen reached past its edge.');
      }
      area += size.width * size.height;
      if (area > areaLimit(screen.w, screen.h)) throw new KvmError('EKVMBIG', 'The remote screen sent far more picture than its size.');
      const img = decodeTile(jpeg, size, decode);
      if (!canvas) {
        canvas = Buffer.alloc(screen.w * screen.h * 4);
        cov = new Uint8Array(screen.w * screen.h);
      }
      const { cw, ch } = drawTile(canvas, screen.w, screen.h, x, y, img, size.width, size.height);
      for (let row = y; row < y + ch; row++) {
        const base = row * screen.w;
        for (let col = x; col < x + cw; col++) {
          if (!cov[base + col]) {
            cov[base + col] = 1;
            covered++;
          }
        }
      }
    }

    function handleDisplays(c) {
      const d = c.data;
      if (d.length < 6) return;
      const count = d.readUInt16BE(4);
      // A list of 0 may come without a selected id (MeshCentral's viewer reads the selected id only when the count is above 0).
      if (count === 0 && d.length === 6) { ids = []; return; }
      if (d.length !== 4 + 2 + 2 * count + 2) return;   // malformed: ignored
      stage('displays', { count });
      const list = [];
      let p = 6;
      for (let n = 0; n < count; n++, p += 2) list.push(d.readUInt16BE(p));
      ids = list;
      if (!discard) selected = d.readUInt16BE(p);
    }

    function handleDisplayInfo(c) {
      const d = c.data;
      if ((d.length - 4) % 10 !== 0) return;
      const n = (d.length - 4) / 10;
      stage('displays', { count: n });
      entryCount = n;
      infoSeen = true;
      entries = [];
      for (let k = 0; k < n; k++) {
        const p = 4 + k * 10;
        entries.push({ id: d.readUInt16BE(p), x: d.readInt16BE(p + 2), y: d.readInt16BE(p + 4), w: d.readUInt16BE(p + 6), h: d.readUInt16BE(p + 8) });
      }
      // One real display: the entry at 0,0 is the main one. More than one: MeshCentral moves the geometry to the virtual desktop's top-left, so a LEFT
      // secondary can sit at 0,0 while Windows' main one is on the right; the 0,0 rule alone proves nothing, only an outside hint (Windows' own list) can name it.
      const real = entries.filter((e) => e.id !== ALL_DISPLAYS);
      const origin = entries.find((e) => e.x === 0 && e.y === 0);
      if (real.length <= 1 && origin) primary = origin.id;
      else if (real.length > 1 && primary === undefined) askHint();
    }

    // The main display's id from the caller (primaryId, or primaryHint(entries), sync or async): used only when the geometry names none.
    function askHint() {
      if (hintAsked) return;
      const valid = (id) => Number.isInteger(id) && entries.some((e) => e.id === id);
      if (hintId !== null) {
        hintAsked = true;
        if (valid(hintId)) primary = hintId;
        return;
      }
      if (!hintFn) return;
      hintAsked = true;
      hintPending = true;
      let p;
      try { p = Promise.resolve(hintFn(entries.map((e) => ({ ...e })))); } catch (e) { p = Promise.reject(e); }
      p.then((id) => id, () => null).then((id) => {
        hintPending = false;
        guard(() => {
          if (primary === undefined && valid(id)) primary = id;
          checkSwitch();
          evaluate();
        });
      });
    }

    function handleCommand(c) {
      switch (c.cmd) {
        case CMD.SCREEN:
          handleScreen(c);
          break;
        case CMD.TILE:
          handleTile(c);
          evaluate();
          break;
        case CMD.COPYRECT:
          // MeshCentral's own viewer has no handler for it, so the agent never sends it: a picture must never be stale.
          throw new KvmError('EKVMCOPY', 'The remote screen sent a copy command, so the picture could not be trusted.');
        case CMD.DISPLAYS:
          handleDisplays(c);
          checkSwitch();
          evaluate();
          break;
        case CMD.DISPLAY_INFO:
          handleDisplayInfo(c);
          checkSwitch();
          evaluate();
          break;
        default:
          break;
      }
      if (c.cmd === CMD.SCREEN) evaluate();
    }

    function handleMessage(data, isBinary) {
      const isText = typeof data === 'string' || isBinary === false;
      if (isText) {
        if (handshake) return;
        const text = (typeof data === 'string' ? data : toBuffer(data).toString('utf8')).trim();
        if (text === 'c' || text === 'cr') {
          handshake = true;
          stage('relay');
          send('2');
          if (observeNow()) sendRefreshOnce();   // a person already views the desktop: ask for the whole screen (a function is asked here too)
        }
        return;
      }
      if (!handshake) return;
      const buf = toBuffer(data);
      totalBytes += buf.length;
      if (totalBytes > LIMITS.maxBytes) throw new KvmError('EKVMBIG', 'The remote screen sent too much data.');
      for (const c of reader.push(buf)) {
        handleCommand(c);
        if (settled) return;
      }
    }

    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
    overallTimer = setT(() => {
      overallTimer = null;
      fail(new KvmError('EKVMTIMEOUT', 'The remote screen did not arrive in time.'));
    }, timeoutMs);
  });
}

module.exports = {
  captureDesktop,
  matchPrimary,
  KvmError,
  CMD,
  ALL_DISPLAYS,
  LIMITS,
  CommandReader,
  parseCommands,
  jpegSize,
  boxScale,
  decodeTile,
  drawTile,
  scaleAndEncode,
  buildCompression,
  buildUnpause,
  buildSetDisplay,
  buildRefresh,
};
