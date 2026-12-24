'use strict';
// The reason a card shows the person ("Why (in <Name>'s words): ..."): every agent-called tool that raises a confirm card
// (change_setting set, local_model changes, connector_access grant/revoke, behaviour_change on/off, model_offer switch, team_set,
// ask_user) needs one, and is refused without it before any card is raised. Hub-built cards (team_plan, the research offer,
// Stop/Resume all agents) supply their own. The reason is shown only on the card; it is never stored in a journal.

const REASON_MAX = 300;
const REASON_REQUIRED = 'Say why in one sentence (reason): it is shown to the person on the card.';
const REASON_DESCRIPTION = 'Why you ask, in one sentence (at most 300 characters). Required: it is shown to the person on the card.';
const KINDS = ['ask_user', 'change_setting', 'local_model', 'connector_access', 'behaviour_change', 'model_offer', 'team_plan', 'team_set', 'net_share', 'deep_research', 'halt', 'disk_space', 'mail_send', 'team_board', 'addon_setup'];
const REASON_FROM = ['agent', 'hub'];
const ON_NO_ANSWER = ['nothing', 'quick-research', 'research-limit', 'research-count', 'carry-on', 'not-sent'];   // not-sent: the email card (mail_send): on no answer the message is not sent and the agent is told. research-limit / research-count: the research offer when today's limit is used up / its count unreadable: on no answer nothing starts. carry-on: the agent's own question or the research offer: on no answer the agent goes on without one
const RESTART_KINDS = ['maestro', 'agent-session', ''];

/** The reason as the card shows it: one line, at most 300 characters; '' when none was given. */
function cleanReason(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
}

/** The refusal text when an agent's call has no reason, or null when it has one. */
function missingReason(args) {
  return cleanReason(args && typeof args === 'object' ? args.reason : '') ? null : REASON_REQUIRED;
}

module.exports = { REASON_MAX, REASON_REQUIRED, REASON_DESCRIPTION, KINDS, REASON_FROM, ON_NO_ANSWER, RESTART_KINDS, cleanReason, missingReason };
