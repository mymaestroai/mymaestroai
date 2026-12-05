'use strict';
// The model offers service: which agents have a newer (or, for a challenger, a stronger) model to offer now.
// Pure reading and filtering: nothing here ever changes a model. Every dependency is injectable; a failing one gives no offers.
const { findOffers, safeId } = require('./model-offers');
const { createOffersStore } = require('./model-offers-store');

const EXTERNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // an add-on's proposal is good for a week (the hub's own offers are recomputed and do not expire)
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;   // the store's agent-name rule

function keepOnBox() {
  try {
    const c = require('./settings').getSetting('autoClassifier', {});
    const k = c && c.keepOnBox;
    return Array.isArray(k) ? k : [];
  } catch { return []; }
}

function createModelOffers(deps = {}) {
  const d = {
    agents: async () => require('./agents').getAgents(),
    available: async () => require('./agents').availableModelsNow(),
    isLead: (name, list) => require('./agents').isLeadAgent(name, list),
    enabled: () => require('./settings').getSetting('modelOffers', true) !== false,
    store: null,
    isSensitive: (agent) => !!require('./tool-policy').teamFolderOf(agent) || keepOnBox().includes(agent.name),
    isKeepOnBox: (agent) => keepOnBox().includes(agent.name),
    isLocalModel: (id) => require('./prompt-slim').isLocalModel(id),
    isVirtual: (name) => require('./temporal-workers').isVirtual(name),
    now: () => Date.now(),
    teamOfferNames: async (list, avail, leadModel) => {
      try {
        const st = require('./starter-team');
        return new Set(require('./team-offers').pendingOffers(st.readLedger(), list, new Date(), { available: avail, lead: leadModel }).map((o) => o.name));
      } catch { return new Set(); }
    },
    ...deps,
  };
  let defaultStore = null;
  const getStore = () => d.store || defaultStore || (defaultStore = createOffersStore());

  async function list() {
    try {
      if (!d.enabled()) return [];
      const agents = await d.agents();
      if (!Array.isArray(agents)) return [];
      let avail = [];
      try { const r = await d.available(); if (Array.isArray(r)) avail = r; } catch { avail = []; }
      let leadModel = '';
      for (const a of agents) {
        if (!a || typeof a.name !== 'string') continue;
        let is = false;
        try { is = !!(await Promise.resolve(d.isLead(a.name, agents))); } catch { is = false; }
        if (is) { leadModel = typeof a.model === 'string' ? a.model : ''; break; }
      }
      let teamNames = new Set();
      try { const s = await d.teamOfferNames(agents, avail, leadModel); if (s && typeof s.has === 'function') teamNames = s; } catch { teamNames = new Set(); }
      const safeCall = (fn, ...a) => { try { return !!fn(...a); } catch { return true; } };   // a failing check skips the agent
      // An unreadable declines file: no offers at all, so a "Not now" is never forgotten by a damaged file (review r1).
      const stored = getStore().read();
      if (!stored || stored.unreadable) return [];
      const found = findOffers({
        agents,
        available: avail,
        lead: leadModel,
        declined: stored.declined,
        isSensitive: (agent) => safeCall(d.isSensitive, agent),
        skip: (n) => safeCall(d.isVirtual, n) || teamNames.has(n),
        enabled: true,
      });
      const own = found
        .filter((o) => safeId(o.from) && safeId(o.to) && NAME_RE.test(o.agent.name))   // only these shapes reach a prompt or a page
        .map((o) => ({ name: o.agent.name, display: o.agent.display || o.agent.name, from: o.from, to: o.to, kind: o.kind, why: o.why, route: o.route, cost: o.cost }));
      return own.concat(externalRows(stored, agents, avail, new Set(own.map((o) => o.name))));
    } catch { return []; }
  }

  // Add-on proposals, shown like the hub's own: only while the agent still has the model it was proposed for, within a week,
  // not declined, and never for a pinned or virtual agent. A sensitive agent's proposal is shown only when the proposed model
  // keeps the agent's placement: a keep-on-box agent needs a local model; a team-folder agent may be shown a local model or
  // one with the same provider prefix (text before the first '/') as its current model. A failing check skips the agent.
  function externalRows(stored, agents, avail, taken) {
    const rows = [];
    const t = d.now();
    const safeCall = (fn, ...a) => { try { return !!fn(...a); } catch { return true; } };
    for (const [name, e] of Object.entries(stored.external || {})) {
      const a = agents.find((x) => x && x.name === name);
      if (!a || taken.has(name) || a.model !== e.from || !(t - e.at < EXTERNAL_TTL_MS) || t < e.at) continue;
      if ((stored.declined[name] || []).includes(e.to)) continue;
      if (a.modelPinned || safeCall(d.isVirtual, name)) continue;
      let sensitive = false;
      try { sensitive = !!d.isSensitive(a); } catch { continue; }   // a failing check skips the agent
      if (sensitive) {
        let shows = false;
        try {
          const local = !!d.isLocalModel(e.to);
          const keepBox = !!d.isKeepOnBox(a);
          const samePrefix = e.to.split('/')[0] === String(a.model || '').split('/')[0];
          shows = keepBox ? local : (local || samePrefix);
        } catch { shows = false; }   // a failing placement check skips the agent
        if (!shows) continue;
      }
      rows.push({
        name, display: a.display || name, from: e.from, to: e.to, kind: 'addon',
        why: `suggested by the ${sourceLabel(e.source)}: ${e.reason}`, route: 'from an add-on, not checked by the hub', cost: '',
        source: e.source, evidence: e.evidence,
      });
    }
    return rows;
  }

  /** 'addon:model-trial' -> 'Model trial add-on' */
  function sourceLabel(source) {
    const id = String(source || '').replace(/^addon:/, '').replace(/[^A-Za-z0-9_-]/g, '').replace(/[-_]+/g, ' ').trim();
    return `${id ? id[0].toUpperCase() + id.slice(1) : 'An'} add-on`;
  }

  /** Record a proposal from an add-on: { agent, from (the agent's model now), to, reason, source: 'addon:<id>', evidence }.
   *  The caller (lib/module-turns) has checked the agent and the model; this stores it so list() shows it. */
  function addExternalOffer({ agent, from, to, reason, source, evidence } = {}) {
    if (typeof source !== 'string' || !/^addon:[A-Za-z0-9_-]{1,64}$/.test(source)) return { ok: false, error: 'Bad offer source.' };
    const clean = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
    return getStore().addExternal(agent, { from, to, reason: clean(reason), source, evidence: clean(evidence), at: d.now() });
  }

  async function offerFor(name) {
    try { return (await list()).find((o) => o.name === name) || null; } catch { return null; }
  }

  return {
    list,
    offerFor,
    addExternalOffer,
    decline: (name, model, receipt) => getStore().decline(name, model, receipt),
    forget: (name) => getStore().forget(name),
  };
}

let singleton = null;
function getModelOffers() {
  if (!singleton) singleton = createModelOffers();
  return singleton;
}

module.exports = { createModelOffers, getModelOffers, EXTERNAL_TTL_MS };
