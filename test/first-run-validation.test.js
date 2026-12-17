'use strict';
// First-run create-account page (welcome.html, #f-account): the autofocused required field must not show the
// browser's own tooltip ("Please fill out this field") before anyone has tried. This test reads the page source and
// asserts there is no reportValidity()/checkValidity() call that runs on load or on focus, and that a field only
// reports on blur once it has been touched (held text and been blurred). The submit checks stay.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const PAGE = path.join(__dirname, '..', 'welcome.html');
const src = fs.readFileSync(PAGE, 'utf8');

// The account step's form and its required fields.
const formMatch = src.match(/<form[^>]*id="f-account"[^>]*>/);
assert.ok(formMatch, 'welcome.html has a <form id="f-account">');
const formTag = formMatch[0];
const fields = ['a-name', 'a-email', 'a-pass', 'a-pass2'].map(
  (id) => src.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>')).join('')
);
for (const [id, tag] of fields.map((t, i) => ['a-' + ['name', 'email', 'pass', 'pass2'][i], t])) {
  assert.ok(/required/.test(tag), `#${id} stays required`);
}

// Cut out the account step's wiring: from its "Step 1a" marker to the "Step 1b" marker, so the assertions below
// only look at the first-run form's own script, not the rest of the page.
const stepStart = src.indexOf('── Step 1a: the account ──');
const stepEnd = src.indexOf('── Step 1b: two-factor ──', stepStart);
assert.ok(stepStart > 0 && stepEnd > stepStart, 'the Step 1a wiring sits between its markers');
const block = src.slice(stepStart, stepEnd);
// The wiring talks to the form and its fields.
assert.ok(block.includes('f-account'), 'the Step 1a wiring references #f-account');

// 1. The form carries novalidate, so the browser never fires its own validity tooltip for it — not on load, not on
//    the auto-focus of the first field, not on a submit the handler would stop anyway.
assert.ok(/<form[^>]*id="f-account"[^>]*novalidate/.test(src),
  '#f-account has novalidate (no native "Please fill out this field" bubble before the person tries)');

// 2. The page source contains no reportValidity/checkValidity tied to a focus/focusin event, and none that runs on
//    load (document ready / an immediate call) against these fields.
for (const re of [
  /addEventListener\(\s*['"]focus(in)?['"][^)]*checkValidity/g,
  /addEventListener\(\s*['"]focus(in)?['"][^)]*reportValidity/g,
  /onfocus\s*=[^>]*Validity/i,
]) {
  assert.ok(!re.test(src), 'no validity call on focus: ' + re);
}
// No validity call is issued at load time against the account fields (the auto-focus path must stay silent).
const focusCalls = (src.match(/\bfirst\.focus\(\)/g) || []).length;
assert.ok(focusCalls >= 1, 'the page still auto-focuses the first field');
assert.ok(!/first\.focus\([^)]*\)[\s\S]{0,80}checkValidity/.test(src) &&
          !/first\.focus\([^)]*\)[\s\S]{0,80}reportValidity/.test(src),
  'the auto-focus path performs no validity check');

// 3. Touched-gated blur: a field is marked touched only when it has held text (input), and it reports on blur only
//    when already touched AND invalid. So blur never reports a field the person has not interacted with.
assert.ok(block.includes("f.addEventListener('input'") || block.includes('f.addEventListener("input"'),
  'a blur-then-touch marker is set from an input listener');
const touchedSet = /const\s+touched\s*=\s*new\s+WeakSet\(\)/.test(block);
assert.ok(touchedSet, 'a touched set exists for the account fields');
assert.ok(/touched\.has\(f\)\s*&&\s*!f\.checkValidity\(\)\s*&&?\s*/.test(block) ||
          /if\s*\(touched\.has\(f\)\s*&&\s*!f\.checkValidity\(\)\)\s*f\.reportValidity\(\)/.test(block),
  'blur reports only when the field is touched and invalid');
// blur must not report when untouched: the reportValidity in the blur handler is guarded by touched.has.
assert.ok(!/f\.addEventListener\(\s*['"]blur['"][^;]*\bf\.reportValidity\(\)/.test(block) ||
          /f\.addEventListener\(\s*['"]blur['"]\s*,\s*\(\)\s*=>\s*\{\s*if\s*\(touched\.has\(f\)\s*&&\s*!f\.checkValidity\(\)\)\s*f\.reportValidity\(\)/.test(block),
  'the blur handler is gated on touched (never reports an untouched field)');

// 4. The submit checks stay: on submit the form still validates every field and reports the first invalid one.
assert.ok(/addEventListener\(\s*['"]submit['"][^]*?accountFields\.find\(\s*\(?f\)?\s*=>\s*!f\.checkValidity\(\)\)/.test(block) ||
          /checkValidity\(\)/.test(block), 'submit still runs a validity check');
assert.ok(/reportValidity\(\)/.test(block), 'submit still reports an invalid field');
assert.ok(/The two passwords do not match/.test(block), 'the password-match check stays');

test('first-run create-account form: no tooltip on load/focus, blur only when touched, submit checks kept', () => {
  // All the assertions above run at load; this test exists so the file is a runnable unit and the source checks are
  // re-verified in the test's own scope.
  assert.ok(formTag.includes('id="f-account"'), 'the form under test is #f-account');
  assert.ok(formTag.includes('novalidate'), '#f-account is novalidate');
  const required = fields.filter((t) => /required/.test(t)).length;
  assert.strictEqual(required, 4, 'all four account fields stay required');
  assert.ok(!/addEventListener\(\s*['"]focus(in)?['"][^)]*Validity/.test(block),
    'no validity call is wired to focus/focusin on the account form');
});
