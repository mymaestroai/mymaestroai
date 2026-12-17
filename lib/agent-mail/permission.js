'use strict';
// The plain words for "Google did not give this mailbox the Gmail permission": a sign-in or a refresh that Google answered with one of
// a few error codes, a granted scope list without gmail.modify, or a Gmail 403 about the scope. One place, so the sign-in status and the
// tool error say the same thing. Nothing here sees a token, a secret or a code: only Google's short error names.
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const PERSONAL_HINT = "If you made the client in Personal mode, try the classic steps under 'Other ways' in Settings > Mail for agents.";
const MISMATCH_TEXT = 'This client belongs to a different Google account: sign in with the account that made the client, or give this mailbox its own client.';

// Google's token-answer error names that mean "the Gmail permission was refused", with a short reason for each.
const TOKEN_REASONS = new Map([
  ['access_denied', 'access denied'],
  ['invalid_scope', 'the Gmail permission is not allowed for this client'],
  ['admin_policy_enforced', "blocked by your organisation's Google admin policy"],
  ['org_internal', 'this client is limited to one organisation'],
  ['client_user_mismatch', 'this client belongs to a different Google account'],
]);
const MISSING_SCOPE_REASON = 'the Gmail permission was not granted';
const GMAIL_REASON = 'Gmail refused the permission this sign-in has';

/** The sentence for a permission refusal; why: a short reason (without the full stop). */
const textFor = (why) => `Google did not give this mailbox the Gmail permission (${why}). ${PERSONAL_HINT}`;

/** Google's token answer error name -> the plain sentence, or null when it is not a permission refusal. */
function tokenErrorText(code) {
  const c = typeof code === 'string' ? code : '';
  if (!TOKEN_REASONS.has(c)) return null;
  return c === 'client_user_mismatch' ? MISMATCH_TEXT : textFor(TOKEN_REASONS.get(c));
}
/** The sentence for a granted scope list (a string or an array) that has no gmail.modify, or null when it has it (or says nothing). */
function missingScopeText(scope) {
  if (scope === undefined || scope === null || scope === '') return null;
  const list = Array.isArray(scope) ? scope.map(String) : String(scope).split(/\s+/);
  return list.includes(SCOPE) ? null : textFor(MISSING_SCOPE_REASON);
}
/** A Gmail 403 body that says the token lacks the scope (insufficientPermissions / ACCESS_TOKEN_SCOPE_INSUFFICIENT) -> true. */
function gmailScopeError(json) {
  const e = json && typeof json === 'object' ? json.error : null;
  if (!e || typeof e !== 'object') return false;
  const reasons = [];
  for (const x of Array.isArray(e.errors) ? e.errors : []) reasons.push(x && x.reason);
  for (const x of Array.isArray(e.details) ? e.details : []) reasons.push(x && x.reason);
  return reasons.some((r) => r === 'insufficientPermissions' || r === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT');
}
const gmailScopeText = () => textFor(GMAIL_REASON);

module.exports = { tokenErrorText, missingScopeText, gmailScopeError, gmailScopeText, SCOPE };
