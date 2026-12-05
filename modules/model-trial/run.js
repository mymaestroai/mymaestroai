'use strict';
// node run.js --models <id1>,<id2>[,...] [--labels a,b] [--vision <id>,...] (no effect: every model is tried with the picture task) [--agent <name>] [--out <file>] [--only <taskIds>] [--samples <file>] (a JSON list of the owner's own requests, replayed after the tasks; tools are never run)
// The first model is the baseline (the agent's current model), the rest are candidates. Sequential, one GPU at a time.
// Env (tests): MODEL_TRIAL_STUB=1 (scripted stand-in models, no network), MODEL_TRIAL_WAIT_MS (how long to wait for the graphics card).
// --gpu-locked is internal: the run is already inside the kernel-held GPU lock (see runLocked).
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { runTrial } = require('./lib/runner');
const { scorecardText } = require('./lib/scorecard');
const providers = require('./lib/providers');
const rules = require('./lib/rules');

const HOME = () => process.env.HOME || require('os').homedir();
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const GPU_LOCKED = '--gpu-locked';
// flock -E 75: "could not get the lock in time" (told apart from the trial's own exit 1).
// flock -F: no fork, so flock is REPLACED by the trial: a signal sent to the child reaches the trial itself (flock 2.39 otherwise forks and
// a killed flock leaves the trial running, still holding the lock).
const GIVE_UP_EXIT = 75;

function parseArgs(argv) {
  const o = { models: [], labels: [], vision: [], agent: null, out: null, only: null, samples: null, gpuLocked: false };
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
    else if (a === '--samples') o.samples = v();
    else if (a === GPU_LOCKED) o.gpuLocked = true;
    else throw new Error('unknown option ' + a);
  }
  if (!o.models.length) throw new Error('--models needs at least one model id');
  return o;
}

// ---- the one-GPU lock: a kernel-held flock(1) lock --------------------------------------------------
// The kernel drops the lock when the holder dies, so there is nothing stale to take over.
// -> exit code of the locked child; flock not installed: the trial is NOT started (exit 1).
const NO_FLOCK = 'This trial includes a local model and needs flock (util-linux) to keep one local-model trial at a time; it was not started.';
function runLocked(argv, { home, log, spawn, spawnSync, waitMs }) {
  const lockPath = path.join(home, 'gpu.lock');
  fs.mkdirSync(home, { recursive: true });
  const probe = spawnSync('flock', ['-n', lockPath, 'true']);
  if (probe && probe.error) {
    if (probe.error.code === 'ENOENT') { log(NO_FLOCK); return Promise.resolve(1); }
    throw probe.error;
  }
  if (probe && probe.status === 1) log('Waiting for the graphics card (one local-model trial at a time)...');
  const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('flock', ['-F', '-E', String(GIVE_UP_EXIT), '-w', String(waitSeconds), lockPath, process.execPath, __filename, ...argv, GPU_LOCKED], { stdio: 'inherit' });
    } catch (e) { reject(e); return; }
    const fwd = (sig) => () => { try { child.kill(sig); } catch { /* gone */ } };
    const h1 = fwd('SIGTERM'); const h2 = fwd('SIGINT');
    process.on('SIGTERM', h1); process.on('SIGINT', h2);
    const done = (fn) => { process.removeListener('SIGTERM', h1); process.removeListener('SIGINT', h2); fn(); };
    child.on('error', (e) => done(() => {
      if (e && e.code === 'ENOENT') { log(NO_FLOCK); resolve(1); } else reject(e);
    }));
    child.on('close', (code, signal) => done(() => {
      if (code === GIVE_UP_EXIT) { log('Gave up waiting for the graphics card after ' + Math.round(waitMs / 60000) + ' minutes.'); resolve(1); return; }
      resolve(code === null ? (signal === 'SIGINT' ? 130 : 143) : code);
    }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The samples file written by the plan: a JSON list of texts. An unreadable file means no samples (the trial still runs).
function readSamples(file) {
  if (!file) return [];
  try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()).slice(0, 5).map((x) => x.slice(0, 4000)) : []; } catch { return []; }
}

// The samples file holds the owner's own words: it is deleted as soon as it has been read (and again when the run ends).
function removeSamples(file) { if (!file) return; try { fs.unlinkSync(file); } catch { /* already gone */ } }

// The rule is checked again here, right before the first sample is replayed: what the plan saw may have changed since (the agent's
// model, keep-on-box, a team folder). -> plain reason when the samples must be dropped, else null. Same files, same lookup as index.js.
function recheckSamples(agentName, models, env = process.env) {
  const f = rules.dataFiles(env, __dirname);
  let agents = null, settings = null;
  try { agents = rules.readJson(f.agentsFile()); settings = rules.readJson(f.settingsFile()); } catch { /* unreadable */ }
  return rules.samplesBlockedReason({ agentName, baseline: models[0], models, agents, settings });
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

// deps (tests): { spawn, spawnSync } stand-ins for child_process.
async function main(argv, log = (s) => console.log(s), deps = {}) {
  let samplesFile = null;
  try { samplesFile = parseArgs(argv).samples; } catch { /* parseArgs below reports it */ }
  try { return await run(argv, log, deps); } finally { removeSamples(samplesFile); }
}
async function run(argv, log, deps) {
  const args = parseArgs(argv);
  const home = HOME();
  const stub = process.env.MODEL_TRIAL_STUB === '1';
  if (!stub) for (const m of args.models) providers.stepFor(m, { gateway: { chatCompletionStream() {}, parseSSEStream() {} }, claude() {}, codex() {} }); // refuse unusable ids before any work
  if (!args.gpuLocked && args.models.some((id) => providers.isLocalModel(id))) {
    const code = await runLocked(argv, {
      home, log, spawn: deps.spawn || childProcess.spawn, spawnSync: deps.spawnSync || childProcess.spawnSync,
      waitMs: num(process.env.MODEL_TRIAL_WAIT_MS, 2 * 3600 * 1000),
    });
    return code;
  }
  let samples = readSamples(args.samples);
  removeSamples(args.samples);
  let samplesSkipped = null;
  if (samples.length) {
    samplesSkipped = recheckSamples(args.agent, args.models);
    if (samplesSkipped) { samples = []; log('Real requests were not used: ' + samplesSkipped + '.'); }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = args.out || path.join(home, 'trials', stamp + '.json');
  const scratchRoot = path.join(home, 'scratch');
  // The vision task is tried for every model (--vision is accepted and does nothing): a model that cannot take a picture is shown as skipped.
  const models = args.models.map((id, i) => ({ id, label: args.labels[i] || id, vision: true }));
  // Never overwrite a finished result: reserve the name now (exclusive create).
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  try { fs.closeSync(fs.openSync(outFile, 'wx')); } catch (e) {
    if (e.code === 'EEXIST') throw new Error('A trial result with this name already exists: ' + outFile);
    throw e;
  }
  let finished = false;
  try {
    const base = stub ? stubStep : (id) => providers.stepFor(id);
    const results = await runTrial({
      models, step: base, loaderFor: stub ? () => null : undefined, outFile, scratchRoot, only: args.only || undefined, samples, now: () => Date.now(),
      onTask({ model, task, status, ms, detail }) {
        log('task ' + task + ' on model ' + model + ': ' + (status === 'pass' ? 'pass' : status) + ' (' + (ms / 1000).toFixed(1) + ' s)' + (status === 'pass' || !detail ? '' : ' - ' + String(detail).slice(0, 120)));
      },
    });
    if (args.agent) results.agent = args.agent;
    if (samplesSkipped) results.samplesSkipped = samplesSkipped;
    if (args.agent || samplesSkipped) fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
    for (const m of results.models) if (m.error) log('model ' + m.id + ': ' + m.error);
    log('RESULTS: ' + outFile);
    log(scorecardText(results));
    finished = true;
    return 0;
  } finally {
    if (!finished) { try { if (fs.statSync(outFile).size === 0) fs.unlinkSync(outFile); } catch { /* nothing to clean */ } }
  }
}

module.exports = { main, parseArgs, runLocked, stubStep, readSamples, recheckSamples };

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error('Trial failed: ' + ((e && e.message) || e)); process.exit(1); });
}
