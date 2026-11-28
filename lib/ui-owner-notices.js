'use strict';
/**
 * ui-owner-notices.js — the notice that tells the person something is waiting for them, instead of opening a chat tab by
 * itself: "Hazel has a reply for you · Open · ✕", or for several "3 replies for you". The desktop page (app.js) and the
 * phone page (mobile.js) carry byte-identical copies between the markers below; test/ui-owner-notices.test.js proves the
 * copies match and tests the rules.
 *
 * An entry: { agent, label, kind: 'reply' | 'question', turnId, at }.
 *   kind 'reply'    an agent marked a reply for the owner (for_owner) while its chat was not open.
 *   kind 'question' an agent asked a question (ask_user) that needs an answer.
 *
 *   ownerNoticeAdd(list, item, max = 20) -> new list
 *       A reply: one entry per agent (a newer one replaces the older one in its place, so nothing reshuffles). A
 *       question: one entry per question (agent + turnId, the question's request id), so answering one question
 *       clears only that one (ownerNoticeClearTurn). Newest last. At most max entries (the oldest go first).
 *   ownerNoticeKey(me) -> the storage key for the signed-in person's list, from the /api/me answer: 'hub-for-you:<user id>';
 *       on an install without accounts (/api/me says accounts: false, no user) the one owner's 'hub-for-you:no-accounts';
 *       '' while it is not known (then nothing is read or written: one person's notices never show to another on a
 *       shared browser).
 *   ownerNoticeClear(list, agent, kind) -> new list without that agent's entries (only that kind when kind is given).
 *   ownerNoticeClearTurn(list, turnId) -> new list without the entry for that turn (a question answered elsewhere).
 *   ownerNoticeText(list) -> { text, single } for the notice:
 *       one entry:  "<label> has a reply for you" / "<label> needs your answer"; single = that entry.
 *       several:    "N replies for you" (all replies), "N questions need your answer" (all questions), or
 *                   "N for you (Q need your answer)" (both; "needs" for one); single = null. '' for none.
 *   ownerNoticeParse(json) -> a clean list from stored text (bad text gives []).
 */
// ── owner notices helpers (begin) ──
function ownerNoticeClean(item) {
  if (!item || typeof item.agent !== 'string' || !item.agent) return null;
  const kind = item.kind === 'question' ? 'question' : 'reply';
  const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : item.agent;
  const at = Number.isFinite(item.at) ? item.at : Date.now();
  return { agent: item.agent, label, kind, turnId: typeof item.turnId === 'string' ? item.turnId : '', at };
}
function ownerNoticeAdd(list, item, max) {
  const it = ownerNoticeClean(item);
  const cur = Array.isArray(list) ? list.slice() : [];
  if (!it) return cur;
  // A reply: one per agent (the newest). A question: one per question (its request id), so answering one never clears another.
  const same = (x) => x && x.agent === it.agent && x.kind === it.kind && (it.kind === 'reply' || x.turnId === it.turnId);
  const i = cur.findIndex(same);
  if (i >= 0) cur[i] = it; else cur.push(it);
  const n = Number.isFinite(max) && max > 0 ? Math.floor(max) : 20;
  return cur.length > n ? cur.slice(cur.length - n) : cur;
}
function ownerNoticeClear(list, agent, kind) {
  return (Array.isArray(list) ? list : []).filter((x) => x && !(x.agent === agent && (!kind || x.kind === kind)));
}
function ownerNoticeClearTurn(list, turnId) {
  return (Array.isArray(list) ? list : []).filter((x) => x && !(turnId && x.turnId === turnId));
}
function ownerNoticeText(list) {
  const l = Array.isArray(list) ? list.filter(Boolean) : [];
  if (!l.length) return { text: '', single: null };
  if (l.length === 1) {
    const e = l[0];
    return { text: e.kind === 'question' ? `${e.label} needs your answer` : `${e.label} has a reply for you`, single: e };
  }
  const q = l.filter((x) => x.kind === 'question').length;
  if (!q) return { text: `${l.length} replies for you`, single: null };
  if (q === l.length) return { text: `${q} questions need your answer`, single: null };
  return { text: `${l.length} for you (${q} need${q === 1 ? 's' : ''} your answer)`, single: null };
}
function ownerNoticeKey(me) {
  if (!me || typeof me !== 'object') return '';
  const id = me.user && me.user.id != null ? String(me.user.id).trim() : '';
  if (id) return 'hub-for-you:' + id;
  return me.accounts === false ? 'hub-for-you:no-accounts' : '';
}
function ownerNoticeParse(json) {
  let v;
  try { v = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(v)) return [];
  let out = [];
  for (const x of v) out = ownerNoticeAdd(out, x);
  return out;
}
// ── owner notices helpers (end) ──

module.exports = { ownerNoticeAdd, ownerNoticeClear, ownerNoticeClearTurn, ownerNoticeText, ownerNoticeKey, ownerNoticeParse };
