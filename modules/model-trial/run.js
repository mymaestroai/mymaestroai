'use strict';
// node run.js --models <id1>,<id2>[,...] [--labels a,b] [--vision <id>,...] (no effect: every model is tried with the picture task) [--agent <name>] [--out <file>] [--only <taskIds>] [--samples <file>] (the planned file of the owner's own requests, only from the add-on's own trials folder, replayed after the tasks; tools are never run)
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
const seal = require('./lib/seal');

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

// The samples file written by the plan: { v: 1, trialId, agent, ownerId, baseline, models, fingerprint, texts }. Anything else
// (a bare list, a missing field) is not the file this trial planned.
const NOT_PLANNED = 'the samples file was not the one this trial planned';
const CHANGED = 'the agent or the trial changed after these requests were chosen';
function parsePlanned(raw) {
  let d;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || typeof d !== 'object' || Array.isArray(d) || d.v !== 1) return null;
  if (typeof d.trialId !== 'string' || typeof d.agent !== 'string' || typeof d.ownerId !== 'string' || typeof d.baseline !== 'string' || typeof d.fingerprint !== 'string') return null;
  if (!Array.isArray(d.models) || !d.models.every((m) => typeof m === 'string') || !Array.isArray(d.texts)) return null;
  return { ...d, texts: d.texts.filter((x) => typeof x === 'string' && x.trim()).slice(0, 5).map((x) => x.slice(0, 4000)) };
}

// The add-on's own trials folder, derived the way the hub derives the add-on's home (lib/modules/index.js:110 dataHome =
// <data>/modules/<id>/home, lib/modules/mcp-guard.js:39 home = DATA/<id>/home, which the server gets as HOME), from the data folder
// found by findDataDir; never from this process's HOME or from the command's paths. null when that cannot be worked out.
const MODULE_ID = 'model-trial';
function trustedHome(env = process.env) {
  try {
    const dd = rules.findDataDir(env, __dirname);
    if (!dd || !path.isAbsolute(path.resolve(dd))) return null;
    return path.join(path.resolve(dd), 'modules', MODULE_ID, 'home');
  } catch { return null; }
}
function trustedTrialsDir(env = process.env) {
  const h = trustedHome(env);
  return h ? path.join(h, 'trials') : null;
}

// The only samples file this run may touch: <trusted trials>/<trialId>.samples.json, where --out is <trusted trials>/<trialId>.json.
// Anything else is never read and never deleted. -> { trialId, file, trusted } or null.
function plannedSamplesPath(samples, out, env = process.env) {
  if (!samples || !out) return null;
  const trusted = trustedTrialsDir(env);
  if (!trusted) return null;
  const o = path.resolve(out);
  const base = path.basename(o);
  if (!/\.json$/.test(base)) return null;
  const trialId = base.slice(0, -5);
  if (!/^[A-Za-z0-9._-]+$/.test(trialId)) return null;
  if (o !== path.join(trusted, trialId + '.json')) return null;
  const s = path.resolve(samples);
  if (s !== path.join(trusted, trialId + '.samples.json')) return null;
  try { if (!fs.lstatSync(s).isFile()) return null; } catch { return null; }
  return { trialId, file: s, trusted };
}

// Claim the planned file: move it into a private folder made inside the trials folder, read it there, and always remove that folder.
// Only the process that claimed anything removes anything. -> the parsed samples document, or null (nothing claimed / not the planned shape).
function claimSamples(planned) {
  let claimDir = null;
  try {
    claimDir = fs.mkdtempSync(path.join(planned.trusted, '.claim-'));
    const claimed = path.join(claimDir, 'samples.json');
    fs.renameSync(planned.file, claimed);
    return parsePlanned(fs.readFileSync(claimed, 'utf8'));
  } catch { return null; } finally {
    if (claimDir) { try { fs.rmSync(claimDir, { recursive: true, force: true }); } catch { /* nothing more to do */ } }
  }
}

// The rule is checked again right before EVERY sample is replayed: what the plan saw may have changed since (the agent's model,
// keep-on-box, a team folder, the agent's owner, the trial itself). Re-reads both files each time. -> plain reason when the samples
// must stop, else null. Any failure of the check itself counts as blocked. `plan`: { trialId, doc } (the claimed document).
function recheckSamples(agentName, models, plan, env = process.env) {
  try {
    const f = rules.dataFiles(env, __dirname);
    const agents = rules.readJson(f.agentsFile());
    const settings = rules.readJson(f.settingsFile());
    const why = rules.samplesBlockedReason({ agentName, baseline: models[0], models, agents, settings });
    if (why) return why;
    const ag = agents.find((x) => x && x.name === agentName);
    if (rules.ownerIdOf(ag) !== 'owner') return `${agentName} no longer belongs to you (samples are only taken from your own agents)`;
    const d = plan && plan.doc;
    const same = d && d.trialId === plan.trialId && d.agent === agentName && Array.isArray(d.models) && d.models.length === models.length && d.models.every((m, i) => m === models[i])
      && d.baseline === models[0] && d.ownerId === 'owner' && rules.ownerIdOf(ag) === d.ownerId
      && rules.agentFingerprint(ag, rules.keepOnBoxOf(settings).includes(agentName)) === d.fingerprint;
    if (!same) return CHANGED;
    return null;
  } catch { return 'the agent list or the settings could not be read just before the sample'; }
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

// The graphics card a local model is set to in the hub's registry (data/local-models.json, next to agents.json and settings.json), or null:
// then the card whose memory use grew most during the model's run counts as its card.
function cardForModel(modelId, env = process.env) {
  try { return rules.cardOfModel(modelId, rules.readJson(rules.dataFiles(env, __dirname).localModelsFile())); } catch { return null; }
}

// deps (tests): { spawn, spawnSync } stand-ins for child_process.
async function main(argv, log = (s) => console.log(s), deps = {}) {
  return run(argv, log, deps);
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
  let samples = [];
  let samplesSkipped = null;
  let plan = null;
  let publicPem = null;
  let sealedFile = null;
  if (args.samples) {
    // Only the process that runs the trial (the --gpu-locked child when a local model is involved) claims the file.
    const planned = plannedSamplesPath(args.samples, args.out);
    if (!planned) { samplesSkipped = NOT_PLANNED; log('Real requests were not used: ' + samplesSkipped + '.'); }
    else {
      const doc = claimSamples(planned);
      if (!doc) { samplesSkipped = NOT_PLANNED; log('Real requests were not used: ' + samplesSkipped + '.'); }
      else {
        // The text of the requests and answers is sealed with the add-on's PUBLIC key (<trusted home>/keys/samples-public.pem) and written to
        // <trusted trials>/<trialId>.samples.sealed; the results file keeps counts only. No usable public key: nothing is replayed, nothing is written in plain.
        // (The plain input file <trialId>.samples.json lived only from the plan until the claim above, and is already removed.)
        const home = trustedHome();
        publicPem = home ? seal.readPublicKey(home) : null;
        if (!publicPem) { samplesSkipped = seal.SKIPPED_TEXT; log('Real requests were not used: ' + samplesSkipped + '.'); }
        else { samples = doc.texts; plan = { trialId: planned.trialId, doc }; sealedFile = seal.sealedPathOf(planned.trusted, planned.trialId); }
      }
    }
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
      models, step: base, loaderFor: stub ? () => null : undefined, cardFor: stub ? undefined : cardForModel, outFile, scratchRoot, only: args.only || undefined, samples, beforeSample: () => recheckSamples(args.agent, args.models, plan),
      sealSamples: plan ? (secret) => seal.writeSealed(sealedFile, publicPem, plan.trialId, secret) : undefined, now: () => Date.now(),
      onTask({ model, task, status, ms }) {
        log('task ' + task + ' on model ' + model + ': ' + (status === 'pass' ? 'pass' : status) + ' (' + (ms / 1000).toFixed(1) + ' s)');
      },
    });
    if (args.agent) results.agent = args.agent;
    if (samplesSkipped) results.samplesSkipped = samplesSkipped;
    if (args.agent || results.samplesSkipped) fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
    for (const m of results.models) if (m.error) log('model ' + m.id + ': failed (details are on the Try a model page)');
    log('RESULTS: ' + outFile);
    log(scorecardText(results));
    finished = true;
    return 0;
  } finally {
    if (!finished) { try { if (fs.statSync(outFile).size === 0) fs.unlinkSync(outFile); } catch { /* nothing to clean */ } }
  }
}

module.exports = { cardForModel, main, parseArgs, runLocked, stubStep, recheckSamples, plannedSamplesPath, claimSamples, trustedTrialsDir, trustedHome };

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error('Trial failed: ' + ((e && e.message) || e)); process.exit(1); });
}
