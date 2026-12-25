'use strict';

/**
 * Which NVIDIA cards are here, asked of nvidia-smi without ever blocking the server.
 * A card that fell off the bus can make nvidia-smi hang, so every run is asynchronous,
 * time-limited and never thrown.
 */

const { execFile } = require('child_process');

/** Card ids look like GPU-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx (any case). */
const UUID_RE = /^GPU-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A list result is reused for this long. */
const TTL_MS = 10000;
/** nvidia-smi exit code 6: "no devices were found". */
const EXIT_NO_DEVICE = 6;

/**
 * True when s looks like an NVIDIA card id.
 * @param {unknown} s
 * @returns {boolean}
 */
function isUuid(s) {
  return typeof s === 'string' && UUID_RE.test(s);
}

/**
 * run(args) -> Promise<{ code, stdout }>; code 0 when it worked, otherwise the exit code,
 * 'ENOENT' (not installed) or 'TIMEOUT' (killed). Always asynchronous, never rejected.
 * @param {string[]} args
 * @returns {Promise<{ code: number | string, stdout: string }>}
 */
function defaultRun(args) {
  return new Promise((resolve) => {
    execFile('nvidia-smi', args, { timeout: 8000, killSignal: 'SIGKILL', encoding: 'utf8' },
      (err, stdout, stderr) => {
        const out = stdout == null ? '' : String(stdout);
        if (!err) { resolve({ code: 0, stdout: out }); return; }
        // A killed child comes back as 'SIGKILL' or 'ETIMEDOUT'; a missing program as ENOENT.
        const killed = err.killed === true || err.signal === 'SIGKILL'
          || err.code === 'SIGKILL' || err.code === 'ETIMEDOUT';
        const code = killed ? 'TIMEOUT' : (err.code == null ? 'UNKNOWN' : err.code);   // an exit code stays a number (EXIT_NO_DEVICE)
        resolve({ code, stdout: out || (stderr == null ? '' : String(stderr)) });
      });
  });
}

/**
 * Builds a card reader around one run() and a clock.
 * @param {{ run?: (args: string[]) => Promise<{ code: number | string, stdout: string }>,
 *           platform?: string, now?: () => number }} [opts]
 */
function createGpuCards(opts = {}) {
  const run = typeof opts.run === 'function' ? opts.run : defaultRun;
  const platform = opts.platform || process.platform;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;

  /** @type {{ result: { ok: boolean, cards: Array<object> }, at: number } | null} */
  let cachedList = null;
  /** @type {Promise<{ ok: boolean, cards: Array<object> }> | null} */
  let inflightList = null;
  /** @type {Map<string, { value: string, at: number }>} */
  const statusCache = new Map();
  /** @type {Map<string, Promise<string>>} */
  const inflightStatus = new Map();
  /** @type {{ ok: boolean, cards: Array<object> } | null} */
  let lastSnapshot = null;

  /**
   * Parses one nvidia-smi listing into cards, dropping lines that are not cards.
   * @param {string} stdout
   * @returns {Array<object>}
   */
  function parseCards(stdout) {
    const cards = [];
    for (const line of String(stdout == null ? '' : stdout).split('\n')) {
      const text = line.trim();
      if (!text) continue;
      const parts = text.split(', ');
      if (parts.length < 5) continue;
      const uuid = parts[1].trim();
      if (!isUuid(uuid)) continue;
      const memoryMb = Number(parts[3].trim());
      const freeMb = Number(parts[4].trim());
      cards.push({
        uuid,
        index: Number(parts[0].trim()),
        name: parts[2].trim(),
        memoryMb: Number.isFinite(memoryMb) ? memoryMb : null,
        freeMb: Number.isFinite(freeMb) ? freeMb : null,
        label: ''
      });
    }
    return cards;
  }

  /**
   * Each card's chip number (compute capability without the dot: 8.6 -> 86, 12.0 -> 120) by its id, from a query of its own.
   * Never rejects: any failure is an empty map (every chip then stays null).
   * @returns {Promise<Map<string, number>>}
   */
  async function askChips() {
    const map = new Map();
    try {
      const { code, stdout } = await run(['--query-gpu=uuid,compute_cap', '--format=csv,noheader']);
      if (code !== 0) return map;
      for (const line of String(stdout == null ? '' : stdout).split('\n')) {
        const parts = line.trim().split(',');
        if (parts.length < 2) continue;
        const uuid = parts[0].trim();
        const m = /^(\d+)\.(\d)$/.exec(parts[1].trim());
        if (!isUuid(uuid) || !m) continue;
        map.set(uuid.toLowerCase(), Number(m[1]) * 10 + Number(m[2]));
      }
    } catch { /* no chips */ }
    return map;
  }

  /**
   * Asks nvidia-smi for the whole list, sharing one run between calls at the same time.
   * @param {boolean} fresh
   * @returns {Promise<{ ok: boolean, cards: Array<object> }>}
   */
  function list({ fresh = false } = {}) {
    if (platform === 'darwin') return Promise.resolve({ ok: true, cards: [], installed: false });
    if (!fresh && cachedList && now() - cachedList.at < TTL_MS) return Promise.resolve(cachedList.result);
    if (inflightList) return inflightList;
    inflightList = (async () => {
      let result;
      // the chip query runs at the same time as the list; whatever happens to it, the list is not affected
      const chipsAsked = askChips();
      try {
        const { code, stdout } = await run([
          '--query-gpu=index,uuid,name,memory.total,memory.free',
          '--format=csv,noheader,nounits'
        ]);
        // installed: false only when nvidia-smi is not on the computer (ENOENT); a time-out, an exit code or a crash still means it is there
        result = { ok: code === 0, cards: parseCards(stdout), installed: code !== 'ENOENT' };
      } catch {
        result = { ok: false, cards: [], installed: true };
      }
      const chipOf = await chipsAsked;
      if (result.cards.length > 0) for (const card of result.cards) { card.label = labelOf(card, result.cards); card.chip = chipOf.get(card.uuid.toLowerCase()) ?? null; }
      cachedList = { result, at: now() };   // a failed answer too: a hanging nvidia-smi is not asked again for every request
      lastSnapshot = result;
      inflightList = null;
      return result;
    })();
    return inflightList;
  }

  /**
   * One targeted question about a card. A clean list that does not hold the card is a
   * 'missing'; a good list or a driver that says "no device" is a 'missing'; anything
   * else (time-out, not installed, another code, a crash) is an 'unknown'.
   * @param {string} uuid
   * @param {{ ok: boolean, cards: Array<object> }} listed the list this was asked against
   * @returns {Promise<string>}
   */
  function checkOne(uuid, listed) {
    return (async () => {
      let code;
      let stdout;
      try {
        ({ code, stdout } = await run(['--id=' + uuid, '--query-gpu=uuid', '--format=csv,noheader']));
      } catch {
        return 'unknown';
      }
      if (code === 0 && String(stdout).toLowerCase().includes(uuid.toLowerCase())) return 'present';
      if (listed && listed.ok) return 'missing';
      return code === EXIT_NO_DEVICE ? 'missing' : 'unknown';
    })();
  }

  /**
   * 'present' | 'missing' | 'unknown' for one card id.
   * @param {string} uuid
   * @param {{ fresh?: boolean }} [opts]
   * @returns {Promise<string>}
   */
  async function status(uuid, { fresh = false } = {}) {
    if (!isUuid(uuid)) return 'missing';
    const key = uuid.toLowerCase();
    const hit = statusCache.get(key);
    if (!fresh && hit && now() - hit.at < TTL_MS) return hit.value;
    if (inflightStatus.has(key)) return inflightStatus.get(key);

    const listed = await list({ fresh });
    const found = listed.cards.find((card) => card.uuid.toLowerCase() === key);
    if (found) {
      statusCache.set(key, { value: 'present', at: now() });
      return 'present';
    }
    if (inflightStatus.has(key)) return inflightStatus.get(key);   // another caller asked about this card while the list was read
    const pending = checkOne(uuid, listed).then((value) => {
      statusCache.set(key, { value, at: now() });
      inflightStatus.delete(key);
      return value;
    });
    inflightStatus.set(key, pending);
    return pending;
  }

  return { list, status, snapshot: () => lastSnapshot };
}

/** 'Name, N GB', a leading 'NVIDIA ' taken off. No recursion, so labelOf can use it. */
function baseOf(card) {
  const gb = Math.round((Number(card && card.memoryMb) || 0) / 1024);
  const name = String(card && card.name == null ? '' : card.name).replace(/^NVIDIA\s+/, '');
  return `${name}, ${gb} GB`;
}

/**
 * 'Name, N GB' with a leading 'NVIDIA ' removed; a second card with the same text
 * is told apart by the last 4 characters of its id.
 * @param {object} card
 * @param {Array<object>} all
 * @returns {string}
 */
function labelOf(card, all) {
  const base = baseOf(card);
  let same = 0;
  for (const other of Array.isArray(all) ? all : []) {
    if (other !== card && baseOf(other) === base) same += 1;
  }
  if (same === 0) return base;
  return `${base} (card …${String(card.uuid).slice(-4)})`;
}

let shared = null;
/** The one card reader the server shares, so every caller uses the same 10 s answer. */
function getGpuCards() { return shared || (shared = createGpuCards()); }

module.exports = { createGpuCards, getGpuCards, isUuid, labelOf };