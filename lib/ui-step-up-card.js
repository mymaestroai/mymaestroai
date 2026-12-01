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
 *   mount(doc, holder, opts)  draws the check into holder (opts.totp, opts.onSubmit for Return); -> { el, read, clear, showError, focus, failed }
 *                             failed(r): the hub's sentence; after a refused check (r.stepUp) the code field is added when it is missing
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

  function mount(doc, holder, opts) {
    const o = opts || {};
    const el = doc.createElement('div');
    el.className = 'su-check';
    const why = doc.createElement('p');
    why.className = 'su-why';
    why.textContent = STEP_UP_TEXT;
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
      return input;
    };
    const onKey = (e) => { if (e.key === 'Enter' && typeof o.onSubmit === 'function') { e.preventDefault(); o.onSubmit(); } };
    const pw = field('Password', { autocomplete: 'current-password' });
    pw.type = 'password';
    pw.setAttribute('data-eye', '');   // the show-password eye (password-eye.js, loaded by both pages, watches for it)
    pw.addEventListener('keydown', onKey);
    const err = doc.createElement('p');
    err.className = 'su-error';
    err.setAttribute('role', 'alert');
    err.hidden = true;
    let code = null;
    // the two-factor field: from the start when the account uses two-factor; added after a refused check when it is missing
    // (two-factor turned on elsewhere after this page loaded), so a retry can always carry the code
    const addCode = (label) => {
      if (code) return;
      code = field(label, { type: 'text', autocomplete: 'one-time-code', inputmode: 'numeric' });
      code.addEventListener('keydown', onKey);
    };
    if (o.totp) addCode('Two-factor code');
    el.appendChild(err);
    holder.appendChild(el);
    const api = {
      el,
      // read once for the request: the caller empties the fields right after
      read: () => ({ password: String(pw.value || ''), code: code ? String(code.value || '').trim() : '' }),
      clear: () => { pw.value = ''; if (code) code.value = ''; },
      showError: (text) => { err.textContent = String(text || ''); err.hidden = !text; },
      // the check sits at the foot of a long card: bring it (and the sentence, when shown) into view, then put the cursor in the password
      focus: () => {
        const target = err.hidden ? el : err;
        try { if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' }); } catch { /* cosmetic */ }
        try { pw.focus({ preventScroll: true }); } catch { /* cosmetic */ }
      },
      // a refused send (send()'s answer): the hub's sentence; a refused check also offers the code field when it is missing
      failed: (r) => {
        if (r && r.stepUp) { addCode('Two-factor code (if you use one)'); el.appendChild(err); }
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

  return { STEP_UP_TEXT, VOICE_TEXT, needsCheck, totpOn, offerByVoice, mount, withStepUp, send, CSS, ensureStyle };
});
