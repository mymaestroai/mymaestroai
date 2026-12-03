'use strict';
// MyMaestroNet, level "work": the six tools a linked install's request may use on the owning side, and the preparation of a
// work task. Every tool runs INSIDE the link's Docker box (lib/net/link-box, no network, only /work and /knowledge mounted):
// none of them touches a host path for link content. The share is checked live before each call.
//   link_bash {command, timeoutSec} | link_read {path} | link_write {path, content} | link_edit {path, old, new}
//   link_glob {pattern, path} | link_grep {pattern, path}

const fs = require('fs');
const path = require('path');

const OUT_MAX = 64 * 1024;          // the text of one tool result
const BASH_MAX_SEC = 600;
const BASH_DEFAULT_SEC = 120;
const FILE_MAX = 4 * 1024 * 1024;   // link_edit and link_read: the file a tool reads whole
const KNOWLEDGE_MAX_BYTES = 50 * 1024 * 1024;
const KNOWLEDGE_MAX_FILES = 2000;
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
const shown = (r) => {
  const out = [cap(r.stdout), cap(r.stderr)].filter(Boolean).join(r.stdout && r.stderr ? '\n' : '');
  return cap(`${out}${r.code ? `${out ? '\n' : ''}[exit code ${r.code}]` : ''}`) || '(no output)';
};

/**
 * workTools({ linkId, box, access }) -> the six tools in the module-turn shape. access() is called before EVERY use and
 * returns { ok: true } or { refusal } (the share live: still level work, link active). box.exec(linkId, argv, opts).
 */
function workTools({ linkId, box, access, cwd = '/work' }) {
  const b = boxOf(box);
  const gate = () => { try { const a = access(); return a && a.ok ? null : ((a && a.refusal) || NO_LONGER); } catch { return NO_LONGER; } };
  const run = (argv, opts = {}) => b.exec(linkId, argv, { cwd, timeoutMs: 120000, ...opts });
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

/** Every symlink or special file under dir -> the first one found, else null. */
function oddEntry(dir, state = { files: 0, bytes: 0 }) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return { p, why: 'a link' };
    if (st.isDirectory()) { const o = oddEntry(p, state); if (o) return o; continue; }
    if (!st.isFile()) return { p, why: 'not a plain file' };
    state.files++; state.bytes += st.size;
    if (state.files > KNOWLEDGE_MAX_FILES || state.bytes > KNOWLEDGE_MAX_BYTES) return { p, why: 'too large' };
  }
  return null;
}
function openUp(dir) {   // the box user (not the hub's) reads the copy: folders 755, files 644
  fs.chmodSync(dir, 0o755);
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n); const st = fs.lstatSync(p);
    if (st.isDirectory()) openUp(p); else if (st.isFile()) fs.chmodSync(p, 0o644);
  }
}

/** prepareKnowledge({ linkId, taskId, share, knowledge, dataDir }) -> { dir } (dir null for 'persona'). Copies the share's
 *  knowledge set by plain copy (links are never followed; a link inside the set refuses the task). 'full' is refused. */
function prepareKnowledge({ linkId, taskId, share, knowledge, dataDir = DEFAULT_DATA }) {
  const rules = require('./rules');
  if (knowledge === 'full') throw fail('work_full_knowledge');
  if (knowledge !== 'set') return { dir: null };
  const dir = path.join(linkRoot(linkId, dataDir), `knowledge-${safeTask(taskId)}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  try {
    let lf = null; try { lf = fs.realpathSync.native(linkRoot(linkId, dataDir)); } catch { lf = null; }
    let i = 0;
    for (const src of rules.knowledgeSetOf(share)) {
      let st; try { st = fs.lstatSync(src); } catch { continue; }   // a file that is gone is skipped
      if (st.isSymbolicLink()) throw fail('work_failed', 'a shared item is a link');
      const real = fs.realpathSync.native(src);
      if (rules.protectedFile(real, { dataDir, linkRoot: lf })) continue;
      if (!st.isFile() && !st.isDirectory()) continue;
      i++;
      fs.cpSync(src, path.join(dir, `${i}-${path.basename(src)}`), { recursive: true, dereference: false, errorOnExist: true });
    }
    const odd = oddEntry(dir);
    if (odd) throw fail('work_failed', `the knowledge set has ${odd.why}`);
    openUp(dir);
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

/**
 * startWork({ net, share, access, dataDir }) -> { tools, cleanup }. Rejects with code 'work_unavailable' (no Docker or no
 * image) or 'work_full_knowledge'. The caller runs cleanup() when the task ends, whatever the outcome.
 */
async function startWork({ net, share, access, dataDir = DEFAULT_DATA }) {
  if (net.knowledge === 'full') throw fail('work_full_knowledge');
  const box = linkBox();
  let up = false;
  try { up = !!(await box.available()); } catch { up = false; }
  if (!up) throw fail('work_unavailable');
  const k = prepareKnowledge({ linkId: net.linkId, taskId: net.taskId, share, knowledge: net.knowledge, dataDir });
  try {
    await box.ensure(net.linkId, k.dir ? { knowledgeDir: k.dir } : {});
  } catch (e) { removeKnowledge(k.dir, net.linkId, dataDir); throw fail('work_unavailable', (e && e.message) || 'the box did not start'); }
  return { tools: workTools({ linkId: net.linkId, box, access }), cleanup: () => removeKnowledge(k.dir, net.linkId, dataDir) };
}

/** The removal step 'files': the link's box, then its folder data/net/links/<id> (only that exact path, checked by realpath). */
async function removeLinkFiles(linkId, dataDir = DEFAULT_DATA) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(String(linkId)) || String(linkId).includes('..')) throw new Error('bad link id');
  const base = path.join(dataDir, 'net', 'links');
  const dir = path.join(base, String(linkId));
  if (/^[a-z0-9-]{6,64}$/.test(String(linkId))) {   // an id the box never accepted has no box
    const box = linkBox();
    // the box's own files may belong to uid 10001: empty /work from inside first (fails harmlessly when there is no box)
    try { await box.exec(linkId, ['sh', '-c', 'find /work -mindepth 1 -delete']); } catch { /* ignore */ }
    await box.remove(linkId);   // always, even when the folder is already gone
  }
  let real; try { real = fs.realpathSync.native(dir); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
  let baseReal; try { baseReal = fs.realpathSync.native(base); } catch { return; }
  if (path.dirname(real) !== baseReal || path.basename(real) !== String(linkId)) throw new Error('refusing to remove outside the links folder');
  fs.rmSync(real, { recursive: true, force: true });   // a failure throws, so the removal step is retried
}

module.exports = { workTools, boxPath, prepareKnowledge, removeKnowledge, startWork, removeLinkFiles, setBoxForTests, OUT_MAX };
