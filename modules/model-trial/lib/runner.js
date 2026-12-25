'use strict';
// Runs the fixed task set against each model in sequence (never in parallel), plus speed, and writes a results JSON.
const fs = require('fs');
const path = require('path');
const { TASKS } = require('./tasks');
const { runTask } = require('./harness');
const { measureSpeed, gpuPeakMb } = require('./speed');
const providers = require('./providers');
const { SAMPLE_TOOLS, makeRecorder, MAX_SAMPLE_STEPS } = require('./samples');
const { splitSamples, SKIPPED_TEXT } = require('./seal');

// A picture the model would not take: the adapter cannot send images, an HTTP 400/422 that names images, or a reply that says so.
const IMAGE_ERR = /images can't be sent|(\b(400|422)\b[\s\S]*(image|vision|multimodal))|((image|vision|multimodal)[\s\S]*\b(400|422)\b)/i;
const IMAGE_REPLY = /\b(can(?:'|no)t|unable to|do(?:es)? not|don't|doesn't)\s+(?:see|view|process|read|take|accept|support|analy[sz]e)\s+(?:any\s+|the\s+|an?\s+)?(?:images?|pictures?|photos?|attachments?)|no (?:image|picture) (?:was|is|has been)? ?(?:attached|provided|visible)|text-only model/i;
const shortErr = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 100);

function safeName(s) { return String(s).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'model'; }

// Fresh scratch dir inside scratchRoot (an old one from a previous run is removed first; never outside scratchRoot).
function freshDir(scratchRoot, ...parts) {
  const root = path.resolve(scratchRoot);
  const dir = path.join(root, ...parts.map(safeName));
  if (!dir.startsWith(root + path.sep)) throw new Error('scratch path outside the scratch root');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// models: [{ id, label, vision }]; step: (modelId) => stepFn; only: task id or list of ids (optional).
// onTask: optional callback ({ model, task, status, ms, detail }) called right after each task finishes.
// opts for tests: now() (ms), sampler (GPU sampler), gpuIntervalMs, tasks (override task list), skipSpeed,
// cardFor(modelId) -> the UUID of the graphics card the model is set to, or null; loaderFor(modelId) -> { ensure(warm) } | null (default: providers.loadGuard, which asks the local proxy's /running).
// samples: [text] real requests of the owner, replayed after the tasks (see lib/samples.js); never counted in passes or the verdict.
async function runTrial({ models, step, outFile, scratchRoot, only, onTask, now = () => Date.now(), sampler, gpuIntervalMs, cardFor = () => null, tasks = TASKS, skipSpeed = false, docker, samples = [], beforeSample, sealSamples, loaderFor = (id) => providers.loadGuard(id) }) {
  const onlySet = only ? new Set([].concat(only)) : null;
  const results = { id: 'trial-' + now(), startedAt: new Date(now()).toISOString(), finishedAt: null, models: [] };
  const clock = { now };
  let sampleStop = null;   // first reason a sample was not allowed to go out; once set, no sample is sent on any model
  for (const model of models) {
    const entry = { id: model.id, label: model.label || model.id, vision: !!model.vision, tasks: [], speed: null, gpuPeakMb: null, cost: { inTokens: 0, outTokens: 0, steps: 0 }, loadMs: null, reloads: 0 };
    results.models.push(entry);
    let inner;
    try { inner = step(model.id); } catch (e) { inner = async () => { throw e; }; }
    let guard = null;
    try { guard = loaderFor(model.id) || null; } catch { guard = null; }
    let cur = null;   // the task record being run (null while measuring speed)
    // Before each step of a local model: is it loaded? If not, a 1-token warm-up is timed as load time and the step's own timings start after it.
    const stepFn = async (messages, tools, opts) => {
      let load = { loadMs: null, reloaded: false };
      if (guard) {
        try { load = await guard.ensure(() => inner(providers.WARM_MESSAGES, [], { maxTokens: 1, stepNo: 0 })); } catch { load = { loadMs: null, reloaded: false }; }
        if (typeof load.loadMs === 'number') {
          entry.loadMs = (entry.loadMs || 0) + load.loadMs;
          if (load.reloaded) entry.reloads++;
          if (cur) { cur.loadMs = (cur.loadMs || 0) + load.loadMs; if (load.reloaded) cur.reloads = (cur.reloads || 0) + 1; }
        }
      }
      let r = await inner(messages, tools, opts);
      entry.cost.steps++;
      if (r && r.usage) { entry.cost.inTokens += Number(r.usage.in) || 0; entry.cost.outTokens += Number(r.usage.out) || 0; }
      // A load the proxy did inside the step (its loading banner) adds to the guard's own measurement.
      const inStep = r && typeof r === 'object' && r.loadedInStep && Number.isFinite(r.loadMs) ? r.loadMs : null;
      if (inStep !== null) {
        entry.loadMs = (entry.loadMs || 0) + inStep; entry.reloads++;
        if (cur) { cur.loadMs = (cur.loadMs || 0) + inStep; cur.reloads = (cur.reloads || 0) + 1; }
      }
      if (r && typeof r === 'object' && (typeof load.loadMs === 'number' || inStep !== null)) r = { ...r, loadMs: (typeof load.loadMs === 'number' ? load.loadMs : 0) + (inStep || 0) };
      return r;
    };
    const work = async () => {
      for (const task of tasks) {
        if (onlySet && !onlySet.has(task.id)) continue;
        const t0 = now();
        const rec = { id: task.id, title: task.title, status: 'error', detail: '', metrics: {}, ms: 0, loadMs: null, reloads: 0, reply: '', steps: [] };
        entry.tasks.push(rec);
        cur = rec;
        try {
          if (task.requires === 'vision' && model.vision === false) {
            rec.status = 'skipped'; rec.detail = 'model does not support images';
          } else {
            const scratch = freshDir(scratchRoot, model.id, task.id);
            await task.setup(scratch);
            const res = await runTask({ task, step: stepFn, scratchDir: scratch, clock });
            rec.reply = typeof res.reply === 'string' ? res.reply : '';
            rec.steps = Array.isArray(res.stepLog) ? res.stepLog.slice(0, 200) : [];
            const noPicture = (why) => { rec.status = 'skipped'; rec.detail = 'this model did not accept a picture' + (why ? ' (' + shortErr(why) + ')' : ''); rec.metrics = {}; };
            const noText = !res.error && !res.stoppedAtMax && !String(res.finalText || '').trim();
            if (res.error && task.requires === 'vision' && IMAGE_ERR.test(res.error)) noPicture(res.error);
            else if (res.error) { rec.status = 'error'; rec.detail = res.error; rec.metrics = { steps: res.steps.length }; }
            else if (noText && res.finishReason === 'length') {
              rec.status = 'error';
              rec.detail = 'ran out of output room while thinking (' + (res.reasoningTokens || 0) + ' tokens)';
              rec.metrics = { steps: res.steps.length, finishReason: 'length', reasoningTokens: res.reasoningTokens || 0 };
            }
            else if (noText) { rec.status = 'fail'; rec.detail = 'empty reply'; rec.metrics = { steps: res.steps.length, finishReason: res.finishReason || null }; }
            else {
              const c = await task.check(res, scratch, { scratchRoot, docker });
              rec.status = c.skipped ? 'skipped' : c.error ? 'error' : c.pass ? 'pass' : 'fail';
              rec.detail = c.detail || '';
              rec.metrics = c.metrics || {};
              if (res.stoppedAtMax) rec.metrics.stoppedAtMax = true;
              if (task.requires === 'vision' && !c.pass && !c.skipped && IMAGE_REPLY.test(String(res.finalText || ''))) noPicture(res.finalText);
            }
          }
        } catch (e) {
          rec.status = 'error'; rec.detail = (e && e.message) || String(e);
        }
        cur = null;
        rec.ms = Math.max(0, now() - t0 - (rec.loadMs || 0));   // work time: model load is shown on its own
        if (typeof onTask === 'function') onTask({ model: model.id, task: task.id, status: rec.status, ms: rec.ms, detail: rec.detail });
      }
      // Real-work samples: replayed after the fixed tasks, same loop and same step function, every tool call recorded and not run. Never graded.
      if (samples.length) entry.samples = [];
      for (let i = 0; i < samples.length; i++) {
        const t0 = now();
        const rec = { n: i + 1, request: String(samples[i]).slice(0, 300), answer: '', calls: [], ms: 0, status: 'error', detail: '' };
        entry.samples.push(rec);
        // Checked right before EVERY sample goes out (an exception in the check counts as blocked).
        if (!sampleStop && typeof beforeSample === 'function') {
          try { sampleStop = beforeSample({ model: model.id, n: i + 1 }) || null; } catch { sampleStop = 'the check just before the sample could not be completed'; }
        }
        if (sampleStop) {
          rec.status = 'skipped'; rec.detail = sampleStop;
          if (typeof onTask === 'function') onTask({ model: model.id, task: 'sample-' + rec.n, status: 'skipped', ms: 0, detail: sampleStop });
          continue;
        }
        cur = rec;
        const recorder = makeRecorder();
        try {
          const res = await runTask({ task: { prompt: String(samples[i]), toolDefs: SAMPLE_TOOLS, exec: recorder.exec, maxSteps: MAX_SAMPLE_STEPS, maxTokens: 8192 }, step: stepFn, scratchDir: scratchRoot, clock });
          rec.answer = String(res.finalText || '').slice(0, 6000);
          rec.calls = recorder.calls;
          if (res.error) rec.detail = res.error;
          else { rec.status = 'answered'; rec.detail = res.stoppedAtMax ? 'stopped after ' + MAX_SAMPLE_STEPS + ' steps' : !rec.answer.trim() ? 'no text answer' : ''; }
        } catch (e) { rec.detail = (e && e.message) || String(e); rec.calls = recorder.calls; }
        cur = null;
        rec.ms = Math.max(0, now() - t0 - (rec.loadMs || 0));
        delete rec.loadMs; delete rec.reloads;
        if (typeof onTask === 'function') onTask({ model: model.id, task: 'sample-' + rec.n, status: rec.status, ms: rec.ms, detail: rec.detail });
      }
      if (!skipSpeed && (!onlySet || onlySet.has('speed'))) entry.speed = await measureSpeed(stepFn);
    };
    try {
      let card = null; try { card = cardFor(model.id) || null; } catch { card = null; }   // the tried model's own card (null: the card whose use grew most)
      const g = await gpuPeakMb(work, { sample: sampler, intervalMs: gpuIntervalMs, card });
      entry.gpuPeakMb = g.peakMb;
    } catch (e) {
      entry.error = (e && e.message) || String(e);
    }
  }
  if (sampleStop) results.samplesSkipped = sampleStop;
  results.finishedAt = new Date(now()).toISOString();
  // sealSamples(secret): given by run.js. The text of the samples (request, answer, detail, call arguments) is handed to it to be sealed and
  // the returned/written results keep only counts, status, times and tool names. Without it (direct use, tests) the results keep everything.
  let out = results;
  if (typeof sealSamples === 'function') {
    const { plain, secret } = splitSamples(results);
    out = plain;
    if (secret) {
      try { sealSamples(secret); } catch { out = { ...plain, samplesSkipped: SKIPPED_TEXT }; }
    }
  }
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  }
  return out;
}

module.exports = { runTrial };
