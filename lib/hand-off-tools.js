'use strict';
const checks = require('./hand-off-checks');
// The hand-off tools (lib/hand-offs runs them): a primary agent or a lead hands a long job to another agent and stays
// free to talk with the person it works for. Offered only on the agent's own turns (consultation depth 0), never to a
// temporary worker; a target's hand-off turn runs at consult depth, so it can't hand off further. Who may be a target is
// the consult_agent rule (lib/sdk-chat consultAllowed), unchanged.

// The project fields (lib/projects): optional on hand_off, run_job, schedule_task, deep_research and spawn_workers. A call without
// them records the turn's project (lib/sdk-chat projectForWork).
const PROJECT_PARAMS = {
  project: { type: 'string', description: 'The project this work serves: a project id (pj-...), "new" to start a new one, or "none" for housekeeping. Leave it out to use this turn\'s project', optional: true },
  title: { type: 'string', description: 'The project title in plain words (60 characters at most), used only when this call starts a project', optional: true },
  summary: { type: 'string', description: 'One sentence for the person, in plain words: what is being done and why (200 characters at most)', optional: true },
};

const TOOL_SPECS = [
  {
    name: 'hand_off',
    description: 'Hand a long job to another agent and stay free to talk: it starts that agent\'s work in the background and returns at once. '
      + 'Use it for anything that would take more than a few minutes (development, production, long research) instead of waiting on workers or a consultation inside your own turn. '
      + 'The other agent keeps a STATUS.md next to the brief (hand_off_list shows it); its final report comes back to you as a new turn ("[Hand-off finished] ..."). '
      + 'Only agents you may consult; at most 10 open at once.',
    params: {
      agent: { type: 'string', description: 'The agent to hand the job to (list_agents shows them)' },
      topic: { type: 'string', description: 'A short title (up to 80 characters), used for the job folder' },
      brief: { type: 'string', description: 'Everything the other agent needs: the goal, decisions made, files, what done means, what not to touch' },
      done_means: { type: 'string', description: 'What finished looks like: up to 10 conditions, one per line, each something the other agent can check. Its report then says met or not met for each', optional: true, gate: 'hand-off-done-means' },
      design: { type: 'string', description: '"none" for one-off work that leaves nothing lasting, or the full path of an existing design folder. Leave it out and your Maestro keeps one for the project', optional: true, gate: 'design-records' },
      report_to_owner: { type: 'string', description: '"true" when the person you work for asked for this work and wants to hear when it is done: the report turn then shows open in their chat and their phone gets a notice (when their notification settings allow). Works only in a turn they typed.', optional: true, gate: 'lead-follow-through' },
      ...PROJECT_PARAMS,
      continues: { type: 'string', description: 'The id (ho-...) of an earlier hand-off this one resumes, so the two show as one piece of work', optional: true },
    },
  },
  {
    name: 'hand_off_list',
    description: 'Your hand-offs with their state and each one\'s latest STATUS.md (open ones and those that ended in the last day).',
    params: { include_done: { type: 'string', description: '"true" to include every finished one', optional: true } },
  },
  {
    name: 'hand_off_note',
    description: 'Send a note to the agent working on one of your hand-offs (a correction, an answer, a new detail). It reaches the agent now if it is working, or starts its next step.',
    params: {
      id: { type: 'string', description: 'The hand-off id (ho-...)' },
      text: { type: 'string', description: 'The note' },
    },
  },
  {
    name: 'hand_off_cancel',
    description: 'Stop one of your hand-offs: the other agent\'s running step stops and its scheduled continuations are cancelled. No report follows.',
    params: { id: { type: 'string', description: 'The hand-off id (ho-...)' } },
  },
];

function stateWords(v) {
  return { queued: 'queued: it starts as soon as that agent is free', running: 'running', waiting: 'waiting for its next step', done: 'done', failed: 'failed', cancelled: 'cancelled', interrupted: 'interrupted by a restart' }[v.state] || v.state;
}

/**
 * Run one hand-off tool for `caller`. deps: { runner, mayTarget(caller, target) -> Promise<bool>, isVirtual(name) -> bool,
 * member: bool }. Always plain text: the result or the refusal.
 */
async function runTool(name, args, caller, deps) {
  const a = args || {};
  const { runner } = deps;
  try {
    if (name === 'hand_off') {
      const target = String(a.agent || '').trim();
      if (!target) return 'Say which agent to hand the job to.';
      if (target === caller) return "You can't hand off to yourself.";
      if (deps.isVirtual && deps.isVirtual(target)) return `${target} is a temporary worker; hand off to a named agent.`;
      if (!(await deps.mayTarget(caller, target))) return `You can't hand off to "${target}": hand-offs go only to agents you may consult.`;
      // report_to_owner: only when the hub says this turn was typed by a person (deps.ownerReport); otherwise one line says why not
      const asked = String(a.report_to_owner || '').trim().toLowerCase() === 'true';
      // behaviour changes hand-off-done-means and design-records (deps.features(); a missing dep or a throw = both off): with a switch off the arguments are ignored
      let feat = {};
      try { feat = (deps.features && deps.features()) || {}; } catch { feat = {}; }
      const useDone = feat.doneMeans === true;
      let doneItems = [];
      if (useDone) doneItems = checks.parseItems(a.done_means);   // a limit error is the answer (caught below)
      let owner = null;
      if (asked) { try { owner = deps.ownerReport ? await deps.ownerReport() : null; } catch { owner = null; } }
      const honour = !!(owner && owner.ok === true);
      // who asked (the hub's own record of the turn, never tool arguments): see lib/tasks-view resolveOrigin
      let origin = {};
      try { origin = (deps.origin && deps.origin()) || {}; } catch { origin = {}; }
      // the project it serves (lib/sdk-chat projectForWork: the call's project, the turn's, or a new one for a person's turn)
      let pj = null;
      try { pj = deps.project ? deps.project(a) : null; } catch { pj = null; }
      let continues = typeof a.continues === 'string' && /^ho-[0-9a-f]{8}$/.test(a.continues.trim()) ? a.continues.trim() : null;
      // an earlier hand-off of another person is never continued (lib/sdk-chat mayContinueHandOff): the field is dropped
      if (continues && deps.mayContinue) { let ok = false; try { ok = !!deps.mayContinue(continues); } catch { ok = false; } if (!ok) continues = null; }
      const lk = deps.linked ? await deps.linked(target) : null;   // a linked target: { linkId, slug, peer, person } (lib/sdk-chat)
      // the similar open hand-off is looked for before this one exists
      let similar = null;
      if (useDone) {
        try { similar = checks.similarOpen({ topic: a.topic, target, project: pj ? pj.project || null : null, continues }, runner.openFor ? runner.openFor(caller) : []); } catch { similar = null; }
      }
      // the project's design record: made or found right before the hand-off starts; a failure here never stops it
      let designInfo = null, designLine = null;
      if (feat.design === true && deps.design && pj && pj.project && pj.noProject !== true) {
        try {
          const d = await deps.design.ensure(pj.project, { agent: caller, design: a.design });
          if (d && d.error) designLine = `Design record: ${d.error}`;
          else if (d && d.folder) {
            let before = null;
            try { before = deps.design.before(pj.project) || null; } catch { before = null; }
            designInfo = { folder: d.folder, before };
            const missing = Array.isArray(d.missing) ? d.missing : [];
            if (d.custom && missing.length) designLine = `Design record: ${d.folder}. It has no ${missing.join(', ')} yet; add ${missing.length === 1 ? 'it' : 'them'}.`;
            else if (Array.isArray(d.failed) && d.failed.length) designLine = `Design record: ${d.folder}. Your Maestro could not write ${d.failed.join(', ')} there; add ${d.failed.length === 1 ? 'it' : 'them'}.`;
            else if (d.isNew && !d.custom) designLine = `This project's design record is ${d.folder}. It is new: fill in overview.md, and add decisions as they are made.`;
            else if (d.blank) designLine = `The project's design record in ${d.folder} is still empty: fill in overview.md.`;
          }
        } catch { designInfo = null; designLine = null; }
      }
      const extra = [
        ...(designLine ? [designLine] : []),
        ...(similar ? [checks.similarWarning(similar)] : []),
        ...(useDone && doneItems.length === 0 ? ['No done_means given: next time list what finished looks like, one condition per line, so the report can be checked against it.'] : []),
      ];
      const v = await runner.create({ caller, target, topic: a.topic, brief: a.brief, member: !!deps.member, ...(lk ? { linked: lk, linkedPerson: lk.person } : {}), ...(origin.originPerson ? { originPerson: origin.originPerson } : {}), ...(origin.parentHandOff ? { parentHandOff: origin.parentHandOff } : {}), ...(honour ? { reportToOwner: true, ownerPersonKey: owner.personKey || null } : {}),
        ...(pj ? { project: pj.project || null, ...(pj.summary ? { summary: pj.summary } : {}) } : {}), ...(continues ? { continues } : {}),
        ...(pj && pj.noProject === true ? { noProject: true } : {}),
        ...(doneItems.length ? { doneMeans: doneItems } : {}), ...(designInfo ? { design: designInfo } : {}) });
      if (lk) return [`Handed off to ${lk.display || target} on ${lk.peer} (id ${v.id}): ${stateWords(v)}.`, 'It runs there as one turn, so its status line shows live progress (hand_off_list). Its report comes back to you as a new turn when it is done. You are free: tell the person you work for, and carry on.', ...extra].join('\n');
      return [
        `Handed off to ${target} (id ${v.id}): ${stateWords(v)}.`,
        `The brief is saved at ${v.folder}/brief.md; ${target} keeps ${v.folder}/STATUS.md current (hand_off_list shows it).`,
        `Its report comes back to you as a new turn when it is done. You are free: tell the person you work for, and carry on.`,
        ...(asked ? [honour ? 'The report turn will show open in their chat, and their phone gets a notice when their settings allow it.' : `${(owner && owner.why) || 'Not a turn the person typed'}, so no owner notice will be sent.`] : []),
        ...extra,
      ].join('\n');
    }
    if (name === 'hand_off_list') {
      const rows = await runner.listShown(caller, { includeDone: String(a.include_done || '').toLowerCase() === 'true', withStatus: true });
      if (!rows.length) return 'No hand-offs.';
      return rows.map(v => [
        `${v.id} to ${v.target}: "${v.topic}", ${stateWords(v)}${v.turns ? `, ${v.turns} step${v.turns === 1 ? '' : 's'} so far` : ''}${v.state === 'done' && v.doneMeans && Number.isInteger(v.doneMeans.met) ? `, ${v.doneMeans.met} of ${v.doneMeans.total} conditions met by its own account` : ''}${v.queuedNotes ? `, ${v.queuedNotes} note${v.queuedNotes === 1 ? '' : 's'} waiting` : ''}.`,
        ...(v.folder ? [`  Folder: ${v.folder}`] : []),
        v.withheld ? `  STATUS.md: not shown (${v.withheld === 'unchecked' ? `your access to ${v.target} can't be checked right now` : `you may no longer hand work to ${v.target}`}).`
          : v.status ? `  STATUS.md:\n${v.status.split('\n').map(l => '    ' + l).join('\n')}` : '  STATUS.md: not written yet.',
      ].join('\n')).join('\n');
    }
    if (name === 'hand_off_note') {
      // review r3 (hand-off identity): a note goes only to a target the caller may still reach
      // only the caller's own record (its identity too): another agent of the name learns nothing about it
      const rec = runner.forCaller ? runner.forCaller(caller).find((r) => r.id === String(a.id || '').trim()) || null : null;
      if (rec && deps.mayTarget) {
        let ok = false; try { ok = !!(await deps.mayTarget(caller, rec.target)); } catch { ok = false; }
        if (!ok) return `You may no longer hand work to "${rec.target}", so the note was not sent.`;
      }
      const v = await runner.note({ caller, id: String(a.id || '').trim(), text: a.text });
      if (v.linked && !(v.state === 'running' && !v.queuedNotes)) return `The note did not reach ${v.target}: it runs on another install and your Maestro can't reach that step right now (the link dropped or your Maestro restarted). Cancel and hand it off again if the note matters.`;
      return v.state === 'running' && !v.queuedNotes ? `Note delivered to ${v.target}.` : `Note kept for ${v.target}: it gets it with its next step.`;
    }
    if (name === 'hand_off_cancel') {
      const v = runner.cancel({ caller, id: String(a.id || '').trim() });
      if (v.linked) return `Cancelled ${v.id} ("${v.topic}"): ${v.target} was asked to stop over the link (if the link is down, it may run on until its time limit).`;
      return `Cancelled ${v.id} ("${v.topic}"): ${v.target}'s running step was stopped and its scheduled continuations cancelled. The folder stays at ${v.folder}.`;
    }
    return `Unknown tool ${name}.`;
  } catch (e) { return e.message; }
}

// A parameter with `gate` is advertised only while that behaviour change is on (the handler's refusal stays for safety).
function paramShown(p) { if (!p || !p.gate) return true; try { return require('./behaviour-changes').isOn(p.gate) === true; } catch { return false; } }
/** JSON schema for the gateway tool list. */
function jsonSchema(spec) {
  const properties = {}; const required = [];
  for (const [k, p] of Object.entries(spec.params)) { if (!paramShown(p)) continue; properties[k] = { type: p.type, description: p.description }; if (!p.optional) required.push(k); }
  return { type: 'object', properties, required };
}
/** zod shape for the SDK's MCP tools. */
function zodShape(spec, z) {
  const shape = {};
  for (const [k, p] of Object.entries(spec.params)) { if (!paramShown(p)) continue; let t = z.string().describe(p.description); if (p.optional) t = t.optional(); shape[k] = t; }
  return shape;
}

module.exports = { TOOL_SPECS, PROJECT_PARAMS, runTool, jsonSchema, zodShape, stateWords };
