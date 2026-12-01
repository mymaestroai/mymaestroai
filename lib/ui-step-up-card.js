/**
 * ui-step-up-card.js — the account check on a question card whose yes button gives access (a MyMaestroNet share card:
 * the hub marks it stepUp: true with its yesLabel). Shared by the desktop page and the phone page, Simple mode included.
 *
 * Pressing the card's yes button does not answer at once: the card shows, in place, the password field (and the two-factor
 * code field when the account uses two-factor), with the same line the Links pairing check uses. The yes button then sends
 * POST /api/ask_response with the usual body plus stepUp { password, code }. The hub checks it (askStepUpGate); a wrong or
 * missing password is 403 { error, stepUp: true } and the card stays open with the fields and the hub's sentence in red.
 * Any other answer on the card (the safe one) is sent as before, with no check.
 *
 * The password is never kept: the fields are read once for the request and emptied at once (no page state, no storage, no log).
 *
 *   STEP_UP_TEXT              'First, your Maestro checks it is you.'
 *   needsCheck(data, label)   true when the card is a stepUp card and label is its yes answer (yesLabel, or Confirm on a fixed card)
 *   totpOn(me)                whether the signed-in account uses two-factor (hubMe.user.totpEnabled)
 *   thenLine(data)            'Then it shares <agent> with <link>.' from a share card's question ('' for any other form)
 *   mount(doc, holder, opts)  draws the check into holder (opts.totp, opts.then, opts.onSubmit for Return)
 *                             -> { el, read, clear, showError, focus, failed }; failed(r): the hub's sentence under the field it is
 *                             about; a refusal about the two-factor code adds that field when it is missing
 *   withStepUp(body, given)   the answer body plus stepUp { password, code }
 *   send(fetchFn, body)       POST /api/ask_response; -> { ok, status, error, stepUp }: ok only on the hub's { success: true }
 *   offerByVoice(ev)          false for a stepUp card: a voice call or a notice button cannot confirm it (the screen does)
 *   VOICE_TEXT                what a call says about such a card
 *   CSS, ensureStyle(doc)
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubStepUpCard = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const STEP_UP_TEXT = 'First, your Maestro checks it is you.';
  const VOICE_TEXT = 'This one needs your password: answer it on the screen.';
  const FALLBACK_ERROR = 'The answer could not be sent. Try again.';

  // The yes answer: the card's yesLabel, or 'Confirm' on a fixed card (the hub sends yesLabel only with a choices-only card).
  function yesOf(data) {
    if (data && typeof data.yesLabel === 'string' && data.yesLabel) return data.yesLabel;
    return data && data.fixed === true ? 'Confirm' : '';
  }
  function needsCheck(data, label) {
    const yes = yesOf(data);
    return !!(data && data.stepUp === true && yes && String(label) === yes);
  }
  function totpOn(me) { return !!(me && me.user && me.user.totpEnabled === true); }
  function offerByVoice(ev) { return !(ev && ev.stepUp === true); }

  // The second sentence of the check: what confirming does, from the share card's question ('Share <agent> with "<link>" ...?');
  // '' when the question has another form (the check then says only STEP_UP_TEXT).
  function thenLine(data) {
    const q = data && Array.isArray(data.questions) && data.questions[0] && typeof data.questions[0].question === 'string' ? data.questions[0].question : '';
    const m = /^Share (.+?) with "([^"]+)"/.exec(q);
    if (!m) return '';
    const who = m[1].replace(/\s*\(agent: [^)]*\)/g, '').trim();
    return who ? 'Then it shares ' + who + ' with ' + m[2] + '.' : '';
  }
  // A refusal about the two-factor code (the hub's sentence names it): the code field is needed.
  function aboutCode(text) { return /two-factor/i.test(String(text || '')); }

  function mount(doc, holder, opts) {
    const o = opts || {};
    const el = doc.createElement('div');
    el.className = 'su-check';
    const why = doc.createElement('p');
    why.className = 'su-why';
    why.textContent = STEP_UP_TEXT + (o.then ? ' ' + o.then : '');
    el.appendChild(why);
    const field = (label, attrs) => {
      const wrap = doc.createElement('label');
      wrap.className = 'su-field';
      const span = doc.createElement('span');
      span.textContent = label;
      const input = doc.createElement('input');
      for (const [k, v] of Object.entries(attrs)) input.setAttribute(k, v);
      wrap.appendChild(span); wrap.appendChild(input);
      el.appendChild(wrap);
      return { wrap, input };
    };
    const onKey = (e) => { if (e.key === 'Enter' && typeof o.onSubmit === 'function') { e.preventDefault(); o.onSubmit(); } };
    const pwField = field('Password', { autocomplete: 'current-password' });
    const pw = pwField.input;
    pw.type = 'password';
    pw.setAttribute('data-eye', '');   // the show-password eye (password-eye.js, loaded by both pages, watches for it)
    pw.addEventListener('keydown', onKey);
    const err = doc.createElement('p');
    err.className = 'su-error';
    err.setAttribute('role', 'alert');
    err.hidden = true;
    el.appendChild(err);   // under the password field; moved under the code field when the sentence is about the code
    let code = null, codeWrap = null;
    // the two-factor field: from the start when the account uses two-factor; added when the hub refuses for the code (two-factor
    // turned on elsewhere after this page loaded), so a retry can always carry it
    const addCode = () => {
      if (code) return;
      const f = field('Two-factor code', { type: 'text', autocomplete: 'one-time-code', inputmode: 'numeric' });
      code = f.input; codeWrap = f.wrap;
      code.addEventListener('keydown', onKey);
    };
    if (o.totp) addCode();
    const place = (text) => {
      const after = aboutCode(text) && codeWrap ? codeWrap : pwField.wrap;
      const kids = el.children || [];
      const next = kids[Array.prototype.indexOf.call(kids, after) + 1] || null;
      if (next !== err) { if (next) el.insertBefore(err, next); else el.appendChild(err); }
    };
    holder.appendChild(el);
    const api = {
      el,
      // read once for the request: the caller empties the fields right after
      read: () => ({ password: String(pw.value || ''), code: code ? String(code.value || '').trim() : '' }),
      clear: () => { pw.value = ''; if (code) code.value = ''; },
      showError: (text) => { place(text); err.textContent = String(text || ''); err.hidden = !text; },
      // the check sits at the foot of a long card: bring it (and the sentence, when shown) into view, then put the cursor in the
      // field the sentence is about (the password, or the code)
      focus: () => {
        const target = err.hidden ? el : err;
        try { if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' }); } catch { /* cosmetic */ }
        const into = !err.hidden && code && aboutCode(err.textContent) ? code : pw;
        try { into.focus({ preventScroll: true }); } catch { /* cosmetic */ }
      },
      // a refused send (send()'s answer): the hub's sentence under the field it is about; a refusal about the code adds that field
      failed: (r) => {
        if (r && r.stepUp && aboutCode(r.error)) addCode();
        api.showError(r && r.error);
        api.focus();
      },
    };
    return api;
  }

  function withStepUp(body, given) {
    const g = given || {};
    return { ...body, stepUp: { password: String(g.password || ''), code: String(g.code || '') } };
  }

  async function send(fetchFn, body) {
    let r;
    try {
      r = await fetchFn('/api/ask_response', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch { return { ok: false, status: 0, error: FALLBACK_ERROR, stepUp: false }; }
    let j = {};
    try { j = await r.json(); } catch { /* no body */ }
    // only the hub's own acknowledgement counts (a 200 page from a sign-in proxy is not one): the card stays open otherwise
    if (r.ok && j && j.success === true) return { ok: true, status: r.status, error: '', stepUp: false };
    const error = j && typeof j.error === 'string' && j.error ? j.error : FALLBACK_ERROR;
    return { ok: false, status: r.status, error, stepUp: !!(j && j.stepUp === true) };
  }

  const CSS = `
.su-check{margin:10px 0 4px;padding:10px 12px;border:1px solid var(--border,#3a3a38);border-radius:10px;display:flex;flex-direction:column;gap:8px}
.su-check .su-why{margin:0;font-size:14px}
.su-check .su-field{display:flex;flex-direction:column;gap:4px;font-size:13px}
.su-check .su-field input{font-size:16px;padding:8px 10px;border-radius:8px;border:1px solid var(--border,#3a3a38);background:var(--input-bg,transparent);color:inherit;min-height:40px;box-sizing:border-box;width:100%}
.su-check .su-error{margin:0;color:#e5484d;font-size:14px}
`;
  function ensureStyle(doc) {
    try {
      if (!doc || doc.getElementById('su-check-style')) return;
      const s = doc.createElement('style'); s.id = 'su-check-style'; s.textContent = CSS; doc.head.appendChild(s);
    } catch { /* cosmetic */ }
  }

  return { STEP_UP_TEXT, VOICE_TEXT, needsCheck, totpOn, offerByVoice, thenLine, mount, withStepUp, send, CSS, ensureStyle };
});
