'use strict';
// Model trial: MCP stdio server (newline-delimited JSON-RPC). Tools: plan, scorecard, list (read) and offer (write).
// It never switches a model: offer only sends the hub a proposal (hub/propose_model) and returns the hub's answer.
// Also answers the hub's admin-page actions (hub/action: list, scorecard).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { extractSamples } = require('./lib/samples');

const LOCAL_RE = /^(local|ninfer|ollama|lmstudio)\//;
const LINKED_RE = /^linked\//;
const HUB_TIMEOUT_MS = 20000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

class ToolError extends Error {}

const TOOLS = [
  { name: 'plan', description: 'Plan a model trial for an agent: checks, whether the GPU is busy, and the exact run_job command to start it. Refuses in plain words when the trial makes no sense.',
    inputSchema: { type: 'object', properties: {
      agent: { type: 'string', description: 'The agent whose model is compared.' },
      candidate: { type: 'string', description: 'The model to try, for example local/qwen3-30b.' },
      also: { type: 'array', items: { type: 'string' }, description: 'More candidate models to try in the same run.' },
      samples: { type: 'boolean', description: 'True when the run would include real samples of the agent\'s work.' } }, required: ['agent', 'candidate'] } },
  { name: 'scorecard', description: 'The scorecard of a finished trial: a fenced html block to put in the reply, and a plain text summary with the verdict.',
    inputSchema: { type: 'object', properties: { file: { type: 'string', description: 'The results file named in the plan (inside the trials folder).' } }, required: ['file'] } },
  { name: 'list', description: 'The last 20 trials: agent, models, verdict, date and file.', inputSchema: { type: 'object', properties: {} } },
  { name: 'offer', description: 'Propose a model switch to the owner after a trial the candidate passed. It does not switch anything.',
    inputSchema: { type: 'object', properties: { agent: { type: 'string' }, model: { type: 'string' }, file: { type: 'string' } }, required: ['agent', 'model', 'file'] } },
];

function isLocalModel(m) { return LOCAL_RE.test(String(m || '')); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function clean(s, n) { return String(s === undefined || s === null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n); }
function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) { return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; }
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,199}$/;
// One shell word in single quotes (a ' inside becomes '\'').
function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

// Where the hub's data folder is: an explicit variable, else the first folder above this module that holds agents.json
// (the install's data/ when the module runs from the source tree or from data/modules/<id>/pkg).
function findDataDir(env, here) {
  if (env.MODEL_TRIAL_DATA_DIR) return env.MODEL_TRIAL_DATA_DIR;
  let dir = here;
  for (let i = 0; i < 6; i++) {
    for (const c of [path.join(dir, 'data'), dir]) if (fs.existsSync(path.join(c, 'agents.json'))) return c;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.join(path.resolve(here, '..', '..'), 'data');
}

function createTrial({ env = process.env, here = __dirname, now = () => new Date(), write = (line) => process.stdout.write(line), spawnSync } = {}) {
  const home = env.HOME || require('os').homedir();
  let dataDirCache = null;
  const dataDir = () => dataDirCache || (dataDirCache = findDataDir(env, here));   // looked up only when a file is not given by the environment
  const trialsDir = path.join(home, 'trials');
  const lockFile = path.join(home, 'gpu.lock');
  const runJs = path.join(here, 'run.js');
  const runSync = spawnSync || require('child_process').spawnSync;
  const scorecardLib = () => require('./lib/scorecard');

  function agents() { const a = readJson(env.MODEL_TRIAL_AGENTS_FILE || path.join(dataDir(), 'agents.json')); return Array.isArray(a) ? a : []; }
  function keepOnBox() {
    const s = readJson(env.MODEL_TRIAL_SETTINGS_FILE || path.join(dataDir(), 'settings.json')) || {};
    const k = s.autoClassifier && s.autoClassifier.keepOnBox;
    return Array.isArray(k) ? k.map(String) : [];
  }
  // The agent's chat file folder (data/conversations); MODEL_TRIAL_HISTORY_DIR for tests.
  function historyDir() { return env.MODEL_TRIAL_HISTORY_DIR || path.join(dataDir(), 'conversations'); }
  // Sensitive = the agent record's own folder grants include a medical/ or legal/ team folder (the hub's rule: lib/tool-policy.js
  // teamFolderOf reads policy.roots against the hub home). Here a root whose last segment is medical or legal counts, as does a
  // team / teamFolder / category field that says so. Conservative: a false "sensitive" only keeps samples on local models.
  function teamFolderOf(ag) {
    const roots = ag && ag.policy && Array.isArray(ag.policy.roots) ? ag.policy.roots : [];
    for (const r of roots) { const m = /(?:^|[\\/])(medical|legal)[\\/]*$/i.exec(String(r)); if (m) return m[1].toLowerCase(); }
    for (const f of [ag && ag.teamFolder, ag && ag.team, ag && ag.category]) { const m = /^(medical|legal)$/i.exec(String(f || '').trim()); if (m) return m[1].toLowerCase(); }
    return /\b(medical|legal)\b/i.test(String((ag && ag.name) || '')) ? 'name' : null;
  }
  // The GPU lock is a kernel-held flock(1) lock: `flock -n <lock> true` exits 0 when free, 1 when held. No flock -> unknown.
  function gpuLock() {
    let r;
    try { r = runSync('flock', ['-n', lockFile, 'true']); } catch { return { held: false, unknown: true }; }
    if (!r || r.error) return { held: false, unknown: true };
    return { held: r.status === 1, unknown: r.status !== 0 && r.status !== 1 };
  }

  function insideTrials(file) {
    const f = String(file || '');
    if (!f || f.includes('\0')) throw new ToolError('Give the results file named in the plan.');
    const abs = path.resolve(trialsDir, f);
    let real = abs, base = trialsDir;
    try { real = fs.realpathSync(abs); } catch { /* checked below */ }
    try { base = fs.realpathSync(trialsDir); } catch { /* missing folder */ }
    if (!real.startsWith(base + path.sep) || !/\.json$/.test(real)) throw new ToolError('That file is not inside the trials folder.');
    if (!fs.existsSync(real)) throw new ToolError('That results file does not exist.');
    if (fs.statSync(real).size > MAX_FILE_BYTES) throw new ToolError('That results file is too large.');
    return real;
  }
  function loadResults(file) {
    const real = insideTrials(file);
    const r = readJson(real);
    if (!r || !Array.isArray(r.models)) throw new ToolError('That file is not a trial result.');
    return { real, results: r };
  }

  function plan(a = {}) {
    const agentName = String(a.agent || '').trim();
    const candidate = String(a.candidate || '').trim();
    const extra = Array.isArray(a.also) ? a.also.map((x) => String(x).trim()).filter(Boolean) : [];
    const ag = agents().find((x) => x && x.name === agentName);
    if (!agentName || !ag) throw new ToolError(`There is no agent called "${clean(agentName, 40)}".`);
    const current = String(ag.model || '');
    if (!current) throw new ToolError(`${agentName} has no model set, so there is nothing to compare with.`);
    if (LINKED_RE.test(current)) throw new ToolError(`${agentName} uses a linked model, which cannot be tried here.`);
    const all = [candidate, ...extra];
    for (const m of [current, ...all]) {
      if (!MODEL_ID_RE.test(m)) throw new ToolError('That model name has characters a model id never has.');
    }
    for (const m of all) {
      if (!/^[A-Za-z0-9._-]+\/[^\s,]+$/.test(m)) throw new ToolError(`"${clean(m, 60)}" is not a model I know: use the full name, such as local/model-name.`);
      if (LINKED_RE.test(m)) throw new ToolError(`"${clean(m, 60)}" is a linked model, which cannot be tried here.`);
      if (m === current) throw new ToolError(`${candidate === m ? 'The candidate' : '"' + clean(m, 60) + '"'} is the model ${agentName} already uses.`);
    }
    if (new Set(all).size !== all.length) throw new ToolError('The same model is named twice.');
    const models = [current, ...all];
    const samples = a.samples === true;
    const sensitive = keepOnBox().includes(agentName) || teamFolderOf(ag) !== null;
    if (samples && (sensitive || isLocalModel(current)) && models.some((m) => !isLocalModel(m))) throw new ToolError(`Samples of ${agentName}'s work stay on this computer: only local models can be tried with them.`);
    const lock = gpuLock();
    const needsGpu = models.some(isLocalModel);
    const hex = crypto.randomBytes(3).toString('hex');
    const trialId = `${agentName.replace(/[^A-Za-z0-9._-]+/g, '_')}-${stamp(now())}-${hex}`;
    const out = path.join(trialsDir, `${trialId}.json`);
    const argv = ['node', runJs, '--models', models.join(','), '--agent', agentName, '--out', out];
    let sampleCount = 0;
    let samplesFile = null;
    if (samples) {
      const found = extractSamples(path.join(historyDir(), `${path.basename(agentName)}.jsonl`));
      sampleCount = found.length;
      if (found.length) {
        samplesFile = path.join(trialsDir, `${trialId}.samples.json`);
        fs.mkdirSync(trialsDir, { recursive: true });
        fs.writeFileSync(samplesFile, JSON.stringify(found), { mode: 0o600 });
        fs.chmodSync(samplesFile, 0o600);
        argv.push('--samples', samplesFile);
      }
    }
    const command = argv.map(shq).join(' ');
    const checks = [
      `${agentName} uses ${current} today (the baseline).`,
      `Candidate${all.length > 1 ? 's' : ''}: ${all.join(', ')}.`,
      !samples ? 'No real samples of the agent\'s work are used.'
        : sampleCount ? `${sampleCount} recent request${sampleCount === 1 ? '' : 's'} you typed to ${agentName} ${sampleCount === 1 ? 'is' : 'are'} replayed on ${models.length === 2 ? 'both' : 'all'} models; their tools are not run.`
          : `No recent requests you typed to ${agentName} were found, so the run continues with 0 samples.`,
      'Vision: tried in the trial for every model; a model that does not accept a picture is shown as skipped.',
      needsGpu ? (lock.held ? 'The GPU is in use by another run: the trial waits for it to end.' : lock.unknown ? 'Whether the GPU is in use is unknown here (flock is missing).' : 'The GPU is free (one local-model trial at a time).') : 'No local model: the GPU is not needed.',
    ];
    return { ok: true, agent: agentName, current, candidates: all, models, samples: sampleCount, samples_file: samplesFile, vision: 'tried in the trial', gpuLockHeld: needsGpu && lock.held, gpuLockUnknown: needsGpu && !!lock.unknown, results_file: out, trialId, checks, command, argv,
      next: 'Start the command with run_job, then call model_trial__scorecard with the results file.' };
  }

  function summaryOf(file, r) {
    const { verdict } = scorecardLib();
    const v = verdict(r);
    return { file, id: r.id || null, agent: r.agent || null, models: r.models.map((m) => m.id), verdict: v.text, ready: v.ready, date: r.startedAt || null };
  }

  function scorecard(a = {}) {
    const { real, results } = loadResults(a.file);
    const lib = scorecardLib();
    return { ok: true, file: real, html: '```html\n' + lib.scorecardHtml(results, { agentLabel: results.agent || undefined }) + '\n```', summary: lib.scorecardText(results), verdict: lib.verdict(results).text };
  }

  function list() {
    let names = [];
    try { names = fs.readdirSync(trialsDir).filter((n) => /\.json$/.test(n)); } catch { return { ok: true, trials: [] }; }
    const rows = [];
    for (const n of names) {
      const file = path.join(trialsDir, n);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const r = readJson(file);
      if (!r || !Array.isArray(r.models)) continue;
      const s = summaryOf(file, r);
      rows.push({ ...s, agent: s.agent || n.replace(/-\d{8}-\d{4}(?:\d{2}-[0-9a-f]{6})?\.json$/, ''), _t: st.mtimeMs });
    }
    rows.sort((x, y) => y._t - x._t);
    return { ok: true, trials: rows.slice(0, 20).map(({ _t, ...r }) => r) };
  }

  // hub requests (JSON-RPC on stdout, the answer on stdin with the same id)
  const waiting = new Map();
  let seq = 0;
  const hub = {
    request(method, params, timeoutMs = HUB_TIMEOUT_MS) {
      const id = `hub-${++seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(new ToolError('The hub did not answer.')); }, timeoutMs);
        waiting.set(id, { resolve, timer });
        try { write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); } catch (e) { clearTimeout(timer); waiting.delete(id); reject(e); }
      });
    },
    onMessage(msg) {
      if (!msg || typeof msg !== 'object' || msg.method !== undefined || typeof msg.id !== 'string') return false;
      const w = waiting.get(msg.id);
      if (!w) return false;
      waiting.delete(msg.id); clearTimeout(w.timer);
      w.resolve(msg.error ? { ok: false, error: clean(msg.error.message, 200) || 'The hub refused.' } : (msg.result || { ok: false }));
      return true;
    },
  };

  async function offer(a = {}) {
    const agentName = String(a.agent || '').trim();
    const model = String(a.model || '').trim();
    const { real, results } = loadResults(a.file);
    if (results.agent && results.agent !== agentName) throw new ToolError(`That trial was for ${clean(results.agent, 40)}, not ${clean(agentName, 40)}.`);
    const cand = results.models.slice(1).find((m) => m.id === model);
    if (!cand) throw new ToolError(`${clean(model, 60)} was not a candidate in that trial.`);
    const { verdict } = scorecardLib();
    const v = verdict({ ...results, models: [results.models[0], cand] });
    if (!v.ready) throw new ToolError(`${clean(model, 60)} did not pass the trial, so I will not propose it. ${v.text}`);
    const answer = await hub.request('hub/propose_model', { agent: agentName, model, reason: v.text, evidence: real });
    return { ok: answer.ok !== false, proposed: true, hub: answer, note: 'This only proposes the switch. Nothing was changed.' };
  }

  async function callTool(name, args) {
    switch (name) {
      case 'plan': return plan(args);
      case 'scorecard': return scorecard(args);
      case 'list': return list();
      case 'offer': return offer(args);
      default: throw new ToolError('Unknown tool.');
    }
  }

  async function action(p = {}) {
    if (p.name === 'list') return list();
    if (p.name === 'scorecard') return scorecard(p.args || {});
    throw new ToolError('Unknown action.');
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    if (id === undefined || id === null) return null;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    switch (method) {
      case 'initialize': return reply({ protocolVersion: (params && params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'model-trial', version: '1.0.0' } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = params && params.name;
        if (!TOOLS.some((t) => t.name === name)) return error(-32602, 'Unknown tool.');
        try { return reply({ content: [{ type: 'text', text: JSON.stringify(await callTool(name, params.arguments || {})) }] }); }
        catch (e) { return reply({ isError: true, content: [{ type: 'text', text: e instanceof ToolError ? e.message : clean((e && e.message) || 'Something went wrong.', 200) }] }); }
      }
      case 'hub/action':
        try { return reply(await action(params)); }
        catch (e) { return error(-32000, e instanceof ToolError ? e.message : clean((e && e.message) || 'Something went wrong.', 200)); }
      default: return error(-32601, 'Method not found.');
    }
  }
  function onLine(line, out = write) {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (hub.onMessage(msg)) return;
    handle(msg).then((r) => { if (r) out(JSON.stringify(r) + '\n'); }).catch(() => {});
  }
  return { plan, scorecard, list, offer, callTool, action, handle, onLine, hub, paths: { home, dataDir, trialsDir, lockFile, runJs } };
}

function main() {
  const t = createTrial();
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) t.onLine(line); }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (require.main === module) main();

module.exports = { createTrial, TOOLS, ToolError, isLocalModel };
