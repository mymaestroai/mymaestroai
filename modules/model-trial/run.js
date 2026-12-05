'use strict';
// node run.js --models <id1>,<id2>[,...] [--labels a,b] [--vision <id>,...] [--agent <name>] [--out <file>] [--only <taskIds>]
// The first model is the baseline (the agent's current model), the rest are candidates. Sequential, one GPU at a time.
// Env (tests): MODEL_TRIAL_STUB=1 (scripted stand-in models, no network), MODEL_TRIAL_POLL_MS, MODEL_TRIAL_WAIT_MS.
const fs = require('fs');
const path = require('path');
const { runTrial } = require('./lib/runner');
const { scorecardText } = require('./lib/scorecard');
const providers = require('./lib/providers');

const HOME = () => process.env.HOME || require('os').homedir();
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

function parseArgs(argv) {
  const o = { models: [], labels: [], vision: [], agent: null, out: null, only: null };
  const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => { if (i + 1 >= argv.length) throw new Error('missing value for ' + a); return argv[++i]; };
    if (a === '--models') o.models = list(v());
    else if (a === '--labels') o.labels = list(v());
    else if (a === '--vision') o.vision = list(v());
    else if (a === '--agent') o.agent = v();
    else if (a === '--out') o.out = v();
    else if (a === '--only') o.only = list(v());
    else throw new Error('unknown option ' + a);
  }
  if (!o.models.length) throw new Error('--models needs at least one model id');
  return o;
}

// ---- the one-GPU lock -------------------------------------------------------------------------------
// pid is alive unless process.kill(pid, 0) fails with ESRCH; a live pid keeps the lock however old it is.
function pidGone(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
function lockIsStale(file) {
  let info = null;
  try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable */ }
  if (!info) return true;   // unreadable lock: no pid to protect
  return pidGone(info.pid);
}
// -> release function, or null when another live trial holds the lock.
function tryLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, start: Date.now() }));
      fs.closeSync(fd);
      let released = false;
      return () => {
        if (released) return; released = true;
        try { const cur = JSON.parse(fs.readFileSync(file, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(file); } catch { /* already gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!lockIsStale(file)) return null;
      try { fs.unlinkSync(file); } catch { /* someone else took it over */ }
    }
  }
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function acquireLock(file, { pollMs, waitMs, log }) {
  const t0 = Date.now();
  let told = false;
  for (;;) {
    const rel = tryLock(file);
    if (rel) return rel;
    if (!told) { log('Another trial of a local model is running; this one waits.'); told = true; }
    if (Date.now() - t0 + pollMs > waitMs) throw new Error('Gave up waiting for the other trial of a local model to finish.');
    await sleep(pollMs);
  }
}

// ---- stub (tests) -----------------------------------------------------------------------------------
// Scripted stand-in: a model id containing 'err' fails every step; any other answers with short plain text.
function stubStep(modelId) {
  return async () => {
    if (/err/i.test(modelId)) throw new Error('stub model failure');
    await sleep(1);
    return { text: 'stub answer', calls: [], usage: { in: 10, out: 5 }, firstTokenMs: 1, totalMs: 2 };
  };
}

async function main(argv, log = (s) => console.log(s)) {
  const args = parseArgs(argv);
  const home = HOME();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = args.out || path.join(home, 'trials', stamp + '.json');
  const scratchRoot = path.join(home, 'scratch');
  const visionSet = new Set(args.vision);
  const models = args.models.map((id, i) => ({ id, label: args.labels[i] || id, vision: visionSet.has(id) }));
  const stub = process.env.MODEL_TRIAL_STUB === '1';
  if (!stub) for (const m of models) providers.stepFor(m.id, { gateway: { chatCompletionStream() {}, parseSSEStream() {} }, claude() {}, codex() {} }); // refuse unusable ids before any work
  // Never overwrite a finished result: reserve the name now (exclusive create).
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  try { fs.closeSync(fs.openSync(outFile, 'wx')); } catch (e) {
    if (e.code === 'EEXIST') throw new Error('A trial result with this name already exists: ' + outFile);
    throw e;
  }
  let finished = false;

  let release = null;
  const onSignal = (code) => () => { if (release) release(); process.exit(code); };
  const h1 = onSignal(143); const h2 = onSignal(130);
  process.on('SIGTERM', h1); process.on('SIGINT', h2);
  try {
    if (models.some((m) => providers.isLocalModel(m.id))) {
      release = await acquireLock(path.join(home, 'gpu.lock'), {
        pollMs: num(process.env.MODEL_TRIAL_POLL_MS, 30000), waitMs: num(process.env.MODEL_TRIAL_WAIT_MS, 2 * 3600 * 1000),
        log,
      });
    }
    const clock = () => Date.now();
    const base = stub ? stubStep : (id) => providers.stepFor(id);
    const results = await runTrial({
      models, step: base, outFile, scratchRoot, only: args.only || undefined, now: clock,
      onTask({ model, task, status, ms, detail }) {
        log('task ' + task + ' on model ' + model + ': ' + (status === 'pass' ? 'pass' : status) + ' (' + (ms / 1000).toFixed(1) + ' s)' + (status === 'pass' || !detail ? '' : ' - ' + String(detail).slice(0, 120)));
      },
    });
    if (args.agent) { results.agent = args.agent; fs.writeFileSync(outFile, JSON.stringify(results, null, 2)); }
    for (const m of results.models) if (m.error) log('model ' + m.id + ': ' + m.error);
    log('RESULTS: ' + outFile);
    log(scorecardText(results));
    finished = true;
    return 0;
  } finally {
    if (!finished) { try { if (fs.statSync(outFile).size === 0) fs.unlinkSync(outFile); } catch { /* nothing to clean */ } }
    if (release) release();
    process.removeListener('SIGTERM', h1); process.removeListener('SIGINT', h2);
  }
}

module.exports = { main, parseArgs, tryLock, acquireLock, lockIsStale, stubStep };

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error('Trial failed: ' + ((e && e.message) || e)); process.exit(1); });
}
