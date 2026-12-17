'use strict';
/**
 * model-fetch.js — downloads model files from Hugging Face for the lead's local_model tool (action fetch).
 *
 * The files are fetched at a pinned revision (the commit sha read with the list; resolve/<sha>/<path>), only .gguf and .ninfer
 * (every one has a published SHA-256 it is checked against), never through a link, and a file that grows past its confirmed size is
 * stopped and its .part deleted.
 *
 * Two parts in one file:
 *   - helpers the tool uses BEFORE it shows its card: listRepo (the repository's file list, unauthenticated, from
 *     <base>/api/models/<repo>/tree/main: paths, sizes, lfs.oid = SHA-256) and pickFiles (which files, and why not);
 *   - the download script itself (node lib/model-fetch.js <spec.json>), run as a background job by lib/jobs. Plain Node
 *     https with Range: follows redirects (https only), writes <file>.part, resumes an existing .part, checks the
 *     SHA-256 after each file, deletes the .part on a bad hash and fails, renames to the final name only after the hash
 *     matches. User-Agent 'model-fetch/1.0' (nothing that names this install or its owner); no credentials are ever sent.
 *     It prints plain progress lines on stdout (the job's status line in Tasks) and an 'ETA: HH:MM' line.
 *
 * The spec file (JSON, written by the tool; it also carries what the hub registers when the job ends, see lib/model-files):
 *   { base, allowHttp, repo, revision, root, dest, files: [{ path, name, size, sha256 }] }   (root: the models folder; dest is inside it)
 * base is https://huggingface.co unless a test injects its own (then allowHttp may be true: http://127.0.0.1:<port>).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { mkdirSafe } = require('./model-files');

const DEFAULT_BASE = 'https://huggingface.co';
const USER_AGENT = 'model-fetch/1.0';
const SPACE_FACTOR = 1.05;          // free space must be at least the total size times this
const MAX_REDIRECTS = 8;
const MAX_TREE_PAGES = 30;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const MODEL_EXT_RE = /\.(gguf|ninfer)$/i;
const SHA_RE = /^[0-9a-f]{40}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// ── Tool-side helpers ─────────────────────────────────────────────────────────────────────────────────
function getLib(url, { headers = {}, timeout = 30000, allowHttp = false } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error(`not a URL: ${url}`)); }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return reject(new Error('only https is used'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...headers }, timeout }, (res) => resolve(res));
    req.on('timeout', () => req.destroy(new Error('the request timed out')));
    req.on('error', reject);
  });
}
function readBody(res, max = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    res.on('data', (c) => { n += c.length; if (n > max) { res.destroy(new Error('the answer is too large')); return; } chunks.push(c); });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}
/**
 * The repository's files (every folder), as [{ path, size, sha256|null }] with `.revision` = the commit sha they were listed at.
 * The revision is read once (<base>/api/models/<repo>/revision/main) and the tree is read AT that sha, so the sizes and hashes shown
 * on the card belong to exactly the commit the download later uses (resolve/<sha>/<path>). Unauthenticated. Throws a plain Error.
 */
async function listRepo(repo, { base = DEFAULT_BASE, allowHttp = false, timeout = 30000 } = {}) {
  if (!REPO_RE.test(String(repo || ''))) throw new Error('repo must look like owner/name (a Hugging Face repository)');
  const root = String(base).replace(/\/+$/, '');
  let rev;
  {
    let res;
    try { res = await getLib(`${root}/api/models/${repo}/revision/main`, { timeout, allowHttp }); } catch (e) { throw new Error(`could not read the file list of ${repo}: ${e.message}`); }
    if (res.statusCode === 404) { res.resume(); throw new Error(`${repo} was not found on Hugging Face (or it is private: only public repositories are fetched).`); }
    if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); throw new Error(`the file list of ${repo} answered HTTP ${res.statusCode}`); }
    try { rev = String(JSON.parse(await readBody(res)).sha || '').toLowerCase(); } catch (e) { throw new Error(`the revision of ${repo} could not be read (${e.message})`); }
    if (!SHA_RE.test(rev)) throw new Error(`the revision of ${repo} is not a commit id`);
  }
  let url = `${root}/api/models/${repo}/tree/${rev}?recursive=true`;
  const out = [];
  out.revision = rev;
  for (let page = 0; page < MAX_TREE_PAGES && url; page++) {
    let res;
    try { res = await getLib(url, { timeout, allowHttp }); } catch (e) { throw new Error(`could not read the file list of ${repo}: ${e.message}`); }
    if (res.statusCode === 404) { res.resume(); throw new Error(`${repo} was not found on Hugging Face (or it is private: only public repositories are fetched).`); }
    if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); throw new Error(`the file list of ${repo} answered HTTP ${res.statusCode}`); }
    let body; try { body = JSON.parse(await readBody(res)); } catch (e) { throw new Error(`the file list of ${repo} could not be read (${e.message})`); }
    if (!Array.isArray(body)) throw new Error(`the file list of ${repo} is not a list`);
    for (const f of body) {
      if (!f || f.type !== 'file' || typeof f.path !== 'string') continue;
      const oid = f.lfs && typeof f.lfs.oid === 'string' ? f.lfs.oid.toLowerCase() : null;
      out.push({ path: f.path, size: Number(f.lfs && f.lfs.size != null ? f.lfs.size : f.size) || 0, sha256: oid && /^[0-9a-f]{64}$/.test(oid) ? oid : null });
    }
    const link = String(res.headers.link || '');
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(link);
    url = m ? new URL(m[1], url).toString() : null;
  }
  return out;
}
const baseName = (p) => String(p).split('/').pop();
/** A name the hub writes as a single file name in the destination folder, or null when it cannot be one. */
function safeName(p) {
  const n = baseName(p);
  if (!n || n === '.' || n === '..' || n.startsWith('.') || /[\\/]/.test(n) || CONTROL_RE.test(n)) return null;
  return n;
}
const shardOf = (n) => /-(\d{5})-of-(\d{5})\.gguf$/i.exec(n);
/**
 * Which files to fetch: { files: [exact names] } or { quant: 'Q4_K_M' }. Only .gguf and .ninfer files (no README: every file
 * fetched has a published SHA-256 and is checked against it). A split file brings every part, and is refused when one is missing.
 * Returns { picked: [{ path, name, size, sha256 }], total } or { error } in plain words.
 */
function pickFiles(list, { files, quant } = {}) {
  const byPath = new Map(list.map((f) => [f.path, f]));
  let want = [];
  if (Array.isArray(files) && files.length) {
    for (const raw of files) {
      const name = String(raw || '').trim();
      if (!name) return { error: 'a file name is empty.' };
      if (!MODEL_EXT_RE.test(name)) return { error: `${name}: only .gguf and .ninfer files are fetched.` };
      const f = byPath.get(name) || (!name.includes('/') ? list.find((x) => x.path === name) : null);
      if (!f) return { error: `${name} is not in the repository.` };
      want.push(f);
    }
  } else if (quant) {
    const q = String(quant).trim().toLowerCase();
    if (!q || CONTROL_RE.test(q)) return { error: 'quant is empty.' };
    want = list.filter((f) => MODEL_EXT_RE.test(f.path) && baseName(f.path).toLowerCase().includes(q));
    if (!want.length) return { error: `no .gguf or .ninfer file in the repository has "${quant}" in its name.` };
  } else return { error: 'give either files (exact file names) or quant (a label such as Q4_K_M).' };
  want = [...new Map(want.map((f) => [f.path, f])).values()];
  if (!want.length) return { error: 'nothing matches.' };
  // a file in a shard set: every part comes along (an exact name given for one part still gets the others)
  for (const f of [...want]) {
    const m = shardOf(baseName(f.path));
    if (!m) continue;
    const stem = f.path.slice(0, f.path.length - baseName(f.path).length) + baseName(f.path).slice(0, -(`-${m[1]}-of-${m[2]}.gguf`).length);
    for (const g of list) {
      const gm = shardOf(baseName(g.path));
      if (gm && gm[2] === m[2] && g.path.startsWith(`${stem}-`) && g.path === `${stem}-${gm[1]}-of-${gm[2]}.gguf` && !want.includes(g)) want.push(g);
    }
  }
  // a split file needs every part 1..N: say which are missing before anything is shown
  const groups = new Map();
  for (const f of want) {
    const m = shardOf(baseName(f.path)); if (!m) continue;
    const stem = f.path.slice(0, f.path.length - (`-${m[1]}-of-${m[2]}.gguf`).length);
    groups.set(`${stem}|${m[2]}`, { stem, n: parseInt(m[2], 10), tail: m[2] });
  }
  for (const g of groups.values()) {
    const missing = [];
    for (let i = 1; i <= g.n && i <= 99999; i++) { const p = `${g.stem}-${String(i).padStart(5, '0')}-of-${g.tail}.gguf`; if (!byPath.has(p)) missing.push(baseName(p)); }
    if (missing.length) return { error: `${baseName(g.stem)} is a split file of ${g.n} parts, but the repository does not have ${missing.length === 1 ? 'part' : 'parts'} ${missing.join(', ')}: not fetched.` };
  }
  const picked = [];
  const seen = new Set();
  for (const f of want) {
    const name = safeName(f.path);
    if (!name) return { error: `${f.path}: not a plain file name.` };
    if (seen.has(name)) return { error: `two files in different folders are both called ${name}: give exact names.` };
    seen.add(name);
    if (!f.sha256) return { error: `${f.path} has no published SHA-256 on Hugging Face, so it cannot be checked: not fetched.` };
    if (!(f.size > 0)) return { error: `${f.path} has no published size: not fetched.` };
    picked.push({ path: f.path, name, size: f.size, sha256: f.sha256 });
  }
  return { picked, total: picked.reduce((a, f) => a + f.size, 0) };
}
/** Free bytes for a new file under dir (the nearest folder that exists), or null when it cannot be read. */
function freeBytesOf(dir) {
  let d = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    try {
      if (fs.statSync(d).isDirectory()) { const s = fs.statfsSync(d); return Number(s.bavail) * Number(s.bsize); }
    } catch { /* go up */ }
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return null;
}
const sizeText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`);

// ── The download ──────────────────────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** One GET, following redirects (https only; http only when allowed). Resolves the final response. */
function get(url, { headers, allowHttp, redirects = 0 }) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('not a URL')); }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return reject(new Error(`refused a non-https address (${u.protocol})`));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'user-agent': USER_AGENT, ...headers } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new Error('too many redirects'));
        let next; try { next = new URL(res.headers.location, u).toString(); } catch { return reject(new Error('a redirect to nowhere')); }
        return resolve(get(next, { headers, allowHttp, redirects: redirects + 1 }));
      }
      resolve(res);
    });
    req.setTimeout(60000, () => req.destroy(new Error('no data for 60 seconds')));
    req.on('error', reject);
  });
}
function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | NOFOLLOW });   // never through a link
    s.on('data', (c) => h.update(c)); s.on('error', reject); s.on('end', () => resolve(h.digest('hex')));
  });
}
const etaText = (ms) => { const d = new Date(Date.now() + ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/**
 * Downloads one file to dir/name (resuming dir/name.part). f: { path, name, size, sha256|null }. Resolves { skipped } when the
 * finished file is already there with the right hash. Throws a plain Error (the .part stays for a resume, except after a bad hash).
 * onBytes(totalBytesOfThisFile) is called as data arrives.
 */
async function downloadOne({ base, repo, revision, dir, f, allowHttp = false, onBytes = () => {}, onVerify = () => {}, retries = 4, retryMs = 2000 }) {
  const finalPath = path.join(dir, f.name), part = `${finalPath}.part`;
  if (!SHA_RE.test(String(revision || ''))) throw new Error('the download has no pinned revision (a commit id)');
  if (!f.sha256) throw new Error(`${f.name} has no published SHA-256, so it cannot be checked: not fetched`);
  const url = `${String(base).replace(/\/+$/, '')}/${repo}/resolve/${revision}/${f.path.split('/').map(encodeURIComponent).join('/')}`;
  const fst = lstatOf(finalPath);
  if (fst) {
    if (!fst.isFile()) throw new Error(`${f.name} is in the folder but is not a plain file (a link or a folder): not touched`);
    if (fst.size === f.size && (await sha256Of(finalPath)) === f.sha256) { onBytes(f.size); return { skipped: true }; }
    throw new Error(`${f.name} is already in the folder with different contents: not overwritten (remove it first)`);
  }
  const dropPart = () => { try { fs.unlinkSync(part); } catch { /* none */ } };
  const fatal = (msg) => { const err = new Error(msg); err.fatal = true; return err; };
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(retryMs * attempt);
    try {
      let have = 0;
      const pst = lstatOf(part);
      if (pst) {
        if (!pst.isFile()) throw fatal(`${f.name}.part is not a plain file (a link or a folder): not resumed, not touched`);
        have = pst.size;
      }
      if (have > f.size) { dropPart(); have = 0; }
      if (have < f.size) {
        const res = await get(url, { headers: have ? { range: `bytes=${have}-` } : {}, allowHttp });
        const cl = res.headers['content-length'] != null ? Number(res.headers['content-length']) : null;
        if (res.statusCode === 200) {
          have = 0;                                                  // the server ignored the Range: from the start
          if (cl != null && cl !== f.size) { res.destroy(); dropPart(); throw fatal(`${f.name}: the server announces ${cl} bytes but the confirmed size is ${f.size}: not downloaded`); }
        } else if (res.statusCode !== 206) { res.resume(); if (res.statusCode === 416) dropPart(); const err = new Error(`${f.name}: the server answered HTTP ${res.statusCode}`); err.fatal = res.statusCode === 404 || res.statusCode === 401 || res.statusCode === 403; throw err; }
        else {
          const cr = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(res.headers['content-range'] || ''));
          if (!cr || Number(cr[1]) !== have) { res.resume(); dropPart(); throw new Error(`${f.name}: the server resumed at the wrong place`); }
          if ((cr[3] !== '*' && Number(cr[3]) !== f.size) || Number(cr[2]) !== f.size - 1 || (cl != null && cl !== f.size - have)) { res.destroy(); dropPart(); throw fatal(`${f.name}: the server's Content-Range (${res.headers['content-range']}) disagrees with the confirmed size ${f.size}: the partial download was deleted`); }
        }
        await new Promise((resolve, reject) => {
          let fd;
          try {
            fd = fs.openSync(part, fs.constants.O_WRONLY | fs.constants.O_CREAT | NOFOLLOW | (have ? fs.constants.O_APPEND : fs.constants.O_TRUNC), 0o644);
            const ost = fs.fstatSync(fd);
            if (!ost.isFile()) throw fatal(`${f.name}.part is not a plain file: not written`);
            if (have && ost.size !== have) throw fatal(`${f.name}.part changed while it was being opened: not resumed`);
          } catch (e) { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } } res.destroy(); return reject(e.code === 'ELOOP' ? fatal(`${f.name}.part is a link: not written`) : e); }
          const out = fs.createWriteStream(part, { fd, autoClose: true });
          let n = have, over = false;
          res.on('data', (c) => {
            if (over) return;
            if (n + c.length > f.size) {                             // more bytes than the confirmed size: stop, delete, fail
              over = true; res.destroy(); out.destroy(); dropPart();
              return reject(fatal(`${f.name}: more bytes arrived than the confirmed size (${f.size}): the download was deleted`));
            }
            n += c.length; onBytes(n);
            if (!out.write(c)) { res.pause(); out.once('drain', () => res.resume()); }
          });
          res.on('end', () => { if (!over) out.end(); });
          res.on('error', (e) => { if (over) return; out.destroy(); reject(e); });
          res.on('aborted', () => { if (over) return; out.end(); reject(new Error('the connection dropped')); });
          out.on('error', reject);
          out.on('finish', resolve);
        });
      }
      const pst2 = lstatOf(part);
      if (!pst2 || !pst2.isFile()) throw new Error(`${f.name}: the partial file is not there`);
      if (pst2.size !== f.size) throw new Error(`${f.name}: ${pst2.size} of ${f.size} bytes arrived`);
      break;
    } catch (e) {
      if (e.fatal || attempt === retries) throw e;
    }
  }
  onVerify();
  const got = await sha256Of(part);
  if (got !== f.sha256) { dropPart(); throw new Error(`${f.name}: the SHA-256 does not match the published one (got ${got.slice(0, 12)}..., expected ${f.sha256.slice(0, 12)}...): the download was deleted`); }
  if (lstatOf(finalPath)) throw new Error(`${f.name} appeared in the folder while it was downloaded: not overwritten`);
  fs.renameSync(part, finalPath);
  return { skipped: false };
}
const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

/** Runs a whole spec; log(line) prints a progress line. Resolves { files, total }. */
async function runSpec(spec, { log = (l) => console.log(l), progressMs = 5000, retryMs } = {}) {
  if (!path.isAbsolute(String(spec.dest || ''))) throw new Error('the spec has no destination folder');
  const files = Array.isArray(spec.files) ? spec.files : [];
  if (!files.length) throw new Error('the spec lists no files');
  for (const f of files) if (!f || safeName(f.name) !== f.name || !MODEL_EXT_RE.test(f.name)) throw new Error(`refused file name: ${f && f.name}`);
  // the destination folder: with the models folder named in the spec (root), the folders between it and dest are made and checked one by
  // one (the models folder itself may be a link: resolved once; any link below it is refused); without root dest itself may not be a link
  let dir = path.resolve(String(spec.dest || ''));
  if (spec.root) {
    const root = path.resolve(String(spec.root));
    const rel = path.relative(root, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('the destination folder is not inside the models folder');
    let real; try { real = fs.realpathSync(root); } catch { throw new Error('the models folder is not there'); }
    try { dir = mkdirSafe(real, rel); } catch (e) { throw new Error(`the destination folder is refused: ${e.message}`); }
  } else {
    const st = lstatOf(dir);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error('the destination folder is a link or not a folder: refused');
    fs.mkdirSync(dir, { recursive: true });
  }
  log('Every file is checked against its published SHA-256 before it gets its final name');
  const total = files.reduce((a, f) => a + f.size, 0);
  let done = 0;
  let first = null;   // the first progress reading of this run (resumed bytes are not counted in the speed)
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    let last = 0;
    const base = done;
    const report = (n) => {
      const now = Date.now(), got = base + n;
      if (!first) first = { at: now, got };
      if (now - last < progressMs) return;
      last = now;
      const speed = now > first.at ? (got - first.got) / ((now - first.at) / 1000) : 0;
      // one line (the job's status line in Tasks is its last line): the file, the share done, the speed and when it should be over
      log(`Downloading ${f.name} (file ${i + 1} of ${files.length}): ${sizeText(got)} of ${sizeText(total)} (${Math.floor(100 * got / total)}%)${speed > 0 ? `, ${sizeText(speed)}/s` : ''}${speed > 1000 && total - got > 0 ? `, ETA: ${etaText((total - got) / speed * 1000)}` : ''}`);
    };
    log(`Starting ${f.name} (${sizeText(f.size)})`);
    const r = await downloadOne({ base: spec.base || DEFAULT_BASE, repo: spec.repo, revision: spec.revision, dir, f, allowHttp: spec.allowHttp === true, onBytes: report, onVerify: () => log(`Checking the SHA-256 of ${f.name}`), retryMs });
    done += f.size;
    log(r.skipped ? `${f.name} is already here and its SHA-256 matches` : `${f.name} done, SHA-256 matches`);
  }
  log(`Done: ${files.length} file${files.length === 1 ? '' : 's'}, ${sizeText(total)}, in ${dir}`);
  return { files: files.length, total };
}

if (require.main === module) {
  (async () => {
    const specFile = process.argv[2];
    let spec;
    try { spec = JSON.parse(fs.readFileSync(specFile, 'utf8')); } catch (e) { console.error(`model-fetch: cannot read the spec ${specFile}: ${e.message}`); process.exit(2); }
    try { await runSpec(spec); process.exit(0); }
    catch (e) { console.log(`model-fetch FAILED: ${e.message}`); process.exit(1); }
  })();
}

module.exports = { listRepo, pickFiles, freeBytesOf, runSpec, downloadOne, sha256Of, safeName, sizeText, DEFAULT_BASE, USER_AGENT, SPACE_FACTOR, REPO_RE, MODEL_EXT_RE };
