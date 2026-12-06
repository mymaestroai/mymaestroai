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

// ── Removing a link (ruling R17): D's own steps, after the link is already 'removed'. Each throws when it could not finish, so
// lib/net/removal.js keeps it for the next start. Order: the share, the link's own agents (archived as an agent delete does),
// then its account (last: the agents' owner is looked up through it).
const removal = require('./removal');
removal.onRemove('link-share', (linkId) => { require('./shares').dropShare(linkId); });
removal.onRemove('link-own-agents', async (linkId) => {
  const u = userForLink(linkId);
  if (!u) return;
  const agentsLib = require('../agents');
  const own = agentsLib.loadAgentsFromDisk().filter((a) => a && String(a.owner || '') === String(u.id));
  const failed = [];
  for (const a of own) {
    const r = await agentsLib.deleteAgent(a.name);
    if (!r || !r.success) failed.push(`${a.name}: ${(r && r.error) || 'not deleted'}`);
  }
  if (failed.length) throw new Error(`could not archive ${failed.join('; ')}`);
});
removal.onRemove('link-account', (linkId) => {
  if (!userForLink(linkId)) return;
  const r = removeForLink(linkId);
  if (!r || !r.ok) throw new Error((r && r.error) || 'account not deleted');
});

module.exports = { createForLink, userForLink, removeForLink };
