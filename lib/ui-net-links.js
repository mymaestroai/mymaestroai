/**
 * ui-net-links.js — Settings > Links: the MyMaestroNet screens (the list of links, adding a link step by step, one link).
 * Admin only (the page draws the section only for an admin). The same words on the desktop page, the phone page and Simple.
 *
 * Pure (tested in node):
 *   stateWords(state, connected)   'Waiting to be confirmed' | 'Connected' / 'Not connected' | 'Paused' | 'Needs your confirmation' |
 *                                  'Stopped for safety' | 'Removed' | 'Ended by the other side' | 'Not known'
 *   stateExplain(state, connected, peer) one sentence for each, shown when the state is pressed (peer: who ended it)
 *   staleHint(link, now)           STALE_TEXT for an active link not connected for over a day, else ''
 *   kindWords(kind)                'Another Maestro' | 'A device' | 'A Station'
 *   shareLine(share)               'Nothing shared yet' | 'Guide, answer questions only' | 'Guide and Scout, at most ...' | '4 agents, ...' (1-3 agents named by display)
 *   attention(link)                null | { title, text } for needs-confirm and flagged
 *   stepFor(status, now)           what the add-a-link view shows for a pairing status: { step, title, text, buttons: [ids] }
 *   countsLine(counts, period)     'In the last day: 12 requests, 1 failed, 0 refused' (numbers only)
 *   whenWords(ms, now)             'just now' | '5 min ago' | '3 h ago' | a date
 *   leftWords(ms, now)             'About 9 minutes left' ...
 *   fingerprintGroups(fp)          the fingerprint in groups of four
 *
 * DOM: mount(host, env) with env = { doc, fetch, now?, setTimeout?, clearTimeout?, copy? }. Draws in place inside host, built from
 * DOM nodes with textContent only. Returns a promise that settles when the first view (the list, or the off paragraph) is drawn.
 *
 * Fetches: GET /api/net/links (404: off), GET /api/net/links/<id>, POST /api/net/links/<id>/pause|resume|remove,
 * GET /api/net/pair (every 1500 ms while a pairing is going on), POST /api/net/pair/open|redeem|confirm|cancel.
 *
 * Browser: window.hubNetLinks. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubNetLinks = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';

  const POLL_MS = 1500;
  const REFRESH_MS = 5000;   // an open list or link screen re-reads its data this often (redrawn only when it changed)
  const NO_REACH = 'Your Maestro could not be reached. Try again.';
  const FAILED = 'That did not work.';

  const OFF_TEXT = 'Links (MyMaestroNet) let your agents work with agents on other Maestros and with devices such as robots. Nothing is shared until you choose it. Links are off now.';
  const SWITCH_ON_TEXT = 'Turn on links? Your agents can then be linked with agents on other Maestros and with devices. Nothing is shared until you choose it.';
  const SWITCH_OFF_TEXT = 'Turn off links? Every link stops working until links are turned on again. Your links and what they share are kept.';
  const ON_LINE = 'Links are on.';
  const OFF_ASK = 'Turn on links.';
  const SHARE_ASK = 'Share an agent with the link "%s".';
  const REMOVE_ENDED_TEXT = 'Removing it here destroys its keys, deletes its conversations and archives its own agents. Its usage history is kept. To link again you pair again.';   // the other side already ended it
  const REMOVE_TEXT = 'Removing ends this link at once. Everything shared over it stops: the agents and models you share with them, the agents and models they share with you, and asks in both directions. Its keys are destroyed, its conversations are deleted and its own agents are archived. Its usage history is kept. To link again you pair again.';
  const MISMATCH_TEXT = 'Pairing stopped. Someone may be in the middle: try again on a network you trust.';
  const INVITE_KIND_LABEL = { lan: 'Same home network', tailscale: 'Over Tailscale', other: 'Other address' };
  const NO_ADDRESS_TEXT = "Your Maestro could not find an address another computer can reach (only this computer's own address). Connect this computer to your home network or to Tailscale, then try again.";
  const LIVE_TEXT = 'Your Maestro looks like a copy or a restore. Confirm only if this is the Maestro you use now and the old copy is not running anywhere. Every link of this Maestro then gets new keys the next time it connects.';
  const ONGOING_TEXT = 'A pairing is still going on.';
  const ONGOING = { open: 1, exchanging: 1, compare: 1, 'waiting-peer': 1 };
  const CODE_GONE = 'The code was shown when this pairing started. If you no longer have it, cancel and start again.';
  const INVITE_NOTE = 'On the other side, open Settings, Tools and connections, Links, Add a link, choose "I have an invite from the other side" and paste this invite.';
  const CODE_NOTE = 'If the other side asks you to type a code instead (a device without a screen to paste into), the code is: ';
  const NEEDS_CONFIRM_TEXT = 'This link was copied or restored with your Maestro. Check it is the live one before it connects again.';
  const FLAGGED_TEXT = 'Two computers used this link at the same time, so it was stopped. Check the other side before you resume it.';
  const SHARE_CHANGE = 'Ask Maestro to change which agents are shared.';
  const RESUME_SAFE_TEXT = 'Resume only after you checked the other side: this link was used from two places at once. Resuming lets it connect again, so your Maestro checks it is you first.';
  const REMOVED_RETRY = 'The link is removed. Some of its clean-up could not be done now; your Maestro tries again the next time it starts.';
  const ACCOUNT_TEXT = 'This links the other side to your Maestro. Nothing is shared until you choose it. First, your Maestro checks it is you.';
  const ACCOUNT_INTRO = 'This links the other side to your Maestro. Nothing is shared until you choose it.';   // the shared check adds its own 'First, your Maestro checks it is you.'
  const NAME_LABEL = "This Maestro's name";
  const NAME_DEFAULT = '(the default)';
  const NAME_INVALID = 'Use 1 to 80 characters.';
  const CHANGES_TITLE = 'Recent sharing changes';
  const CHANGES_NONE = 'No sharing changes yet.';
  const CHANGE_GONE = 'That change is no longer in the list.';
  const UNDO_THEN = 'Then it puts this change back.';

  // ── pure words ─────────────────────────────────────────────────────────────────────────────────────────────────
  function stateWords(state, connected) {
    switch (state) {
      case 'pairing': return 'Waiting to be confirmed';
      case 'active': return connected === true ? 'Connected' : connected === false ? 'Not connected' : 'Set up';   // null: whether it is connected is not known here
      case 'paused': return 'Paused';
      case 'needs-confirm': return 'Needs your confirmation';
      case 'flagged': return 'Stopped for safety';
      case 'removed': return 'Removed';
      case 'ended-by-peer': return 'Ended by the other side';
      default: return 'Not known';
    }
  }
  function stateExplain(state, connected, peer) {
    switch (state) {
      case 'pairing': return 'This link was started, but it has not been confirmed on both sides yet.';
      case 'active': return connected === true
        ? 'This link is working and the other side is connected right now.'
        : connected === false
          ? 'This link is set up, but the other side is not connected at the moment. It connects again by itself.'
          : 'This link is set up and may be used. Whether the other side is connected right now is not shown here.';
      case 'paused': return 'You paused this link, so requests from it are not answered until you resume it.';
      case 'needs-confirm': return NEEDS_CONFIRM_TEXT;
      case 'flagged': return FLAGGED_TEXT;
      case 'removed': return 'This link was removed. It no longer connects and nothing is shared through it.';
      case 'ended-by-peer': return endedText(peer);
      default: return 'This screen does not know this state.';
    }
  }
  // the other side removed the link on their Maestro (lib/net/links.js STATES, decision 41): only Remove is left here
  // the other side's own name, when there is a real one: not empty, not this link's own label on this side, not the default
  function endedPeer(link) {
    const p = link && typeof link.peerName === 'string' ? link.peerName.trim() : '';
    if (!p || p === 'Another Maestro' || p === String((link && link.name) || '').trim()) return '';
    return p;
  }
  function endedText(peer) {
    const who = typeof peer === 'string' && peer.trim() ? peer.trim() : 'The other side';
    return who + ' removed this link on their Maestro, so nothing can pass over it any more. Your share and the link\'s records are still here until you remove it.';
  }
  // an active link not connected now whose last connected moment (opened or closed) is over a day ago; no recorded time: no hint
  const STALE_MS = 86400000;
  const STALE_TEXT = 'If the other side removed this link, you can remove it here too.';
  function staleHint(link, now) {
    if (!link || link.state !== 'active' || link.connected !== false) return '';
    const last = Number(link.lastConnected);
    if (!Number.isFinite(last) || last <= 0) return '';
    return (now === undefined ? Date.now() : now) - last > STALE_MS ? STALE_TEXT : '';
  }
  function kindWords(kind) {
    if (kind === 'install') return 'Another Maestro';
    if (kind === 'device') return 'A device';
    if (kind === 'station') return 'A Station';
    return 'Not known';
  }

  // the share card's words for a level (lib/net/share-tool.js DO_TEXT): one wording on the card, the change rows and here
  const LEVEL_WORDS = { answer: 'answer questions only', look: 'answer questions and look things up (read-only tools)', work: 'do work for the other side' };
  const LEVEL_RANK = { answer: 0, look: 1, work: 2 };
  const levelOf = (v) => (Object.prototype.hasOwnProperty.call(LEVEL_RANK, v) ? v : 'answer');
  const levelWords = (v) => LEVEL_WORDS[levelOf(v)];
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

  function shareLine(share) {
    const agents = share && Array.isArray(share.agents) ? share.agents : [];
    if (!agents.length) return 'Nothing shared yet';
    const levels = agents.map((a) => levelOf(a && a.level));
    const widest = levels.reduce((m, l) => (LEVEL_RANK[l] > LEVEL_RANK[m] ? l : m), 'answer');
    const mixed = levels.some((l) => l !== levels[0]);
    // 1 to 3 agents: named (the display name, or the agent name when there is no display); more: the count words
    const names = agents.map((a) => (a && (a.display || a.agent)) || 'An agent');
    let who;
    if (agents.length === 1) who = names[0];
    else if (agents.length <= 3) who = names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
    else who = plural(agents.length, 'agent', 'agents');
    return who + ', ' + (mixed ? 'at most ' : '') + LEVEL_WORDS[widest];
  }

  function attention(link) {
    const s = link && link.state;
    if (s === 'needs-confirm') return { title: stateWords(s), text: NEEDS_CONFIRM_TEXT };
    if (s === 'flagged') return { title: stateWords(s), text: FLAGGED_TEXT };
    return null;
  }

  function whenWords(ms, now) {
    const t = Number(ms);
    if (!Number.isFinite(t) || t <= 0) return '';
    const ago = Math.max(0, (now === undefined ? Date.now() : now) - t);
    if (ago < 60000) return 'just now';
    if (ago < 3600000) return Math.floor(ago / 60000) + ' min ago';
    if (ago < 86400000) return Math.floor(ago / 3600000) + ' h ago';
    try { return new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return new Date(t).toISOString(); }
  }
  // The notice link /links#<change id> arrives as /?links=1#<id> (the server's /links) or /mobile?links=1#<id>: the change id, or ''.
  function changeFromLocation(search, hash) {
    let on = false;
    try { on = new URLSearchParams(search || '').get('links') === '1'; } catch { on = false; }
    const m = /^#([0-9a-f]{12})$/.exec(String(hash || ''));
    return on && m ? m[1] : '';
  }
  // Who made a logged change, in words: the asking agent's display name, or you.
  function whoWords(entry) {
    const e = entry || {};
    if (e.by === 'owner' || e.action === 'undo') return 'Done by you';
    const name = typeof e.byDisplay === 'string' && e.byDisplay ? e.byDisplay : typeof e.by === 'string' && e.by ? e.by : 'an agent';   // a damaged line names no one
    return 'Asked by ' + name;
  }
  // A change line in the card's words: "X, what it may do: a -> b" is drawn as its head and two lines, Before and Now.
  function changeParts(line) {
    const t = String(line == null ? '' : line);
    const m = /^(.*):\s(.*?)\s->\s(.*)$/.exec(t);   // the head runs to the last ': ' before the arrow (a name may hold '(agent: x)')
    return m ? { head: m[1], before: m[2], now: m[3] } : { head: t, before: null, now: null };
  }
  const stripId = (t) => String(t).replace(/\s*\(agent: [^)]*\)/g, '');
  // What an undo gives back, for the account check's second sentence (the server's undoWords: the change read backwards).
  function undoThen(c) {
    const u = c && Array.isArray(c.undoWords) ? c.undoWords.map(String) : [];
    if (!u.length) return 'Then it puts this change back.';
    if (u.length === 1) {
      const m = /^(.+?), what it may do: .+? -> (.+)$/.exec(u[0]);
      if (m) return 'Then ' + stripId(m[1]) + ' may again ' + m[2].replace(/\s*\(read-only tools\)$/, '') + '.';
      if (u[0] === 'The link is active again.') return 'Then the link is active again.';
    }
    return 'Then it puts back: ' + u.map((x) => { const p = changeParts(stripId(x)); return p.now === null ? p.head : p.head + ': ' + p.now; }).join('; ') + '.';
  }
  // One link's logged changes, newest first (the newest 10, plus the change a notice opened when it is older than those).
  function changesFor(entries, linkId, focusId) {
    const all = (Array.isArray(entries) ? entries : []).filter((x) => x && x.link === linkId && typeof x.id === 'string').slice().reverse();
    const top = all.slice(0, 10);
    const f = focusId ? all.find((x) => x.id === focusId) : null;
    if (f && !top.includes(f)) top.push(f);
    return top;
  }
  function leftWords(ms, now) {
    const t = Number(ms);
    if (!Number.isFinite(t)) return '';
    const left = t - (now === undefined ? Date.now() : now);
    if (left <= 0) return 'The time is up.';
    if (left < 60000) return 'Less than a minute left.';
    const m = Math.ceil(left / 60000);
    return 'About ' + plural(m, 'minute', 'minutes') + ' left.';
  }
  function inWords(ms) {
    if (!(ms > 0)) return 'now';
    if (ms < 60000) return 'in under a minute';
    return 'in about ' + plural(Math.ceil(ms / 60000), 'minute', 'minutes');
  }

  function fingerprintGroups(fp) {
    const s = String(fp == null ? '' : fp).replace(/[\s:-]+/g, '').toUpperCase();
    return (s.match(/.{1,4}/g) || []).join(' ');
  }

  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  function countsLine(counts, period) {
    const c = counts || {};
    const label = period === 'week' ? 'In the last week' : 'In the last day';
    return label + ': ' + plural(num(c.total), 'request', 'requests') + ', ' + num(c.failed) + ' failed, ' + num(c.refused) + ' refused';
  }

  // A peer's name is outside text from another install: control characters out, at most 80 characters; '' means unknown.
  const UNKNOWN_PEER = 'the other Maestro';
  function cleanName(x) { return typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : ''; }
  function peerLabel(x) { return cleanName(x) || UNKNOWN_PEER; }
  const MOUNTS = new Set();   // every mounted Links screen, for the live hook
  const LIVE_KINDS = { linked: 1, removed: 1, changed: 1, peer_shared: 1 };
  // What the other side shared with us (or stopped sharing), as a sentence; '' when nothing changed. Every name is outside text.
  function nameList(names) {
    const a = (Array.isArray(names) ? names : []).filter((x) => typeof x === 'string').map(cleanName).filter(Boolean).slice(0, 20);
    if (a.length <= 1) return a.join('');
    return a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  }
  function peerSharedText(ev) {
    if (!ev || typeof ev !== 'object') return '';
    const peer = peerLabel(ev.peerName), added = nameList(ev.added), removed = nameList(ev.removed);
    if (added) return peer + ' shared ' + added + ' with you: ' + (ev.level === 'look' ? 'answer questions and read shared files' : 'answer questions only') + '. You can talk to it under Linked in your agent list.';
    if (removed) return peer + ' stopped sharing ' + removed + ' with you.';
    return '';
  }
  const THEIRS_TITLE = 'Shared with you';
  const THEIRS_NONE = 'Nothing is shared with you yet.';
  // the names the other install shares with us, cleaned (outside text); [] when none
  function theirsNames(link) {
    const t = link && Array.isArray(link.theirs) ? link.theirs : [];
    return t.filter((x) => x && typeof x === 'object').map((x) => cleanName(x.name)).filter(Boolean).slice(0, 50);
  }
  const shareAgentCount = (share) => (share && Array.isArray(share.agents) ? share.agents.length : 0);

  // What the add-a-link view shows for a pairing status. buttons: cancel, match, nomatch, again, back.
  function stepFor(status, now) {
    const st = status || {};
    switch (st.state) {
      case 'open':
        return { step: 'open', title: 'Give the other side this invite', text: 'Copy the invite and send it to the other side.', buttons: ['cancel'] };
      case 'exchanging':
        return { step: 'exchanging', title: 'Connecting', text: 'Connecting to the other side…', buttons: ['cancel'] };
      case 'compare':
        return { step: 'compare', title: 'Compare the letters and numbers', text: 'Check that the other screen shows exactly the same letters and numbers.', buttons: ['match', 'nomatch', 'cancel'] };
      case 'waiting-peer':
        return { step: 'waiting-peer', title: 'Waiting for the other side to confirm', text: 'You confirmed. The link is made as soon as the other side confirms too.', buttons: ['cancel'] };
      case 'linked':
        return { step: 'linked', title: 'Linked with ' + peerLabel(st.peerName), text: 'Nothing is shared yet. To let the other side use one of your agents, ask Maestro to share it.', buttons: ['share', 'back'] };
      case 'failed':
      case 'cancelled':
        return { step: st.state, title: 'The pairing ended', text: (typeof st.error === 'string' && st.error) || 'The pairing ended.', buttons: ['again', 'back'] };
      case 'paused': {
        const base = (typeof st.error === 'string' && st.error) || 'Pairing is paused after too many wrong codes.';
        const until = Number(st.pausedUntil);
        const when = Number.isFinite(until) && until > 0 ? ' You can try again ' + inWords(until - (now === undefined ? Date.now() : now)) + '.' : ' Try again in a few minutes.';
        return { step: 'paused', title: 'Pairing is paused', text: base + when, buttons: ['back'] };
      }
      default:
        return { step: 'ended', title: 'The pairing ended', text: 'The pairing ended.', buttons: ['again', 'back'] };
    }
  }

  const TERMINAL = { linked: 1, failed: 1, cancelled: 1, paused: 1, idle: 1 };

  // ── styles (injected once) ─────────────────────────────────────────────────────────────────────────────────────
  const CSS = `
.nl-root { font-size: 0.85rem; color: var(--text, #1b1b1b); line-height: 1.45; margin-left: 0; }
.nl-root p { margin: 0 0 10px; }
.nl-choice { display: flex; flex-direction: column; gap: 2px; margin: 0 12px 8px 0; }
.nl-hint, .nl-dim { color: var(--text-dim, #666); }
.nl-h { font-size: 1rem; font-weight: 600; margin: 0 0 8px; }
.nl-row { display: block; border: 1px solid var(--border, #ccc); border-radius: 8px; padding: 10px 12px; margin: 0 0 8px; cursor: pointer; background: var(--bg-card, transparent); }
.nl-row:hover { border-color: var(--accent, #3D7BFF); }
.nl-name-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 8px; }
.nl-row-head { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.nl-name { min-height: 36px; padding: 4px 6px; margin: 0; background: transparent; border: 0; color: inherit; font: inherit; font-weight: 600; text-align: left; cursor: pointer; }
.nl-meta { color: var(--text-dim, #666); margin: 0 0 2px 6px; }
.nl-state { display: inline-block; min-height: 24px; padding: 2px 8px; border: 1px solid var(--border-strong, var(--border, #999)); border-radius: 12px; cursor: pointer; font-size: 0.8rem; color: var(--text, #1b1b1b); }
.nl-state:focus-visible, .nl-btn:focus-visible, .nl-name:focus-visible { outline: 2px solid var(--accent, #3D7BFF); outline-offset: 2px; }
.nl-expl { margin: 6px 0 2px 6px; color: var(--text, #1b1b1b); }
.nl-btn { min-height: 36px; padding: 6px 14px; margin: 0 8px 8px 0; border: 1px solid var(--border, #999); border-radius: 6px; background: var(--bg-input, transparent); color: var(--text, #1b1b1b); font: inherit; cursor: pointer; }
.nl-btn:hover { border-color: var(--accent, #3D7BFF); }
.nl-btn.nl-primary { background: var(--accent-fill, #2563EB); border-color: var(--accent-fill, #2563EB); color: var(--on-color-text, #fff); }
.nl-btn.nl-danger { border-color: var(--error, #d12d2d); color: var(--error, #d12d2d); }
.nl-btn:disabled { opacity: 0.55; cursor: default; }
.nl-switch-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 8px; }
.nl-actions { display: flex; flex-wrap: wrap; margin-top: 8px; }
.nl-field { display: block; margin: 0 0 10px; }
.nl-field > span { display: block; margin: 0 0 4px; color: var(--text-dim, #666); }
.nl-field input { box-sizing: border-box; width: 100%; max-width: 420px; min-height: 36px; padding: 6px 8px; background: var(--bg-input, #fff); border: 1px solid var(--border, #999); border-radius: 4px; color: var(--text, #1b1b1b); font: inherit; }
.nl-field.nl-model-check { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; }
.nl-model-cost { margin: -3px 0 6px 26px; font-size: 0.85em; }
.nl-field.nl-model-check > span { display: inline; margin: 0; color: inherit; }
.nl-field.nl-model-check input { flex: none; box-sizing: content-box; width: auto; max-width: none; height: auto; min-height: 0; padding: 0; margin: 0; }
.nl-big { display: block; margin: 4px 0 8px; padding: 10px 12px; border: 1px solid var(--border, #999); border-radius: 6px; font-family: var(--font-mono-ui, ui-monospace, monospace); font-size: 1.1rem; letter-spacing: 0.08em; word-break: break-all; user-select: all; background: var(--bg-input, transparent); }
.nl-fp { font-size: 1.6rem; letter-spacing: 0.12em; line-height: 1.5; word-break: normal; overflow-wrap: anywhere; }
.nl-msg { min-height: 1.2em; color: var(--text, #1b1b1b); }
.nl-msg.nl-err { color: var(--error, #d12d2d); font-weight: 600; }
.nl-confirm { border: 1px solid var(--error, #d12d2d); border-radius: 8px; padding: 10px 12px; margin: 8px 0; }
.nl-facts { margin: 0 0 10px; padding: 0; list-style: none; }
.nl-facts li { margin: 0 0 4px; }
.nl-alert { border: 1px solid var(--error, #d12d2d); border-radius: 8px; padding: 8px 12px; margin: 0 0 10px; }
.nl-alert strong { display: block; }
.nl-changes { margin: 0 0 10px; padding: 0; list-style: none; }
.nl-change { border: 1px solid var(--border, #999); border-radius: 8px; padding: 8px 12px; margin: 0 0 8px; }
.nl-change p { margin: 0 0 4px; }
.nl-change-words { margin: 0 0 6px; padding-left: 18px; }
.nl-change-focus { border-color: var(--accent, #3987e5); box-shadow: 0 0 0 2px var(--accent, #3987e5); }
.nl-change-words li { margin: 0 0 4px; }
.nl-change-was, .nl-change-now { display: block; padding-left: 12px; }
.nl-change-was { color: var(--text-dim, #6b6b6b); }
.nl-change-undone { opacity: 0.7; }
`;
  function injectStyle(doc) {
    try {
      if (!doc || !doc.createElement || !doc.head || (doc.getElementById && doc.getElementById('nl-style'))) return;
      const s = doc.createElement('style'); s.id = 'nl-style'; s.textContent = CSS; doc.head.appendChild(s);
    } catch { /* cosmetic */ }
  }

  // the account check shared with the share card (lib/ui-step-up-card.js): the page's copy, or the module (tests)
  function stepUpCard() {
    if (rootWin && rootWin.hubStepUpCard) return rootWin.hubStepUpCard;
    try { return typeof require === 'function' ? require('./ui-step-up-card.js') : null; } catch { return null; }
  }
  function refusals() {
    if (rootWin && rootWin.uiRefusals) return rootWin.uiRefusals;
    try { return typeof require === 'function' ? require('./ui-refusals.js') : null; } catch { return null; }
  }

  // ── the screens ────────────────────────────────────────────────────────────────────────────────────────────────
  function mount(host, env) {
    const e = env || {};
    const d = e.doc || (host && host.ownerDocument);
    const f = e.fetch || (rootWin && rootWin.fetch ? rootWin.fetch.bind(rootWin) : null);
    if (!host || !d || !f) return Promise.resolve(false);
    const nowMs = () => (typeof e.now === 'function' ? e.now() : Date.now());
    const setT = e.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const clearT = e.clearTimeout || ((t) => clearTimeout(t));
    const R = refusals();
    injectStyle(d);
    if (R && R.wire) R.wire(host);

    let gen = 0;          // the view that is current; an answer for an older view is dropped
    let pollTimer = null;
    let refreshTimer = null;
    let seq = 0;

    const h = (tag, cls, text) => { const x = d.createElement(tag); if (cls) x.className = cls; if (text !== undefined && text !== null) x.textContent = text; return x; };
    const attr = (x, k, v) => { x.setAttribute(k, v); return x; };
    const btn = (label, cls, fn) => {
      const b = h('button', 'nl-btn' + (cls ? ' ' + cls : ''), label); attr(b, 'type', 'button');
      b.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); fn(b); });
      return b;
    };
    // The recommendation line of a confirm box: words from hubRecommend.DEFAULTS[key] ({ choice, why }); buttons = { value: button }.
    // The line goes in before `before` (the row of buttons) and the button whose value is the choice is marked. No hubRecommend: nothing.
    const recBox = (box, before, key, buttons) => {
      try {
        const R = (rootWin && rootWin.hubRecommend) || (typeof hubRecommend !== 'undefined' ? hubRecommend : null);
        const w = R && R.DEFAULTS && R.DEFAULTS[key];
        if (!w || !buttons[w.choice]) return;
        const list = [];
        for (const k of Object.keys(buttons)) { attr(buttons[k], 'data-label', k); list.push(buttons[k]); }
        const rec = { choice: w.choice, label: buttons[w.choice].textContent, why: w.why };
        box.insertBefore(R.el(rec, d), before || null);
        R.mark(list, rec);
      } catch (_) { /* the box works without the line */ }
    };
    // "Ask Maestro …": the lead's chat opens with the words in its message box, not sent (the same door as the Settings help's "Ask Maestro about this")
    const askMaestro = (text) => {
      try {
        const H = typeof e.askLead === 'function' ? e.askLead : (rootWin && rootWin.hubSettingsHelp && rootWin.hubSettingsHelp.askLead);
        return H ? !!H(text) : false;
      } catch { return false; }
    };
    const field = (label, opts) => {
      const o = opts || {};
      const wrap = h('label', 'nl-field'); const id = 'nl-f-' + (++seq);
      attr(wrap, 'for', id);
      wrap.appendChild(h('span', '', label));
      const inp = h('input'); attr(inp, 'id', id); attr(inp, 'type', o.type || 'text');
      if (o.max) attr(inp, 'maxlength', o.max);
      if (o.autocomplete) attr(inp, 'autocomplete', o.autocomplete);
      if (o.inputmode) attr(inp, 'inputmode', o.inputmode);
      attr(inp, 'aria-label', label);
      wrap.appendChild(inp);
      return { wrap, input: inp };
    };
    function stopPoll() { if (pollTimer !== null) { clearT(pollTimer); pollTimer = null; } }
    function paint(...nodes) {
      host.textContent = '';
      const r = h('div', 'nl-root');
      for (const n of nodes) if (n) r.appendChild(n);
      host.appendChild(r);
      stepIntoView(r);
      return r;
    }
    // A new step (its heading changed) is brought into view: on the phone the
    // sheet keeps its scroll, so a short step after a long one opened above the top.
    let lastStep = null, painted = false;
    function stepIntoView(r) {
      const first = !painted; painted = true;
      const head = r.querySelector ? r.querySelector('h5') : null;
      if (!head) return;   // 'Loading…' and the list keep the last step, so a reload of the same screen never scrolls
      const key = head.textContent;
      if (key === lastStep) return;
      lastStep = key;
      if (first || typeof head.scrollIntoView !== 'function') return;
      try { head.scrollIntoView({ block: 'nearest' }); } catch (e) { /* older browsers */ }
    }
    function stopRefresh() { if (refreshTimer !== null) { clearT(refreshTimer); refreshTimer = null; } }
    let notice = null;        // { text, linkId } for the 'Linked with …' note on the list (null: none); it clears when the person leaves the list
    let shareNotice = null;   // the words of a peer_shared notice on the list (null: none); clears when the person leaves the list
    let pendingShare = null;
    let pendingNotice = null; // a link formed while another screen was open: the list shows it next time
    let cur = null;           // { g, what, last } of the running refresh, for an immediate re-read
    let pairGen = -1;         // the view that is a pairing
    function newView() { stopPoll(); stopRefresh(); notice = null; shareNotice = null; cur = null; return ++gen; }
    async function call(method, path, body) {
      try {
        const o = { method, credentials: 'include' };
        if (method === 'POST' || method === 'PUT') { o.headers = { 'Content-Type': 'application/json' }; o.body = JSON.stringify(body || {}); }
        const r = await f(path, o);
        let j = null;
        try { j = await r.json(); } catch { j = null; }
        return { ok: !!r.ok, status: r.status, json: j && typeof j === 'object' ? j : {} };
      } catch { return { ok: false, status: 0, json: { error: NO_REACH } }; }
    }
    const loopbackText = (r) => (r && r.json && typeof r.json.error === 'string' && r.json.error) || (r && r.json && typeof r.json.message === 'string' && r.json.message) || FAILED;
    const errText = (r) => (r && r.json && typeof r.json.error === 'string' && r.json.error) || FAILED;
    const setMsg = (node, text, isErr) => { node.textContent = text || ''; node.className = 'nl-msg' + (isErr ? ' nl-err' : ''); };

    // The state as words, pressable: the explanation opens and closes in place (tap, click, Enter, Space).
    function stateChip(link) {
      const conn = link.connected === true ? true : link.connected === false ? false : null;
      const chip = h('span', 'nl-state', stateWords(link.state, conn));
      attr(chip, 'role', 'button'); attr(chip, 'tabindex', '0'); attr(chip, 'aria-expanded', 'false');
      const expl = h('p', 'nl-expl', stateExplain(link.state, conn, endedPeer(link))); expl.hidden = true;
      const toggle = () => { const open = chip.getAttribute('aria-expanded') !== 'true'; chip.setAttribute('aria-expanded', open ? 'true' : 'false'); expl.hidden = !open; };
      chip.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); toggle(); });
      chip.addEventListener('keydown', (ev) => {
        if (ev && (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar')) { if (ev.preventDefault) ev.preventDefault(); if (ev.stopPropagation) ev.stopPropagation(); toggle(); }
      });
      expl.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); });
      chip.nlToggle = toggle;   // a quiet redraw opens again what the owner had opened
      return { chip, expl };
    }
    function lastWords(link, inRow) {
      if (link.state === 'ended-by-peer') return '';   // it cannot come back: no 'right now'
      if (link.connected === null || link.connected === undefined) return '';   // the connection core is not running here: nothing to say
      if (link.connected && inRow) return link.connectedSince ? 'since ' + whenWords(link.connectedSince, nowMs()) : '';   // the chip beside it already says Connected
      if (link.connected) return link.connectedSince ? 'Connected since ' + whenWords(link.connectedSince, nowMs()) : 'Connected now';
      const at = Number(link.lastConnected);
      if (Number.isFinite(at) && at > 0) return 'Last connected ' + whenWords(at, nowMs());
      return inRow ? '' : 'Not connected right now';   // in a row the chip beside it already says Not connected
    }
    function alertMark(link) {
      const a = attention(link);
      if (!a || !R || !R.alertMarkNode) return null;
      return R.alertMarkNode({ title: a.title, lines: [a.text] }, d);
    }

    // ── OFF / error ──
    // The links switch, in place: an opened confirm (class nl-confirm: the periodic refresh does not redraw while it is shown), the
    // two buttons disabled while the request is under way, the error inline (role=alert) with the buttons back.
    // on: true turns links on (then the list shows), false turns them off (then the off view shows).
    function switchConfirm(on, text, keepLabel, goLabel) {
      const box = h('div', 'nl-confirm nl-switch-confirm'); box.hidden = true;
      box.appendChild(h('p', 'nl-switch-text', text));
      const err = h('p', 'nl-msg nl-err', ''); attr(err, 'role', 'alert'); err.hidden = true;
      const row = h('div', 'nl-actions');
      let keepBtn, goBtn;
      keepBtn = btn(keepLabel, '', () => { if (keepBtn.disabled) return; box.hidden = true; err.hidden = true; });
      goBtn = btn(goLabel, 'nl-primary', async () => {
        if (goBtn.disabled) return;
        const g = gen;
        keepBtn.disabled = true; goBtn.disabled = true; err.hidden = true;
        const r = await call('POST', '/api/net/enabled', { on });
        if (g !== gen) return;
        if (r.ok) { if (on) showList(); else offView(); return; }
        keepBtn.disabled = false; goBtn.disabled = false;
        err.textContent = errText(r); err.hidden = false;
      });
      row.appendChild(keepBtn); row.appendChild(goBtn);
      box.appendChild(row); box.appendChild(err);
      recBox(box, row, on ? 'linksOn' : 'linksOff', { keep: keepBtn, go: goBtn });
      return box;
    }
    function offView() {
      newView();
      const actions = h('div', 'nl-actions');
      const confirmBox = switchConfirm(true, SWITCH_ON_TEXT, 'Keep links off', 'Turn on links');
      actions.appendChild(btn('Turn on links', 'nl-primary', () => { confirmBox.hidden = false; }));
      actions.appendChild(btn('Ask Maestro to turn on links', '', () => askMaestro(OFF_ASK)));
      return paint(h('p', 'nl-off', OFF_TEXT), actions, confirmBox);
    }
    // the top row of the list: links are on, and the way to turn them off
    function switchRow() {
      const wrap = h('div', 'nl-switch');
      const row = h('div', 'nl-switch-row');
      const confirmBox = switchConfirm(false, SWITCH_OFF_TEXT, 'Keep links on', 'Turn off links');
      row.appendChild(h('span', 'nl-on-line', ON_LINE));
      row.appendChild(btn('Turn off links', '', () => { confirmBox.hidden = false; }));
      wrap.appendChild(row); wrap.appendChild(confirmBox);
      return wrap;
    }
    function errorView(text, retry) {
      const m = h('p', 'nl-msg nl-err', text); attr(m, 'role', 'alert');
      paint(m, btn('Try again', '', retry));
    }

    // ── LIST ──
    async function showList() {
      const g = newView();
      if (pendingNotice !== null) { notice = pendingNotice; pendingNotice = null; }
      if (pendingShare !== null) { shareNotice = pendingShare; pendingShare = null; }
      paint(h('p', 'nl-hint', 'Loading…'));
      const r = await call('GET', '/api/net/links');
      if (g !== gen) return false;
      if (r.status === 404) { offView(); return true; }
      if (!r.ok) { errorView(errText(r), showList); return false; }
      drawList(r.json);
      // a pairing still going on (the page was reloaded or Settings closed mid-way): offer to go back to it
      const p = await call('GET', '/api/net/pair');
      if (g !== gen) return true;
      const ps = p.ok && p.json ? p.json : null;
      placeOngoing(ps, g);
      startRefresh(g, 'list', listKey(r.json, ps));
      return true;
    }
    // which pairing a status is (a later one has another window, role or end time)
    function pairKey(ps) { return ps && ONGOING[ps.state] ? JSON.stringify([ps.role || '', ps.windowId || '', ps.expiresAt || '']) : ''; }
    function placeOngoing(ps, g) {
      for (const old of all('.nl-ongoing')) if (old.parentNode) old.parentNode.removeChild(old);
      if (!ps || !ONGOING[ps.state]) return;
      const shownKey = pairKey(ps);
      const box = h('div', 'nl-alert nl-ongoing');
      box.appendChild(h('span', '', ONGOING_TEXT));
      const row = h('div', 'nl-actions');
      row.appendChild(btn('Go back to it', 'nl-primary', () => startPairing({ windowInfo: null, status: ps })));
      row.appendChild(btn('Cancel it', '', async () => {
        // only the pairing this box shows: if another one is current now, nothing is cancelled and the list is read again
        const now = await call('GET', '/api/net/pair');
        if (g !== gen) return;
        if (!(now.ok && now.json && pairKey(now.json) === shownKey)) { showList(); return; }
        await call('POST', '/api/net/pair/cancel');
        if (g === gen) showList();
      }));
      box.appendChild(row);
      host.insertBefore(box, host.firstChild);
    }
    // what the list shows, including the words that change with time alone (since when, the over-a-day hint)
    function listKey(j, ps) {
      const links = j && Array.isArray(j.links) ? j.links : [];
      return JSON.stringify([j, pairKey(ps), links.map((l) => lastWords(l, true) + '|' + staleHint(l, nowMs()) + '|' + JSON.stringify(theirsNames(l)))]);
    }
    function linkKey(j) {
      const l = (j && j.link) || {};
      return JSON.stringify([j, lastWords(l) + '|' + staleHint(l, nowMs()), Array.isArray(j && j.theirs) ? j.theirs : []]);
    }
    function noticeNode(name, linkId) {
      const n = h('p', 'nl-msg nl-linked'); attr(n, 'role', 'status');
      n.appendChild(h('span', '', 'Linked with '));
      n.appendChild(h('span', 'nl-linked-name', name));
      n.appendChild(h('span', '', '. Nothing is shared yet: choose what to share by asking Maestro to share an agent.'));
      if (typeof linkId === 'string' && linkId) n.nlLinkId = linkId;
      return n;
    }
    // This Maestro's name (the name the other side sees): read with GET /api/net/self-name when the list renders,
    // changed with PUT /api/net/self-name. Hidden when the read fails. One wording on desktop, phone and Simple (this file).
    function selfNameRow() {
      const g = gen;
      const slot = h('div', 'nl-name-slot');   // the row is put in it only when the read answers; a failed read leaves it empty
      const editRow = (body, current) => {
        if (g !== gen) return;
        body.textContent = '';
        const fld = h('label', 'nl-field'); const inp = h('input');
        attr(inp, 'type', 'text'); attr(inp, 'maxlength', '80'); attr(inp, 'aria-label', NAME_LABEL);
        inp.value = current;
        fld.appendChild(inp); body.appendChild(fld);
        const err = h('span', 'nl-msg nl-err', ''); body.appendChild(err);
        const saveBtn = btn('Save', 'nl-primary', async () => {
          if (saveBtn.disabled) return;
          saveBtn.disabled = true;
          const r = await call('PUT', '/api/net/self-name', { name: inp.value });
          if (g !== gen) { saveBtn.disabled = false; return; }
          saveBtn.disabled = false;
          if (!r.ok) { setMsg(err, r.status === 400 ? NAME_INVALID : errText(r), true); return; }   // 400 invalid_name: the fixed words
          setRow(r.json || {});   // success: the new name shows
        });
        const cancelBtn = btn('Cancel', '', () => { if (g === gen) setRow({ name: current, isDefault: false }); });
        body.appendChild(saveBtn); body.appendChild(cancelBtn);
      };
      const setRow = (nm) => {
        if (g !== gen) return;
        slot.textContent = '';
        const wrap = h('div', 'nl-name-row');
        const body = h('span', 'nl-name-body');
        wrap.appendChild(h('span', 'nl-dim', NAME_LABEL));
        body.appendChild(h('span', 'nl-name-val', nm.name));
        if (nm.isDefault) { body.appendChild(d.createTextNode(' ')); body.appendChild(h('span', 'nl-dim', NAME_DEFAULT)); }
        body.appendChild(btn('Change', '', () => editRow(body, nm.name)));
        wrap.appendChild(body);
        slot.appendChild(wrap);
      };
      call('GET', '/api/net/self-name').then((r) => {
        if (g !== gen) return;
        if (r.ok && r.json && typeof r.json.name === 'string') setRow(r.json);   // a failed read hides the row: nothing is put in the slot
      });
      return slot;
    }
    function drawList(j) {
      const links = Array.isArray(j.links) ? j.links : [];
      if (notice !== null) {
        const l = links.find((x) => x && x.id === notice.linkId);
        if (!l || shareAgentCount(l.share) > 0 || theirsNames(l).length > 0) notice = null;   // the list says the link is gone or something is shared now
      }
      const nodes = [switchRow()];
      if (notice !== null) nodes.push(noticeNode(notice.text, notice.linkId));
      if (shareNotice !== null) { const n = h('p', 'nl-msg nl-peer-shared'); attr(n, 'role', 'status'); n.textContent = shareNotice; nodes.push(n); }
      nodes.push(selfNameRow());
      if (j.cleanupPending === true) { const n = h('p', 'nl-msg nl-cleanup'); attr(n, 'role', 'status'); n.textContent = REMOVED_RETRY; nodes.push(n); }   // a removed link's clean-up is still kept
      if (!links.length) nodes.push(h('p', 'nl-empty', 'No links yet.'));
      for (const l of links) nodes.push(listRow(l));
      const actions = h('div', 'nl-actions');
      actions.appendChild(btn('Add a link', 'nl-primary', () => showAdd()));
      nodes.push(actions);
      paint(...nodes);
    }

    // ── WHILE A SCREEN IS OPEN: re-read every REFRESH_MS; redraw only when the data changed and nothing is under way here ──
    // (an open confirm box or account check, typed text, a field with the cursor, a button waiting for its answer).
    // The scroll position, the focused button and any state explanation the owner opened are kept. Settings closed: it stops.
    function startRefresh(g, what, last) {
      stopRefresh();
      cur = { g, what, last };
      refreshTimer = setT(() => { refreshTick(g, what, last); }, REFRESH_MS);
    }
    function shown(x) { return !!x && x.hidden !== true; }
    function busy() {
      if (all('.nl-confirm').some(shown) || all('.nl-resume-check').some(shown) || all('.nl-models-form').some(shown) || all('.su-check').length) return true;
      if (all('button').some((b) => b.disabled === true)) return true;
      const act = d.activeElement || null;
      return all('input').some((i) => i === act || String(i.value || '') !== '') || all('textarea').some((i) => i === act || String(i.value || '') !== '');
    }
    function all(sel) { try { return Array.from(host.querySelectorAll(sel) || []); } catch { return []; } }
    function onScreen() {
      if (host.isConnected === false) return null;   // Settings was closed: its contents are gone
      if (d.hidden === true) return false;
      try { if (typeof host.getClientRects === 'function' && host.getClientRects().length === 0 && host.isConnected === true) return false; } catch { /* shown */ }
      return true;
    }
    // One tick. The timer is always armed again, even after an exception in the draw path; only the deliberate stops
    // (Settings closed, no longer an admin, links off, the link gone, another view) leave it off.
    async function refreshTick(g, what, last) {
      refreshTimer = null;
      if (g !== gen) return;
      const st = { last, again: true };
      try { await refreshStep(g, what, st); } catch (err) { /* the next tick tries again */ }
      let on = null;
      try { on = onScreen(); } catch (err) { on = true; }
      if (st.again && g === gen && on !== null) startRefresh(g, what, st.last);
    }
    async function refreshStep(g, what, st) {
      const stop = () => { st.again = false; };
      const on = onScreen();
      if (on === null) return stop();   // no timer left behind
      if (on && !busy()) {
        const r = await call('GET', what === 'list' ? '/api/net/links' : '/api/net/links/' + encodeURIComponent(what.id));
        if (g !== gen || onScreen() === null) return stop();
        if (r.status === 403) { newView(); const m = h('p', 'nl-msg nl-err', errText(r)); attr(m, 'role', 'alert'); paint(m); return stop(); }   // no longer an admin here: nothing more is shown or read
        if (what === 'list' && r.status === 404) { newView(); offView(); return stop(); }   // links were switched off
        if (what !== 'list' && r.status === 404) { showList(); return stop(); }   // removed meanwhile (here or elsewhere), or switched off: the list says which
        if (r.ok && r.json) {
          let ps = null;
          if (what === 'list') { const p = await call('GET', '/api/net/pair'); if (g !== gen || onScreen() === null) return stop(); ps = p.ok && p.json ? p.json : null; }
          const key = what === 'list' ? listKey(r.json, ps) : linkKey(r.json);
          if (key !== st.last && !busy()) {
            keepPlace(() => (what === 'list' ? redrawList(r.json, ps, g) : drawLink(r.json, what.id, { ...what.o, quiet: true, keepChanges: all('.nl-changes-box')[0] || null })));
            st.last = key;
          }
        }
      }
    }
    function redrawList(j, ps, g) {
      drawList(j);
      placeOngoing(ps, g);   // the offer to go back to a pairing, from the pairing as it is now
    }
    function keepPlace(draw) {
      const scrolled = [];
      for (let x = host.parentNode; x; x = x.parentNode) if (typeof x.scrollTop === 'number' && x.scrollTop > 0) scrolled.push([x, x.scrollTop]);
      const act = d.activeElement || null;
      const inHost = act && act !== host && typeof host.contains === 'function' && host.contains(act);
      const focusText = inHost && act.tagName === 'BUTTON' ? act.textContent : null;
      const focusRow = inHost && typeof act.closest === 'function' ? (act.closest('.nl-row') || null) : null;
      const focusRowId = focusRow ? focusRow.getAttribute('data-id') : null;
      const chipKey = (c) => { const row = typeof c.closest === 'function' ? c.closest('.nl-row') : null; return row ? 'row:' + row.getAttribute('data-id') : 'screen'; };
      const opened = new Set(all('.nl-state').filter((c) => c.getAttribute('aria-expanded') === 'true').map(chipKey));   // by link, never by position
      draw();
      all('.nl-state').forEach((c) => { if (opened.has(chipKey(c)) && c.getAttribute('aria-expanded') !== 'true' && typeof c.nlToggle === 'function') c.nlToggle(); });
      if (focusText !== null) {
        const inRow = focusRowId ? all('.nl-row').find((r) => r.getAttribute('data-id') === focusRowId) : null;
        const pool = inRow ? Array.from(inRow.querySelectorAll('button') || []) : all('button');
        const b = pool.find((x) => x.textContent === focusText);
        if (b) { try { b.focus({ preventScroll: true }); } catch { /* cosmetic */ } }
      }
      for (const [x, top] of scrolled) x.scrollTop = top;
    }

    // A share change redraws the whole link screen (showLink paints 'Loading…' first, which empties the host and shortens the page, so the
    // browser clamps the scroll of the Settings page or phone sheet and the owner lands on a later section). Remember every scrolled
    // ancestor, redraw, put the scroll back, then bring the same link's models part into view (never a jump to the top or the toast).
    async function showLinkKeepingPlace(id, opts) {
      const scrolled = [];
      for (let x = host.parentNode; x; x = x.parentNode) if (typeof x.scrollTop === 'number' && x.scrollTop > 0) scrolled.push([x, x.scrollTop]);
      await showLink(id, opts);
      for (const [x, top] of scrolled) { try { x.scrollTop = top; } catch { /* cosmetic */ } }
      const part = all('.nl-models-h')[0] || all('.nl-root')[0] || null;
      try { if (part && typeof part.scrollIntoView === 'function') part.scrollIntoView({ block: 'nearest' }); } catch { /* cosmetic */ }
    }

    function listRow(link) {
      const row = h('div', 'nl-row'); attr(row, 'data-id', link.id);
      const head = h('div', 'nl-row-head');
      const name = h('button', 'nl-name', link.name || 'Unnamed link'); attr(name, 'type', 'button');
      head.appendChild(name);
      const mark = alertMark(link); if (mark) head.appendChild(mark);
      row.appendChild(head);
      const meta = h('div', 'nl-meta');
      meta.appendChild(h('span', 'nl-kind', kindWords(link.kind)));
      meta.appendChild(h('span', '', ' · '));
      const sc = stateChip(link);
      meta.appendChild(sc.chip);
      const lw = lastWords(link, true);
      if (lw) { meta.appendChild(h('span', '', ' · ')); meta.appendChild(h('span', 'nl-last', lw)); }
      row.appendChild(meta);
      row.appendChild(sc.expl);
      { const hint = staleHint(link, nowMs()); if (hint) row.appendChild(h('div', 'nl-meta nl-stale', hint)); }   // lined up with the row's other lines
      const sharing = shareAgentCount(link.share) > 0, theirNames = theirsNames(link);
      if (theirNames.length) {
        const shown = theirNames.slice(0, 5).join(', ') + (theirNames.length > 5 ? ', +' + (theirNames.length - 5) + ' more' : '');
        row.appendChild(h('div', 'nl-meta nl-share nl-share-theirs', THEIRS_TITLE + ': ' + shown + ' (' + LEVEL_WORDS.answer + ')'));
      }
      if (sharing) row.appendChild(h('div', 'nl-meta nl-share nl-share-ours', 'You share: ' + shareLine(link.share)));
      else if (!theirNames.length) row.appendChild(h('div', 'nl-meta nl-share', shareLine(link.share)));
      row.addEventListener('click', () => { showLink(link.id); });
      return row;
    }

    // ── ONE LINK ──
    async function showLink(id, opts) {
      const g = newView();
      paint(h('p', 'nl-hint', 'Loading…'));
      const r = await call('GET', '/api/net/links/' + encodeURIComponent(id));
      if (g !== gen) return;
      if (!r.ok) {
        paint(h('p', 'nl-msg nl-err', r.status === 404 ? 'This link was not found.' : errText(r)), btn('Back to links', '', showList));
        return;
      }
      drawLink(r.json || {}, id, opts || {});
      startRefresh(g, { id, o: { notice: (opts && opts.notice) || '' } }, linkKey(r.json || {}));
    }
    // ── RECENT SHARING CHANGES (the lead's net_share changes to this link; the server gives each its words and canUndo) ──
    async function loadChanges(box, linkId, g, o) {
      box.textContent = '';
      box.appendChild(h('p', 'nl-hint', 'Loading…'));
      const r = await call('GET', '/api/net/share-changes');
      if (g !== gen) return;
      box.textContent = '';
      if (!r.ok) { box.appendChild(h('p', 'nl-msg nl-err', errText(r))); return; }
      const list = changesFor(r.json.entries, linkId, o && o.focus);
      if (!list.length) { box.appendChild(h('p', 'nl-dim', CHANGES_NONE)); return; }
      const ul = h('ul', 'nl-changes');
      const undone = new Set((Array.isArray(r.json.entries) ? r.json.entries : []).filter((x) => x && x.action === 'undo' && typeof x.undoes === 'string').map((x) => x.undoes));
      for (const c of list) ul.appendChild(changeRow(c, linkId, g, undone, o));
      box.appendChild(ul);
      const focus = o && o.focus ? Array.from(ul.children || []).find((x) => x.getAttribute && x.getAttribute('data-change') === o.focus) || null : null;   // compared, never built into a selector
      if (focus) {
        focus.classList.add('nl-change-focus');
        try { if (typeof focus.scrollIntoView === 'function') focus.scrollIntoView({ block: 'center' }); } catch { /* cosmetic */ }
      }
    }
    function changeRow(c, linkId, g, undone, o) {
      const li = h('li', 'nl-change'); attr(li, 'data-change', c.id);
      li.appendChild(h('p', 'nl-dim', [whenWords(c.at, nowMs()), whoWords(c)].filter(Boolean).join(' · ')));
      const words = Array.isArray(c.words) && c.words.length ? c.words : ['A change to what is shared.'];
      const wl = h('ul', 'nl-change-words');
      for (const w of words) {
        const p = changeParts(w);
        const item = h('li', '', p.now === null ? p.head : p.head + ':');
        if (p.now !== null) { item.appendChild(h('span', 'nl-change-was', 'Before: ' + p.before)); item.appendChild(h('span', 'nl-change-now', 'Now: ' + p.now)); }
        wl.appendChild(item);
      }
      li.appendChild(wl);
      if (undone && undone.has(c.id)) { li.classList.add('nl-change-undone'); li.appendChild(h('p', 'nl-dim', 'Undone by you')); }
      const rowMsg = h('p', 'nl-msg'); attr(rowMsg, 'role', 'status');
      if (o && o.rowNotice && o.focus === c.id) setMsg(rowMsg, o.rowNotice);
      if (c.canUndo === true) {
        let check = null, cancelBtn = null;
        const SU = stepUpCard();
        const undo = async (b) => {
          const given = check ? check.read() : null;
          if (check) check.clear();
          b.disabled = true; if (cancelBtn) cancelBtn.disabled = true;   // nothing can close the check while the undo is on its way
          setMsg(rowMsg, 'Undoing…');
          const r = await call('POST', '/api/net/share-changes/undo', given ? { id: c.id, password: given.password, code: given.code } : { id: c.id });
          if (g !== gen) return;
          b.disabled = false; if (cancelBtn) cancelBtn.disabled = false;
          if (r.ok) { showLink(linkId, { rowNotice: (r.json && r.json.text) || 'Undone.', focus: c.id }); return; }   // the screen reloads; the words stay on this row
          if (r.status === 403 && r.json && r.json.stepUp === true && SU) {
            // the undo gives back a lot: the same account check as the share card, in place; the same Undo button sends with it
            setMsg(rowMsg, '');
            if (!check) {
              SU.ensureStyle(d);
              check = SU.mount(d, li, { totp: SU.totpOn(rootWin && rootWin.hubMe), then: undoThen(c), onSubmit: () => undo(b) });
              li.insertBefore(check.el, actions);
              // Cancel beside Undo while the check is open: closes it, nothing sent
              const drop = (x) => { if (x && x.parentNode) x.parentNode.removeChild(x); };
              const cancel = btn('Cancel', '', () => { if (check) { check.clear(); drop(check.el); check = null; } drop(cancel); cancelBtn = null; setMsg(rowMsg, ''); });
              cancelBtn = cancel;
              actions.insertBefore(cancel, actions.firstChild);
              check.focus();
            } else check.failed({ error: errText(r), stepUp: true });
            // the buttons under the check stay in view (on a phone with the keyboard up, a bar may cover the foot of the sheet)
            try { if (typeof actions.scrollIntoView === 'function') actions.scrollIntoView({ block: 'center' }); } catch { /* cosmetic */ }
            return;
          }
          setMsg(rowMsg, errText(r), true);   // 409: the server's sentence (it changed since, the time has passed, ...)
        };
        const actions = h('div', 'nl-actions');
        actions.appendChild(btn('Undo', '', (b) => undo(b)));
        li.appendChild(actions);
      }
      li.appendChild(rowMsg);
      return li;
    }
    // ── MODELS shared on one link: the list (with Stop sharing), the Share a model form, the review card and the account check ──
    const fmtNum = (n) => { const x = Number(n); return Number.isFinite(x) ? x.toLocaleString('en-US') : String(n == null ? '' : n); };
    const modelLine = (m) => {
      const L = (m && m.limits) || {};
      return (m.display || m.id || 'A model') + ' — ' + fmtNum(L.concurrent) + ' at a time, ' + fmtNum(L.tokensPerDay) + ' tokens a day, ' + fmtNum(L.rpm) + ' calls a minute';
    };
    function modelsPart(j, id, controls) {
      const nodes = [];
      const shared = (Array.isArray(j.models) ? j.models : []).filter((m) => m && typeof m.id === 'string');
      const local = (Array.isArray(j.localModels) ? j.localModels : []).filter((m) => m && typeof m.id === 'string');
      const defaults = j.modelDefaults || {};
      const useLine = (label, u) => {
        let t = label + ': ' + fmtNum(u.calls) + ' calls, ' + fmtNum((Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0)) + ' tokens';
        if (Number(u.planUsd) > 0) t += ', about $' + Number(u.planUsd).toFixed(2) + ' of your Claude plan';
        if (Number(u.moneyUsd) > 0) t += ', $' + Number(u.moneyUsd).toFixed(2) + ' billed to your API keys';
        return h('p', 'nl-dim nl-models-use', t);
      };
      const mu = j.modelUse && typeof j.modelUse === 'object' ? j.modelUse : null;
      const useNodes = [];
      if (mu && ((mu.today && mu.today.calls > 0) || (mu.week && mu.week.calls > 0))) {
        useNodes.push(useLine('Use by this link today', mu.today || {}));
        useNodes.push(useLine('Last 7 days', mu.week || {}));
      }
      if (!shared.length && !controls && !useNodes.length) return nodes;
      nodes.push(h('h5', 'nl-h nl-models-h', 'Models'));
      for (const n of useNodes) nodes.push(n);
      const panel = h('div', 'nl-models-form'); panel.hidden = true;   // an open panel holds the quiet redraw off (see busy)
      const perr = h('p', 'nl-msg'); attr(perr, 'role', 'status');
      const path = '/api/net/links/' + encodeURIComponent(id) + '/share-models';
      let pending = false;   // one send at a time for this panel: a second click, Enter or Cancel waits for the answer
      const close = () => { if (pending) return; panel.textContent = ''; panel.hidden = true; setMsg(perr, ''); };
      // one send; `ctx` = { models, expect, check, card } — the same body again carries expect (+ the account check's password and code)
      const send = async (ctx, b) => {
        if (pending) return;
        pending = true;
        const lock = (on) => { for (const x of Array.from(panel.querySelectorAll('button') || [])) x.disabled = on; if (b) b.disabled = on; };
        lock(true);
        const body = { models: ctx.models };
        if (ctx.expect) body.expect = ctx.expect;
        const given = ctx.check ? ctx.check.read() : null;
        if (ctx.check) ctx.check.clear();
        if (given) { body.password = given.password; body.code = given.code; }
        let r;
        try { r = await call('POST', path, body); } catch { r = { ok: false, status: 0, json: null }; }
        pending = false;
        if (r.ok && r.json && r.json.needsConfirm === true) { card(ctx.models, r.json); return; }   // the panel is redrawn
        if (r.ok) { pending = true; showLinkKeepingPlace(id, { notice: (r.json && r.json.text) || 'Done.' }); return; }   // the screen is redrawn; this panel is done
        if (r.status === 409 && r.json && r.json.stale === true) { showLinkKeepingPlace(id, { notice: errText(r) }); return; }   // the share changed: a fresh screen, a fresh review
        lock(false);   // the panel stays open: its buttons work again
        if (r.status === 403 && r.json && r.json.stepUp === true) {
          const SU = stepUpCard();
          if (ctx.check) { ctx.check.failed({ error: errText(r), stepUp: true }); return; }
          if (SU) {   // asked for the check before a card (or without one): open it here
            SU.ensureStyle(d);
            ctx.check = SU.mount(d, panel, { totp: SU.totpOn(rootWin && rootWin.hubMe), then: '', onSubmit: () => send(ctx, null) });
            ctx.check.failed({ error: errText(r), stepUp: true });
            return;
          }
        }
        setMsg(perr, errText(r), true);   // 400 and the rest: the server's sentence
      };
      const card = (models, data) => {
        panel.textContent = ''; panel.hidden = false; setMsg(perr, '');
        const c = data.card || {};
        const ctx = { models, expect: data.expect, check: null };
        if (c.title) panel.appendChild(h('p', 'nl-account-text', c.title));
        const ul = h('ul', 'nl-facts');
        for (const row of Array.isArray(c.rows) ? c.rows : []) {
          const x = h('li'); x.appendChild(h('span', 'nl-dim', String(row.label) + ': ')); x.appendChild(h('span', '', String(row.value))); ul.appendChild(x);
        }
        panel.appendChild(ul);
        const SU = stepUpCard();
        if (c.stepUp === true && SU) {
          SU.ensureStyle(d);
          ctx.check = SU.mount(d, panel, { totp: SU.totpOn(rootWin && rootWin.hubMe), then: '', onSubmit: () => send(ctx, null) });
        }
        const acts = h('div', 'nl-actions');
        const removing = !!(models && Array.isArray(models.remove) && models.remove.length) && !(models.add && models.add.length);
        const limitsOnly = !!(models && models.limits) && !(models.add && models.add.length) && !(models.remove && models.remove.length);
        acts.appendChild(btn(removing ? 'Yes, stop sharing' : limitsOnly ? 'Save' : 'Share', 'nl-primary', (b) => send(ctx, b)));
        acts.appendChild(btn('Cancel', '', close));
        panel.appendChild(acts);
        if (ctx.check) ctx.check.focus();
      };
      const unshared = local.filter((m) => !shared.some((s) => s.id === m.id));
      const form = () => {
        if (pending) return;
        panel.textContent = ''; panel.hidden = false; setMsg(perr, '');
        if (!unshared.length) {
          panel.appendChild(h('p', 'nl-dim', 'No models on this computer to share.'));
          const a = h('div', 'nl-actions'); a.appendChild(btn('Cancel', '', close)); panel.appendChild(a);
          return;
        }
        panel.appendChild(h('p', 'nl-dim nl-models-form-h', 'Models on this computer'));
        const picks = [];
        for (const m of unshared) {
          const row = h('div', 'nl-model-pick');
          const lab = h('label', 'nl-field nl-model-check');
          const cb = h('input'); attr(cb, 'type', 'checkbox'); attr(cb, 'aria-label', m.display || m.id);
          const away = m.available === false;   // not on this computer now: shown, never tickable
          if (away) cb.disabled = true;
          lab.appendChild(cb); lab.appendChild(h('span', '', (m.display || m.id) + (away ? (m.why === "can't be shared yet" ? " (can't be shared yet)" : (/^codex-cli\//.test(m.id) && m.why ? ' (' + m.why + ')' : ' (not available on this computer)')) : '')));   // a ChatGPT model with the box missing shows its own sentence, not the generic wrapper
          const costWords = m.kind === 'subscription' ? (/^codex-cli\//.test(m.id) ? 'Uses your ChatGPT plan' : 'Uses your Claude plan') : m.kind === 'api' ? 'Billed to your API key' : '';
          const costNote = costWords ? h('div', 'nl-dim nl-model-cost', costWords) : null;   // a small note under the name
          const lim = h('div', 'nl-model-limits'); lim.hidden = true;
          const f1 = field('At a time', { type: 'number' }), f2 = field('Tokens a day', { type: 'number' }), f3 = field('Calls a minute', { type: 'number' });
          f1.input.value = String(defaults.concurrent == null ? '' : defaults.concurrent);
          f2.input.value = String(defaults.tokensPerDay == null ? '' : defaults.tokensPerDay);
          f3.input.value = String(defaults.rpm == null ? '' : defaults.rpm);
          lim.appendChild(f1.wrap); lim.appendChild(f2.wrap); lim.appendChild(f3.wrap);
          const sync = () => { lim.hidden = cb.checked !== true; };
          cb.addEventListener('change', sync); cb.addEventListener('click', sync);
          row.appendChild(lab); if (costNote) row.appendChild(costNote); row.appendChild(lim); panel.appendChild(row);
          picks.push({ m, cb, f1, f2, f3 });
        }
        const acts = h('div', 'nl-actions');
        acts.appendChild(btn('Review', 'nl-primary', (b) => {
          const on = picks.filter((p) => p.cb.checked === true && p.m.available !== false);
          if (!on.length) { setMsg(perr, 'Choose a model to share.', true); return; }
          const limits = {};
          for (const p of on) {
            const v = [p.f1, p.f2, p.f3].map((f) => Number(f.input.value));
            if (v.some((n) => !Number.isFinite(n) || n < 0)) { setMsg(perr, 'Limits must be numbers.', true); return; }
            limits[p.m.id] = { concurrent: v[0], tokensPerDay: v[1], rpm: v[2] };
          }
          send({ models: { add: on.map((p) => p.m.id), limits }, expect: null, check: null }, b);
        }));
        acts.appendChild(btn('Cancel', '', close));
        panel.appendChild(acts);
      };
      // Edit limits: a small form with the current numbers; Save sends a limits-only change through the same path as sharing
      const LIMIT_RULES = [['At a time', 'concurrent', 1, 8], ['Tokens a day', 'tokensPerDay', 1000, 100000000], ['Calls a minute', 'rpm', 1, 600]];
      const editLimits = (m) => {
        if (pending) return;
        panel.textContent = ''; panel.hidden = false; setMsg(perr, '');
        const L = m.limits || {};
        panel.appendChild(h('p', 'nl-dim nl-models-form-h', 'Limits for ' + (m.display || m.id)));
        const fs = LIMIT_RULES.map(([label, key]) => { const f = field(label, { type: 'number' }); f.input.value = String(L[key] == null ? '' : L[key]); panel.appendChild(f.wrap); return f; });
        const acts = h('div', 'nl-actions');
        acts.appendChild(btn('Save', 'nl-primary', (b) => {
          const limits = {};
          for (let i = 0; i < LIMIT_RULES.length; i++) {
            const [label, key, lo, hi] = LIMIT_RULES[i];
            const raw = String(fs[i].input.value).trim();
            const n = Number(raw);
            if (raw === '' || !Number.isInteger(n) || n < lo || n > hi) { setMsg(perr, label + ' must be a whole number from ' + fmtNum(lo) + ' to ' + fmtNum(hi) + '.', true); return; }
            limits[key] = n;
          }
          send({ models: { limits: { [m.id]: limits } }, expect: null, check: null }, b);
        }));
        acts.appendChild(btn('Cancel', '', close));
        panel.appendChild(acts);
      };
      if (!shared.length) nodes.push(h('p', 'nl-share nl-models-none', 'No models shared.'));
      else {
        const ul = h('ul', 'nl-facts nl-share nl-models');
        for (const m of shared) {
          const li = h('li', 'nl-model'); attr(li, 'data-model', m.id);
          li.appendChild(h('span', '', modelLine(m)));
          if (controls) {
            li.appendChild(d.createTextNode(' ')); li.appendChild(btn('Edit limits', '', () => editLimits(m)));
            li.appendChild(d.createTextNode(' ')); li.appendChild(btn('Stop sharing', '', (b) => send({ models: { remove: [m.id] }, expect: null, check: null }, b)));
          }
          ul.appendChild(li);
        }
        nodes.push(ul);
      }
      if (controls) { const sa = h('div', 'nl-actions'); sa.appendChild(btn('Share a model', '', form)); nodes.push(sa); }
      nodes.push(panel); nodes.push(perr);
      return nodes;
    }
    function drawLink(j, id, o) {
      const link = j.link || {};
      const msg = h('p', 'nl-msg'); attr(msg, 'role', 'status');
      const nodes = [];
      const title = h('h5', 'nl-h', link.name || 'Unnamed link'); nodes.push(title);
      const a = attention(link);
      if (a) { const box = h('div', 'nl-alert'); box.appendChild(h('strong', '', a.title)); box.appendChild(h('span', '', a.text)); nodes.push(box); }
      const facts = h('ul', 'nl-facts');
      const li = (label, text) => { const x = h('li'); x.appendChild(h('span', 'nl-dim', label + ': ')); x.appendChild(h('span', '', text)); return x; };
      facts.appendChild(li('Kind', kindWords(link.kind)));
      const sc = stateChip(link);
      const stateLi = h('li'); stateLi.appendChild(h('span', 'nl-dim', 'State: ')); stateLi.appendChild(sc.chip); facts.appendChild(stateLi);
      const ended = link.state === 'ended-by-peer';
      if (ended) { sc.expl.hidden = false; sc.chip.setAttribute('aria-expanded', 'true'); }   // what happened, said at once
      nodes.push(facts); nodes.push(sc.expl);
      { const lw = lastWords(link); if (lw) nodes.push(h('p', 'nl-last', lw)); }
      { const hint = staleHint(link, nowMs()); if (hint) nodes.push(h('p', 'nl-dim nl-stale', hint)); }   // after when it last connected: the reason first

      const share = j.share || {};
      const agents = Array.isArray(share.agents) ? share.agents : [];
      nodes.push(h('h5', 'nl-h', ended ? 'What was shared' : 'What is shared'));
      if (!agents.length) nodes.push(h('p', 'nl-share', 'No agents shared yet.'));
      else {
        const ul = h('ul', 'nl-facts nl-share');
        for (const ag of agents) ul.appendChild(h('li', '', (ag.display || ag.agent || 'An agent') + ': ' + levelWords(ag.level)));
        nodes.push(ul);
      }
      for (const n of modelsPart(j, id, link.state === 'active')) nodes.push(n);
      if (!ended) nodes.push(h('p', 'nl-dim', SHARE_CHANGE));
      {
        const theirs = (Array.isArray(j.theirs) ? j.theirs : []).filter((t) => t && typeof t === 'object' && cleanName(t.name)).slice(0, 50);
        nodes.push(h('h5', 'nl-h nl-theirs-h', THEIRS_TITLE));
        if (!theirs.length) nodes.push(h('p', 'nl-share nl-theirs-none', THEIRS_NONE));
        else {
          const ul = h('ul', 'nl-facts nl-share nl-theirs');
          for (const t of theirs) ul.appendChild(h('li', '', cleanName(t.name) + ': ' + LEVEL_WORDS.answer));
          nodes.push(ul);
        }
      }
      if (link.state !== 'removed' && !ended) { const sa = h('div', 'nl-actions'); sa.appendChild(btn('Ask Maestro to share an agent', '', () => askMaestro(SHARE_ASK.replace('%s', link.name || 'this link')))); nodes.push(sa); }
      nodes.push(h('h5', 'nl-h', 'Recent requests'));
      const counts = j.counts || {};
      nodes.push(h('p', 'nl-counts-day', countsLine(counts.day, 'day')));
      nodes.push(h('p', 'nl-counts-week', countsLine(counts.week, 'week')));
      nodes.push(h('h5', 'nl-h', CHANGES_TITLE));
      const changesBox = (o && o.keepChanges) || h('div', 'nl-changes-box'); nodes.push(changesBox);   // a quiet redraw keeps the list of changes as it is

      if (o && o.notice) setMsg(msg, o.notice);
      nodes.push(msg);
      const confirmBox = h('div', 'nl-confirm'); confirmBox.hidden = true;
      confirmBox.appendChild(h('p', 'nl-remove-text', ended ? REMOVE_ENDED_TEXT : REMOVE_TEXT));
      const actions = h('div', 'nl-actions');
      const act = async (path, label, body) => {
        setMsg(msg, label + '…');
        const r = await call('POST', '/api/net/links/' + encodeURIComponent(id) + '/' + path, body);
        if (!r.ok) { setMsg(msg, errText(r), true); return false; }
        return r.json || true;
      };
      if (link.state === 'active') actions.appendChild(btn('Pause', '', async () => { if (await act('pause', 'Pausing')) showLink(id); }));
      if (link.state === 'paused') actions.appendChild(btn('Resume', '', async () => { if (await act('resume', 'Resuming')) showLink(id); }));
      if (link.state === 'flagged') {
        // stopped for safety: resuming gives access back, so your Maestro checks it is you first
        const rb = h('div', 'nl-account nl-resume-check'); rb.hidden = true;
        rb.appendChild(h('p', 'nl-account-text', RESUME_SAFE_TEXT));
        const pw = field('Password', { type: 'password', autocomplete: 'current-password' });
        pw.input.type = 'password'; pw.input.setAttribute('data-eye', '');
        const code = field('Two-factor code (if you use one)', { autocomplete: 'one-time-code', inputmode: 'numeric' });
        rb.appendChild(pw.wrap); rb.appendChild(code.wrap);
        rb.appendChild(btn('Resume this link', 'nl-primary', async (b) => {
          b.disabled = true;
          const ok = await act('resume', 'Resuming', { password: pw.input.value, code: code.input.value.trim() });
          b.disabled = false;
          if (ok) showLink(id);   // a 403 with stepUp: the fields stay, the error shows
        }));
        actions.appendChild(btn('Resume…', '', () => { rb.hidden = false; setMsg(msg, ''); }));
        nodes.push(rb);
      }
      if (link.state === 'needs-confirm') {
        // a copied or restored Maestro: the owner confirms this copy is the live one (every link of it), with the account check
        // right under the red box, open from the start, with ONE button that does it
        const live = h('div', 'nl-account');
        live.appendChild(h('p', 'nl-account-text', LIVE_TEXT));
        const liveMsg = h('p', 'nl-msg'); attr(liveMsg, 'role', 'status');
        const pw = field('Password', { type: 'password', autocomplete: 'current-password' });
        pw.input.type = 'password'; pw.input.setAttribute('data-eye', '');
        const code = field('Two-factor code (if you use one)', { autocomplete: 'one-time-code', inputmode: 'numeric' });
        live.appendChild(pw.wrap); live.appendChild(code.wrap);
        live.appendChild(btn('Confirm this is the live Maestro', 'nl-primary', async (b) => {
          b.disabled = true; setMsg(liveMsg, 'Confirming…');
          const r = await call('POST', '/api/net/confirm-live', { password: pw.input.value, code: code.input.value.trim() });
          b.disabled = false;
          if (!r.ok) { setMsg(liveMsg, errText(r), true); return; }   // a 403 with stepUp: the fields stay, the error shows
          showLink(id);
        }));
        live.appendChild(liveMsg);
        nodes.splice(a ? 2 : 1, 0, live);   // after the title and the red box
      }
      if (link.state !== 'removed') {
        actions.appendChild(btn(ended ? 'Remove link' : 'Remove', 'nl-danger', () => { confirmBox.hidden = false; setMsg(msg, ''); }));
        const cActions = h('div', 'nl-actions');
        const keepIt = btn('Keep it', '', () => { confirmBox.hidden = true; });
        const removeIt = btn('Remove this link', 'nl-danger', async () => {
          const r = await act('remove', 'Removing');
          if (!r) return;
          await showList();   // the list says itself when clean-up is still kept (cleanupPending)
        });
        cActions.appendChild(keepIt);
        cActions.appendChild(removeIt);
        confirmBox.appendChild(cActions);
        recBox(confirmBox, cActions, ended ? 'linkRemoveEnded' : 'linkRemove', { keep: keepIt, go: removeIt });
      }
      actions.appendChild(btn('Back to links', '', showList));
      nodes.push(confirmBox); nodes.push(actions);
      paint(...nodes);
      if (!(o && o.keepChanges)) loadChanges(changesBox, id, gen, o);
    }

    // ── ADD A LINK ──
    const add = { kind: '', win: null, matched: false, lastKey: '', parts: null };

    function showAdd() {
      newView();
      add.kind = ''; add.win = null; add.matched = false; add.lastKey = '';
      const actions = h('div', 'nl-actions');
      actions.appendChild(btn('Another Maestro', 'nl-primary', () => showHow('install')));
      actions.appendChild(btn('A device', 'nl-primary', () => showHow('device')));
      actions.appendChild(btn('Cancel', '', showList));
      paint(h('h5', 'nl-h', 'What do you want to link?'), actions);
    }
    function showHow(kind) {
      newView();
      add.kind = kind;
      const form = h('div', 'nl-form');
      const msg = h('p', 'nl-msg'); attr(msg, 'role', 'status');
      const choices = h('div', 'nl-actions');
      const nameF = field('Name for this link (optional)', { max: 80 });
      const inviteF = field('Invite from the other side', { autocomplete: 'off' });
      const showWait = () => {
        form.textContent = '';
        form.appendChild(nameF.wrap);
        form.appendChild(btn('Show the code', 'nl-primary', async (b) => {
          b.disabled = true; setMsg(msg, 'Opening…');
          const r = await call('POST', '/api/net/pair/open', { kind, name: nameF.input.value.trim() });
          b.disabled = false;
          if (!r.ok) { setMsg(msg, r.json && r.json.code === 'no_address' ? NO_ADDRESS_TEXT : errText(r), true); return; }
          startPairing({ windowInfo: r.json, status: { state: 'open', role: 'listener', expiresAt: r.json.expiresAt } });
        }));
      };
      const showRedeem = () => {
        form.textContent = '';
        form.appendChild(inviteF.wrap);
        form.appendChild(nameF.wrap);
        form.appendChild(btn('Connect', 'nl-primary', async (b) => {
          const invite = inviteF.input.value.trim();
          if (!invite) { setMsg(msg, 'Paste the invite from the other side first.', true); return; }
          b.disabled = true; setMsg(msg, 'Connecting…');
          const r = await call('POST', '/api/net/pair/redeem', { invite, name: nameF.input.value.trim() });
          b.disabled = false;
          if (!r.ok) { setMsg(msg, r.json && r.json.code === 'loopback_invite' ? loopbackText(r) : errText(r), true); return; }   // loopback_invite: the server's message
          startPairing({ windowInfo: null, status: r.json });
        }));
      };
      // each choice with one line saying when to pick it
      const choice = (label, line, fn) => { const c = h('div', 'nl-choice'); c.appendChild(btn(label, '', fn)); c.appendChild(h('span', 'nl-dim', line)); return c; };
      choices.appendChild(choice('This Maestro waits for the other side', 'Start here if nobody has made an invite yet.', showWait));
      choices.appendChild(choice('I have an invite from the other side', 'Choose this if the other side sent you an invite.', showRedeem));
      const back = h('div', 'nl-actions');
      back.appendChild(btn('Back', '', showAdd));
      back.appendChild(btn('Cancel', '', showList));
      paint(h('h5', 'nl-h', kind === 'device' ? 'How do you want to link the device?' : 'How do you want to link the other Maestro?'), choices, form, msg, back);
    }

    function startPairing({ windowInfo, status }) {
      const g = newView();
      pairGen = g;
      add.win = windowInfo || null; add.matched = false; add.lastKey = '';
      applyStatus(status || {}, g);
      if (gen === g && !TERMINAL[(status || {}).state]) poll(g);
    }
    function poll(g) {
      pollTimer = setT(async () => {
        pollTimer = null;
        if (g !== gen) return;
        const r = await call('GET', '/api/net/pair');
        if (g !== gen) return;
        if (r.status === 404) { showList(); return; }
        if (r.ok) {
          applyStatus(r.json, g);
          if (g !== gen || TERMINAL[r.json.state]) return;
        } else if (add.parts) setMsg(add.parts.msg, errText(r), true);
        poll(g);
      }, POLL_MS);
    }

    async function doCancel(g) {
      stopPoll();
      const r = await call('POST', '/api/net/pair/cancel');
      if (g !== gen) return;
      if (!r.ok && add.parts) { setMsg(add.parts.msg, errText(r), true); return; }
      showList();
    }
    async function doMismatch(g) {
      stopPoll();
      await call('POST', '/api/net/pair/cancel');
      if (g !== gen) return;
      newView();
      const m = h('p', 'nl-msg nl-err', MISMATCH_TEXT); attr(m, 'role', 'alert');
      paint(m, btn('Back to links', '', showList));
    }

    // Draw one pairing status. The view is rebuilt only when what it shows changes, so what the owner typed stays.
    function applyStatus(status, g) {
      const now = nowMs();
      if (add.matched && add.matched !== (status.fingerprint || '')) add.matched = false;   // "They match" was said of THAT fingerprint only
      const key = [status.state, status.fingerprint || '', status.error || '', status.peerConfirmed ? 1 : 0, add.matched ? 1 : 0, status.pausedUntil || ''].join('|');
      if (key === add.lastKey && add.parts) {
        if (add.parts.left && status.expiresAt) add.parts.left.textContent = leftWords(status.expiresAt, now);
        return;
      }
      add.lastKey = key;
      const s = stepFor(status, now);
      const msg = h('p', 'nl-msg'); attr(msg, 'role', 'status');
      const parts = { msg, left: null };
      add.parts = parts;
      const nodes = [h('h5', 'nl-h', s.step === 'compare' && add.matched ? 'Confirm it is you' : s.title), h('p', 'nl-step-text', s.step === 'compare' && add.matched ? 'You saw the same letters and numbers on both screens.' : s.text)];
      if (s.step === 'open') {
        const w = add.win || {};
        if (w.code) {
          const rows = inviteRows(w);
          if (rows.length) {
            for (const row of rows) nodes.push(copyBlock('Invite', row.line, row.label));   // one row per address, best first, each with its own Copy
            nodes.push(h('p', 'nl-dim nl-code-note', CODE_NOTE + w.code));   // the code alone, only for a side that has to type it
          } else nodes.push(copyBlock('Code', w.code));
          parts.left = h('p', 'nl-left', leftWords(status.expiresAt || w.expiresAt, now));
          nodes.push(parts.left);
          nodes.push(h('p', 'nl-invite-note', INVITE_NOTE));
        } else nodes.push(h('p', 'nl-dim', CODE_GONE));   // gone back to a window opened earlier: its code is not shown again
      }
      const actions = h('div', 'nl-actions');
      if (s.step === 'compare') {
        nodes.push(attr(h('span', 'nl-big nl-fp', fingerprintGroups(status.fingerprint)), 'aria-label', 'The letters and numbers to compare'));
        if (add.matched) {
          nodes.push(accountCheck(parts, g, status));
        } else {
          actions.appendChild(btn('They match', 'nl-primary', () => { add.matched = status.fingerprint || ''; add.lastKey = ''; applyStatus(status, g); }));
          actions.appendChild(btn('They do not match', '', () => doMismatch(g)));
        }
      } else if (s.step === 'waiting-peer') {
        if (status.fingerprint) nodes.push(h('span', 'nl-big nl-fp', fingerprintGroups(status.fingerprint)));
      }
      for (const id of s.buttons) {
        if (id === 'cancel') actions.appendChild(btn('Cancel', '', () => doCancel(g)));
        else if (id === 'again') actions.appendChild(btn('Start again', 'nl-primary', showAdd));
        else if (id === 'back') actions.appendChild(btn('Back to links', '', showList));
        else if (id === 'share') actions.appendChild(btn('Ask Maestro to share an agent', 'nl-primary', () => askMaestro(SHARE_ASK.replace('%s', status.peerName || 'new link'))));
      }
      nodes.push(msg); nodes.push(actions);
      paint(...nodes);
      if (parts.after) parts.after();
    }
    // The invite rows of a window: inviteList [{ line, host, kind }] in the order given; without it the invites[] lines, unlabelled.
    function inviteRows(w) {
      const list = Array.isArray(w.inviteList) ? w.inviteList.filter((x) => x && typeof x.line === 'string' && x.line) : [];
      if (list.length) return list.map((x) => ({ line: x.line, label: INVITE_KIND_LABEL[x.kind] || INVITE_KIND_LABEL.other }));
      return (Array.isArray(w.invites) ? w.invites : []).filter((l) => typeof l === 'string' && l).map((l) => ({ line: l, label: '' }));
    }
    function copyBlock(label, text, where) {
      const box = h('div', 'nl-copy');
      box.appendChild(h('span', 'nl-dim', where ? where + ':' : label + ':'));
      // the line must not split inside a number or the code (a phone width breaks a port in two): it may break only right
      // after a ":" or a "/" — a <wbr> after each one, plain text nodes with the letters, built node by node from the data
      const line = h('span', 'nl-big');
      line.style.wordBreak = 'normal';
      line.style.overflowWrap = 'normal';
      line.style.whiteSpace = 'normal';
      let buf = '';
      for (const ch of text) {
        if (ch === ':' || ch === '/') {
          line.appendChild(d.createTextNode(buf + ch)); buf = '';
          line.appendChild(d.createElement('wbr'));
        } else buf += ch;
      }
      if (buf) line.appendChild(d.createTextNode(buf));
      box.appendChild(line);
      const note = h('span', 'nl-msg'); attr(note, 'role', 'status');
      const b = btn('Copy ' + label.toLowerCase(), '', async () => {
        try {
          if (typeof e.copy === 'function') await e.copy(text);
          else await ((d.defaultView || rootWin).navigator.clipboard.writeText(text));
          note.textContent = 'Copied'; note.className = 'nl-msg';
        } catch { note.textContent = 'Could not copy. Select the text and copy it yourself.'; note.className = 'nl-msg nl-err'; }
      });
      attr(b, 'aria-label', 'Copy the ' + label.toLowerCase() + (where ? ' (' + where + ')' : ''));
      box.appendChild(b); box.appendChild(note);
      return box;
    }
    function accountCheck(parts, g, status) {
      const box = h('div', 'nl-account');
      // the name the other side will get (the status's selfName): the line before the confirm button; none when it is not there
      if (status && typeof status.selfName === 'string' && status.selfName) box.appendChild(h('p', 'nl-dim nl-self-name', 'The other Maestro will see this one as \u201C' + status.selfName + '\u201D.'));
      const SU = stepUpCard();
      // the same account check as the share card and Undo (lib/ui-step-up-card.js): the sentence under the box it is about,
      // the two-factor box only when the account uses it or the server asks for it
      let check = null, pw = null, code = null;
      if (SU) {
        box.appendChild(h('p', 'nl-account-text', ACCOUNT_INTRO));
        SU.ensureStyle(d);
        check = SU.mount(d, box, { totp: SU.totpOn(rootWin && rootWin.hubMe), onSubmit: () => { if (confirmBtn && !confirmBtn.disabled) confirmBtn.click(); } });
      } else {
        box.appendChild(h('p', 'nl-account-text', ACCOUNT_TEXT));
        pw = field('Password', { type: 'password', autocomplete: 'current-password' });
        code = field('Two-factor code (if you use one)', { autocomplete: 'one-time-code', inputmode: 'numeric' });
        pw.input.type = 'password';
        pw.input.setAttribute('data-eye', '');   // a typed password: the pages' password-eye.js adds its show/hide eye
        box.appendChild(pw.wrap); box.appendChild(code.wrap);
      }
      const confirmBtn = btn('Confirm', 'nl-primary', async (b) => {
        const given = check ? check.read() : { password: pw.input.value, code: code.input.value.trim() };
        if (check) check.clear();
        b.disabled = true; setMsg(parts.msg, 'Confirming…');
        // the fingerprint the owner compared goes with the yes: the server refuses it when its exchange shows another one
        const r = await call('POST', '/api/net/pair/confirm', { password: given.password, code: given.code, fingerprint: add.matched || '' });
        if (g !== gen) return;
        b.disabled = false;
        if (!r.ok) {
          if (check && r.status === 403 && r.json && r.json.stepUp === true) {
            setMsg(parts.msg, '');
            check.failed({ error: errText(r), stepUp: true });   // the sentence under the box it is about; a code refusal adds that box
            bringIntoView(b);
          } else setMsg(parts.msg, errText(r), true);
          return;
        }
        stopPoll();
        add.matched = false;
        applyStatus(r.json, g);
        if (g === gen && !TERMINAL[r.json.state]) poll(g);
      });
      box.appendChild(confirmBtn);
      // once drawn: the cursor in the password box, and Confirm in view (on a phone the sheet's Close bar covers its foot)
      parts.after = () => { if (check) check.focus(); bringIntoView(confirmBtn); };
      return box;
    }
    function bringIntoView(x) {
      try { if (x && typeof x.scrollIntoView === 'function') x.scrollIntoView({ block: 'center' }); } catch (err) { /* cosmetic */ }
    }

    // The live hook (window.hubNetLinks.onEvent): the server said a link formed, changed or went. True when this screen is on show.
    const inst = {
      onScreen: () => onScreen(),
      event(kind, name, text, linkId) {
        if (onScreen() === null) return;
        if (kind === 'linked') {
          if (pairGen === gen) {
            // a pairing view: read the status once so the Linked step shows at once, even if the poll had stopped
            const g = gen;
            (async () => {
              const r = await call('GET', '/api/net/pair');
              if (g !== gen || !r.ok || !r.json) return;
              stopPoll();
              applyStatus({ ...r.json, peerName: cleanName(r.json.peerName) || name }, g);
              if (g === gen && !TERMINAL[r.json.state]) poll(g);
            })().catch(() => {});
            return;
          }
          if (cur && cur.g === gen && cur.what === 'list') notice = { text: name, linkId };
          else pendingNotice = { text: name, linkId };   // the list shows it when the person gets back to it
        }
        if (kind === 'removed') {
          if (typeof linkId === 'string' && linkId) {
            if (notice !== null && notice.linkId === linkId) {
              // the link is gone: the notice goes, now and on the next draw
              notice = null;
              for (const n of all('.nl-linked')) if (n.nlLinkId === linkId && n.parentNode) n.parentNode.removeChild(n);
            }
            if (pendingNotice !== null && pendingNotice.linkId === linkId) pendingNotice = null;
          }
        }
        // 'changed' and 'peer_shared' do not clear the notice here: the connection itself opens right after pairing and sends 'changed'.
        // The next redraw of the list drops it only when the freshly read list shows the link shares something in either direction, or the link is gone.
        if (kind === 'peer_shared' && text) {
          if (cur && cur.g === gen && cur.what === 'list') shareNotice = text;
          else if (cur && cur.g === gen && cur.what && cur.what.id === linkId) cur.what.o = { ...(cur.what.o || {}), notice: text };   // kept on every redraw of this link
          else pendingShare = text;
        }
        if (cur && cur.g === gen) { stopRefresh(); refreshTick(cur.g, cur.what, '').catch(() => {}); }   // busy() still protects a confirm box or typed text
      },
    };
    MOUNTS.add(inst);

    // opened from a notice (/links#<change id>): the change's link, with that change marked; else the list
    if (typeof e.focusChange === 'string' && /^[0-9a-f]{12}$/.test(e.focusChange)) {
      return (async () => {
        const g = newView();
        paint(h('p', 'nl-hint', 'Loading…'));
        const r = await call('GET', '/api/net/share-changes');
        if (g !== gen) return true;
        const hit = r.ok && Array.isArray(r.json.entries) ? r.json.entries.find((x) => x && x.id === e.focusChange) : null;
        if (hit && typeof hit.link === 'string') { await showLink(hit.link, { focus: hit.id }); return true; }
        const ok = await showList();
        // the change is no longer in the list, or the list could not be read (said as it is); links off: the list's own words
        if (r.status !== 404) {
          const n = h('p', r.ok ? 'nl-msg' : 'nl-msg nl-err'); attr(n, 'role', 'status');
          n.textContent = r.ok ? CHANGE_GONE : errText(r);
          host.insertBefore(n, host.firstChild);
        }
        return ok;
      })();
    }
    return showList();
  }

  // The page's hook: the server's links_changed event. Returns true when a Links screen is on show to say it.
  function onEvent(ev) {
    if (!ev || typeof ev !== 'object' || !LIVE_KINDS[ev.kind]) return false;
    const name = peerLabel(ev.peerName);
    let shownAny = false;
    for (const m of Array.from(MOUNTS)) {
      let on = null;
      try { on = m.onScreen(); } catch (err) { on = null; }
      if (on === null) { MOUNTS.delete(m); continue; }
      try { m.event(ev.kind, name, ev.kind === 'peer_shared' ? peerSharedText(ev) : '', typeof ev.linkId === 'string' ? ev.linkId : ''); } catch (err) { /* one screen's trouble stays there */ }
      if (on === true) shownAny = true;
    }
    return shownAny;
  }

  return { SWITCH_ON_TEXT, SWITCH_OFF_TEXT, ON_LINE, onEvent, peerSharedText, nameList, THEIRS_TITLE, THEIRS_NONE, cleanName, peerLabel, REFRESH_MS, endedPeer, REMOVE_ENDED_TEXT, endedText, NAME_LABEL, NAME_DEFAULT, NAME_INVALID, staleHint, STALE_TEXT, changeFromLocation, whoWords, changesFor, changeParts, undoThen, CHANGES_TITLE, CHANGES_NONE, CHANGE_GONE, UNDO_THEN, stateWords, stateExplain, kindWords, shareLine, attention, stepFor, countsLine, whenWords, leftWords, fingerprintGroups, mount, OFF_TEXT, REMOVE_TEXT, MISMATCH_TEXT, LIVE_TEXT, RESUME_SAFE_TEXT, REMOVED_RETRY, ONGOING_TEXT, CODE_GONE, POLL_MS, CSS };
});
