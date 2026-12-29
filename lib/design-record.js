'use strict';
// The design record of a project: a folder with overview.md, current.md, decisions.md and changes.md that a project's
// hand-offs share (behaviour change 'design-records'). This file makes it, tells whether it changed, and keeps the
// bookkeeping in the project's `design` field (lib/projects). The content of the files never leaves digests(): only their
// sha256 is compared.
//
//   project.design: null | { none: true } | { folder, at, custom, seed, mark, changedAt, remindedAt }
//   - seed: the digests when the record was made (or the custom folder was taken); mark: the digests at the last look;
//   - changedAt: when the record was first seen changed; remindedAt: when the one reminder was given (or no longer needed).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILES = ['overview.md', 'current.md', 'decisions.md', 'changes.md'];
const MAX_FILE = 1024 * 1024;

/** One line, no control characters, no | < > or backticks. */
function cleanTitle(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[|<>`]/g, '').replace(/\s+/g, ' ').trim();
  return s || 'Untitled';
}

function templates(title) {
  const t = cleanTitle(title);
  return {
    'overview.md': `# Overview: ${t}\n\n## Purpose\n[What this project is for, and who it is for.]\n\n## Parts\n[The parts it is made of, one line each.]\n\n## Where things are\n[Folders, files, repositories and addresses a newcomer needs.]\n\n## How to build and test it\n[The commands or steps that build it and check that it works.]\n`,
    'current.md': `# How it works now: ${t}\n\nMark each statement observed (seen working) or intended.\n\n## [Part]\n[Statements about this part, each marked observed or intended.]\n`,
    'decisions.md': `# Decisions: ${t}\n\nNewest last. Never rewrite an old entry: mark it replaced.\n\n| No. | Date | Decided by | Decision | Reason | Options turned down | Status | Replaced by |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n`,
    'changes.md': `# Changes: ${t}\n\nOne line per finished or rejected change.\n\n| Date | Change | Result | Hand-off |\n| --- | --- | --- | --- |\n`,
  };
}

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** sha256 hex of one file, or null: it must be a regular file with one link, at most 1 MB, never a link, never blocking. */
function digestOf(file) {
  let fd = null;
  try {
    const c = fs.constants;
    const pre = fs.lstatSync(file, { bigint: true });
    if (!pre.isFile() || pre.nlink !== 1n || pre.size > BigInt(MAX_FILE)) return null;
    fd = fs.openSync(file, c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(MAX_FILE) || !same(st, pre)) return null;
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (!n) break;
      off += n;
    }
    return crypto.createHash('sha256').update(buf.subarray(0, off)).digest('hex');
  } catch { return null; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } } }
}
/** { file: sha256 hex | null } for the four files of a folder. Never throws. */
function digests(folder) {
  const out = {};
  for (const f of FILES) out[f] = typeof folder === 'string' && path.isAbsolute(folder) ? digestOf(path.join(folder, f)) : null;
  return out;
}
/** The names whose digest differs; a file that disappeared or can't be read now is not "changed". */
function changedFiles(before, now) {
  const b = before && typeof before === 'object' ? before : {};
  const n = now && typeof now === 'object' ? now : {};
  return FILES.filter((f) => typeof n[f] === 'string' && n[f] !== (typeof b[f] === 'string' ? b[f] : null));
}
function exists(folder, f) { try { fs.lstatSync(path.join(folder, f)); return true; } catch { return false; } }

const REMINDER = (folder) => ` Its design record in ${folder} has not changed. If this work settled a decision or changed how something works, record it there now (decisions.md, current.md) and add a line to changes.md. This is the only reminder.`;

/** deps: { store (lib/projects), filesFolderFor(agent) -> path | null, mayUsePath(agent, realPath) -> boolean,
 *  runFolder (lib/hand-off-folder run), now, log }. */
function createDesignRecords({ store, filesFolderFor, mayUsePath, runFolder, now = Date.now, log = (...a) => console.warn('[design-record]', ...a) } = {}) {
  const run = runFolder || require('./hand-off-folder').run;
  const pending = new Map();   // project id -> the promise of the last call queued for it: the next call waits for it

  const save = (id, design) => store.update(id, { design });

  /** The answer for a project that has a folder: seen again now (changedAt set when it differs from the seed). */
  function describe(id, d) {
    const dg = digests(d.folder);
    const changed = changedFiles(d.seed, dg);
    let changedAt = d.changedAt;
    if (changed.length && !changedAt) { changedAt = now(); save(id, { ...d, changedAt }); }
    return { folder: d.folder, isNew: false, blank: !changedAt && !changed.length, custom: d.custom, missing: FILES.filter((f) => !exists(d.folder, f)) };
  }
  const hasChanged = (d) => !!(d && d.folder && (d.changedAt || changedFiles(d.seed, digests(d.folder)).length));

  async function make(id, p, agent) {
    let base;
    try {
      const f = filesFolderFor(p.lead || agent);
      base = f ? fs.realpathSync(f) : null;
      if (base && !fs.statSync(base).isDirectory()) base = null;
    } catch { base = null; }
    if (!base) return { error: 'No Files folder is set up for this project, so its design record could not be made.' };
    const slug = require('./hand-offs').slugify(p.title);
    const r = await run({ op: 'design', base, slug, files: templates(p.title) });
    if (!r || r.ok !== true || typeof r.name !== 'string') {
      log('could not make a design record:', r && r.message);
      return { error: 'The design record could not be made.' };
    }
    const folder = path.join(base, 'projects', r.name, 'design');
    const dg = digests(folder);
    const at = now();
    if (!save(id, { folder, at, custom: false, seed: dg, mark: dg, changedAt: null, remindedAt: null })) return { error: 'The design record was made but could not be saved on the project.' };
    // files the helper could not write: the folder is still the project's record; they are named, and counted as missing
    const failed = Array.isArray(r.failed) ? FILES.filter((f) => r.failed.includes(f)) : [];
    if (failed.length) {
      log('design record made without', failed.join(', '));
      return { folder, isNew: true, blank: true, custom: false, missing: FILES.filter((f) => dg[f] === null || failed.includes(f)), failed };
    }
    return { folder, isNew: true, blank: true, custom: false, missing: FILES.filter((f) => dg[f] === null) };
  }

  async function custom(id, p, agent, wanted, cur) {
    if (!path.isAbsolute(wanted)) return { error: 'The design folder must be a full path (starting with /).' };
    let real;
    try {
      real = fs.realpathSync(wanted);
      if (!fs.statSync(real).isDirectory()) return { error: `${wanted} is not a folder.` };
    } catch { return { error: `The design folder ${wanted} does not exist.` }; }
    let ok = false;
    try { ok = (await mayUsePath(agent, real)) === true; } catch { ok = false; }
    if (!ok) return { error: `You may not use ${wanted} as a design folder.` };
    if (cur && cur.folder === real) return describe(id, cur);
    if (hasChanged(cur)) return { error: `This project's design record in ${cur.folder} has changed, so it stays. Leave design out to keep using it.` };
    const dg = digests(real);
    const at = now();
    const any = FILES.some((f) => exists(real, f));
    if (!save(id, { folder: real, at, custom: true, seed: dg, mark: dg, changedAt: any ? at : null, remindedAt: null })) return { error: 'The design folder could not be saved on the project.' };
    return { folder: real, isNew: true, blank: !any, custom: true, missing: FILES.filter((f) => !exists(real, f)) };
  }

  async function ensureNow(id, { agent, design } = {}) {
    const p = store.get(id);
    if (!p) return null;
    const cur = p.design || null;
    const want = typeof design === 'string' ? design.trim() : '';
    if (!want) {
      if (cur && cur.none) return { none: true };
      if (cur && cur.folder) return describe(id, cur);
      return make(id, p, agent);
    }
    if (want.toLowerCase() === 'none') {
      if (hasChanged(cur)) return { error: `This project's design record in ${cur.folder} has changed, so it stays. It was not set to none.` };
      if (!(cur && cur.none) && !save(id, { none: true })) return { error: 'That could not be saved on the project.' };
      return { none: true };
    }
    return custom(id, p, agent, want, cur);
  }

  /** One call per project at a time: each call runs with its own options after the previous one for that project has
   *  settled (worked or failed) and gets its own answer. Other projects do not wait. */
  function ensure(projectId, opts) {
    const id = String(projectId || '');
    const prev = pending.get(id) || null;
    const pr = (async () => {
      if (prev) { try { await prev; } catch { /* its own caller got its answer */ } }
      try { return await ensureNow(id, opts); }
      catch (e) { log('design record:', e && e.message); return { error: 'The design record could not be made.' }; }
    })();
    pending.set(id, pr);
    const clear = () => { if (pending.get(id) === pr) pending.delete(id); };
    pr.then(clear, clear);
    return pr;
  }

  function folderOf(projectId) {
    const p = store.get(String(projectId || ''));
    return p && p.design && p.design.folder ? p : null;
  }
  function before(projectId) {
    const p = folderOf(projectId);
    return p ? digests(p.design.folder) : null;
  }
  function after(projectId, was) {
    const p = folderOf(projectId);
    if (!p) return null;
    const d = p.design;
    const dg = digests(d.folder);
    const changed = changedFiles(was && typeof was === 'object' ? was : d.seed, dg);
    if (changedFiles(d.seed, dg).length && !d.changedAt) save(p.id, { ...d, changedAt: now() });
    return { folder: d.folder, changed };
  }
  function reminder(projectId) {
    const p = folderOf(projectId);
    if (!p) return '';
    const d = p.design;
    const dg = digests(d.folder);
    if (changedFiles(d.mark, dg).length) {
      // looked at again and changed: a reminder is no longer needed
      save(p.id, { ...d, mark: dg, changedAt: d.changedAt || now(), remindedAt: d.remindedAt || now() });
      return '';
    }
    if (d.remindedAt !== null) return '';
    if (!save(p.id, { ...d, remindedAt: now() })) return '';
    return REMINDER(d.folder);
  }

  return { ensure, before, after, reminder };
}

module.exports = { FILES, MAX_FILE, templates, digests, changedFiles, createDesignRecords };
