'use strict';
// The lead's clear-space tool: disk_space { action: list | remove | empty_removed, ids? }. A sibling of local_model (lib/local-model-tool):
// offered in the same turns as change_setting (the flagged lead, depth 0, a turn the person started by typing), and only for an admin.
// It finds and removes through lib/disk-space (the finder and remover; the system-health wiring builds the real one), never by deleting
// anything itself, and never from a path the model names: only ids that list showed.
//
//   list           plain text: per category its label, total and every item (id, path, size, age in days), the safe total, and the
//                  ten largest folders that are NOT safe to remove automatically. No card.
//   remove {ids}   ALWAYS a fixed card (Confirm / Cancel, adminOnly, only the person who asked can answer; kind 'disk_space') with rows
//                  Remove (every path with its size, one per line), Total, Asked by. Nothing is removed before Confirm.
//   empty_removed  the same card for everything in the models' set-aside ('.removed') folder.
// A list that would not fit a card row (2000 characters) is refused with how many fit ("pick at most N"): a list is never cut.
// After Confirm the offer and the person are checked again, then disk-space removes (it re-checks every item itself) and the lead is told
// what was freed and what failed.
const settingsToolLib = require('./settings-tool');
const recommendArgs = require('./recommend-args');
const cardReason = require('./card-reason');

const TOOL_NAME = 'disk_space';
const OPTIONS = ['Confirm', 'Cancel'];
const ACTIONS = ['list', 'remove', 'empty_removed'];
const ROW_VALUE_MAX = 2000;       // the card's detail-row value limit (lib/sdk-chat.js cleanChange)
const NOT_OFFERED = 'Disk space can only be cleared in a turn the person you work for started by typing their own message.';
const ADMIN_ONLY = 'Not removed: only an admin can clear disk space.';
const TOKEN_REFUSED = 'Not removed: disk space cannot be cleared from a program\'s API token. Ask in the chat.';
const DAY_WORD = (d) => `${d} day${d === 1 ? '' : 's'}`;

const DESCRIPTION = 'Find and clear disk space on this computer (the lead only, for an admin, in a turn they typed). list shows what can be cleared, as plain text: per category its total and every item (id, path, size, age in days), the total that is safe to remove, and the ten largest folders that are NOT safe to remove automatically (never remove those). '
  + 'remove {ids} removes the items with those ids (take them from list: never invent an id or name a path), after showing the person a card with every path, its size and the total, and waiting for Confirm: say what you asked for, never claim it is done before the answer. '
  + 'empty_removed removes everything in the local models\' set-aside folder (files already removed from use), the same way. '
  + 'Too long a list for one confirmation is refused with how many fit: ask again with fewer ids. Workspaces, conversations, Records, shared files, medical, legal and user folders are never listed and never removed. remove and empty_removed need a reason: one sentence on why, shown on the card. '
  + recommendArgs.SENTENCE;
const PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ACTIONS, description: 'list: what can be cleared and how much; remove: remove the items with the given ids (a card); empty_removed: remove everything in the local models\' set-aside folder (a card)' },
    ids: { type: 'array', items: { type: 'string' }, description: 'remove: the item ids exactly as list shows them' },
    reason: { type: 'string', description: `remove, empty_removed: ${cardReason.REASON_DESCRIPTION}` },
    ...recommendArgs.yesNoProps('remove, empty_removed:'),
  },
  required: ['action'],
};
/** The tool's zod shape for the Claude client path (the caller passes its own z). */
function zodShape(z) {
  return {
    action: z.enum(ACTIONS).describe(PARAMETERS.properties.action.description),
    ids: z.array(z.string()).optional().describe(PARAMETERS.properties.ids.description),
    reason: z.string().optional().describe(PARAMETERS.properties.reason.description),
    ...recommendArgs.zodProps(z, PARAMETERS.properties),
  };
}

const sizeText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`);
const itemLine = (i) => `${i.path} (${sizeText(i.bytes)}${i.approx ? ', approx.' : ''})`;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** The tool. deps (all optional; the hub's own are the defaults): diskSpace() -> the disk-space instance, personOf(turn). */
function createDiskSpaceTool(deps = {}) {
  const ds = () => (deps.diskSpace ? deps.diskSpace() : require('./system-health/wire').getDiskSpace());
  const personOf = (turn) => { try { return deps.personOf ? deps.personOf(turn) : settingsToolLib.getSettingsTool().personOf(turn); } catch { return null; } };   // a failed lookup denies

  function list() {
    const s = ds().scan();
    const out = [];
    for (const c of s.categories) {
      out.push(`${c.label}: ${sizeText(c.bytes)} in ${c.items.length} item${c.items.length === 1 ? '' : 's'}`);
      for (const i of c.items) out.push(`  id ${i.id}  ${i.path}  ${sizeText(i.bytes)}${i.approx ? ' (approx.)' : ''}  ${DAY_WORD(Math.floor(i.ageDays))} old`);
    }
    out.push('', `Safe to remove in total: ${sizeText(s.totals.safeBytes)}${s.approx ? ' (approx.: a folder was too big to count in full)' : ''}.`);
    out.push('', 'Large, not safe to remove automatically:');
    if (s.notSafe.length) for (const n of s.notSafe.slice(0, 10)) out.push(`  ${n.path}  ${sizeText(n.bytes)}`);
    else out.push('  (none found)');
    return out.join('\n');
  }

  /** How many of the first lines fit one card row (never cuts a line): the largest k whose joined text is within the limit. */
  function fits(lines) {
    let used = 0, k = 0;
    for (const l of lines) { const add = (k ? 1 : 0) + l.length; if (used + add > ROW_VALUE_MAX) break; used += add; k++; }
    return k;
  }

  async function removeItems(a, ctx, person, whoNowFn, denied, empty) {
    const NR = 'Not removed:';
    const s = ds().scan();
    let items;
    if (empty) items = s.items.filter((i) => i.category === 'models-removed');
    else {
      const ids = Array.isArray(a.ids) ? [...new Set(a.ids.filter((x) => typeof x === 'string' && x))] : [];
      if (!ids.length) return `${NR} which items? Give ids from list.`;
      const byId = new Map(s.items.map((i) => [i.id, i]));
      const unknown = ids.filter((id) => !byId.has(id));
      if (unknown.length) return `${NR} no item has the id ${unknown.map((x) => `"${String(x).slice(0, 40)}"`).join(', ')}: it is gone or no longer safe to remove. Run list again.`;
      items = ids.map((id) => byId.get(id));
    }
    if (!items.length) return empty ? 'The set-aside folder is empty. Nothing to remove.' : `${NR} nothing to remove.`;
    if (items.some((i) => CONTROL_RE.test(i.path))) return `${NR} a path holds a control character, so it cannot be shown in full on a confirmation.`;
    const lines = items.map(itemLine);
    const text = lines.join('\n');
    if (text.length > ROW_VALUE_MAX) {
      const n = fits(lines);
      return n < 1 ? `${NR} the path of the first item is too long to show in full on a confirmation, so it is not removed from here.` : `Too many items for one confirmation: pick at most ${n}.`;
    }
    const total = items.reduce((t, i) => t + (i.bytes || 0), 0);
    const asked = String(person.name || person.id);
    const card = {
      question: empty ? 'Empty the set-aside model files folder?' : `Remove ${items.length} item${items.length === 1 ? '' : 's'} to free disk space?`,
      options: OPTIONS.slice(), header: 'Clear space', allow_skip: false, fixed: true, adminOnly: true, forUser: person.id,
      kind: 'disk_space', reason: cardReason.cleanReason(a.reason), reasonFrom: 'agent',
      recommend: recommendArgs.forCard(a, { yes: 'Confirm', no: 'Cancel', options: OPTIONS, yesLabel: 'Yes, remove them', noLabel: 'No, leave them', fixed: true }),
      change: {
        agent: null, restart: false, recordId: '', restartKind: '', yesLabel: 'Yes, remove them', noLabel: 'No, leave them', yesDanger: true,
        name: empty ? 'Set-aside model files' : 'Disk space', before: `${items.length} item${items.length === 1 ? '' : 's'}, ${sizeText(total)}`, after: 'removed',
        meaning: 'Deletes these files and folders for good: they cannot be put back. Nothing is removed until you confirm.',
        details: [{ label: 'Remove', value: text }, { label: 'Total', value: sizeText(total) }, { label: 'Asked by', value: asked.slice(0, ROW_VALUE_MAX) }],
      },
    };
    let answer;
    try { answer = await ctx.ask(card); } catch { answer = 'NO_ANSWER'; }
    if (answer !== 'Confirm') return `${NR} the person did not confirm.`;
    if (!ctx.stillOffered()) return `${NR} ${NOT_OFFERED}`;
    const p2 = (whoNowFn || (() => personOf(ctx.turn)))();
    if (!p2 || p2.id !== person.id || !p2.isAdmin) return denied;
    const by = String(person.id);
    const space = ds();
    // what was shown is what goes: always remove exactly the ids on the card (empty_removed too), never "everything in the folder"
    const r = space.remove(items.map((i) => i.id), by);
    const removed = Array.isArray(r.removed) ? r.removed : [], failed = Array.isArray(r.failed) ? r.failed : [];
    let out = `Freed ${sizeText(r.freedBytes || 0)}: removed ${removed.length} item${removed.length === 1 ? '' : 's'}.`;
    if (r.logError) out += ` Note: ${r.logError}.`;
    if (failed.length) out += ` Could not remove ${failed.length}: ${failed.map((f) => `${f.path || f.id} (${f.why || 'failed'}${f.holding ? `, kept in ${f.holding}` : ''})`).join('; ')}.`;
    return out;
  }

  /** Runs one call. ctx: { agentName, turn, stillOffered(), ask(args) } (as local_model's). Always resolves a text for the agent. */
  async function run(args, ctx) {
    try {
      if (!ctx || typeof ctx.stillOffered !== 'function' || !ctx.stillOffered()) return NOT_OFFERED;
      const a = args && typeof args === 'object' ? args : {};
      if (!ACTIONS.includes(a.action)) return `action must be one of ${ACTIONS.join(', ')}.`;
      const turn = ctx.turn;
      const person = personOf(turn);
      if (!person || !person.isAdmin) return ADMIN_ONLY;
      if (a.action === 'list') return list();
      if (turn && turn.viaToken === true) return TOKEN_REFUSED;
      { const missing = cardReason.missingReason(a); if (missing) return missing; }
      return await removeItems(a, ctx, person, null, ADMIN_ONLY, a.action === 'empty_removed');
    } catch (e) {
      return `Not removed: ${(e && e.message) || 'something went wrong'}.`;
    }
  }

  return { run, list };
}

let singleton = null;
function getDiskSpaceTool() { return singleton || (singleton = createDiskSpaceTool()); }

module.exports = {
  TOOL: { name: TOOL_NAME, description: DESCRIPTION, parameters: PARAMETERS },
  TOOL_NAME, DESCRIPTION, PARAMETERS, OPTIONS, NOT_OFFERED, ADMIN_ONLY, TOKEN_REFUSED, ROW_VALUE_MAX,
  zodShape, createDiskSpaceTool, getDiskSpaceTool,
};
