'use strict';
// The Settings list line for two-factor (People and safety) states the real state: the rule, and, as advice
// and not a fault, a second part when the signed-in admin has no two-factor. Both places that paint it
// (opening Settings, and after the switch is changed) must give the same words. This runs the real code from app.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

const between = (from, to) => {
  const i = app.indexOf(from);
  assert.ok(i >= 0, `${from} exists`);
  const j = app.indexOf(to, i);
  assert.ok(j > i, `${to} follows`);
  return app.slice(i, j);
};

const SUM_CODE = between('const ST_SUM_HOME', "el.classList.toggle('st-sum-crit', allCrit);") + "el.classList.toggle('st-sum-crit', allCrit);\n    }\n";
const A2FA_CODE = between('let stA2faBusy = false;', 'function groupSettings(data)');

// Runs the extracted code against a fake page. Returns what the safety row reads and whether it is drawn red.
async function run({ site, required, totp, admin = true }) {
  const els = {};
  const el = (id) => (els[id] ||= { id, textContent: '', innerHTML: '', checked: false, disabled: false, value: '', style: {}, classList: { toggle(c, on) { this.red = !!on; } } });
  const me = { isAdmin: admin, admin2faRequired: required, user: { totpEnabled: totp } };
  const fetchMock = async (url, opts) => {
    if (opts && opts.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true, required }) };
    return { ok: true, status: 200, json: async () => me };
  };
  const win = { hubMe: site === 'send' ? JSON.parse(JSON.stringify(me)) : null };
  const ctx = vm.createContext({
    window: win, fetch: fetchMock, JSON, Object, esc: (s) => String(s), renderUserChip() {},
    document: { getElementById: el, querySelectorAll: () => [] },
  });
  [ 'st-sum-safety', 'st-a2fa-on', 'st-a2fa-text', 'st-a2fa-msg', 'st-a2fa-confirm' ].forEach(el);
  vm.runInContext(`${SUM_CODE}\n${A2FA_CODE}\nthis.paint = stAdmin2faPaint; this.send = stAdmin2faSend;`, ctx);
  if (site === 'send') await ctx.send({ required }, required);
  else await ctx.paint();
  return { text: els['st-sum-safety'].textContent, red: els['st-sum-safety'].classList.red };
}

const CASES = [
  { name: 'required, admin has two-factor', required: true, totp: true, text: 'Two-factor required for admins' },
  { name: 'required, admin has none', required: true, totp: false, text: 'Two-factor required for admins: set yours up' },
  { name: 'optional, admin has two-factor', required: false, totp: true, text: 'Two-factor optional for admins' },
  { name: 'optional, admin has none', required: false, totp: false, text: 'Two-factor optional for admins: set yours up' },
  // a legacy Basic-auth admin: /api/me carries no totpEnabled (no account to set it up on), so no advice (review r1)
  { name: 'required, Basic-auth admin (no totpEnabled)', required: true, totp: undefined, text: 'Two-factor required for admins' },
];

for (const c of CASES) {
  for (const site of ['paint', 'send']) {
    test(`${c.name}: ${site} reads "${c.text}", not drawn as a fault`, async () => {
      const r = await run({ site, required: c.required, totp: c.totp });
      assert.strictEqual(r.text, c.text);
      assert.strictEqual(r.red, false, 'advice is not drawn red');
    });
  }
  test(`${c.name}: opening Settings and changing the switch give the same words`, async () => {
    const a = await run({ site: 'paint', required: c.required, totp: c.totp });
    const b = await run({ site: 'send', required: c.required, totp: c.totp });
    assert.deepStrictEqual(a, b);
  });
}

test('a rule that is on is never worded as optional, and one that is off never as required', async () => {
  const on = await run({ site: 'paint', required: undefined, totp: false });   // on is the default
  assert.match(on.text, /^Two-factor required for admins/);
  const off = await run({ site: 'paint', required: false, totp: true });
  assert.doesNotMatch(off.text, /required/);
});

test('the advice part is not added for someone who is not an admin', async () => {
  const r = await run({ site: 'paint', required: true, totp: false, admin: false });
  assert.strictEqual(r.text, 'Two-factor required for admins');
});

test('the summary words are written once, in one helper, and both call sites use it', () => {
  assert.strictEqual(app.split("'Two-factor required for admins'").length - 1, 1);
  assert.strictEqual(app.split("'Two-factor optional for admins'").length - 1, 1);
  assert.strictEqual(app.match(/^\s+stAdmin2faSummary\(required\);/gm).length, 2);
  assert.strictEqual(app.split("stSum('security', 'a2fa',").length - 1, 1, 'no second place writes the line');
  assert.match(app, /stSum\('security', 'a2fa', [^\n]*, false\)/, 'passes crit false');
  assert.doesNotMatch(app, /a2fa-me/);
});
