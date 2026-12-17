'use strict';
// Sends waiting for the owner's OK (the deferred send of mail_send). In a turn the owner did not type (the mail watcher, a schedule, a
// hand-off, a member's or a program's turn) mail_send does not wait inside the tool: it stores the message (lib/agent-mail/store outbox: the
// text sealed, the addresses and subject plain), raises the owner's card WITHOUT awaiting it, and answers the agent at once. The card's
// answer, the owner's list (routes: GET/POST /api/agent-mail/outbox) and the watcher's sweep all end in the one function here, decide():
// a Send claims the entry first (state 'sending', saved, the sealed text kept: a second answer finds it claimed, so no double send), re-checks
// everything, then sends; a Cancel takes it out. The agent is told through the watcher (store.tellAdd). Neither a notice nor a log line ever
// holds the message text.
// The recipients are FROZEN when the message is written (to, cc and the always-CC list of that moment); the send uses exactly that list, and
// right before the Gmail request (after any token refresh) dispatch() asks again: same sign-in, still connected, still in send mode, every
// recipient still approved or named on the card the owner answered.
// The daily limit is held with a reservation (store.reserveSend) taken in the same synchronous step as the count, so two sends that start
// together cannot both take the last place.
// A send that fails WITHOUT a Gmail answer (no network answer, a thrown error) may or may not have gone out: it is never retried; the agent
// and the owner are told "Delivery unknown" and asked to look in the Sent folder. An entry still 'sending' at start-up (a restart in the
// middle of a send) is treated the same way.
// Who the agent was and which sign-in the message was written under are the store's own: identity (store.identityNow) and gen (store.genOf).
const { MailError } = require('./gmail');

const CARD_YES = 'Send this one';
const CARD_NO = 'Cancel';
const HOLD_WORDS = '24 hours';
const NO_ANSWER_WHY = `no answer within ${HOLD_WORDS}`;
// Gmail's own refusals and the checks that end a send before any request is made: the message certainly did not go. Anything else that
// fails (a network error, a timeout, a Gmail 5xx or an answer with no status, a thrown error) is "delivery unknown".
// ('gmail' is definite only with a 4xx status; 'unavailable' only when it came before the request: see isDefinite)
const DEFINITE = new Set(['needs_signin', 'needs_permission', 'changed', 'stale', 'no_mailbox', 'not_found', 'not_sent']);
function isDefinite(e, code) {
  if (e && e.beforeRequest === true) return true;
  if (code === 'gmail') return typeof e.status === 'number' && e.status >= 400 && e.status < 500;
  return DEFINITE.has(code);
}

// entry id -> close(label): ends the owner's card when the entry is answered some other way (the list), so one answer closes the other.
const cards = new Map();
function attachCard(id, close) { if (typeof close === 'function') cards.set(String(id), close); }
function forgetCard(id) { cards.delete(String(id)); }
function closeCard(id, label) {
  const close = cards.get(String(id));
  cards.delete(String(id));
  if (close) { try { close(label); } catch { /* the card ends by its own timer */ } }
}
const inflight = new Set();   // entry ids being sent by this process now (the start-up pass never settles one of these)

const oneLine = (s, n = 140) => String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const lower = (s) => String(s).toLowerCase();

/** The agents the hub knows now (lib/agents); an error counts as "not known" so a send is never made on a guess. */
function defaultAgentExists(agent) {
  try { return (require('../agents').getAgentsSync() || []).some((a) => a && a.name === agent); } catch { return false; }
}
/** Who answers this agent's card now (lib/sdk-chat mailCardPerson): the person's id, or null when nobody can be named. */
function defaultCardPerson(agent) {
  try { const p = require('../sdk-chat').__mailCard.mailCardPerson(agent); return p && p.id ? String(p.id) : null; } catch { return null; }
}
/** The phone notice to that person only (the same path as the card's notice). The text is the notice itself: it names the subject and
 *  the addresses, never the message text. */
function defaultNotifyOwner(e, text) {
  try { require('../hub-events').events.publish('for_owner', { agent: e.agent, reason: String(text), turnId: null, at: Date.now(), requested: true, onlyPerson: e.forUser }); } catch { /* the agent was told; nothing more to do */ }
}

/** The full list a message goes to, once: to, cc and the always-CC addresses, each address once (any letter case). */
function fullList({ to = [], cc = [], alwaysCc = [] }) {
  const seen = new Set(); const out = [];
  for (const a of [...to, ...cc, ...alwaysCc]) { const k = lower(a); if (!seen.has(k)) { seen.add(k); out.push(String(a)); } }
  return out;
}

/** What mail_send answers the agent when the message is held for the owner's OK (no text in it). */
function waitingSentence({ forName, subject, to, cc, alwaysCc = [] }) {
  const addrs = fullList({ to, cc, alwaysCc });
  return `Waiting for ${oneLine(forName, 80) || 'the owner'}'s OK to send "${oneLine(subject)}" to ${addrs.join(', ')}; it goes out when they allow it, or is dropped after ${HOLD_WORDS}. You will be told.`;
}

/** The check made right before the Gmail request (a sync function that returns true to go on; .why says what failed). m: { agent, gen,
 *  identity, mode needed 'send', to, cc, alwaysCc, named }. Every frozen to / cc address (the always-CC ones are the owner's own choice and
 *  need no OK) must be approved now or be one the card named. */
function makeGuard(store, m) {
  const always = new Set((m.alwaysCc || []).map(lower));
  const named = new Set((m.named || []).map(lower));
  const checked = [...(m.to || []), ...(m.cc || []).filter((c) => !always.has(lower(c)))];
  const guard = () => {
    guard.why = '';
    try {
      if (store.genOf(m.agent) !== m.gen) { guard.why = 'the mailbox was signed in again'; return false; }
      if (store.statusOf(m.agent) !== 'connected') { guard.why = 'the mailbox is not connected'; return false; }
      if (m.identity && store.identityNow(m.agent) !== m.identity) { guard.why = 'the agent was replaced'; return false; }
      if (store.modeOf(m.agent) !== 'send') { guard.why = 'the mailbox was switched to Draft only'; return false; }
      for (const addr of checked) {
        if (!store.isApproved(m.agent, addr) && !named.has(lower(addr))) { guard.why = `${addr} is no longer approved`; return false; }
      }
      return true;
    } catch { guard.why = 'it could not be checked'; return false; }
  };
  guard.why = '';
  return guard;
}

const refusalWords = (e) => {
  const code = e && e.code;
  if (code === 'gmail') return 'Gmail did not accept it';
  if (code === 'needs_signin') return 'the mailbox needs to be signed in again';
  if (code === 'changed') return 'the mailbox changed while it was being sent';
  if (code === 'stale') return 'it was no longer allowed when it was about to be sent';
  return oneLine(e && e.message, 200).replace(/\.$/, '') || 'Gmail did not accept it';
};

/**
 * The one place a message is handed to Gmail (direct, inline-card and deferred sends all come here).
 *   m: { agent, gen, identity, to, cc, alwaysCc, named, subject, text, html, replyToId } (the frozen recipients).
 * Takes a place of the day's count first (store.reserveSend), asks the guard before the request, then sends. Never throws.
 * -> { kind: 'sent', r, all } (logged, the place became the log line)
 *  | { kind: 'cap', cap, resetStamp, why } (nothing contacted)
 *  | { kind: 'refused', why, error?, guard? } (Gmail's own refusal or a check: the message did not go; the place is given back)
 *  | { kind: 'unknown', error } (no answer from Gmail: it may or may not have gone; never retried; the place stays held for its 10 minutes)
 */
async function dispatch(svc, m) {
  const store = svc.store;
  let res;
  try { res = store.reserveSend(m.agent); } catch { return { kind: 'refused', why: 'something went wrong while sending' }; }
  if (!res.ok) return { kind: 'cap', cap: res.cap, resetStamp: res.resetStamp, why: res.none ? 'the mailbox is not connected' : `the daily limit of ${res.cap} messages was reached` };
  const guard = makeGuard(store, m);
  let r;
  try {
    r = await svc.gmail.send(m.agent, { to: m.to, cc: m.cc, alwaysCc: m.alwaysCc || [], subject: m.subject, text: m.text, html: m.html || undefined, replyToId: m.replyToId || undefined, gen: m.gen, precheck: guard });
  } catch (e) {
    const code = e instanceof MailError || (e && typeof e.code === 'string') ? e.code : '';
    // (e.beforeRequest: lib/agent-mail/gmail marks an error that came while the token was made ready, so no request had reached Gmail)
    if (isDefinite(e, code)) {
      try { store.releaseSend(m.agent, res.id); } catch { /* the place is dropped after 10 minutes */ }
      return code === 'stale' && guard.why ? { kind: 'refused', why: guard.why, guard: true } : { kind: 'refused', why: refusalWords(e), error: e };
    }
    return { kind: 'unknown', error: e };
  }
  const all = fullList({ to: r.to || [], cc: r.cc || [] });
  try { store.logSend(m.agent, { to: all, subject: m.subject, id: r.id, reservation: res.id }); } catch { /* the message went; the count is the only thing lost */ }
  return { kind: 'sent', r, all };
}

/**
 * The decision on one waiting send: action 'send' or 'cancel'. -> { state: 'gone' | 'sent' | 'cancelled' | 'refused' | 'unknown', reason? }.
 *   svc: { store, gmail }. opts: { reason (words for a cancel), agentExists(agent), cardPerson(agent) -> the person's id now, notifyOwner(entry, text) }
 *   (a test may replace each check; the defaults are the hub's own).
 * A Send claims the entry (state 'sending', the sealed text kept) before anything else, so a second answer (the card and the list at once) finds
 * it claimed: 'gone'. It then re-checks, right then: not expired, the agent still exists and is the same one (the store's identityNow against the
 * identity the entry kept), the person who was asked is still the agent's card person, the mailbox is still connected and not signed in again
 * (the store's genOf against the gen the entry kept), still in "send" mode, under the daily limit. Recipients are the frozen ones.
 * A refusal: the entry is removed and the agent told why. Gmail's own refusal: "Not sent". No answer from Gmail: "Delivery unknown" to the agent
 * AND the owner, the entry removed, nothing retried. A Cancel takes the entry out.
 */
async function decide(svc, id, action, opts = {}) {
  const store = svc.store;
  const e = action === 'send' ? store.outboxBeginSend(id) : store.outboxTake(id);
  if (!e) { closeCard(id, action === 'send' ? CARD_YES : CARD_NO); return { state: 'gone' }; }
  const tell = (text) => { try { store.tellAdd(e.agent, text); } catch { /* the watcher cannot be told now; nothing more to do */ } };
  const settle = () => { try { store.outboxFinish(e.id); } catch { /* it stays 'sending' until the start-up pass settles it */ } };
  const done = (state, label, extra = {}) => { settle(); closeCard(id, label); return { state, ...extra }; };
  const refuse = (why, told = true) => { settle(); if (told) tell(store.notSentText(e, why)); return done('refused', CARD_NO, { reason: why }); };
  // the same agent that wrote the message? (a deleted agent, or one made again under the same name, is never told about it)
  const sameAgent = () => {
    if (!(typeof opts.agentExists === 'function' ? opts.agentExists : defaultAgentExists)(e.agent)) return 'the agent no longer exists';
    if ((store.identityNow(e.agent) || '') !== (e.identity || '')) return 'the agent was replaced';
    return '';
  };
  try {
    if (action !== 'send') {
      const gone = sameAgent();
      if (gone) return refuse(gone, false);
      const why = opts.reason || `${oneLine(e.forName, 80) || 'the owner'} did not allow it`;
      tell(store.notSentText(e, why));
      return done('cancelled', CARD_NO, { reason: why });
    }
    if (Number(e.expiresAt) <= store.now()) return refuse(NO_ANSWER_WHY);
    const gone = sameAgent();
    if (gone) return refuse(gone, false);
    // the person who answered must still be the one who answers for this agent now (the owner may have changed, been disabled, or left)
    const person = (typeof opts.cardPerson === 'function' ? opts.cardPerson : defaultCardPerson)(e.agent);
    if (!person || String(person) !== String(e.forUser)) return refuse('the agent\'s owner changed');
    if (store.statusOf(e.agent) !== 'connected') return refuse('the mailbox is not connected');
    if (store.genOf(e.agent) !== e.gen) return refuse('the mailbox was signed in again');
    if (store.modeOf(e.agent) !== 'send') return refuse('the mailbox was switched to Draft only');
    if (!e.readable) return refuse('the message could not be read back');
  } catch {
    return refuse('something went wrong while sending');
  }
  inflight.add(e.id);
  let out;
  try {
    out = await dispatch(svc, { agent: e.agent, gen: e.gen, identity: e.identity, to: e.to, cc: e.cc, alwaysCc: e.alwaysCc, named: e.named, subject: e.subject, text: e.text, html: e.html, replyToId: e.replyToId });
  } catch (err) { out = { kind: 'unknown', error: err }; }
  finally { inflight.delete(e.id); }
  if (out.kind === 'sent') {
    settle();
    tell(store.sentText(e));
    return done('sent', CARD_YES);
  }
  if (out.kind === 'unknown') return unknownOutcome(svc, e, opts, () => { closeCard(id, CARD_NO); return { state: 'unknown' }; });
  return refuse(out.why);
}

/** Delivery unknown: the entry is removed, the agent is told and the owner (only that person) is told; nothing is sent again. */
function unknownOutcome(svc, e, opts, then) {
  const store = svc.store;
  try { store.outboxFinish(e.id); } catch { /* the start-up pass settles it */ }
  const text = store.unknownText(e);
  try { store.tellAdd(e.agent, text); } catch { /* the watcher cannot be told now */ }
  try { (typeof opts.notifyOwner === 'function' ? opts.notifyOwner : defaultNotifyOwner)(e, text); } catch { /* the agent was told */ }
  return then ? then() : { state: 'unknown' };
}

/** At start-up: a send left in state 'sending' (the hub stopped while it was being handed to Gmail) may or may not have gone out. Each is
 *  settled as "delivery unknown" (agent and owner told, entry removed, never re-sent). -> how many. */
function recoverSending(svc, opts = {}) {
  const store = svc && svc.store;
  if (!store || typeof store.outboxSendingIds !== 'function') return 0;
  let n = 0;
  for (const id of store.outboxSendingIds()) {
    if (inflight.has(id)) continue;
    const e = store.outboxPeek(id);
    if (!e) continue;
    forgetCard(id);
    unknownOutcome(svc, e, opts, null);
    n++;
  }
  return n;
}

/** Drop every waiting send whose 24 hours are up and tell its agent. -> how many. The watcher calls it on each tick. */
function sweep(svc) {
  const store = svc && svc.store;
  if (!store || typeof store.outboxExpiredIds !== 'function') return 0;
  let n = 0;
  for (const id of store.outboxExpiredIds()) {
    const e = store.outboxTake(id);
    if (!e) continue;
    forgetCard(id);   // the card's own 24 hour timer ends it
    try { store.tellAdd(e.agent, store.notSentText(e, NO_ANSWER_WHY)); } catch { /* nothing more to do */ }
    n++;
  }
  return n;
}

/** The words for an answer that was not "Send this one". */
function whyNot(answer, forName) { return answer === 'NO_ANSWER' ? NO_ANSWER_WHY : `${oneLine(forName, 80) || 'the owner'} did not allow it`; }

/**
 * mail_send's deferred path: store the message with its frozen recipients, raise the owner's card without awaiting it, return the sentence for the agent.
 *   msg: { agent, to, cc, alwaysCc, named, subject, text, html, replyToId }.
 *   ctx: { forUser, forName, raiseCard(cardArgs) -> { done: Promise<answer>, close(label), raised? }, cardPerson?() -> id, notifyOwner?(text),
 *          recheck? { agentExists, cardPerson, notifyOwner } } (lib/sdk-chat mailSendCtx).
 * The card's answer is handled later by decide(); nothing here waits for it.
 */
function defer(svc, msg, ctx, cardArgs) {
  const store = svc.store;
  const forName = ctx.forName || 'the owner';
  if (!ctx.forUser) return 'Not sent: the owner cannot be asked in this conversation. Use mail_draft; the owner sends it from Gmail.';
  const added = store.outboxAdd({ agent: msg.agent, identity: store.identityNow(msg.agent), gen: store.genOf(msg.agent), to: msg.to, cc: msg.cc, alwaysCc: msg.alwaysCc, named: msg.named, subject: msg.subject, text: msg.text, html: msg.html, replyToId: msg.replyToId, forUser: ctx.forUser, forName });
  if (added.error) return added.error;
  const id = added.id;
  let card = null;
  try { card = ctx.raiseCard(cardArgs); } catch { card = null; }
  if (!card || !card.done || card.raised === false) {
    store.outboxTake(id);
    return 'Not sent: the owner could not be asked right now. Nothing was sent. Use mail_draft if the owner should look at it first.';
  }
  attachCard(id, card.close);
  const given = ctx.recheck && typeof ctx.recheck === 'object' ? ctx.recheck : {};
  const deps = { ...given };
  if (typeof deps.cardPerson !== 'function' && typeof ctx.cardPerson === 'function') deps.cardPerson = () => ctx.cardPerson();
  if (typeof deps.notifyOwner !== 'function' && typeof ctx.notifyOwner === 'function') deps.notifyOwner = (e, text) => ctx.notifyOwner(text);
  Promise.resolve(card.done).then(
    (answer) => decide(svc, id, answer === CARD_YES ? 'send' : 'cancel', { ...deps, reason: whyNot(answer, forName) }),
    () => decide(svc, id, 'cancel', { ...deps, reason: NO_ANSWER_WHY }),
  ).catch(() => { /* decide never throws; a failure here leaves the entry for the owner's list and the sweep */ });
  return waitingSentence({ forName, subject: msg.subject, to: msg.to, cc: msg.cc, alwaysCc: msg.alwaysCc });
}

module.exports = { CARD_YES, CARD_NO, HOLD_WORDS, NO_ANSWER_WHY, decide, dispatch, makeGuard, fullList, recoverSending, sweep, defer, attachCard, closeCard, forgetCard, waitingSentence, defaultAgentExists, defaultCardPerson, defaultNotifyOwner };
