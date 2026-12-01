'use strict';
// Removing a link (ruling R17). lib/net/shares.js removeLink(linkId) is the one entry point: it makes the link 'removed' at
// once and durably (all access ends there), then runs the steps the MyMaestroNet packages registered here, in registration
// order. A step that fails is logged and kept in data/net/removal-pending.json; retryPending() runs it again at the next start
// (never skipped silently). A step is a function (linkId, link) that may return a promise.

const fs = require('fs');
const path = require('path');

const steps = [];   // [{ name, fn }] in registration order
let dirOverride = null;
const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'net');
const pendingFile = () => path.join(dirOverride || DEFAULT_DIR, 'removal-pending.json');
function setDirForTests(dir) { dirOverride = dir ? String(dir) : null; }
let log = (m) => console.log(m);
function setLogForTests(fn) { log = typeof fn === 'function' ? fn : (m) => console.log(m); }

/** onRemove(name, fn): register one removal step. A name registers once (a second registration replaces the function, keeps the place). */
function onRemove(name, fn) {
  const n = String(name || '').trim();
  if (!n || typeof fn !== 'function') throw new Error('onRemove needs a name and a function');
  const at = steps.findIndex((s) => s.name === n);
  if (at >= 0) steps[at].fn = fn; else steps.push({ name: n, fn });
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

module.exports = { onRemove, stepNames, runSteps, retryPending, setDirForTests, setLogForTests, clearForTests };
