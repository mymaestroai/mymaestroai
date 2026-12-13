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

module.exports = { consultDepthRefusal, isAnswerCall, REFUSAL };
