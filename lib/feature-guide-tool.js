'use strict';
// The lead's feature_guide tool: { action: get | search | mention | told }. It reads the feature guide (lib/feature-guide) and keeps
// the little record of what the owner was told or said no to. It answers in plain text only, never touches a setting itself, and
// never throws: a problem comes back as a short sentence. Offered to the lead only (lib/sdk-chat featureGuideOffered), as model_offer is.

const guide = require('./feature-guide');

const TOOL_NAME = 'feature_guide';
const PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['get', 'search', 'mention', 'told'], description: 'get: the full entry of one feature. search: find features by words. mention: record the owner\'s answer to an offer of a feature. told: record that the owner was told about the new features.' },
    id: { type: 'string', description: 'The feature id (get, mention)' },
    query: { type: 'string', description: 'Words to look for (search)' },
    answer: { type: 'string', enum: ['no', 'yes'], description: 'mention: the owner\'s answer; no means never offer it again' },
    ids: { type: 'array', items: { type: 'string' }, description: 'told: the feature ids you told the owner about (all the new ones when left out)' },
  },
  required: ['action'],
};
const TOOL = {
  name: TOOL_NAME,
  description: 'The guide to what your Maestro can do. get gives the full entry of one feature (what it does, when it helps, cost, defaults, how to ask for it, the settings that switch it on); search finds features by words. mention records the owner\'s answer when you offered a feature ("no" means never offer it again); told records that you told the owner about new features. It only reads the guide and keeps these notes; to switch a feature on, use change_setting with the entry\'s settings.',
  parameters: PARAMETERS,
};

function zodShape(z) {
  const p = PARAMETERS.properties;
  return {
    action: z.enum(['get', 'search', 'mention', 'told']).describe(p.action.description),
    id: z.string().optional().describe(p.id.description),
    query: z.string().optional().describe(p.query.description),
    answer: z.enum(['no', 'yes']).optional().describe(p.answer.description),
    ids: z.array(z.string()).optional().describe(p.ids.description),
  };
}

function createFeatureGuideTool({
  features = () => guide.load().features,
  store = () => guide.getStore(),
  records = () => { try { return require('./settings-records').all(); } catch { return null; } },
} = {}) {
  const get = (x) => (typeof x === 'function' ? x() : x);

  function run(args) {
    try {
      const a = args || {};
      let list;
      try { list = get(features); } catch { return "The feature guide can't be read right now."; }
      if (a.action === 'search') {
        const hits = guide.search(list, a.query);
        return hits.length ? hits.map((f) => `${f.id}: ${f.name}: ${f.summary}`).join('\n') : 'No feature matches those words.';
      }
      if (a.action === 'get') {
        const id = String(a.id == null ? '' : a.id).trim();
        const f = list.find((x) => x.id === id);
        if (f) return guide.entryText(f, { records: (() => { try { return get(records); } catch { return null; } })() });
        const near = guide.search(list, id.replace(/[-_]+/g, ' ')).slice(0, 3);
        return `No feature has the id "${id.slice(0, 60)}".${near.length ? ` Did you mean: ${near.map((x) => `${x.id} (${x.name})`).join(', ')}?` : ' Use search to look by words.'}`;
      }
      if (a.action === 'mention') {
        const id = String(a.id == null ? '' : a.id).trim();
        if (!list.some((x) => x.id === id)) return `No feature has the id "${id.slice(0, 60)}".`;
        if (a.answer !== 'no' && a.answer !== 'yes') return 'Answer must be no or yes.';
        const r = get(store).markMentioned(id, a.answer);
        return r.ok ? (a.answer === 'no' ? `Noted: ${id} will not be offered again.` : `Noted: the owner said yes to ${id}.`) : r.error;
      }
      if (a.action === 'told') {
        const st = get(store);
        let ids;
        if (Array.isArray(a.ids) && a.ids.length) ids = a.ids.filter((x) => typeof x === 'string' && list.some((f) => f.id === x));
        else { const s = st.state(); if (!s) return "Couldn't read the feature guide's notes."; ids = guide.newSince(list, s).map((f) => f.id); }
        if (!ids.length) return 'Nothing new to mark.';
        const r = st.markTold(ids);
        return r.ok ? `Noted: the owner was told about ${ids.join(', ')}.` : r.error;
      }
      return 'Action must be get, search, mention or told.';
    } catch { return "The feature guide can't be used right now."; }
  }

  return { run };
}

let singleton = null;
function getFeatureGuideTool() { if (!singleton) singleton = createFeatureGuideTool(); return singleton; }

module.exports = { TOOL, TOOL_NAME, PARAMETERS, zodShape, createFeatureGuideTool, getFeatureGuideTool };
