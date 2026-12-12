'use strict';
// Text copies of uploaded documents: a PDF or a photo of a document gets <its folder>/.text/<file name>/page-001.txt, page-002.txt ...
// plus meta.json, made locally (nothing leaves this computer), so an agent can find a word with: rg -n "word" .text
//
//   enqueue(absPath)   after a successful upload/save; one file at a time, never blocks the caller
//
// The tools (pdftotext, pdfinfo, pdftoppm, tesseract) run in a sealed one-shot container from the sandbox image when Docker and the
// image are there (no network, read-only root, no capabilities, the file's folder mounted read-only); otherwise directly on the host
// when they are on PATH; otherwise nothing is done (one log line). The hub writes the .text output itself.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_PAGES = 300;
const FILE_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_TEXT_CHARS = 20;          // fewer non-space characters than this on a PDF page: OCR it
const STATUS_TTL_MS = 30 * 1000;
const OUT_DIR = '.text';
const HOST_TOOLS = ['pdftotext', 'pdfinfo', 'pdftoppm', 'tesseract'];
const OCR_SCRIPT = 'pdftoppm -r 200 -png -f "$2" -l "$2" "$1" /tmp/p && tesseract /tmp/p-*.png - -l eng';

const HINT_TTL_MS = 60 * 1000;
const hintCache = new Map();   // filesRoot -> { at, v }: the hasTextCopies answer, per folder, for 60 s

const pad = (n) => String(n).padStart(3, '0');
const nonSpace = (s) => String(s || '').replace(/\s+/g, '').length;
const clean = (s) => String(s || '').replace(/\f/g, '').replace(/\s+$/, '') + '\n';

/** True for a file name this module makes copies of. */
function wanted(file) { return EXTS.has(path.extname(String(file || '')).toLowerCase()); }

/** A file name that can sit in a path argument: no separator, no NUL, not empty/dot. Throws otherwise. */
function checkedName(name) {
  if (!name || name === '.' || name === '..' || /[\/\\\0]/.test(name)) throw new Error('unsafe file name');
  return name;
}

/** The sealed container's `docker run` argv up to (not including) the command. --mount (not -v) so folder paths containing ':' still bind. */
function dockerPrefix(image, dir, { uid, gid } = {}) {
  return ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', `${uid}:${gid}`, '--tmpfs', '/tmp:rw,size=512m', '--mount', `type=bind,source=${dir},target=/doc,readonly`, image];
}

const defaultRunner = (cmd, argv, { timeout }) => new Promise((resolve, reject) => {
  execFile(cmd, argv, { timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', killSignal: 'SIGKILL' }, (err, stdout) => {
    if (err) { err.timedOut = !!(err.killed && err.signal); return reject(err); }
    resolve(String(stdout));
  });
});

function onPath(tool, env = process.env) {
  for (const d of String(env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    try { fs.accessSync(path.join(d, tool), fs.constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

function createDocText({
  runner = defaultRunner,                 // (cmd, argv, { timeout }) => Promise<stdout string>; injected by tests
  getSetting = (k) => { try { return require('./settings').getSetting(k); } catch { return undefined; } },
  getSandbox = () => require('./sandbox').getSandbox(),
  hasHostTools = () => HOST_TOOLS.every((t) => onPath(t)),
  log = (m) => console.log(`[doc-text] ${m}`),
  ids = () => ({ uid: typeof process.getuid === 'function' ? process.getuid() : 0, gid: typeof process.getgid === 'function' ? process.getgid() : 0 }),
  maxBytes = MAX_BYTES, maxPages = MAX_PAGES, fileTimeoutMs = FILE_TIMEOUT_MS,
} = {}) {
  const queue = [];
  const queued = new Set();
  let running = false, waiters = [], loggedNoTools = false, st = { at: 0, v: null };

  const enabled = () => getSetting('docTextCopies') !== false;

  /** { kind:'docker', image } | { kind:'host' } | null: where the tools run right now (Docker is asked at most every 30 s). */
  async function backend() {
    if (st.at && Date.now() - st.at < STATUS_TTL_MS) return st.v;
    let v = null;
    try {
      const sb = getSandbox();
      const s = await sb.status();
      if (s && s.docker && s.imageReady) v = { kind: 'docker', image: sb.IMAGE };
    } catch { /* no Docker: try the host */ }
    if (!v && hasHostTools()) v = { kind: 'host' };
    st = { at: Date.now(), v };
    if (!v && !loggedNoTools) { loggedNoTools = true; log('no Docker image and no PDF/OCR tools on this computer: text copies are skipped'); }
    return v;
  }

  /** The commands for one step on a backend, as { cmd, argv } lists; each returns stdout. */
  function steps(be, file) {
    const dir = path.dirname(file), name = checkedName(path.basename(file));
    const inDoc = be.kind === 'docker' ? `/doc/${name}` : file;   // always an absolute path: a name starting with '-' is never read as an option
    const wrap = (tool, args) => be.kind === 'docker'
      ? { cmd: 'docker', argv: [...dockerPrefix(be.image, dir, ids()), tool, ...args] }
      : { cmd: tool, argv: args };
    return {
      pages: () => wrap('pdfinfo', [inDoc]),
      text: (n) => wrap('pdftotext', ['-layout', '-f', String(n), '-l', String(n), inDoc, '-']),
      ocrPdf: (n) => be.kind === 'docker'
        ? { cmd: 'docker', argv: [...dockerPrefix(be.image, dir, ids()), 'sh', '-c', OCR_SCRIPT, 'sh', inDoc, String(n)] }
        : null,
      ocrImage: () => wrap('tesseract', [inDoc, '-', '-l', 'eng']),
    };
  }

  async function ocrPdfHost(file, n, run) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-text-'));
    try {
      await run('pdftoppm', ['-r', '200', '-png', '-f', String(n), '-l', String(n), file, path.join(tmp, 'p')]);
      const png = fs.readdirSync(tmp).filter((f) => f.endsWith('.png')).sort()[0];
      if (!png) return '';
      return await run('tesseract', [path.join(tmp, png), '-', '-l', 'eng']);
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ } }
  }

  function writeAtomic(file, data, mode) {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, data, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  }

  /** Make the copy for one file. Resolves { status: 'done'|'skipped'|'unchanged'|'unavailable', reason?, pages? }; throws on a failed/timed out run. */
  async function process_(file) {
    let sfile;
    try { sfile = fs.statSync(file); } catch { return { status: 'skipped', reason: 'missing' }; }
    if (!sfile.isFile()) return { status: 'skipped', reason: 'not a file' };
    if (sfile.size > maxBytes) { log(`skipped ${file}: over ${Math.round(maxBytes / 1048576)} MB`); return { status: 'skipped', reason: 'size' }; }
    const out = path.join(path.dirname(file), OUT_DIR, path.basename(file));
    try {
      const m = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
      if (m && m.size === sfile.size && m.mtimeMs === sfile.mtimeMs) return { status: 'unchanged' };
    } catch { /* no copy yet */ }
    const be = await backend();
    if (!be) return { status: 'unavailable' };
    // --mount's comma syntax cannot carry a comma in the folder path; a colon is fine there, unlike the old -v form.
    if (be.kind === 'docker' && /[,\0]/.test(path.dirname(file))) { log(`skipped ${file}: folder name cannot be mounted`); return { status: 'skipped', reason: 'folder' }; }

    const deadline = Date.now() + fileTimeoutMs;
    const run = async (cmd, argv) => {
      const left = deadline - Date.now();
      if (left <= 0) { const e = new Error('time limit'); e.timedOut = true; throw e; }
      return runner(cmd, argv, { timeout: left });
    };
    const exec = (s) => run(s.cmd, s.argv);
    const sx = steps(be, file);
    const isPdf = path.extname(file).toLowerCase() === '.pdf';
    const texts = [], methods = [];
    if (isPdf) {
      const info = await exec(sx.pages());
      const pages = Number((/^Pages:\s*(\d+)/m.exec(info) || [])[1]);
      if (!pages) throw new Error('could not read the page count');
      if (pages > maxPages) { log(`skipped ${file}: ${pages} pages (limit ${maxPages})`); return { status: 'skipped', reason: 'pages' }; }
      for (let n = 1; n <= pages; n++) {
        let t = await exec(sx.text(n)), method = 'text';
        if (nonSpace(t) < MIN_TEXT_CHARS) {
          const o = sx.ocrPdf(n);
          t = o ? await exec(o) : await ocrPdfHost(file, n, run);
          method = 'ocr';
        }
        texts.push(clean(t)); methods.push(method);
      }
    } else {
      texts.push(clean(await exec(sx.ocrImage()))); methods.push('ocr');
    }

    fs.mkdirSync(path.join(path.dirname(file), OUT_DIR), { recursive: true, mode: 0o700 });
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    for (const d of [path.join(path.dirname(file), OUT_DIR), out]) { try { fs.chmodSync(d, 0o700); } catch { /* not ours */ } }
    texts.forEach((t, i) => writeAtomic(path.join(out, `page-${pad(i + 1)}.txt`), t, 0o600));
    const meta = { source: file, size: sfile.size, mtimeMs: sfile.mtimeMs, pages: texts.length, methods, madeAt: new Date().toISOString() };
    writeAtomic(path.join(out, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 0o600);   // last: a copy without meta.json counts as not made
    return { status: 'done', pages: texts.length, methods };
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const file = queue.shift();
        queued.delete(file);
        try {
          const r = await process_(file);
          if (r.status === 'done') log(`${file}: ${r.pages} page(s)`);
        } catch (e) { log(`${file}: ${e && e.timedOut ? 'abandoned after the time limit' : `failed: ${e && e.message}`}`); }
      }
    } finally {
      running = false;
      const w = waiters; waiters = []; w.forEach((f) => f());
    }
  }

  /** enqueue(absPath) -> true when queued. Returns at once; the work happens later, one file at a time. */
  function enqueue(file) {
    try {
      if (typeof file !== 'string' || !path.isAbsolute(file) || !wanted(file) || !enabled()) return false;
      if (file.split(path.sep).includes(OUT_DIR)) return false;   // the copies themselves are never copied
      if (queued.has(file)) return false;
      queued.add(file); queue.push(file);
      setImmediate(() => { drain().catch(() => {}); });
      return true;
    } catch { return false; }
  }

  /** idle() -> promise that resolves when nothing is queued or running (tests). */
  function idle() { return running || queue.length ? new Promise((r) => waiters.push(r)) : Promise.resolve(); }

  return { enqueue, idle, process: process_, wanted, steps, dockerPrefix, backend };
}

/**
 * True when a directory named '.text' exists directly in filesRoot or in any direct subfolder of it
 * (one level down only, not deeper). Errors (missing folder, unreadable) count as false.
 * The answer is cached per filesRoot for 60 s so building an agent's prompt does not re-walk the disk.
 */
function hasTextCopies(filesRoot) {
  try {
    const now = Date.now();
    const hit = hintCache.get(filesRoot);
    if (hit && now - hit.at < HINT_TTL_MS) return hit.v;
    const check = (dir) => {
      try { const s = fs.statSync(path.join(dir, OUT_DIR)); return s.isDirectory(); } catch { return false; }
    };
    let v = check(filesRoot);
    if (!v) {
      let subs = [];
      try { subs = fs.readdirSync(filesRoot, { withFileTypes: true }); } catch { /* missing folder -> false */ }
      for (const e of subs) {
        if (!e.isDirectory() || e.name === OUT_DIR) continue;
        if (check(path.join(filesRoot, e.name))) { v = true; break; }
      }
    }
    hintCache.set(filesRoot, { at: now, v });
    return v;
  } catch { return false; }
}

let singleton = null;
function getDocText() { if (!singleton) singleton = createDocText(); return singleton; }
/** enqueue(absPath): the hub-wide queue. Never throws. */
function enqueue(file) { try { return getDocText().enqueue(file); } catch { return false; } }

module.exports = { createDocText, enqueue, hasTextCopies, wanted, EXTS, OUT_DIR, MAX_BYTES, MAX_PAGES, FILE_TIMEOUT_MS, OCR_SCRIPT };
