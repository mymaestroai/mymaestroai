'use strict';
// Runs the fixed task set against each model in sequence (never in parallel), plus speed, and writes a results JSON.
const fs = require('fs');
const path = require('path');
const { TASKS } = require('./tasks');
const { runTask } = require('./harness');
const { measureSpeed, gpuPeakMb } = require('./speed');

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
// opts for tests: now() (ms), sampler (GPU sampler), gpuIntervalMs, tasks (override task list), skipSpeed.
async function runTrial({ models, step, outFile, scratchRoot, only, onTask, now = () => Date.now(), sampler, gpuIntervalMs, tasks = TASKS, skipSpeed = false, docker }) {
  const onlySet = only ? new Set([].concat(only)) : null;
  const results = { id: 'trial-' + now(), startedAt: new Date(now()).toISOString(), finishedAt: null, models: [] };
  const clock = { now };
  for (const model of models) {
    const entry = { id: model.id, label: model.label || model.id, vision: !!model.vision, tasks: [], speed: null, gpuPeakMb: null, cost: { inTokens: 0, outTokens: 0, steps: 0 } };
    results.models.push(entry);
    let inner;
    try { inner = step(model.id); } catch (e) { inner = async () => { throw e; }; }
    const stepFn = async (messages, tools, opts) => {
      const r = await inner(messages, tools, opts);
      entry.cost.steps++;
      if (r && r.usage) { entry.cost.inTokens += Number(r.usage.in) || 0; entry.cost.outTokens += Number(r.usage.out) || 0; }
      return r;
    };
    const work = async () => {
      for (const task of tasks) {
        if (onlySet && !onlySet.has(task.id)) continue;
        const t0 = now();
        const rec = { id: task.id, title: task.title, status: 'error', detail: '', metrics: {}, ms: 0, reply: '', steps: [] };
        entry.tasks.push(rec);
        try {
          if (task.requires === 'vision' && !model.vision) {
            rec.status = 'skipped'; rec.detail = 'model does not support images';
          } else {
            const scratch = freshDir(scratchRoot, model.id, task.id);
            await task.setup(scratch);
            const res = await runTask({ task, step: stepFn, scratchDir: scratch, clock });
            rec.reply = typeof res.reply === 'string' ? res.reply : '';
            rec.steps = Array.isArray(res.stepLog) ? res.stepLog.slice(0, 200) : [];
            if (res.error) { rec.status = 'error'; rec.detail = res.error; rec.metrics = { steps: res.steps.length }; }
            else {
              const c = await task.check(res, scratch, { scratchRoot, docker });
              rec.status = c.skipped ? 'skipped' : c.error ? 'error' : c.pass ? 'pass' : 'fail';
              rec.detail = c.detail || '';
              rec.metrics = c.metrics || {};
              if (res.stoppedAtMax) rec.metrics.stoppedAtMax = true;
            }
          }
        } catch (e) {
          rec.status = 'error'; rec.detail = (e && e.message) || String(e);
        }
        rec.ms = now() - t0;
        if (typeof onTask === 'function') onTask({ model: model.id, task: task.id, status: rec.status, ms: rec.ms, detail: rec.detail });
      }
      if (!skipSpeed && (!onlySet || onlySet.has('speed'))) entry.speed = await measureSpeed(stepFn);
    };
    try {
      const g = await gpuPeakMb(work, { sample: sampler, intervalMs: gpuIntervalMs });
      entry.gpuPeakMb = g.peakMb;
    } catch (e) {
      entry.error = (e && e.message) || String(e);
    }
  }
  results.finishedAt = new Date(now()).toISOString();
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  }
  return results;
}

module.exports = { runTrial };
