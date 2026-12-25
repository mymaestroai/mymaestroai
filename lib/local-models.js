'use strict';
/**
 * local-models.js — the hub's standard path for local models: ONE proxy (llama-swap) that starts the right inference
 * engine for the model a request names, keeps it loaded while it is in use, and stops it when another model is asked
 * for or after an idle period. Engines: llama.cpp's llama-server (GGUF files: any model llama.cpp supports, vision
 * via a projector file, speculative drafts), NInfer (.ninfer files, Qwen family, fastest on a single NVIDIA GPU), or
 * any command the owner writes that serves an OpenAI-compatible API on ${PORT}.
 *
 * Why: a GPU holds one model at a time, and there may be several GPUs. LM Studio and Ollama each hold their own models and
 * know nothing about each other, so a second engine finds the GPU full, and unloading after every call makes a series of
 * queries crawl. llama-swap is the single scheduler: the same model again costs nothing, a different model costs one swap,
 * idle models are unloaded. An entry may name one graphics card (gpu = its UUID): it then runs on that card only, and models
 * on different cards may be loaded together (a matrix set in the config); models on no card take turns with all.
 *
 * State     data/local-models.json   settings + the model registry (edited on the Local models page or by the lead agent)
 * Generated data/local-models/config.yaml (what llama-swap reads; it watches the file), llama-swap.log, llama-swap.pid
 * Binaries  data/local-models/bin/llama-swap (pinned release, sha256-verified); llama-server from the hub's own build
 *           (data/local-models/llama.cpp), from PATH, from LM Studio's backends, or a path the owner gives
 * Provider  models appear as local/<id>: gateway route, free, OpenAI-compatible at http://127.0.0.1:<port>/v1
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LLAMA_SWAP_VERSION = '265';
const LLAMA_SWAP_RELEASE = `https://github.com/mostlygeek/llama-swap/releases/download/v${LLAMA_SWAP_VERSION}`;
const ENGINES = ['llama.cpp', 'ninfer', 'command'];
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'];   // an agent's effort levels (lib/effort) without 'ultra', which only Codex has

/** The folder downloaded model files go to by default: <hub home>/models (the hub home: lib/hub-home). */
function defaultModelsFolder(hubHome = null) {
  let home = hubHome;
  if (!home) { try { home = require('./hub-home').HUB_HOME; } catch { home = path.join(ROOT, 'hub-home'); } }
  return path.join(home, 'models');
}
const REMOVED_KEEP_DAYS = 7;   // days a removed model file stays in the 'removed' folder before it is deleted

const DEFAULTS = (hubHome = null) => ({
  enabled: false,
  modelsFolder: defaultModelsFolder(hubHome),   // where the lead's fetch puts downloaded model files; the hub's '.removed' folder sits inside it
  removedKeepDays: REMOVED_KEEP_DAYS,           // days a removed model file is kept (in '.removed', listed in its manifest) before it is deleted
  port: 18080,            // llama-swap listens here (loopback only)
  startPort: 18100,       // first upstream port llama-swap hands to engines
  globalTTL: 900,         // seconds idle before a model is unloaded (0 = never)
  healthCheckTimeout: 900,// seconds to wait for an engine to come up (big models take a while)
  modelsDirs: [],         // folders the scanner looks in
  llamaServer: '',        // path override; '' = detect
  ninferServe: '',        // path override; '' = detect
  models: [],             // registry, see validateModel
});

function sha256File(p) { const h = crypto.createHash('sha256'); h.update(fs.readFileSync(p)); return h.digest('hex'); }
function yq(s) { return JSON.stringify(String(s)); }   // a JSON string is a valid double-quoted YAML scalar
function shq(s) { s = String(s); return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`; }
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function which(name) { try { return execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; } }
function bytesText(n) { return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${n} B`; }

function gpuCardsLib() { return require('./gpu-cards'); }
const CARD_KEY = /^\s*CUDA_VISIBLE_DEVICES=/;

/** validateModel(m) -> normalised record or throws. */
function validateModel(m = {}) {
  const id = String(m.id || '').trim();
  if (!ID_RE.test(id)) throw new Error('id: letters, digits, dot, dash, underscore (max 64)');
  const engine = String(m.engine || 'llama.cpp');
  if (!ENGINES.includes(engine)) throw new Error(`engine: one of ${ENGINES.join(', ')}`);
  const out = {
    id, engine,
    name: String(m.name || id).trim().slice(0, 80),
    path: String(m.path || '').trim(),
    mmproj: String(m.mmproj || '').trim(),
    draft: String(m.draft || '').trim(),
    draftArgs: String(m.draftArgs || '').trim(),
    ctx: Math.max(0, parseInt(m.ctx, 10) || 0),
    ngl: m.ngl === '' || m.ngl == null ? 99 : Math.max(0, parseInt(m.ngl, 10) || 0),
    maxOutput: Math.max(0, parseInt(m.maxOutput, 10) || 0),
    ttl: m.ttl === '' || m.ttl == null ? null : Math.max(0, parseInt(m.ttl, 10) || 0),
    aliases: [...new Set((Array.isArray(m.aliases) ? m.aliases : String(m.aliases || '').split(',')).map(s => String(s).trim()).filter(Boolean))],
    extraArgs: String(m.extraArgs || '').trim(),
    cmd: String(m.cmd || '').trim(),
    env: Array.isArray(m.env) ? m.env.map(String) : String(m.env || '').split('\n').map(s => s.trim()).filter(Boolean),
    enabled: m.enabled !== false,
    notes: String(m.notes || '').slice(0, 400),
    // most pictures one request may carry (lib/gateway-client drops the oldest beyond it); only kept when set
    ...(parseInt(m.maxImages, 10) > 0 ? { maxImages: Math.min(64, parseInt(m.maxImages, 10)) } : {}),
    // the model's ability to refuse was removed (true) or not (false), overriding what its name suggests (lib/model-refusals); only kept when given
    ...(typeof m.refusalsRemoved === 'boolean' ? { refusalsRemoved: m.refusalsRemoved } : {}),
  };
  // the graphics card the model runs on (its UUID) and its label when it was chosen; neither is kept for 'automatic'
  { const g = m.gpu == null ? '' : String(m.gpu).trim();
    if (g && g.toLowerCase() !== 'automatic') {
      if (!gpuCardsLib().isUuid(g)) throw new Error('gpu: choose a graphics card from the list, or automatic');
      out.gpu = g;
      // eslint-disable-next-line no-control-regex
      out.gpuName = String(m.gpuName == null ? '' : m.gpuName).replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f${}`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80).trim() || 'the chosen card';
    } }
  // reasoning effort used when a call names none (lib/effort): '' or 'default' = none; only kept when set
  { const raw = m.effort == null ? '' : String(m.effort).toLowerCase().trim();
    if (raw && raw !== 'default') { if (!EFFORT_VALUES.includes(raw)) throw new Error(`effort: one of default, ${EFFORT_VALUES.join(', ')}`); out.effort = raw; } }
  if (engine === 'command') { if (!out.cmd.includes('${PORT}')) throw new Error('cmd must contain ${PORT} (llama-swap assigns the port)'); }
  else if (!out.path) throw new Error('path: the model file');
  for (const a of out.aliases) if (!ID_RE.test(a)) throw new Error(`alias "${a}": letters, digits, dot, dash, underscore`);
  return out;
}

function createLocalModels({
  root = ROOT,
  dataDir = path.join(ROOT, 'data'),
  log = () => {},
  fetchImpl = (...a) => fetch(...a),
  platform = process.platform,
  arch = process.arch,
  home = os.homedir(),
  env = process.env,
  hubHome = null,
  cards = null,   // the graphics card list (lib/gpu-cards); default: the shared one, loaded when first needed
  chips = null,   // what code an engine program holds (lib/gpu-chips: chipsOfSync, chipsOf, runsOn); default: the real one, loaded when first needed
} = {}) {
  const cardsOf = () => cards || (cards = gpuCardsLib().getGpuCards());
  const chipsLib = () => chips || (chips = require('./gpu-chips'));
  const stateFile = path.join(dataDir, 'local-models.json');
  const dir = path.join(dataDir, 'local-models');
  const binDir = path.join(dir, 'bin');
  const configFile = path.join(dir, 'config.yaml');
  const logFile = path.join(dir, 'llama-swap.log');
  const pidFile = path.join(dir, 'llama-swap.pid');
  const llamaCppDir = path.join(dir, 'llama.cpp');

  // ── state ──
  let cache = null;
  function state() {
    if (cache) return cache;
    let s = {};
    try { s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
    cache = { ...DEFAULTS(hubHome), ...s, models: Array.isArray(s.models) ? s.models : [] };
    if (typeof cache.modelsFolder !== 'string' || !path.isAbsolute(cache.modelsFolder)) cache.modelsFolder = defaultModelsFolder(hubHome);
    { const k = parseInt(cache.removedKeepDays, 10); cache.removedKeepDays = k >= 1 && k <= 365 ? k : REMOVED_KEEP_DAYS; }
    return cache;
  }
  function save(s) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 }); fs.renameSync(tmp, stateFile);
    cache = s;
  }
  function update(patch = {}) {
    const s = { ...state() };
    if (patch.enabled !== undefined) s.enabled = !!patch.enabled;
    for (const k of ['port', 'startPort']) if (patch[k] !== undefined) { const v = parseInt(patch[k], 10); if (!(v >= 1024 && v <= 65535)) throw new Error(`${k}: 1024-65535`); s[k] = v; }
    for (const k of ['globalTTL', 'healthCheckTimeout']) if (patch[k] !== undefined) { const v = parseInt(patch[k], 10); if (!(v >= 0 && v <= 86400)) throw new Error(`${k}: 0-86400 seconds`); s[k] = v; }
    if (patch.modelsDirs !== undefined) s.modelsDirs = (Array.isArray(patch.modelsDirs) ? patch.modelsDirs : String(patch.modelsDirs).split('\n')).map(x => String(x).trim()).filter(Boolean).slice(0, 20);
    for (const k of ['llamaServer', 'ninferServe']) if (patch[k] !== undefined) s[k] = String(patch[k]).trim();
    if (patch.modelsFolder !== undefined) {   // '' = back to the default (<hub home>/models); else an absolute path
      const v = String(patch.modelsFolder).trim();
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error('modelsFolder: no control characters');
      if (v && !path.isAbsolute(v)) throw new Error('modelsFolder: an absolute path (or empty for the default)');
      s.modelsFolder = v ? path.resolve(v) : defaultModelsFolder(hubHome);
    }
    if (patch.removedKeepDays !== undefined) { const v = parseInt(patch.removedKeepDays, 10); if (!(v >= 1 && v <= 365)) throw new Error('removedKeepDays: 1-365 days'); s.removedKeepDays = v; }
    save(s);
    return s;
  }
  const models = {
    list: () => state().models.slice(),
    get: (id) => state().models.find(m => m.id === id) || null,
    upsert(m) {
      const rec = validateModel(m);
      const s = { ...state(), models: state().models.slice() };
      const i = s.models.findIndex(x => x.id === rec.id);
      for (const x of s.models) if (x.id !== rec.id && (x.aliases || []).concat(x.id).some(a => a === rec.id || rec.aliases.includes(a))) throw new Error(`"${rec.id}" or one of its aliases is already used by "${x.id}"`);
      if (i >= 0) s.models[i] = rec; else s.models.push(rec);
      save(s); return rec;
    },
    remove(id) { const s = { ...state(), models: state().models.filter(x => x.id !== id) }; if (s.models.length === state().models.length) throw new Error('no such model'); save(s); },
  };

  // ── binaries ──
  function llamaSwapPath() { const p = path.join(binDir, 'llama-swap'); return fs.existsSync(p) ? p : (which('llama-swap')); }
  function llamaServerPath() {
    const s = state();
    if (s.llamaServer) return fs.existsSync(s.llamaServer) ? { path: s.llamaServer, source: 'configured' } : { path: null, source: 'configured path missing' };
    const own = path.join(llamaCppDir, 'build', 'bin', 'llama-server');
    if (fs.existsSync(own)) return { path: own, source: 'hub build' };
    const onPath = which('llama-server'); if (onPath) return { path: onPath, source: 'PATH' };
    const brew = ['/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server'].find(p => fs.existsSync(p)); if (brew) return { path: brew, source: 'Homebrew' };
    try {   // LM Studio ships llama-server binaries with its backends (needs its lib folder on the loader path; see cmdFor)
      const bk = path.join(home, '.lmstudio', 'extensions', 'backends');
      const cands = fs.readdirSync(bk).filter(d => /^llama\.cpp-/.test(d)).map(d => path.join(bk, d, 'llama-server')).filter(p => fs.existsSync(p));
      const pick = cands.find(p => /cuda/.test(p)) || cands.find(p => /metal|vulkan/.test(p)) || cands[0];
      if (pick) return { path: pick, source: 'LM Studio backend' };
    } catch {}
    return { path: null, source: 'not found' };
  }
  function ninferServePath() {
    const s = state();
    if (s.ninferServe) return fs.existsSync(s.ninferServe) ? { path: s.ninferServe, source: 'configured' } : { path: null, source: 'configured path missing' };
    const cands = [path.join(home, 'ninfer', 'build', 'apps', 'ninfer-serve'), which('ninfer-serve')].filter(Boolean);
    const p = cands.find(p => fs.existsSync(p)); return p ? { path: p, source: p.includes('/ninfer/') ? '~/ninfer build' : 'PATH' } : { path: null, source: 'not found' };
  }
  function detect() {
    const ls = llamaSwapPath();
    let version = null;
    if (ls) { try { version = spawnSync(ls, ['-version'], { encoding: 'utf8', timeout: 5000 }).stdout.trim().split('\n')[0].slice(0, 60) || null; } catch {} }
    const cuda = fs.existsSync('/usr/local/cuda/bin/nvcc') || !!which('nvcc') || fs.readdirSync('/usr/local').some(d => /^cuda-\d/.test(d)) && true;
    return { platform, arch, llamaSwap: { path: ls, version, pinned: LLAMA_SWAP_VERSION }, llamaServer: llamaServerPath(), ninferServe: ninferServePath(), cuda: !!cuda, cmake: !!which('cmake'), git: !!which('git'), brew: !!which('brew') };
  }

  // ── commands and config ──
  function cmdFor(m, det = null) {
    const d = det || detect();
    if (m.engine === 'command') return m.cmd;
    if (m.engine === 'ninfer') {
      const bin = d.ninferServe.path; if (!bin) throw new Error('ninfer-serve not found (set its path on the Local models page)');
      return [shq(bin), shq(m.path), '--host', '127.0.0.1', '--port', '${PORT}', '--model-id', shq(m.id), m.extraArgs].filter(Boolean).join(' ');
    }
    const bin = d.llamaServer.path; if (!bin) throw new Error('llama-server not found (build it from the Local models page, install llama.cpp, or set its path)');
    return llamaCmdFor(m, bin);
  }
  /**
   * The llama-server command line of a llama.cpp entry (the one builder: the proxy config and the engine update's smoke test).
   * opts.port: the port word (default the proxy's ${PORT}); opts.ngl / opts.ctx: arguments put LAST so they win over the entry's own
   * (the smoke test runs the entry's own arguments with -ngl 0 -c 512).
   */
  function llamaCmdFor(m, bin, opts = {}) {
    const parts = [shq(bin), '--host', '127.0.0.1', '--port', opts.port !== undefined ? String(opts.port) : '${PORT}', '-m', shq(m.path), '-ngl', String(m.ngl), '--jinja', '-fa', 'on'];
    if (m.ctx > 0) parts.push('-c', String(m.ctx));
    if (m.mmproj) parts.push('--mmproj', shq(m.mmproj));
    if (m.draft) { parts.push('-md', shq(m.draft)); if (m.draftArgs) parts.push(m.draftArgs); }
    if (m.extraArgs) parts.push(m.extraArgs);
    if (opts.ngl !== undefined) parts.push('-ngl', String(opts.ngl));
    if (opts.ctx !== undefined) parts.push('-c', String(opts.ctx));
    return parts.join(' ');
  }
  /**
   * The llama-server ARGUMENT ARRAY of a llama.cpp entry (no shell, no quoting: every word is one argument) for a program started directly
   * (the engine update's smoke test): the entry's own arguments (its extraArgs / draftArgs split by split(string) -> words), then
   * -ngl, -c, --port and --host as given (they come last, so they win over the entry's own).
   * opts: { port, ngl, ctx }.
   */
  function llamaArgsFor(m, split, opts = {}) {
    const words = typeof split === 'function' ? split : (s) => String(s || '').split(/\s+/).filter(Boolean);
    const a = ['-m', String(m.path), '-ngl', String(m.ngl), '--jinja', '-fa', 'on'];
    if (m.ctx > 0) a.push('-c', String(m.ctx));
    if (m.mmproj) a.push('--mmproj', String(m.mmproj));
    if (m.draft) { a.push('-md', String(m.draft)); if (m.draftArgs) a.push(...words(m.draftArgs)); }
    if (m.extraArgs) a.push(...words(m.extraArgs));
    if (opts.ngl !== undefined) a.push('-ngl', String(opts.ngl));
    if (opts.ctx !== undefined) a.push('-c', String(opts.ctx));
    if (opts.port !== undefined) a.push('--port', String(opts.port), '--host', '127.0.0.1');
    return a;
  }
  function envFor(m, det) {
    const e = m.env.slice();
    if (m.engine === 'llama.cpp' && det.llamaServer.source === 'LM Studio backend') e.push(`LD_LIBRARY_PATH=${path.dirname(det.llamaServer.path)}`, `DYLD_LIBRARY_PATH=${path.dirname(det.llamaServer.path)}`);
    return e;
  }
  // ── graphics cards ──
  /** The entry's own CUDA_VISIBLE_DEVICES value (the last such line wins) or null. */
  function ownCardLine(m) {
    let v = null;
    for (const l of (m && m.env) || []) if (CARD_KEY.test(l)) v = String(l).trim().slice('CUDA_VISIBLE_DEVICES='.length);
    return v;
  }
  /** { uuid, name } when the entry names a card and has no CUDA_VISIBLE_DEVICES line of its own, else null. */
  function cardOf(m) {
    if (!m || !m.gpu || ownCardLine(m) !== null) return null;
    return { uuid: m.gpu, name: m.gpuName || 'the chosen card' };
  }
  function cardMissingText(m) {
    const c = cardOf(m);
    return `${(m && (m.name || m.id)) || 'The model'} can't start because its graphics card, ${c ? c.name : 'the chosen card'}, isn't available.`;
  }
  function entryOf(idOrAlias) {
    const id = String(idOrAlias == null ? '' : idOrAlias).replace(/^local\//, '');
    return models.get(id) || state().models.find(x => (x.aliases || []).includes(id)) || null;
  }
  // ── what code the engines hold (lib/gpu-chips) ──
  /** The program an entry starts, as a path, or null: llama.cpp = the detected llama-server, ninfer = ninfer-serve, command = the first word of its command when that is an absolute path (# lines skipped; split on whitespace, quotes taken off). det needs llamaServer and ninferServe. */
  function programFor(m, det) {
    if (!m) return null;
    if (m.engine === 'llama.cpp') return (det && det.llamaServer && det.llamaServer.path) || null;
    if (m.engine === 'ninfer') return (det && det.ninferServe && det.ninferServe.path) || null;
    if (m.engine !== 'command') return null;
    for (const line of String(m.cmd || '').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const first = t.split(/\s+/)[0].replace(/['"]/g, '');
      return first && path.isAbsolute(first) ? first : null;
    }
    return null;
  }
  /** The two programs a refusal can be about, without the full detect() (that one runs llama-swap). */
  function programsDet() { return { llamaServer: llamaServerPath(), ninferServe: ninferServePath() }; }
  /** The listed cards of the last card list (no process, no waiting), by index. */
  function knownCards() {
    try { const c = cardsOf(); const sn = typeof c.snapshot === 'function' ? c.snapshot() : null; return sn && Array.isArray(sn.cards) ? sn.cards.slice().sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0)) : []; } catch { return []; }
  }
  function chipsOfProgram(program) {
    if (!program) return null;
    try { const r = chipsLib().chipsOfSync(program); return Array.isArray(r) && r.length ? r : null; } catch { return null; }
  }
  function runsOnChip(code, chip) { try { const r = chipsLib().runsOn(code, chip); return r === true || r === false ? r : null; } catch { return null; } }
  /**
   * Whether the engine of an entry holds code for its card(s), from what is known now (the last card list and the cached chips; nothing is started or read slowly).
   * An entry with a card of its own choice: true / false / null (null = not known). An automatic one: { supported: [uuids], unsupported: [uuids] } of the listed cards in index order;
   * a card whose chip or code is not known counts as supported (never hidden, never refused). An entry with its own CUDA_VISIBLE_DEVICES line: null (nothing is checked).
   */
  function supportOf(m, det) {
    if (!m || ownCardLine(m) !== null) return null;
    const listed = knownCards();   // first: with no listed card (a Mac) no program is looked into at all
    const c = cardOf(m);
    if (c) {
      const hit = listed.find(x => String(x.uuid).toLowerCase() === String(c.uuid).toLowerCase());
      if (!hit || !Number.isFinite(hit.chip)) return null;
      const code = chipsOfProgram(programFor(m, det));
      return code ? runsOnChip(code, hit.chip) : null;
    }
    const out = { supported: [], unsupported: [] };
    const code = listed.length ? chipsOfProgram(programFor(m, det)) : null;
    for (const x of listed) (code && Number.isFinite(x.chip) && runsOnChip(code, x.chip) === false ? out.unsupported : out.supported).push(x.uuid);
    return out;
  }
  /** The sentence for an entry whose engine holds no code for its card (a card of its own) or for any card here (automatic llama.cpp). */
  function unsupportedText(m) {
    const name = (m && (m.name || m.id)) || 'The model';
    const c = cardOf(m);
    if (!c) return `${name} can't start because the installed local engine wasn't built for any graphics card in this computer, so ask your Maestro to update the local engine.`;
    if (m.engine === 'llama.cpp') return `${name} can't run on ${c.name} because the installed local engine wasn't built for that card, so ask your Maestro to update the local engine.`;
    return `${name} can't run on ${c.name} because its engine wasn't built for that card, so it needs a build made for that card.`;
  }
  /**
   * The sentence when the entry can't start because its engine (llama.cpp, ninfer) is known to hold no code for its card, or for any card here (automatic llama.cpp with layers on the card), else ''.
   * A command entry is never refused (see cardWarning); an entry with its own CUDA_VISIBLE_DEVICES line is not checked.
   */
  function refusalOf(m, det) {
    if (!m || (m.engine !== 'llama.cpp' && m.engine !== 'ninfer') || ownCardLine(m) !== null) return '';
    const sup = supportOf(m, det);
    if (cardOf(m)) return sup === false ? unsupportedText(m) : '';
    if (sup && m.engine === 'llama.cpp' && m.ngl > 0 && sup.supported.length === 0 && sup.unsupported.length > 0) return unsupportedText(m);
    return '';
  }
  /** refusalOf from what is known, with the cheap exits first: an automatic entry costs nothing on a computer with no listed card. */
  function knownRefusal(m) {
    if (!m || (m.engine !== 'llama.cpp' && m.engine !== 'ninfer')) return '';
    if (!cardOf(m) && (m.engine !== 'llama.cpp' || !(m.ngl > 0) || !knownCards().length)) return '';
    try { return refusalOf(m, programsDet()); } catch { return ''; }
  }
  /** For a command entry with a card of its own choice whose program is known not to support it: the same words as a warning (it starts anyway: the owner's choice wins). Else ''. An id, an alias or an entry. */
  function cardWarning(idOrEntry, det = null) {
    try {
      const m = idOrEntry && typeof idOrEntry === 'object' ? idOrEntry : entryOf(idOrEntry);
      if (!m || m.engine !== 'command' || !cardOf(m)) return '';
      return supportOf(m, det || programsDet()) === false ? unsupportedText(m) : '';
    } catch { return ''; }
  }
  /**
   * Asks for what refusals are made of, so the synchronous parts (renderConfig, cardProblem) can use it: the card list (with the chips) and the code of every program an enabled entry uses.
   * Nothing at all on a Mac. Never throws.
   */
  async function prepareCards() {
    if (platform === 'darwin') return;
    try { await cardsOf().list(); } catch { /* none known */ }
    try {
      const det = programsDet();
      const programs = new Set();
      for (const m of state().models) { if (m && m.enabled !== false) { const p = programFor(m, det); if (p) programs.add(p); } }
      await Promise.all([...programs].map(async (p) => { try { await chipsLib().chipsOf(p); } catch { /* unknown */ } }));
    } catch { /* unknown */ }
  }
  /** '' when the model can start as far as its card goes, else the sentence. A card nobody can ask (nvidia-smi hangs) does not stop a model that is loaded. */
  async function missingProblemOf(m, { fresh = false } = {}) {
    if (!cardOf(m)) return '';
    let st = 'unknown';
    try { st = await cardsOf().status(m.gpu, { fresh }); } catch { st = 'unknown'; }
    if (st === 'present') return '';
    if (st === 'missing') return cardMissingText(m);
    try { const run = await running(); if (run.some(r => r && r.state === 'ready' && (r.model === m.id || r.id === m.id))) return ''; } catch { /* below */ }
    return cardMissingText(m);
  }
  /** The missing card first, then an engine without code for the card; only what is already known counts for the second (no process, no waiting). */
  async function problemOf(m, opts = {}) {
    return (await missingProblemOf(m, opts)) || knownRefusal(m);
  }
  async function cardProblem(idOrAlias, opts = {}) {
    try { const m = entryOf(idOrAlias); return m ? await problemOf(m, opts) : ''; } catch { return ''; }
  }
  /** What to store for the card field of a request: { gpu, gpuName } or {} (automatic); throws one plain sentence. */
  async function resolveGpu(input, stored = null) {
    if (input === undefined) return stored && stored.gpu ? { gpu: stored.gpu, gpuName: stored.gpuName || 'the chosen card' } : {};
    const raw = input == null ? '' : String(input).trim();
    if (!raw || raw.toLowerCase() === 'automatic') return {};
    const lib = gpuCardsLib();
    let list = []; try { const r = await cardsOf().list(); list = (r && r.cards) || []; } catch { list = []; }
    const labelOf = (c) => { try { return lib.labelOf(c, list); } catch { return c.label || c.name; } };
    if (lib.isUuid(raw)) {
      const hit = list.find(c => c.uuid === raw);
      if (hit) return { gpu: raw, gpuName: labelOf(hit) };
      if (stored && stored.gpu === raw) return { gpu: raw, gpuName: stored.gpuName || 'the chosen card' };
    }
    const q = raw.toLowerCase();
    const exact = list.filter(c => String(c.name || '').toLowerCase() === q || String(c.label || '').toLowerCase() === q);
    const hits = exact.length ? exact
      : /^\d+$/.test(raw) && list.some(c => String(c.index) === raw) ? list.filter(c => String(c.index) === raw)
      : list.filter(c => String(c.name || '').toLowerCase().includes(q) || String(c.label || '').toLowerCase().includes(q));
    if (hits.length === 1) return { gpu: hits[0].uuid, gpuName: labelOf(hits[0]) };
    const names = list.map(c => labelOf(c)).join(', ');
    if (!list.length) throw new Error(`gpu: no graphics card was found on this computer${lib.isUuid(raw) ? '' : `, so "${raw}" cannot be chosen`}; choose automatic`);
    if (!hits.length) throw new Error(`gpu: "${raw}" matches no graphics card. The cards here: ${names}, or automatic.`);
    throw new Error(`gpu: "${raw}" matches more than one graphics card (${hits.map(labelOf).join(', ')}). Choose one of: ${names}.`);
  }

  function renderConfig() {
    const s = state(); const det = detect();
    const lines = [
      '# Generated by My Maestro AI (lib/local-models.js) from data/local-models.json. Edit on the Local models page; hand edits are overwritten.',
      `healthCheckTimeout: ${s.healthCheckTimeout}`, `startPort: ${s.startPort}`, 'logLevel: info', `globalTTL: ${s.globalTTL}`, 'sendLoadingState: true', 'includeAliasesInList: false', 'models:',
    ];
    const problems = [];
    const written = [];   // the entries really written, for the routing set
    for (const m of s.models) {
      if (m.enabled === false) continue;
      let cmd; try { cmd = cmdFor(m, det); } catch (e) { problems.push(`${m.id}: ${e.message}`); continue; }
      const card = cardOf(m);
      // a card is checked as the engine starts (lib/on-card.sh); a command entry's own first line may be a # comment, so it stays its own line
      // an engine known to hold no code for the card (or, automatic, for any card here): the guard gets '-' as the card, prints the sentence and exits 78.
      // The engine's own command stays behind it (never run): llama-swap refuses the WHOLE file, every model with it, when a cmd lacks ${PORT}
      const refusal = refusalOf(m, det);
      // an automatic entry on a computer where some, not all, cards are known to be unsupported sees the supported cards only
      const sup = !card && (m.engine === 'llama.cpp' || m.engine === 'ninfer') && ownCardLine(m) === null ? supportOf(m, det) : null;
      const visible = sup && sup.unsupported.length > 0 && sup.supported.length > 0 ? sup.supported : null;
      if (refusal) cmd = `/bin/sh ${shq(path.join(__dirname, 'on-card.sh'))} - ${shq(refusal)} ${cmd}`;
      else if (card) cmd = `/bin/sh ${shq(path.join(__dirname, 'on-card.sh'))} ${shq(card.uuid)} ${shq(cardMissingText(m))}${m.engine === 'command' ? '\n' : ' '}${cmd}`;
      written.push(m);
      lines.push(`  ${yq(m.id)}:`, `    cmd: ${yq(cmd)}`, `    proxy: "http://127.0.0.1:\${PORT}"`, `    name: ${yq(m.name || m.id)}`);
      if (m.ttl != null) lines.push(`    ttl: ${m.ttl}`);
      if (m.aliases.length) lines.push(`    aliases: [${m.aliases.map(yq).join(', ')}]`);
      if (m.engine === 'ninfer') lines.push(`    useModelName: ${yq(m.id)}`, '    checkEndpoint: /health');
      const e = envFor(m, det);
      if (card || visible) { if (!e.some(l => /^\s*CUDA_DEVICE_ORDER=/.test(l))) e.push('CUDA_DEVICE_ORDER=PCI_BUS_ID'); e.push(`CUDA_VISIBLE_DEVICES=${card ? card.uuid : visible.join(',')}`); }
      if (e.length) lines.push(`    env: [${e.map(yq).join(', ')}]`);
      if (m.notes) lines.push(`    description: ${yq(m.notes)}`);
    }
    if (!s.models.some(m => m.enabled !== false)) lines.push('  {}');
    // models on different cards may be loaded together: one matrix set, one alternative per card; a model in no set runs alone.
    // An entry whose card is unsupported (its command only refuses) stays in the set on purpose: it is in the config like any other.
    // It can't start, so it must not push out a model that is loaded for nothing; llama-swap would unload the model on the same card
    // before the guard fails, but the hub refuses first (cardProblem: the gateway, Load/Test, the page and the tool all ask it), so that is enough.
    const byCard = new Map();   // registry order of the cards (first entry that uses it), ids in registry order
    for (const m of written) { const c = cardOf(m); if (!c) continue; if (!byCard.has(c.uuid)) byCard.set(c.uuid, []); byCard.get(c.uuid).push(m.id); }
    if (byCard.size >= 2) {
      lines.push('routing:', '  router:', '    use: matrix', '    settings:', '      matrix:', '        sets:',
        `          cards: ${yq([...byCard.values()].map(ids => `(${ids.join(' | ')})`).join(' & '))}`);
    }
    return { yaml: lines.join('\n') + '\n', problems };
  }
  /**
   * Writes the proxy's config. llama-swap (v265) reloads on ANY rewrite of the file, even with the same text, and a reload stops every
   * loaded model: so a file that already holds exactly this text is left alone ({ unchanged: true }). force: true always writes
   * (a new engine at the same path needs the reload).
   */
  function writeConfig({ force = false } = {}) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const r = renderConfig();
    if (!force) { let cur = null; try { cur = fs.readFileSync(configFile, 'utf8'); } catch {} if (cur === r.yaml) return { file: configFile, ...r, unchanged: true }; }
    fs.writeFileSync(configFile, r.yaml); return { file: configFile, ...r };
  }

  // ── the proxy process (detached: it outlives hub restarts, so a loaded model survives them) ──
  function pid() { try { const n = parseInt(fs.readFileSync(pidFile, 'utf8'), 10); return n > 1 && alive(n) ? n : null; } catch { return null; } }
  function baseUrl() { return `http://127.0.0.1:${state().port}/v1`; }
  async function http(p, { method = 'GET', body, timeout = 4000 } = {}) {
    const r = await fetchImpl(`http://127.0.0.1:${state().port}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  }
  async function healthy() { try { return (await http('/health')).status === 200; } catch { return false; } }
  async function running() {
    try { const r = await http('/running'); return (r.json && (r.json.running || r.json.models)) || []; } catch { return []; }
  }
  async function unload(id = null) { return http(id ? `/api/models/unload/${encodeURIComponent(id)}` : '/api/models/unload', { method: 'POST', timeout: 30000 }); }
  async function logs(n = 200) { try { const r = await http('/logs'); return r.text.split('\n').slice(-n).join('\n'); } catch { try { return fs.readFileSync(logFile, 'utf8').split('\n').slice(-n).join('\n'); } catch { return ''; } } }

  async function start() {
    await prepareCards();   // before the early return too: what the config says about cards and chips is known by the time it is written (errors are ignored inside)
    const bin = llamaSwapPath(); if (!bin) throw new Error('llama-swap is not installed (Install on the Local models page)');
    if (pid()) return { ok: true, pid: pid(), note: 'already running' };
    const cfg = writeConfig(); if (cfg.problems.length) log(`[local-models] config written with ${cfg.problems.length} problem(s): ${cfg.problems.join('; ')}`);
    fs.mkdirSync(dir, { recursive: true });
    const out = fs.openSync(logFile, 'a');
    const child = spawn(bin, ['-config', configFile, '-listen', `127.0.0.1:${state().port}`, '-watch-config'], { detached: true, stdio: ['ignore', out, out], cwd: dir, env: { ...env, HOME: home } });
    child.on('error', (e) => log(`[local-models] llama-swap failed to start: ${e.message}`));
    child.unref(); fs.closeSync(out);
    fs.writeFileSync(pidFile, String(child.pid));
    for (let i = 0; i < 40; i++) { if (await healthy()) break; await new Promise(r => setTimeout(r, 250)); }
    const ok = await healthy();
    log(`[local-models] llama-swap ${ok ? 'up' : 'started but not healthy yet'} (pid ${child.pid}, port ${state().port}, ${state().models.length} model(s))`);
    return { ok, pid: child.pid, problems: cfg.problems };
  }
  async function stop() {
    const p = pid(); if (!p) { try { fs.unlinkSync(pidFile); } catch {} return { ok: true, note: 'not running' }; }
    try { process.kill(p, 'SIGTERM'); } catch {}
    for (let i = 0; i < 60; i++) { if (!alive(p)) break; await new Promise(r => setTimeout(r, 250)); }
    if (alive(p)) { try { process.kill(p, 'SIGKILL'); } catch {} }
    try { fs.unlinkSync(pidFile); } catch {}
    log(`[local-models] llama-swap stopped (pid ${p})`);
    return { ok: true };
  }
  async function restart() { await stop(); return start(); }
  function applyNow({ force = false } = {}) {   // the synchronous part of apply (the journal's Undo adapters cannot wait): rewrites the config (not when it is the same text, unless force), says whether the proxy runs
    const r = writeConfig({ force });
    if (!pid()) return { ...r, running: false };
    return { ...r, running: true };
  }
  async function apply({ force = false } = {}) {   // config change while running: llama-swap watches the file; a restart is only needed when the port changed
    await prepareCards();   // the cards and the code of the engines are known first; a throw from writeConfig still comes out as a rejection, as before
    return applyNow({ force });
  }
  async function status() {
    await prepareCards();
    const s = state(); const det = detect(); const p = pid(); const up = p ? await healthy() : false;
    const run = up ? await running() : [];
    let listed = []; if (up) { try { const r = await http('/v1/models'); listed = ((r.json && r.json.data) || []).map(m => m.id); } catch {} }
    let cardList = { ok: true, cards: [] }; try { cardList = (await cardsOf().list()) || cardList; } catch { /* none known */ }
    const cardNotes = {}, ownCard = {};
    // every chosen card is asked once, all at the same time: with a hanging nvidia-smi the page waits for one answer, not one per model
    const cardStates = new Map();
    await Promise.all([...new Set(s.models.filter(m => cardOf(m)).map(m => m.gpu))].map(async (id) => { try { cardStates.set(id, await cardsOf().status(id)); } catch { /* no note */ } }));
    const cardChoice = ((cardList.cards || []).length >= 2) || s.models.some(m => m && m.gpu);
    for (const m of s.models) {
      if (!cardOf(m)) {
        if (cardChoice) { const o = ownCardLine(m); if (o !== null) ownCard[m.id] = o; }
        if (m.enabled !== false) { const r = refusalOf(m, det); if (r) cardNotes[m.id] = r; }   // an automatic llama.cpp whose engine holds no code for any card here
        continue;
      }
      try {
        const st = cardStates.get(m.gpu);
        if (st && (st === 'missing' || (st !== 'present' && !run.some(r => r && r.state === 'ready' && (r.model === m.id || r.id === m.id))))) cardNotes[m.id] = cardMissingText(m);
      } catch { /* no note */ }
      if (!cardNotes[m.id]) { const r = refusalOf(m, det) || cardWarning(m, det); if (r) cardNotes[m.id] = r; }   // an engine without code for the card; for a command entry only a warning
    }
    return { cards: cardList, cardChoice, cardNotes, ownCard, enabled: s.enabled, port: s.port, pid: p, running: up, loaded: run, listed, baseUrl: baseUrl(), detect: det, models: s.models, modelsDirs: s.modelsDirs, modelsFolder: s.modelsFolder, removedKeepDays: s.removedKeepDays, globalTTL: s.globalTTL, startPort: s.startPort, healthCheckTimeout: s.healthCheckTimeout, llamaServer: s.llamaServer, ninferServe: s.ninferServe, configFile, logFile, llamaCppDir, llamaSwapVersion: LLAMA_SWAP_VERSION };
  }

  // ── install ──
  async function installLlamaSwap() {
    const osName = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null;
    const archName = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : null;
    if (!osName || !archName) throw new Error(`no llama-swap release for ${platform}/${arch}`);
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const asset = `llama-swap_${LLAMA_SWAP_VERSION}_${osName}_${archName}.tar.gz`;
    const tgz = path.join(binDir, asset);
    const get = async (u) => { const r = await fetchImpl(u, { redirect: 'follow', signal: AbortSignal.timeout(120000) }); if (!r.ok) throw new Error(`download ${u}: HTTP ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
    const sums = (await get(`${LLAMA_SWAP_RELEASE}/llama-swap_${LLAMA_SWAP_VERSION}_checksums.txt`)).toString('utf8');
    const want = (sums.split('\n').find(l => l.trim().endsWith(asset)) || '').trim().split(/\s+/)[0];
    if (!/^[a-f0-9]{64}$/.test(want)) throw new Error('checksum for the release asset not found');
    fs.writeFileSync(tgz, await get(`${LLAMA_SWAP_RELEASE}/${asset}`));
    const got = sha256File(tgz);
    if (got !== want) { fs.unlinkSync(tgz); throw new Error('checksum mismatch: download discarded'); }
    const r = spawnSync('tar', ['-xzf', tgz, '-C', binDir, 'llama-swap'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`extract failed: ${(r.stderr || '').trim()}`);
    fs.chmodSync(path.join(binDir, 'llama-swap'), 0o755); fs.unlinkSync(tgz);
    log(`[local-models] llama-swap v${LLAMA_SWAP_VERSION} installed (${osName}/${archName}, sha256 verified)`);
    return { ok: true, path: path.join(binDir, 'llama-swap'), version: LLAMA_SWAP_VERSION };
  }
  /** The shell command that builds llama.cpp's server for this machine (run by the hub's job runner; 5-15 minutes). */
  function llamaCppBuildCommand({ chips: chipList } = {}) {
    if (platform === 'darwin') return `set -e; if command -v brew >/dev/null; then brew install llama.cpp; else echo "Install Homebrew first (https://brew.sh), then run this again"; exit 1; fi; which llama-server`;
    const part = llamaCppBuildPart(llamaCppDir, { chips: chipList });
    return [
      'set -e',
      part.env,
      `mkdir -p ${shq(dir)}`,
      `if [ -d ${shq(llamaCppDir)}/.git ]; then git -C ${shq(llamaCppDir)} pull --ff-only; else git clone --depth 1 https://github.com/ggml-org/llama.cpp ${shq(llamaCppDir)}; fi`,
      ...part.steps,
    ].join('\n');
  }
  function cudaHomeOf() {
    return ['/usr/local/cuda'].concat((() => { try { return fs.readdirSync('/usr/local').filter(d => /^cuda-\d/.test(d)).sort().reverse().map(d => `/usr/local/${d}`); } catch { return []; } })()).find(p => fs.existsSync(path.join(p, 'bin', 'nvcc')));
  }
  /**
   * The chip numbers a CUDA build of llama.cpp must hold code for: those of all listed cards plus the chips of the code in the llama-server build that is there now
   * (so a card that is unplugged while the build runs stays covered), ascending, no repeats. [] for a computer without a CUDA build (a Mac, no nvcc). Never throws.
   * Pass the result to llamaCppBuildPart / llamaCppBuildCommand as { chips }.
   */
  async function buildChips() {
    if (platform === 'darwin') return [];
    try {
      if (!cudaHomeOf()) return [];
      const set = new Set();
      try { const r = await cardsOf().list(); for (const c of (r && r.cards) || []) if (Number.isFinite(c.chip) && c.chip > 0) set.add(c.chip); } catch { /* no cards known */ }
      // the page's own build, and the engine in use when this hub built it (an engine update's folder); never someone else's many-chip build
      const own = [path.join(llamaCppDir, 'build', 'bin', 'llama-server')];
      const used = llamaServerPath().path; if (used && String(used).startsWith(dir + path.sep) && !own.includes(used)) own.push(used);
      for (const p of own) if (fs.existsSync(p)) { try { for (const c of (await chipsLib().chipsOf(p)) || []) if (c && Number.isInteger(c.arch) && c.arch > 0) set.add(c.arch); } catch { /* unknown */ } }
      return [...set].sort((a, b) => a - b);
    } catch { return []; }
  }
  /** '86-real;120a-real': one entry per chip, ascending; "a" (exact) from 90 up, which is what a native build picks there. */
  function cudaArchList(list) {
    const nums = [...new Set((Array.isArray(list) ? list : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
    return nums.length >= 2 ? nums.map(n => (n >= 90 ? `${n}a-real` : `${n}-real`)).join(';') : '';
  }
  /**
   * The build of llama.cpp's server in a source folder (one function for the page's button and for lib/engine-update.js): { env, steps, cuda }.
   * env: the line that puts nvcc on the PATH (or 'true'); steps: configure, build, list and say where llama-server is. Linux only (null on a Mac,
   * where the build is Homebrew's). opts.chips: chip numbers (from buildChips()); two or more different ones add -DCMAKE_CUDA_ARCHITECTURES, else the command is unchanged.
   */
  function llamaCppBuildPart(srcDir, { chips: chipList } = {}) {
    if (platform === 'darwin') return null;
    const cudaHome = cudaHomeOf();
    const archs = cudaHome ? cudaArchList(chipList) : '';   // two or more different chips: one build for all of them; one or none: the command of today
    const backend = cudaHome ? `-DGGML_CUDA=ON -DCMAKE_CUDA_COMPILER=${cudaHome}/bin/nvcc${archs ? ` -DCMAKE_CUDA_ARCHITECTURES='${archs}'` : ''}` : '-DGGML_VULKAN=OFF';
    return {
      cuda: !!cudaHome,
      env: cudaHome ? `export PATH=${cudaHome}/bin:$PATH` : 'true',
      steps: [
        `cmake -S ${shq(srcDir)} -B ${shq(srcDir)}/build -DCMAKE_BUILD_TYPE=Release ${backend} -DLLAMA_CURL=OFF`,
        `cmake --build ${shq(srcDir)}/build -j $(nproc) --target llama-server llama-mtmd-cli`,
        `ls -la ${shq(srcDir)}/build/bin/llama-server`,
        `echo "llama.cpp built (${cudaHome ? 'CUDA' : 'CPU'}): ${srcDir}/build/bin/llama-server"`,
      ],
    };
  }

  // ── scanning ──
  function scan(dirs = null) {
    const roots = (dirs || state().modelsDirs).filter(Boolean);
    const found = [];
    const walk = (d, depth) => {
      let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (depth < 5 && !e.name.startsWith('.')) walk(p, depth + 1); continue; }
        if (!e.isFile()) continue;
        const lower = e.name.toLowerCase();
        let kind = null;
        if (lower.endsWith('.gguf')) kind = /mmproj/.test(lower) ? 'mmproj' : /dflash|draft/.test(lower) ? 'draft' : /-\d{5}-of-\d{5}\.gguf$/.test(lower) && !/-00001-of-/.test(lower) ? 'shard' : 'gguf';
        else if (lower.endsWith('.ninfer')) kind = 'ninfer';
        if (!kind || kind === 'shard') continue;
        let size = 0; try { size = fs.statSync(p).size; } catch {}
        found.push({ path: p, name: e.name, kind, size, sizeText: bytesText(size), dir: d, suggestedId: e.name.replace(/\.(gguf|ninfer)$/i, '').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 64) });
      }
    };
    for (const r of roots) walk(r, 0);
    found.sort((a, b) => a.path.localeCompare(b.path));
    return found;
  }
  function defaultModelsDirs() {
    const c = [path.join(home, '.lmstudio', 'models'), path.join(home, 'ninfer-models'), path.join(home, '.cache', 'lm-studio', 'models'), path.join(home, 'models')];
    return c.filter(p => fs.existsSync(p));
  }

  // ── what the rest of the hub asks ──
  function contextFor(modelId) { const m = models.get(String(modelId).replace(/^local\//, '')) || state().models.find(x => (x.aliases || []).includes(String(modelId).replace(/^local\//, ''))); return m && m.ctx > 0 ? m.ctx : null; }
  function maxOutputFor(modelId) { const m = models.get(String(modelId).replace(/^local\//, '')); return m && m.maxOutput > 0 ? m.maxOutput : null; }
  /** The reasoning effort set on a local model's entry (an id, local/<id> or an alias), or '' when none. */
  function effortFor(modelId) {
    const id = String(modelId).replace(/^local\//, '');
    const m = models.get(id) || state().models.find(x => (x.aliases || []).includes(id));
    return m && EFFORT_VALUES.includes(m.effort) ? m.effort : '';
  }
  /** Most pictures one request may carry for a local model entry (an id, local/<id> or an alias), or 0 when none is set. */
  function maxImagesFor(modelId) {
    const id = String(modelId).replace(/^local\//, '');
    const m = models.get(id) || state().models.find(x => (x.aliases || []).includes(id));
    return m && m.maxImages > 0 ? m.maxImages : 0;
  }
  function readinessItems() {
    const s = state(); if (!s.enabled) return [];
    const det = detect(); const items = [];
    if (!det.llamaSwap.path) items.push({ id: 'local-models-proxy', level: 'warn', title: 'Local models: llama-swap is not installed', detail: 'Local models are switched on but the proxy that runs them is missing.', fix: 'Open the Local models page and press Install llama-swap.', action: { label: 'Open Local models', href: '/local-models' } });
    else if (!pid()) items.push({ id: 'local-models-proxy', level: 'warn', title: 'Local models: the proxy is not running', detail: 'Agents on local/… models will fail until it runs.', fix: 'Open the Local models page and press Start.', action: { label: 'Open Local models', href: '/local-models' } });
    if (s.models.some(m => m.engine === 'llama.cpp' && m.enabled !== false) && !det.llamaServer.path) items.push({ id: 'local-models-llama', level: 'warn', title: 'Local models: llama-server is missing', detail: 'GGUF models are configured but no llama.cpp server binary was found.', fix: platform === 'darwin' ? 'brew install llama.cpp, or press Build llama.cpp on the Local models page.' : 'Press Build llama.cpp on the Local models page (needs git, cmake and a compiler; CUDA if present).', action: { label: 'Open Local models', href: '/local-models' } });
    if (s.models.some(m => m.engine === 'ninfer' && m.enabled !== false) && !det.ninferServe.path) items.push({ id: 'local-models-ninfer', level: 'warn', title: 'Local models: ninfer-serve is missing', detail: 'A NInfer model is configured but the engine binary was not found.', fix: 'Set the path to ninfer-serve on the Local models page.', action: { label: 'Open Local models', href: '/local-models' } });
    return items;
  }

  return { ownCardLine, cardOf, cardMissingText, cardProblem, cardWarning, unsupportedText, programFor, supportOf, prepareCards, buildChips, resolveGpu, state, update, models, detect, cmdFor, llamaCmdFor, llamaArgsFor, renderConfig, writeConfig, start, stop, restart, apply, applyNow, status, pid, healthy, running, unload, logs, installLlamaSwap, llamaCppBuildCommand, llamaCppBuildPart, scan, defaultModelsDirs, contextFor, maxOutputFor, maxImagesFor, effortFor, readinessItems, baseUrl, files: { stateFile, dir, configFile, logFile, pidFile, llamaCppDir }, LLAMA_SWAP_VERSION, ENGINES };
}

let singleton = null;
function getLocalModels() { if (!singleton) singleton = createLocalModels({ log: (...a) => console.log(...a) }); return singleton; }

module.exports = { createLocalModels, getLocalModels, validateModel, defaultModelsFolder, REMOVED_KEEP_DAYS, ENGINES, EFFORT_VALUES, LLAMA_SWAP_VERSION, sha256File };
