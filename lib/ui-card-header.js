/**
 * ui-card-header.js — who is asking and why, on every card that waits for the person (shared by the desktop page and the
 * phone page, Simple mode included): the question cards (ask_user and every hub-built confirm card) and the action
 * approval cards.
 *
 * The hub's payload (lib/sdk-chat.js runAskUser, lib/approvals.js) carries agent, agentDisplay, agentIcon, kind, reason,
 * reasonFrom, turnId, askedAt, waitSeconds, onNoAnswer and, on a change card, change.recordId / change.restartKind. Any of
 * them can be missing (an older hub, a catch-up record): the page's own agent lookup and today's behaviour fill in.
 *
 *   headerModel(card, { lookupAgent, records, approval, askingLine, now })
 *       -> { icon, name, askingLine, why, whyLabel, waitLine, restartLine, restartName,
 *            more: { about, sections: [{ title, text }], lines: [..], confirmLine, cancelLine, undoLine } }
 *   build(model, { doc, onShowWhere, remodel })   -> { top, bottom, button, panel, setWait(text) }
 *   keepWaitFresh(parts, remodel, { setInterval, clearInterval, alive })  -> stop(): the wait line again once a minute
 *   waitWords(seconds)                             "10 minutes", "45 seconds", "1 minute 30 seconds"
 *   remainingWords(seconds)                        above 2 minutes whole minutes rounded up, else seconds
 *   sendTarget(approval)                           the recipient or host a send approval's "1 hour" grant covers, or ''
 *
 * The wait line counts from when the card was asked (askedAt + waitSeconds - now; an approval: expiresAt - now); without
 * askedAt it says the full wait. The page re-renders it once a minute while the card is open.
 *
 * What is this? says what the buttons do only where the hub knows: on its own confirm cards (HUB_CONFIRM) the first option
 * is the action and every other option changes nothing; on any other card the answer goes to the agent, who decides.
 *
 * The page puts `top` first (icon, "<Name> is asking"), then the card's own title (the question, in bold: class
 * cch-question), then `bottom` (the Why line, the wait line and the "What is this?" button with its panel), then the rest of
 * the card. "What is this?" opens the panel in place: it never answers and never closes the card; the panel scrolls inside
 * its own box (CSS max-height 40vh). On a card that carries `about` (the hub's own words for what a behaviour change or a
 * model offer is) the panel starts with it under "What it is". Browser: window.hubCardHeader. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubCardHeader = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const REASON_MAX = 300;
  const ABOUT_MAX = 1700;
  const ABOUT_TITLE = 'What it is';
  const SECTION_TITLES = { what: 'What it does', when: 'When to change it', risk: 'Risk', def: 'Default' };
  const MORE_SET_TEXT = 'More about this setting';
  const YES_LABEL = 'Yes, change it';
  const NO_LABEL = 'No, leave it';
  // The hub's own confirm cards: the hub knows what their buttons do. Any other kind (ask_user, team_plan, deep_research,
  // unknown): no guessed consequences, the answer is sent to the agent.
  const HUB_CONFIRM = new Set(['change_setting', 'local_model', 'connector_access', 'behaviour_change', 'model_offer', 'team_set', 'net_share', 'halt', 'disk_space', 'team_board', 'addon_setup']);
  const WAIT_TICK_MS = 60 * 1000;

  function help() {
    if (rootWin && rootWin.hubSettingsHelp) return rootWin.hubSettingsHelp;
    if (typeof require === 'function') { try { return require('./ui-settings-help.js'); } catch { /* not in node */ } }
    return null;
  }
  const str = (v) => (v == null ? '' : String(v));
  const clean = (v) => str(v).replace(/\s+/g, ' ').trim();
  const endDot = (s) => (/[.!?…]$/.test(s) ? s : s + '.');
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  /** Seconds in plain words: whole minutes as minutes, under a minute as seconds, else both. */
  function waitWords(seconds) {
    const s = Math.round(Number(seconds));
    if (!(s > 0)) return '';
    if (s < 60) return unit(s, 'second');
    const m = Math.floor(s / 60), r = s % 60;
    return r ? `${unit(m, 'minute')} ${unit(r, 'second')}` : unit(m, 'minute');
  }
  /** The time left in plain words: from 2 minutes up whole minutes rounded up (never "120 seconds"), else seconds rounded up; 0 or less: ''. */
  function remainingWords(seconds) {
    const s = Number(seconds);
    if (!(s > 0)) return '';
    const whole = Math.ceil(s);   // 119.2 s is 120 s: said as 2 minutes
    return whole >= 120 ? unit(Math.ceil(whole / 60), 'minute') : unit(whole, 'second');
  }

  /** The record of a change card's setting: records is a function, a Map, or { resolve }; else the settings help's own. */
  function recordOf(id, records) {
    if (!id) return null;
    try {
      if (typeof records === 'function') return records(id) || null;
      if (records && typeof records.get === 'function') return records.get(id) || null;
      if (records && typeof records.resolve === 'function') return records.resolve(id) || null;
      const H = help();
      return H && typeof H.resolve === 'function' ? H.resolve(id) || null : null;
    } catch { return null; }
  }

  function isChangeCard(card) { return !!(card && card.fixed === true && card.change && typeof card.change === 'object'); }

  /** The words on a fixed change card's two buttons (the answer sent stays 'Confirm' / 'Cancel'): the hub's change.yesLabel /
   *  change.noLabel, else "Yes, change it" / "No, leave it". */
  function changeLabels(change) {
    const c = change && typeof change === 'object' ? change : {};
    return { yes: clean(c.yesLabel).slice(0, 60) || YES_LABEL, no: clean(c.noLabel).slice(0, 60) || NO_LABEL };
  }

  const isSkipOpt = (o) => o && clean(o.label).toLowerCase() === 'skip';
  /** true for a card whose answer is one tap on one of its options: no Skip, no typed box, no Submit step. The hub marks its own
   *  confirm cards (data.choicesOnly === true); a record without the mark still counts when its kind is a hub confirm kind and it
   *  is not a fixed change card and has no checklist. Never the agent's own ask_user, a plan card or a research offer. */
  function choicesOnly(card) {
    const c = card && typeof card === 'object' ? card : {};
    if (isChangeCard(c) || c.kind === 'approval' || c.kind === 'ask_user') return false;   // the agent's own question is never choices-only, whatever the record says
    const qs = Array.isArray(c.questions) ? c.questions : [];
    const q0 = qs[0];
    if (qs.length !== 1 || !q0 || (Array.isArray(q0.checklist) && q0.checklist.length) || (Array.isArray(q0.models) && q0.models.length)) return false;
    if (!(c.choicesOnly === true || HUB_CONFIRM.has(c.kind))) return false;
    return (Array.isArray(q0.options) ? q0.options : []).some((o) => o && clean(o.label) && !isSkipOpt(o));
  }
  /** The kind label (the question's header: "Changes to how agents behave") moves into the What is this? panel on every card whose
   *  kind the hub sent (not the agent's own ask_user: its header is the agent's); an old record without a kind keeps it in the card. */
  function kindLabelOf(card) {
    const c = card && typeof card === 'object' ? card : {};
    if (c.kind === 'approval' || !clean(c.kind) || c.kind === 'ask_user') return '';
    const q0 = Array.isArray(c.questions) && c.questions[0] && typeof c.questions[0] === 'object' ? c.questions[0] : {};
    return clean(q0.header).slice(0, 60);
  }

  /** restartKind of a change: the hub's own, or (an older hub) restart true = after your Maestro restarts. */
  function restartKindOf(change) {
    const c = change && typeof change === 'object' ? change : {};
    if (c.restartKind === 'maestro' || c.restartKind === 'agent-session' || c.restartKind === '') return c.restartKind;
    return c.restart ? 'maestro' : '';
  }
  function restartLine(kind, name) {
    const H = help();
    if (H && typeof H.restartLine === 'function') return H.restartLine(kind, name);
    if (kind === 'maestro') return 'Takes effect after your Maestro restarts.';
    if (kind === 'agent-session') return `Restarts ${name || 'the agent'}'s current conversation (not your whole Maestro).`;
    return '';
  }

  /** The recipient or host a send approval's "Approve this kind for 1 hour" covers (the hub keys that grant per destination,
   *  lib/tool-policy.js DEST_KEYED): detail.to, detail.host, else the destination part of allowKey ("<agent>|send|<dest>",
   *  maybe wrapped in JSON with extra classes). '' when it is not known (a command's first word is not a destination). */
  function sendTarget(ap) {
    const a = ap && typeof ap === 'object' ? ap : {};
    const d = a.detail && typeof a.detail === 'object' ? a.detail : {};
    const direct = clean(d.to) || clean(d.host);
    if (direct) return direct.slice(0, 120);
    let key = str(a.allowKey);
    if (key.charAt(0) === '[') { try { const arr = JSON.parse(key); key = Array.isArray(arr) ? str(arr[0]) : ''; } catch { key = ''; } }
    const parts = key.split('|');
    if (parts.length < 3 || parts[1] !== 'send') return '';
    const dest = clean(parts.slice(2).join('|'));
    if (!dest) return '';
    if (dest.charAt(0) === '[') return dest.slice(0, 120);   // a bracketed IPv6 host as the policy writes it: the whole of it, never split at its colons
    const colon = dest.indexOf(':');
    if (colon >= 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(dest)) return clean(dest.slice(colon + 1)).slice(0, 120);   // "<channel or tool>:<to>"
    return /[.@]/.test(dest) ? dest.slice(0, 120) : '';   // a host or an address; a bare command name is not a destination
  }

  /** The words of each approval kind, one table for both pages: label (after "<Name> wants to ") and the one-hour button. A kind not in
   *  the table gets its own name as the label and the generic button. Changed on purpose (confirm-card polish 2). */
  const APPROVAL_KINDS = {
    write_outside: { label: 'write outside its folders', button: 'Approve writing outside its folders for 1 hour' },
    send: { label: 'send something outside this computer', button: 'Approve sending outside this computer for 1 hour' },
    admin: { label: "change your Maestro's data / another agent", button: 'Approve its admin actions for 1 hour', scope: "Admin actions are changes to your Maestro's own data, to other agents' files and to system files on this computer." },
    destroy: { label: 'destructive action', button: 'Approve deleting and overwriting for 1 hour' },
    money: { label: 'move money', button: 'Approve payments for 1 hour' },
  };
  const ONE_HOUR_FALLBACK = 'Approve this kind for 1 hour';
  function approvalKind(cls) {
    const k = Object.prototype.hasOwnProperty.call(APPROVAL_KINDS, cls) ? APPROVAL_KINDS[cls] : null;
    return { label: k ? k.label : String(cls || 'do something that needs approval'), button: k ? k.button : ONE_HOUR_FALLBACK };
  }

  /** The approval card's recommendation (the hub's `recommend`: { choice: 'allow'|'deny', label, why, by }) as the two things both pages
   *  draw: line = what hubRecommend.el shows under the card's own description, mark = what hubRecommend.mark compares with the buttons'
   *  text (Approve / Deny, never the one-hour button). Advice by an agent: "Recommended by <name>: Approve" + its why. The generic default
   *  (no `by`): "Recommended: Approve only if you asked for this." + "It ...". No recommendation: null (nothing is drawn or marked). */
  const GENERIC_HEAD = 'Approve only if you asked for this.';
  function approvalRecommend(rec) {
    if (!rec || typeof rec !== 'object' || (rec.choice !== 'allow' && rec.choice !== 'deny')) return null;
    const label = rec.choice === 'deny' ? 'Deny' : 'Approve';
    const why = String(rec.why == null ? '' : rec.why).replace(/\s+/g, ' ').trim();
    const by = typeof rec.by === 'string' ? rec.by.trim() : '';
    const mark = { choice: label, label };
    if (by) return { line: { choice: label, label, why, by }, mark };
    if (rec.choice === 'allow' && why.indexOf(GENERIC_HEAD) === 0) return { line: { choice: label, label: GENERIC_HEAD, why: why.slice(GENERIC_HEAD.length).trim() }, mark };
    return { line: { choice: label, label, why }, mark };
  }

  function headerModel(card, opts) {
    const c = card && typeof card === 'object' ? card : {};
    const o = opts || {};
    const look = (n) => { try { return n && typeof o.lookupAgent === 'function' ? o.lookupAgent(n) || null : null; } catch { return null; } };
    const found = look(c.agent);
    const name = clean(c.agentDisplay) || clean(found && (found.display || found.name)) || cap(clean(c.agent)) || 'An agent';
    const icon = clean(c.agentIcon) || clean(found && found.icon) || '🤖';
    const approval = o.approval === true || c.kind === 'approval';
    const change = isChangeCard(c) ? c.change : null;
    const nowMs = typeof o.now === 'function' ? Number(o.now()) : o.now != null ? Number(o.now) : Date.now();

    // The asking line
    const askingLine = approval ? (clean(o.askingLine) || `${name} wants to do something that needs your OK`) : `${name} is asking`;

    // Why
    let reason = clean(c.reason).slice(0, REASON_MAX);
    let why = '', whyLabel = '';
    if (approval) {
      const d = c.detail && typeof c.detail === 'object' ? c.detail : {};
      reason = reason || clean(d.reason).slice(0, REASON_MAX) || (c.capReason ? `it is over a spend cap: ${clean(c.capReason)}` : '') || `${name}'s action rules say to ask you before this kind of action`;
      whyLabel = 'Why this needs you:';
      why = `${whyLabel} ${reason}`;
    } else if (reason) {
      whyLabel = c.reasonFrom === 'agent' ? `${name}'s reason:` : 'Why:';   // only the agent's own words get its name
      why = `${whyLabel} ${reason}`;
    }

    // The wait: what is left of it, counted from when the card was asked (an approval: until it expires)
    let left = NaN;   // seconds left; NaN = no wait known
    const secs = Number(c.waitSeconds);
    const expires = approval && c.expiresAt ? Date.parse(c.expiresAt) : NaN;
    const asked = c.askedAt ? Date.parse(c.askedAt) : NaN;
    let full = '';
    if (approval && Number.isFinite(expires) && Number.isFinite(nowMs)) left = (expires - nowMs) / 1000;
    else if (secs > 0 && Number.isFinite(asked) && Number.isFinite(nowMs)) left = (asked + secs * 1000 - nowMs) / 1000;
    else if (secs > 0) full = waitWords(secs);   // no askedAt: the full wait, as before
    const onNo = approval ? 'denied' : (['quick-research', 'research-limit', 'research-count', 'carry-on', 'not-sent'].includes(c.onNoAnswer) ? c.onNoAnswer : 'nothing');
    const thenOf = () => onNo === 'denied' ? 'it is denied.' : onNo === 'quick-research' ? "a quick research run starts, unless today's research limit fills up first."
      // Easel 2026-11-29: a yes still works when only research WITHOUT a yes is at its limit; an unreadable count needs no reason
      : onNo === 'research-limit' ? "nothing starts. Research without your yes has reached today's limit; you can still say yes."
      : onNo === 'research-count' ? 'nothing starts.'
      : onNo === 'carry-on' ? `${name} carries on without an answer.`
      : onNo === 'not-sent' ? `the email is not sent and ${name} is told.` : `nothing changes and ${name} is told.`;
    // An approval counts down by the whole minute, rounded down: "in 59 minutes", "in 1 minute", "in less than a minute"; a card
    // question keeps "within" (changed on purpose, confirm-card polish 2)
    const within = full || remainingWords(left);
    const waitLine = approval && left > 0 ? `${name} is waiting for your answer. If nobody answers in ${left < 60 ? 'less than a minute' : unit(Math.floor(left / 60), 'minute')}, ${thenOf()}`
      : within ? `${name} is waiting for your answer. If nobody answers within ${within}, ${thenOf()}`
      : Number.isFinite(left) ? `${name} is waiting for your answer. Time is almost up: if nobody answers now, ${thenOf()}` : '';

    // The restart line (change cards): the session that restarts is the changed agent's
    const restartName = change && change.agent ? (clean((look(change.agent) || {}).display) || clean(change.agent)) : name;
    const restartLineText = change ? restartLine(restartKindOf(change), restartName) : '';

    // What is this?
    const sections = [];
    const lines = [];   // what the buttons do, in order
    let undoLine = '';
    const q0 = Array.isArray(c.questions) && c.questions[0] ? c.questions[0] : {};
    const options = (Array.isArray(q0.options) ? q0.options : []).filter((x) => x && clean(x.label));
    if (approval) {
      const summary = clean(c.summary).slice(0, 200);
      lines.push(`If you press Approve: ${name} does this one action${summary ? `: ${summary.replace(/[.]$/, '')}` : ''}.`);
      lines.push('If you press Deny: nothing changes.');
      let kindLine = '';
      const hourButton = approvalKind(c.cls).button;   // the same words as the one-hour button
      if (c.cls === 'send') kindLine = ` ${hourButton} also lets ${name} send to ${sendTarget(c) || 'the same recipient or host'} for the next hour, and only there.`;
      else if (c.cls !== 'module') kindLine = ` ${hourButton} also lets ${name} do this kind of action for the next hour.`;
      const scope = c.cls !== 'module' && Object.prototype.hasOwnProperty.call(APPROVAL_KINDS, c.cls) && APPROVAL_KINDS[c.cls].scope ? ' ' + APPROVAL_KINDS[c.cls].scope : '';   // what the kind covers, when the button's name is not enough
      undoLine = 'Approve once lets this one action run; it is not remembered.' + kindLine + scope;
    } else if (change || HUB_CONFIRM.has(c.kind)) {
      // The hub's own confirm card: the first option is the action, every other option changes nothing.
      const rec = change ? recordOf(change.recordId, o.records) : null;
      if (rec) for (const k of ['what', 'when', 'risk', 'def']) {
        let t = clean(Array.isArray(rec[k]) ? rec[k].join(' ') : rec[k]);
        if (k === 'def') t = cap(t.replace(/^default:\s*/i, ''));
        if (t) sections.push({ title: SECTION_TITLES[k], text: t, ...(k === 'when' || k === 'def' ? { more: true } : {}) });   // "More about this setting" keeps these two folded
      }
      const labels = changeLabels(change);
      // The safe answer is listed first on a choices-only card, so the go-ahead is found by the hub's yesLabel, not by its place
      // (an older record without it: the first option, as before). Changed on purpose (confirm-card polish 2).
      const yesWord = clean(c.yesLabel);
      const yesOpt = !change && yesWord ? options.find((x) => clean(x.label) === yesWord) : null;
      const first = change ? { label: labels.yes } : (yesOpt || options[0] || { label: 'Submit' });
      let what;
      if (change) {
        const H = help();
        const show = (v) => (H && typeof H.showValue === 'function' ? H.showValue(v) : str(v));
        const setting = clean(change.name) || 'this setting';
        what = `${setting} changes to ${show(change.after)}` + (clean(change.meaning) ? ` (${clean(change.meaning).replace(/[.]$/, '')}).` : '.');
      } else what = clean(first.description) ? endDot(clean(first.description)) : `${name} goes ahead with it.`;
      lines.push(`If you press ${clean(first.label)}: ${what}`);
      const rest = change ? [{ label: labels.no }] : options.filter((x) => x !== first);
      for (const x of rest) lines.push(`If you press ${clean(x.label)}: nothing changes.`);
      const home = clean(rec && rec.home);
      undoLine = change ? (home ? `You can change it back later in ${home}.` : 'You can change it back later in Settings.') : `You can ask ${name} to undo it.`;
    } else {
      // ask_user, team_plan, deep_research, anything unknown: the hub does not know what the agent does with the answer.
      if (c.kind === 'deep_research') for (const x of options) if (clean(x.description)) lines.push(`If you press ${clean(x.label)}: ${endDot(clean(x.description))}`);   // the hub wrote these
      lines.push(`Whichever answer you choose is sent to ${name}, and ${name} decides what to do next.`);
      undoLine = '';   // no undo promise: the hub cannot know whether what the agent does with the answer can be undone
    }
    const confirmLine = lines[0] || '';
    const cancelLine = lines.length > 1 && / nothing changes\.$/.test(lines[1]) ? lines[1] : '';
    // The hub's own words for what the thing is (cardContext.about: a behaviour change, a model offer): the panel's first paragraph
    const about = approval ? '' : clean(c.about).slice(0, ABOUT_MAX);

    const kindLabel = kindLabelOf(c);   // the card's kind label, first small line of the panel
    return { icon, name, askingLine, why, whyLabel, waitLine, restartLine: restartLineText, restartName,
      more: { about, kind: kindLabel, sections, lines, confirmLine, cancelLine, undoLine } };
  }

  // ── the DOM ───────────────────────────────────────────────────────────────────────────────────────────────
  let seq = 0;
  function el(d, tag, cls, text) {
    const e = d.createElement(tag);
    if (cls) e.setAttribute('class', cls);
    if (text != null) e.textContent = String(text);
    return e;
  }
  function fillMore(d, panel, model, onShowWhere) {
    while (panel.firstChild) panel.removeChild(panel.firstChild);
    const m = (model && model.more) || {};
    if (m.kind) panel.appendChild(el(d, 'div', 'cch-more-kind', m.kind));   // the card's kind label, a small first line
    if (m.about) {   // what it is, first (text only: textContent, never markup)
      panel.appendChild(el(d, 'div', 'cch-more-h', ABOUT_TITLE));
      panel.appendChild(el(d, 'p', 'cch-more-p cch-about', m.about));
    }
    const sections = m.sections || [];
    for (const s of sections) {
      if (s.more) continue;   // "When to change it" and "Default" wait behind the More button
      panel.appendChild(el(d, 'div', 'cch-more-h', s.title));
      panel.appendChild(el(d, 'p', 'cch-more-p', s.text));
    }
    const folded = sections.filter((s) => s.more);
    if (folded.length) {
      const extra = el(d, 'div', 'cch-more-extra');
      extra.setAttribute('id', 'cch-set-' + (++seq));
      extra.hidden = true;
      for (const s of folded) {
        extra.appendChild(el(d, 'div', 'cch-more-h', s.title));
        extra.appendChild(el(d, 'p', 'cch-more-p', s.text));
      }
      const mb = el(d, 'button', 'cch-more-set', MORE_SET_TEXT);
      mb.setAttribute('type', 'button');
      mb.setAttribute('aria-expanded', 'false');
      mb.setAttribute('aria-controls', extra.getAttribute('id'));
      mb.addEventListener('click', (e) => {
        if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }   // never answers
        const open = mb.getAttribute('aria-expanded') !== 'true';
        extra.hidden = !open;
        mb.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      panel.appendChild(mb);
      panel.appendChild(extra);
    }
    const lines = Array.isArray(m.lines) ? m.lines : [m.confirmLine, m.cancelLine];
    for (const line of [...lines, m.undoLine]) if (line) panel.appendChild(el(d, 'p', 'cch-line', line));
    if (typeof onShowWhere === 'function') {
      const w = el(d, 'button', 'cch-where', 'Show where I was asked');
      w.setAttribute('type', 'button');
      w.addEventListener('click', (e) => { if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); } onShowWhere(); });
      panel.appendChild(w);
    }
  }
  /** The two parts of the header. opts.remodel(): a fresh model when the panel opens (the settings records may have
   *  arrived since the card was drawn). opts.onShowWhere(): the page's "Show where I was asked". */
  function build(model, opts) {
    const o = opts || {};
    const d = o.doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !model) return null;
    const top = el(d, 'div', 'cch-top');
    const head = el(d, 'div', 'cch-head');
    const ic = el(d, 'span', 'cch-icon', model.icon);
    ic.setAttribute('aria-hidden', 'true');
    head.appendChild(ic);
    head.appendChild(el(d, 'span', 'cch-asking', model.askingLine));
    top.appendChild(head);

    // Under the question (the page puts its title between top and bottom): the Why line, the wait line, What is this?
    const bottom = el(d, 'div', 'cch-bottom');
    if (model.why) bottom.appendChild(el(d, 'div', 'cch-why', model.why));
    const wait = model.waitLine ? el(d, 'div', 'cch-wait', model.waitLine) : null;
    if (wait) bottom.appendChild(wait);
    const id = 'cch-more-' + (++seq);
    const btn = el(d, 'button', 'cch-more-btn', 'What is this?');
    btn.setAttribute('type', 'button');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', id);
    const panel = el(d, 'div', 'cch-more');
    panel.setAttribute('id', id);
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'What is this?');
    panel.hidden = true;
    btn.addEventListener('click', (e) => {
      if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }   // never answers, never closes
      const open = btn.getAttribute('aria-expanded') !== 'true';
      if (open) {
        let m = model;
        if (typeof o.remodel === 'function') { try { m = o.remodel() || model; } catch { m = model; } }
        fillMore(d, panel, m, o.onShowWhere);
      }
      panel.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    bottom.appendChild(btn);
    bottom.appendChild(panel);
    /** The wait line's new words (the minute tick); a card drawn without a wait keeps none. */
    const setWait = (text) => { if (wait && text && wait.textContent !== text) wait.textContent = text; };
    return { top, bottom, button: btn, panel, setWait };
  }

  /** Re-render the wait line once a minute while the card is open: one interval per card, cleared when the card goes
   *  (alive() false; default: the header is no longer in the page). The page passes its own timers; none: nothing ticks.
   *  Returns stop(). */
  function keepWaitFresh(parts, remodel, opts) {
    const o = opts || {};
    const setI = o.setInterval, clearI = o.clearInterval;
    if (!parts || typeof parts.setWait !== 'function' || typeof remodel !== 'function' || typeof setI !== 'function') return () => {};
    const alive = typeof o.alive === 'function' ? o.alive : () => parts.bottom && parts.bottom.isConnected !== false;
    let timer = null;
    const stop = () => { if (timer != null && typeof clearI === 'function') clearI(timer); timer = null; };
    const tick = () => {
      let on = false;
      try { on = !!alive(); } catch { on = false; }
      if (!on) { stop(); return; }
      try { const m = remodel(); if (m && m.waitLine) parts.setWait(m.waitLine); } catch { /* keep the last words */ }
    };
    // an approval passes tickMs 1000: the words are only written when they change, so "in less than a minute" shows as soon as
    // under 60 s remain instead of up to a minute late
    const every = Number(o.tickMs) > 0 ? Number(o.tickMs) : WAIT_TICK_MS;
    timer = setI(tick, every);
    if (timer && typeof timer.unref === 'function') timer.unref();
    parts.stopWait = stop;
    return stop;
  }

  return { headerModel, build, keepWaitFresh, approvalKind, approvalRecommend, APPROVAL_KINDS, waitWords, remainingWords, sendTarget, restartKindOf, restartLine, isChangeCard, changeLabels, choicesOnly, kindLabelOf, SECTION_TITLES, HUB_CONFIRM, WAIT_TICK_MS, ABOUT_MAX };
});
