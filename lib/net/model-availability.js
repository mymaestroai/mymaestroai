'use strict';
// Can this computer's local model load? A cheap look at the registry the local model server is configured from
// (lib/local-models, the source of its llama-swap config.yaml): an entry whose model file is not on disk cannot start.
// No loading, no network. Anything it cannot judge (ollama/lmstudio/ninfer ids, an id not in the registry, a command
// entry with no file) is available: unknown is never blocked.

const fs = require('fs');
const path = require('path');

/** Files an entry needs to start: its model file (command entries name no file). */
function filesOf(m) {
  if (!m || m.engine === 'command') return [];
  return typeof m.path === 'string' && m.path.trim() ? [m.path.trim()] : [];
}

/**
 * availability(ids, { models, exists }) -> Map id -> { available, why? }
 *  models: the registry entries ([{ id, aliases, engine, path, enabled }]), or a function returning them
 *  exists: fs.existsSync stand-in
 */
function availability(ids, { models = [], exists = fs.existsSync } = {}) {
  const out = new Map();
  let list = [];
  try { list = typeof models === 'function' ? models() : models; } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const res = { available: true };
    out.set(id, res);
    const s = String(id);
    if (!s.startsWith('local/')) continue;   // other providers: nothing to check here
    const name = s.slice(6);
    const m = list.find((x) => x && (x.id === name || (Array.isArray(x.aliases) && x.aliases.includes(name))));
    if (!m) continue;
    if (m.enabled === false) { out.set(id, { available: false, why: 'turned off on the Local models page' }); continue; }
    for (const f of filesOf(m)) {
      let ok = true;
      try { ok = path.isAbsolute(f) ? !!exists(f) : true; } catch { ok = true; }
      if (!ok) { out.set(id, { available: false, why: 'its model file is missing: ' + path.basename(f) }); break; }
    }
  }
  return out;
}

/** The default for the server: reads the live registry of lib/local-models. */
function forServer(ids) {
  return availability(ids, { models: () => require('../local-models').getLocalModels().models.list() });
}

module.exports = { availability, forServer, filesOf };
