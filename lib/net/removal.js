'use strict';
// Removing a link (ruling R17). lib/net/shares.js removeLink(linkId) is the one entry point: it makes the link 'removed' at
// once and durably (all access ends there), then runs the steps the MyMaestroNet packages registered here, in the fixed
// order ORDER. A step that fails is logged and kept in data/net/removal-pending.json; retryPending() runs it again at the next start
// (never skipped silently). A step is a function (linkId, link) that may return a promise.

const fs = require('fs');
const path = require('path');

const steps = [];   // [{ name, fn }], kept in ORDER (below); a name not listed there runs after the listed ones, in registration order
// The fixed order of a removal (ruling R17), whatever order the packages happen to load in: the connection and keys go first,
// then waiting and running requests, the link's conversation records, its share, its own agents, its account, and its files last.
const ORDER = Object.freeze(['connection', 'tasks', 'model-tasks', 'conversations', 'link-share', 'link-own-agents', 'link-account', 'files']);
const rank = (name) => { const i = ORDER.indexOf(name); return i < 0 ? ORDER.length : i; };
let dirOverride = null;
const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'net');
const pendingFile = () => path.join(dirOverride || DEFAULT_DIR, 'removal-pending.json');
function setDirForTests(dir) { dirOverride = dir ? String(dir) : null; }
/** The net folder (<data>/net) removals run against: a step derives its own files from it, so a test folder stays a test folder. */
function netDir() { return dirOverride || DEFAULT_DIR; }
let log = (m) => console.log(m);
function setLogForTests(fn) { log = typeof fn === 'function' ? fn : (m) => console.log(m); }

/** onRemove(name, fn): register one removal step. A name registers once (a second registration replaces the function, keeps the place). */
function onRemove(name, fn) {
  const n = String(name || '').trim();
  if (!n || typeof fn !== 'function') throw new Error('onRemove needs a name and a function');
  const at = steps.findIndex((s) => s.name === n);
  if (at >= 0) steps[at].fn = fn; else steps.push({ name: n, fn, seq: steps.length });
  steps.sort((a, b) => rank(a.name) - rank(b.name) || a.seq - b.seq);
}
function stepNames() { return steps.map((s) => s.name); }
function clearForTests() { steps.length = 0; }

function readPending() {
  try {
    const j = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'));
    return j && Array.isArray(j.pending) ? j.pending.filter((p) => p && typeof p.linkId === 'string' && typeof p.step === 'string') : [];
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw new Error(`Cannot read removal-pending.json (${e.message}); not changing it.`);
  }
}
function writePending(list) {
  const file = pendingFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify({ pending: list }, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

async function runOne(step, linkId, link) {
  try { await step.fn(linkId, link); return null; }
  catch (e) { return (e && e.message) || String(e); }
}

/** runSteps(linkId, link, onlyNames?) -> { failed: [{ step, error }] }. Records each failure for retryPending; clears a step that now worked. */
async function runSteps(linkId, link, onlyNames = null) {
  const failed = [];
  for (const s of steps.slice()) {
    if (onlyNames && !onlyNames.includes(s.name)) continue;
    const err = await runOne(s, linkId, link);
    if (err) { failed.push({ step: s.name, error: err }); log(`[net] removing link ${linkId}: step "${s.name}" failed (${err}); it runs again at the next start`); }
  }
  let list = readPending();
  const done = new Set(steps.filter((s) => !onlyNames || onlyNames.includes(s.name)).map((s) => s.name));
  list = list.filter((p) => !(p.linkId === linkId && done.has(p.step)));
  for (const f of failed) list.push({ linkId, step: f.step, error: String(f.error).slice(0, 300), at: new Date().toISOString() });
  if (failed.length || fs.existsSync(pendingFile())) writePending(list);
  return { failed };
}

/** retryPending(getLink) -> { retried, failed }: at the hub's start, run every step that failed earlier, for links still 'removed'. */
async function retryPending(getLink = (id) => require('./shares').getLink(id)) {
  const list = readPending();
  const byLink = new Map();
  for (const p of list) { if (!byLink.has(p.linkId)) byLink.set(p.linkId, []); byLink.get(p.linkId).push(p.step); }
  let retried = 0; const failed = [];
  for (const [linkId, names] of byLink) {
    const link = getLink(linkId);
    if (link && link.state !== 'removed') continue;   // a link that is not removed (cannot happen through removeLink) is left alone
    retried += names.length;
    const r = await runSteps(linkId, link, names);
    failed.push(...r.failed.map((f) => ({ linkId, ...f })));
  }
  return { retried, failed };
}

// The 'files' step (named in ORDER): every Docker container labelled mm.link=<id> (each removal checked), then the realpath-checked
// folder data/net/links/<id> (hub-owned knowledge copies only). It throws on any failure, so the step is retried. Lazy: nothing loads until a link is removed.
onRemove('files', (linkId) => require('./work-tools').removeLinkFiles(linkId, path.dirname(netDir())));

module.exports = { ORDER, onRemove, stepNames, runSteps, retryPending, setDirForTests, setLogForTests, clearForTests, netDir };
