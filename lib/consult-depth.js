'use strict';
// One level only: an agent that is itself being consulted does not consult a third agent. One check for the gateway tool loop, the
// Claude-client (SDK) tools and the Codex bridge (which gets the same hub tools); each passes the depth of its own turn.

const REFUSAL = '[BLOCKED] Cannot consult another agent from within a consultation. Only the original agent can spawn workers. Complete your task with the tools you have.';

/** consult_agent arguments that answer a consulted agent's question (consult_id and answer both given): starts no consultation. */
function isAnswerCall(input) {
  const a = input || {};
  return typeof a.consult_id === 'string' && !!a.consult_id.trim() && typeof a.answer === 'string' && !!a.answer.trim();
}

/**
 * The refusal text for a consult_agent call, or '' when it may go on.
 * depth: the caller's consultation depth (0 = its own turn); handOff: the turn is a hand-off (the target's own work, may consult);
 * input: the tool arguments (an answer call, consult_id + answer, is allowed at any depth).
 */
function consultDepthRefusal({ depth, handOff = false, input } = {}) {
  if (!(depth >= 1) || handOff) return '';
  return isAnswerCall(input) ? '' : REFUSAL;
}

const SPAWN_REFUSAL = '[BLOCKED] Workers cannot spawn further workers. Complete the task with the tools you have.';

/**
 * The refusal text for a spawn_workers call, or '' when it may go on. An agent answering a consult (depth >= 1) starts no workers;
 * a hand-off turn runs at consult depth but is the target's real work, so it may.
 */
function spawnDepthRefusal({ depth, handOff = false } = {}) {
  return depth >= 1 && !handOff ? SPAWN_REFUSAL : '';
}

const SCHEDULE_REFUSAL = 'While answering a consult you can schedule only your own tasks.';
const SCHEDULE_ARG_REFUSAL = 'The agent for a scheduled task must be given as a name.';

/**
 * The refusal text for a schedule_task call, or '' when it may go on. While answering a consult (depth >= 1, not a hand-off turn)
 * an agent schedules only its own tasks: an `agent` argument naming someone else is refused. Depth 0 and hand-off turns are unchanged
 * (the lead-only rule for scheduling other agents is lib/scheduled-tasks').
 */
function scheduleDepthRefusal({ depth, handOff = false, caller, input } = {}) {
  // at any depth: a supplied agent must be a name (the scheduler would otherwise String() an array or object into a target)
  if (input && input.agent !== undefined && input.agent !== null && typeof input.agent !== 'string') return SCHEDULE_ARG_REFUSAL;
  if (!(depth >= 1) || handOff) return '';
  const a = input && typeof input.agent === 'string' ? input.agent.trim().toLowerCase() : '';
  if (!a) return '';
  return a === String(caller || '').trim().toLowerCase() ? '' : SCHEDULE_REFUSAL;
}

/**
 * The arguments to hand the scheduler after scheduleDepthRefusal allowed the call. While answering a consult (depth >= 1, not a
 * hand-off turn) the task is the caller's own: `agent` is dropped, and the scheduler then targets the requester (the trusted caller
 * name) instead of the raw argument. Otherwise the input is returned unchanged.
 */
function scheduleInputFor({ depth, handOff = false, input } = {}) {
  if (!(depth >= 1) || handOff || !input || typeof input !== 'object') return input;
  const { agent, ...rest } = input;
  return rest;
}

module.exports = { consultDepthRefusal, spawnDepthRefusal, scheduleDepthRefusal, scheduleInputFor, isAnswerCall, REFUSAL, SPAWN_REFUSAL, SCHEDULE_REFUSAL, SCHEDULE_ARG_REFUSAL };
