'use strict';
// Shared by index.js (plan) and run.js (the re-check just before the first sample): where the hub's data files are, and the rule
// for when real samples of an agent's work may be replayed. Pure functions plus two file readers; no hub code is loaded.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCAL_RE = /^(local|ninfer|ollama|lmstudio)\//;
const isLocalModel = (m) => LOCAL_RE.test(String(m || ''));
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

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
// The two files, looked up the same way everywhere (the environment may name each one for tests).
function dataFiles(env, here) {
  let dd = null;
  const dir = () => dd || (dd = findDataDir(env, here));
  return {
    agentsFile: () => env.MODEL_TRIAL_AGENTS_FILE || path.join(dir(), 'agents.json'),
    settingsFile: () => env.MODEL_TRIAL_SETTINGS_FILE || path.join(dir(), 'settings.json'),
    localModelsFile: () => env.MODEL_TRIAL_LOCAL_MODELS_FILE || path.join(dir(), 'local-models.json'),
    historyDir: () => env.MODEL_TRIAL_HISTORY_DIR || path.join(dir(), 'conversations'),
    dataDir: dir,
  };
}

function keepOnBoxOf(settings) {
  const k = settings && settings.autoClassifier && settings.autoClassifier.keepOnBox;
  return Array.isArray(k) ? k.map(String) : [];
}

// Sensitive = the agent record's own folder grants include a medical/ or legal/ team folder (the hub's rule: lib/tool-policy.js
// teamFolderOf reads policy.roots against the hub home). Here a root whose last segment is medical or legal counts, as does a
// team / teamFolder / category field that says so. Conservative: a false "sensitive" only keeps samples on local models.
function teamFolderOf(ag) {
  const roots = ag && ag.policy && Array.isArray(ag.policy.roots) ? ag.policy.roots : [];
  for (const r of roots) { const m = /(?:^|[\\/])(medical|legal)[\\/]*$/i.exec(String(r)); if (m) return m[1].toLowerCase(); }
  for (const f of [ag && ag.teamFolder, ag && ag.team, ag && ag.category]) { const m = /^(medical|legal)$/i.exec(String(f || '').trim()); if (m) return m[1].toLowerCase(); }
  return /\b(medical|legal)\b/i.test(String((ag && ag.name) || '')) ? 'name' : null;
}

// The id the hub writes as `user` on a line this agent's owner typed (lib/sdk-chat.js lineUserOf). Convention: 'owner' = the install
// owner, with or without accounts; a member's line carries their account id. agents.json marks a member's agent with `owner` (a user id, lib/agents.js: "absent =
// infrastructure"): that id. An agent with no `owner` is the hub owner's: 'owner'. An `owner` that is not a usable id -> null.
function ownerIdOf(ag) {
  if (!ag || typeof ag !== 'object') return null;
  const o = ag.owner;
  if (o === undefined || o === null || o === '') return 'owner';
  if (typeof o !== 'string' && typeof o !== 'number') return null;
  const s = String(o).trim();
  return s ? s.slice(0, 80) : null;
}

// What the plan saw of the agent, as one hash: name, owner, folder grants, keep-on-box (a boolean at that time) and team folder.
// run.js compares it with the agent's record right before every sample: any change means the samples were chosen for another agent.
function agentFingerprint(ag, keepOnBox) {
  const a = ag || {};
  return crypto.createHash('sha256').update(JSON.stringify({ name: a.name, owner: a.owner ?? null, roots: (a.policy && a.policy.roots) || [], keepOnBox: !!keepOnBox, team: teamFolderOf(a) })).digest('hex');
}

// Why samples must NOT be replayed now, in plain words, or null when they may be. agents / settings: the parsed files (null = unreadable).
function samplesBlockedReason({ agentName, baseline, models, agents, settings }) {
  if (!Array.isArray(agents) || !settings || typeof settings !== 'object' || Array.isArray(settings)) return 'the agent list or the settings could not be read just before the run';
  const ag = agents.find((x) => x && x.name === agentName);
  if (!ag) return `${agentName ? 'the agent "' + String(agentName).slice(0, 40) + '"' : 'the agent'} is not known any more`;
  if (String(ag.model || '') !== String(baseline || '')) return `${agentName} no longer uses ${baseline} (it changed after the plan)`;
  const sensitive = keepOnBoxOf(settings).includes(agentName) || teamFolderOf(ag) !== null;
  if ((sensitive || isLocalModel(ag.model)) && (models || []).some((m) => !isLocalModel(m))) return `${agentName}'s work must stay on this computer and a model in this trial is not local`;
  return null;
}

/** The UUID of the graphics card a local model id (local/<id> or an alias) is set to in the hub's registry document, or null (automatic, a line of its own, not found). */
function cardOfModel(modelId, doc) {
  try {
    const bare = String(modelId).slice(String(modelId).indexOf('/') + 1);
    const m = ((doc && doc.models) || []).find((x) => x && (x.id === bare || (Array.isArray(x.aliases) && x.aliases.includes(bare))));
    if (!m || typeof m.gpu !== 'string' || !m.gpu) return null;
    if ((Array.isArray(m.env) ? m.env : []).some((l) => /^\s*CUDA_VISIBLE_DEVICES=/.test(String(l)))) return null;
    return m.gpu;
  } catch { return null; }
}
module.exports = { cardOfModel, LOCAL_RE, isLocalModel, readJson, findDataDir, dataFiles, keepOnBoxOf, teamFolderOf, ownerIdOf, agentFingerprint, samplesBlockedReason };
