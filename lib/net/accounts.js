'use strict';
// MyMaestroNet's only way to make, find and remove a link account (lib/auth createLinkAccount). Nothing else in the app calls
// createLinkAccount (test/net-link-account.test.js checks this). A link account has no sign-in, no second factor and no human powers.

const auth = () => require('../auth').getAuth();

/** createForLink({ linkId, name }) -> { ok, user } | { ok: false, error }. One account per linkId. */
function createForLink(link) {
  const l = link || {};
  return auth().createLinkAccount({ linkId: l.linkId || l.id, name: l.name });
}

/** userForLink(linkId) -> the account's public view ({ id, kind: 'link', linkId, ... }) or null. */
function userForLink(linkId) {
  return auth().userForLink(linkId);
}

/** removeForLink(linkId) -> { ok } (also ok: false, 'no such user' when there is none). */
function removeForLink(linkId) {
  const u = auth().userForLink(linkId);
  if (!u) return { ok: false, error: 'no such user' };
  return auth().deleteUser(u.id);
}

module.exports = { createForLink, userForLink, removeForLink };
