'use strict';
// MyMaestroNet, level "work": the six tools a linked install's request may use on the owning side, and the preparation of a
// work task. Every tool runs INSIDE the link's Docker box (lib/net/link-box, no network, only /work and /knowledge mounted):
// none of them touches a host path for link content. The share is checked live before each call.
//   link_bash {command, timeoutSec} | link_read {path} | link_write {path, content} | link_edit {path, old, new}
//   link_glob {pattern, path} | link_grep {pattern, path}

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { endedNote } = require('../box-exec');

const OUT_MAX = 64 * 1024;          // the text of one tool result
const BASH_MAX_SEC = 600;
const BASH_DEFAULT_SEC = 120;
const FILE_MAX = 4 * 1024 * 1024;   // link_edit and link_read: the file a tool reads whole
const KNOWLEDGE_MAX_BYTES = 200 * 1024 * 1024;
const KNOWLEDGE_MAX_ENTRIES = 64;
const KNOWLEDGE_MAX_FILES = 2000;
const KNOWLEDGE_MAX_NODES = 2000;   // files and folders together
const NO_LONGER = 'Error: this link can no longer use this agent.';
const DEFAULT_DATA = path.join(__dirname, '..', '..', 'data');

let boxOverride = null;   // tests only
/** The link box: lazy, so a hub without Docker never loads it for any other purpose. */
function linkBox() { return boxOverride || require('./link-box').getLinkBox(); }
function setBoxForTests(b) { boxOverride = b || null; }
const boxOf = (b) => (b && typeof b.exec === 'function' ? b : (b && b.box) || b);

const fail = (code, message) => Object.assign(new Error(message || code), { code });

/** A tool path -> the absolute path inside the box, or null. Relative paths are under /work; absolute ones must start with
 *  /work/ or /knowledge/. No NUL, never a leading '-'. '..' is resolved first, so it cannot climb out. */
function boxPath(p) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0') || p.startsWith('-')) return null;
  const abs = p.startsWith('/') ? path.posix.normalize(p) : path.posix.resolve('/work', p);
  const ok = (root) => abs === root || abs.startsWith(root + '/');
  return ok('/work') || ok('/knowledge') ? abs : null;
}
const writable = (abs) => abs === '/work' || abs.startsWith('/work/');
const cap = (s, n = OUT_MAX) => { const t = String(s == null ? '' : s); return t.length > n ? `${t.slice(0, n)}\n(output cut at ${n} bytes)` : t; };
// A result as text. The note of a command that was ended (time limit, too much output) goes on its own line after the final cap,
// so the cut never removes it; a code of null adds no exit line.
const shown = (r) => {
  const note = endedNote(r, { timeoutMs: r.timeoutMs, limit: '4 MB' });
  const out = [cap(r.stdout), cap(r.stderr)].filter(Boolean).join(r.stdout && r.stderr ? '\n' : '');
  const body = cap(`${out}${r.code ? `${out ? '\n' : ''}[exit code ${r.code}]` : ''}`);
  if (note) return body ? `${body}\n${note}` : note;
  return body || '(no output)';
};

/**
 * workTools({ name, box, access }) -> the six tools in the module-turn shape. access() is called before EVERY use and
 * returns { ok: true } or { refusal } (the share live: still level work, link active). box.exec(name, argv, opts), name
 * being the task's own container.
 */
function workTools({ name, linkId, box, access }) {
  const b = boxOf(box);
  const gate = () => { try { const a = access(); return a && a.ok ? null : ((a && a.refusal) || NO_LONGER); } catch { return NO_LONGER; } };
  const run = (argv, opts = {}) => b.exec(name || linkId, argv, { timeoutMs: 120000, ...opts });
  const guard = (fn) => async (a) => {
    const no = gate(); if (no) return no;
    try { return await fn(a || {}); } catch (e) { return `Error: ${cap((e && e.message) || 'the box could not run that', 500)}`; }
  };
  const need = (p, { forWrite = false } = {}) => {
    const abs = boxPath(p);
    if (!abs) return { err: 'Error: that path is not allowed. Use a path under /work (relative paths start there) or /knowledge.' };
    if (forWrite && !writable(abs)) return { err: 'Error: /knowledge is read-only.' };
    return { abs };
  };
  const writeFile = async (abs, content) => {
    const r = await run(['sh', '-c', 'umask 000; mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', abs], { input: String(content) });
    return r.code === 0 ? null : shown(r);
  };
  const props = (o, req) => ({ type: 'object', properties: o, required: req });
  return [
    { name: 'link_bash', description: 'Run a shell command in the closed box (no network). The working folder is /work.',
      parameters: props({ command: { type: 'string' }, timeoutSec: { type: 'number', description: 'Seconds, at most 600' } }, ['command']),
      handler: guard(async (a) => {
        if (typeof a.command !== 'string' || !a.command.trim() || a.command.includes('\0')) return 'Error: give the command to run.';
        const sec = Math.min(BASH_MAX_SEC, Math.max(1, Number(a.timeoutSec) || BASH_DEFAULT_SEC));
        return shown(await run(['sh', '-c', 'umask 000; eval "$1"', 'sh', a.command], { timeoutMs: sec * 1000 }));
      }) },
    { name: 'link_read', description: 'Read a text file in /work or /knowledge.',
      parameters: props({ path: { type: 'string' } }, ['path']),
      handler: guard(async (a) => {
        const p = need(a.path); if (p.err) return p.err;
        const r = await run(['cat', '--', p.abs]);
        return r.code === 0 ? (cap(r.stdout) || '(empty file)') : shown(r);
      }) },
    { name: 'link_write', description: 'Write a text file under /work (creates folders, replaces the file).',
      parameters: props({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
      handler: guard(async (a) => {
        const p = need(a.path, { forWrite: true }); if (p.err) return p.err;
        if (typeof a.content !== 'string' || a.content.length > FILE_MAX) return 'Error: the content must be text of at most 4 MB.';
        return (await writeFile(p.abs, a.content)) || `Wrote ${p.abs}`;
      }) },
    { name: 'link_edit', description: 'Replace one exact piece of text in a file under /work. The piece must occur exactly once.',
      parameters: props({ path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } }, ['path', 'old', 'new']),
      handler: guard(async (a) => {
        const p = need(a.path, { forWrite: true }); if (p.err) return p.err;
        if (typeof a.old !== 'string' || !a.old || typeof a.new !== 'string') return 'Error: give the text to replace (old) and its replacement (new).';
        const r = await run(['cat', '--', p.abs]);
        if (r.code !== 0) return shown(r);
        const text = r.stdout;
        if (text.length > FILE_MAX) return 'Error: that file is too large to edit.';
        const n = text.split(a.old).length - 1;
        if (n === 0) return 'Error: the text to replace was not found.';
        if (n > 1) return `Error: the text to replace occurs ${n} times; give more of it so it occurs once.`;
        const at = text.indexOf(a.old);
        return (await writeFile(p.abs, text.slice(0, at) + a.new + text.slice(at + a.old.length))) || `Edited ${p.abs}`;
      }) },
    { name: 'link_glob', description: 'List files whose path matches a pattern (for example **/*.md), under /work or /knowledge.',
      parameters: props({ pattern: { type: 'string' }, path: { type: 'string' } }, ['pattern']),
      handler: guard(async (a) => {
        const p = need(a.path || '/work'); if (p.err) return p.err;
        if (typeof a.pattern !== 'string' || !a.pattern || a.pattern.includes('\0')) return 'Error: give a pattern.';
        const re = require('./rules').globRe(a.pattern);
        const r = await run(['sh', '-c', 'cd "$1" && find . -type f 2>/dev/null | head -n 5000', 'sh', p.abs]);
        if (r.timedOut || r.overflow) {   // the matches so far (the last line may be cut off), never the raw listing
          const part = String(r.stdout || '').split('\n').slice(0, -1).map((l) => l.replace(/^\.\//, '')).filter((l) => l && re.test(l)).slice(0, 1000);
          return shown({ ...r, stdout: part.map((f) => path.posix.join(p.abs, f)).join('\n') });
        }
        if (r.code !== 0 && !r.stdout) return shown(r);
        const files = r.stdout.split('\n').map((l) => l.replace(/^\.\//, '')).filter((l) => l && re.test(l)).slice(0, 1000);
        return files.length ? cap(files.map((f) => path.posix.join(p.abs, f)).join('\n')) : '(no files)';
      }) },
    { name: 'link_grep', description: 'Search files under /work or /knowledge for a pattern (grep -rn).',
      parameters: props({ pattern: { type: 'string' }, path: { type: 'string' } }, ['pattern']),
      handler: guard(async (a) => {
        const p = need(a.path || '/work'); if (p.err) return p.err;
        if (typeof a.pattern !== 'string' || !a.pattern || a.pattern.includes('\0')) return 'Error: give a pattern.';
        const r = await run(['grep', '-rn', '--max-count=200', '-e', a.pattern, '--', p.abs]);
        if (r.code === 1 && !r.stdout) return '(no matches)';
        return shown(r);
      }) },
  ];
}

// ── the knowledge copy of one work task ──

const safeTask = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || Math.random().toString(36).slice(2, 10);
const linkRoot = (linkId, dataDir) => path.join(dataDir, 'net', 'links', linkId);

/** Walks one shared item with lstat only (nothing is copied). Appends { src, rel, dir, size, ino, mtimeMs } to plan.
 *  Throws work_failed on a symlink, a special file, a protected file, or when the totals pass the limits. */
function walkKnowledge(src, rel, plan, scope, rules, state) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) throw fail('work_failed', 'the knowledge set has a link');
  if (!st.isFile() && !st.isDirectory()) throw fail('work_failed', 'the knowledge set has a file that is not a plain file');
  // the real path (a symlinked parent folder shows up here) must stay under a root the share allows; judged lexically AND really
  let real = null; try { real = fs.realpathSync.native(src); } catch { real = null; }
  if (!real) throw fail('work_failed', 'the knowledge set has a file that could not be resolved');
  if (rules.protectedFile(src, scope) || rules.protectedFile(real, scope)) throw fail('work_failed', 'the knowledge set has a protected file');
  if (!state.roots.some((r) => real === r || real.startsWith(r + path.sep))) throw fail('work_failed', 'the knowledge set has a file outside the shared folders');
  if (++state.nodes > KNOWLEDGE_MAX_NODES) throw fail('work_failed', 'the knowledge set is too large');   // folders count too
  if (st.isDirectory()) {
    plan.push({ src, rel, dir: true });
    for (const n of fs.readdirSync(src)) walkKnowledge(path.join(src, n), path.join(rel, n), plan, scope, rules, state);
    return;
  }
  if (st.nlink !== 1) throw fail('work_failed', 'the knowledge set has a file with several names (hard links)');
  state.files++; state.bytes += st.size;
  if (state.files > KNOWLEDGE_MAX_FILES || state.bytes > KNOWLEDGE_MAX_BYTES) throw fail('work_failed', 'the knowledge set is too large');
  plan.push({ src, rel, dir: false, size: st.size, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs });
}

/** Copies one planned file by descriptor, never by path: opened without following a link, the opened file must be the very
 *  file the walk saw (same dev and ino), then read from that descriptor into a new file (wx, 0444). */
function copyEntry(e, to) {
  const O = fs.constants;
  let ifd = null, ofd = null;
  try {
    try { ifd = fs.openSync(e.src, O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK); }
    catch { throw fail('work_failed', 'a shared file changed while it was copied'); }
    const st = fs.fstatSync(ifd);
    if (!st.isFile() || st.dev !== e.dev || st.ino !== e.ino || st.size !== e.size) throw fail('work_failed', 'a shared file changed while it was copied');
    if (st.nlink !== 1) throw fail('work_failed', 'the knowledge set has a file with several names (hard links)');
    ofd = fs.openSync(to, 'wx', 0o444);
    const buf = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const n = fs.readSync(ifd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      if (total > e.size) throw fail('work_failed', 'a shared file changed while it was copied');
      let off = 0; while (off < n) off += fs.writeSync(ofd, buf, off, n - off);
    }
    const after = fs.fstatSync(ifd);
    if (total !== e.size || after.size !== e.size || st.mtimeMs !== e.mtimeMs || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw fail('work_failed', 'a shared file changed while it was copied');
  } finally {
    if (ifd !== null) try { fs.closeSync(ifd); } catch { /* closed */ }
    if (ofd !== null) try { fs.closeSync(ofd); } catch { /* closed */ }
  }
}

/** prepareKnowledge({ linkId, taskId, share, knowledge, dataDir }) -> { dir } (dir null for 'persona'). The whole tree is
 *  walked with lstat first; any symlink, special file, protected file, more than 64 items, more than 2000 files or 200 MB
 *  refuses the task and nothing is copied. Only then is each file copied (re-checked just before). 'full' is refused. */
function prepareKnowledge({ linkId, taskId, share, knowledge, dataDir = DEFAULT_DATA }, hooks = {}) {
  const rules = require('./rules');
  if (knowledge === 'full') throw fail('work_full_knowledge');
  if (knowledge !== 'set') return { dir: null };
  const items = Array.isArray(share && share.knowledgeSet) ? share.knowledgeSet : [];
  if (items.length > KNOWLEDGE_MAX_ENTRIES) throw fail('work_failed', `the knowledge set has more than ${KNOWLEDGE_MAX_ENTRIES} items`);
  let lf = null; try { lf = fs.realpathSync.native(linkRoot(linkId, dataDir)); } catch { lf = null; }
  const scope = { dataDir, linkRoot: lf };
  // the roots the look level confines to: the real paths of the shared items (never the link's own folder)
  const roots = rules.lookRoots({ linkId }, { dataDir, knowledgeSet: rules.knowledgeSetOf({ knowledgeSet: items }) }).roots.filter((r) => r !== lf);
  const plan = []; const state = { files: 0, bytes: 0, nodes: 0, roots };
  let i = 0;
  for (const src of rules.knowledgeSetOf({ knowledgeSet: items })) {
    try { fs.lstatSync(src); } catch (e) { if (e && e.code === 'ENOENT') continue; throw e; }   // a file that is gone is skipped
    i++;
    walkKnowledge(src, `${i}-${path.basename(src)}`, plan, scope, rules, state);
  }
  const dir = path.join(linkRoot(linkId, dataDir), `knowledge-${safeTask(taskId)}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  try {
    for (const e of plan) {
      const to = path.join(dir, e.rel);
      if (e.dir) { fs.mkdirSync(to, { recursive: true, mode: 0o755 }); fs.chmodSync(to, 0o755); continue; }
      if (typeof hooks.beforeCopy === 'function') hooks.beforeCopy(e);   // tests only: a swap between the walk and the copy
      copyEntry(e, to);
    }
    fs.chmodSync(dir, 0o755);
  } catch (e) { removeKnowledge(dir, linkId, dataDir); throw e; }
  return { dir };
}
/** Removes a task's knowledge copy (only a folder named knowledge-* directly under the link's folder). */
function removeKnowledge(dir, linkId, dataDir = DEFAULT_DATA) {
  if (!dir) return;
  const parent = linkRoot(linkId, dataDir);
  if (path.dirname(path.resolve(dir)) !== path.resolve(parent) || !path.basename(dir).startsWith('knowledge-')) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** The task's own container is removed (docker rm -f, verified); one retry, then it is logged. Never throws. */
async function endBox(box, name) {
  for (let n = 0; n < 2; n++) {
    try { await box.endTask(name); return true; } catch (e) { if (n) console.error(`[net] work box ${name} could not be removed: ${(e && e.message) || e}`); }
  }
  try { if (typeof box.keepPending === 'function') box.keepPending(name); } catch (e) { console.error(`[net] work box ${name} could not be kept for a retry: ${(e && e.message) || e}`); }
  return false;
}

/**
 * startWork({ net, share, access, dataDir }) -> { tools, cleanup, name }. Rejects with code 'work_unavailable' (no Docker or no
 * image) or 'work_full_knowledge'. Starts a fresh container for this task. cleanup() (idempotent, returns a promise) removes the
 * container and the knowledge copy: the caller runs it when the task ends, whatever the outcome. A refusal by access() (link
 * paused or removed, share narrowed) ends the container at once.
 */
async function startWork({ net, share, access, dataDir = DEFAULT_DATA }) {
  if (net.knowledge === 'full') throw fail('work_full_knowledge');
  const box = linkBox();
  let up = false;
  try { up = !!(await box.available()); } catch { up = false; }
  if (!up) throw fail('work_unavailable');
  const k = prepareKnowledge({ linkId: net.linkId, taskId: net.taskId, share, knowledge: net.knowledge, dataDir });
  const tag = typeof box.tagOf === 'function' ? box.tagOf(net.taskId) : crypto.createHash('sha256').update(String(net.taskId)).digest('hex').slice(0, 12);
  let started = null;
  try {
    started = await box.startTask(net.linkId, tag, k.dir ? { knowledgeDir: k.dir } : {});
  } catch (e) { removeKnowledge(k.dir, net.linkId, dataDir); throw fail('work_unavailable', (e && e.message) || 'the box did not start'); }
  let ended = null;
  const cleanup = () => {
    if (!ended) ended = (async () => { try { await endBox(box, started.name); } finally { removeKnowledge(k.dir, net.linkId, dataDir); } })();
    return ended;
  };
  const gated = () => { const a = access(); if (!a || !a.ok) cleanup(); return a; };
  return { tools: workTools({ name: started.name, linkId: net.linkId, box, access: gated }), cleanup, name: started.name };
}

/** The removal step 'files': every container labelled for the link (each removal checked), then its folder
 *  data/net/links/<id> (only that exact path, checked by realpath; it holds only the hub's knowledge copies). Throws on any failure. */
async function removeLinkFiles(linkId, dataDir = DEFAULT_DATA) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(String(linkId)) || String(linkId).includes('..')) throw new Error('bad link id');
  const base = path.join(dataDir, 'net', 'links');
  const dir = path.join(base, String(linkId));
  if (/^[a-z0-9-]{6,64}$/.test(String(linkId))) await linkBox().removeLink(linkId);   // an id the box never accepted has no box
  let real; try { real = fs.realpathSync.native(dir); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
  let baseReal; try { baseReal = fs.realpathSync.native(base); } catch { return; }
  if (path.dirname(real) !== baseReal || path.basename(real) !== String(linkId)) throw new Error('refusing to remove outside the links folder');
  fs.rmSync(real, { recursive: true, force: true });   // a failure throws, so the removal step is retried
}

module.exports = { copyEntry, walkKnowledge, workTools, boxPath, prepareKnowledge, removeKnowledge, startWork, removeLinkFiles, setBoxForTests, OUT_MAX };
