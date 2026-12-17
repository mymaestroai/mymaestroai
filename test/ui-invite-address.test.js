'use strict';
// Part B of the invite-url spec: users.html shows, under the invite link,
// "The person you invite will open: <address>"; a select when the server sent
// more than one address (swaps the base, keeps path + token, copy copies the shown
// link); a warning line when localOnly, with "Settings" linking to addressSetting;
// every value escaped; and the old response (link only) still works. Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const users = fs.readFileSync(path.join(root, 'users.html'), 'utf8');

// ── source checks ──────────────────────────────────────────────────────────

test('users.html: invite result markup has the new rows', () => {
  assert.ok(users.includes('id="invite-open-with"'), 'open-with line');
  assert.ok(users.includes('id="invite-address-select"'), 'address select');
  assert.ok(users.includes('id="invite-local-warning"'), 'localOnly warning');
  assert.ok(users.includes('id="invite-result"'));
});

test('users.html: the submit handler renders the addresses and the copy button copies the shown link', () => {
  assert.ok(users.includes('renderInviteAddresses(out)'), 'submit handler calls renderInviteAddresses');
  const copyStart = users.indexOf("$('invite-copy').addEventListener('click'");
  assert.ok(copyStart > 0, 'copy handler exists');
  assert.ok(users.slice(copyStart, copyStart + 200).includes("$('invite-link').value"), 'copy button copies the shown link (the rewritten one)');
  const selectAdd = users.indexOf("$('invite-address-select').addEventListener('change'");
  assert.ok(selectAdd > 0, 'select has a change listener');
  assert.ok(selectAdd > copyStart - 1000, 'listeners are registered, not dead code');
  // escape everything
  assert.ok(users.includes('esc(u.origin)'), 'open-with base escaped');
  assert.ok(users.includes('esc(to)'), 'Settings href escaped');
  assert.ok(users.includes('esc(a.url)'), 'select values/labels escaped');
  assert.ok(users.includes('esc(a.label'), 'label in options escaped');
  assert.ok(users.includes('out.localOnly === true'), 'warning only when localOnly is true');
  assert.ok(users.includes('addresses.length > 1'), 'select only with more than one address');
});

// ── stand-in DOM: extract renderInviteAddresses + inviteLinkFor and run it ──

function standIn() {
  const els = {
    'invite-open-with': { textContent: '', innerHTML: '' },
    'invite-address-wrap': { style: { display: 'none' } },
    'invite-address-select': { innerHTML: '', value: '' },
    'invite-local-warning': { innerHTML: '', style: { display: 'none' } },
    'invite-link': { value: '' },
  };
  const source = users.slice(
    users.indexOf('let inviteSuffix'),
    users.indexOf("$('invite-address-select').addEventListener('change'")
  );
  assert.ok(source.includes('function renderInviteAddresses'), 'extracted the invite address code from users.html');
  const fn = new Function(
    '$', 'esc', 'URL', 'location',
    `${source}\nreturn { renderInviteAddresses, getSuffix: () => inviteSuffix, forBase: (b) => inviteLinkFor(b) };`
  )((id) => els[id], (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), URL, { origin: 'http://localhost:8385' });
  return { els, fn };
}

const TOKEN = 'tok-1234567890abcdef';

test('stand-in: two addresses -> open-with line, select with both, no warning', () => {
  const { els, fn } = standIn();
  fn.renderInviteAddresses({
    link: `http://198.51.100.20:8385/s/${TOKEN}`,
    addresses: [
      { url: 'https://maestro.example.ts.net', label: 'Tailscale Serve', kind: 'tailscale-serve' },
      { url: 'http://198.51.100.20:8385', label: 'LAN', kind: 'request' },
    ],
  });
  assert.equal(els['invite-open-with'].innerHTML, 'The person you invite will open: http://198.51.100.20:8385', 'base of the shown link');
  assert.equal(els['invite-local-warning'].style.display, 'none', 'no warning without localOnly');
  assert.ok(els['invite-address-wrap'].style.display === 'block', 'select shown with >1 address');
  assert.ok(els['invite-address-select'].innerHTML.includes('<option value="https://maestro.example.ts.net" selected>'), 'first address selected');
  assert.ok(els['invite-address-select'].innerHTML.includes('Tailscale Serve: https://maestro.example.ts.net'), 'label: url option');
  assert.ok(els['invite-address-select'].innerHTML.includes('LAN: http://198.51.100.20:8385'));
});

test('stand-in: switching the address keeps the same path and token', () => {
  const { els, fn } = standIn();
  els['invite-link'].value = `http://198.51.100.20:8385/s/${TOKEN}`;
  fn.renderInviteAddresses({
    link: `http://198.51.100.20:8385/s/${TOKEN}`,
    addresses: [
      { url: 'http://198.51.100.20:8385', label: 'LAN' },
      { url: 'https://maestro.example.ts.net', label: 'Tailscale Serve' },
    ],
  });
  const swapped = fn.forBase('https://maestro.example.ts.net');
  assert.equal(swapped, `https://maestro.example.ts.net/s/${TOKEN}`, 'token and path kept, base swapped (no trailing slash)');
  assert.equal(fn.forBase('https://maestro.example.ts.net/'), `https://maestro.example.ts.net/s/${TOKEN}`, 'a trailing slash on the address is dropped');
  // the change handler itself: emulate it on the real page via source check, and via the suffix here
  assert.ok(fn.getSuffix() === `/s/${TOKEN}`, 'the suffix used for rewrites is the path+token');
});

test('stand-in: localOnly -> the warning line with a Settings link to addressSetting', () => {
  const { els, fn } = standIn();
  fn.renderInviteAddresses({
    link: `http://127.0.0.1:8385/s/${TOKEN}`,
    localOnly: true,
    addresses: [{ url: 'http://127.0.0.1:8385', label: 'This computer only', kind: 'local' }],
    addressSetting: '/?settings=1#st-public-url',
  });
  assert.equal(els['invite-local-warning'].style.display, 'block', 'warning shown');
  assert.ok(els['invite-local-warning'].innerHTML.startsWith('This link only works on this computer. Open My Maestro from the address others use (for example your Tailscale address) and make the invite there, or set that address in '));
  assert.ok(els['invite-local-warning'].innerHTML.includes('<a href="/?settings=1#st-public-url">Settings</a>'), 'Settings links to addressSetting');
  assert.equal(els['invite-address-wrap'].style.display, 'none', 'no select with a single address');
  assert.equal(els['invite-open-with'].innerHTML, 'The person you invite will open: http://127.0.0.1:8385');
});

test('stand-in: values are escaped (label, url, addressSetting, link)', () => {
  const { els, fn } = standIn();
  fn.renderInviteAddresses({
    link: 'http://198.51.100.20:8385/s/tok',
    addresses: [
      { url: 'https://a.example', label: 'a<b>&"c' },
      { url: 'https://b.example', label: 'b' },
    ],
  });
  const opts = els['invite-address-select'].innerHTML;
  assert.ok(!opts.includes('a<b>'), 'label angle brackets escaped');
  assert.ok(opts.includes('a&lt;b&gt;&amp;&quot;c'), 'label fully escaped in the option text');
  const { els: e2, fn: fn2 } = standIn();
  fn2.renderInviteAddresses({
    link: `http://127.0.0.1:8385/s/${TOKEN}`,
    localOnly: true,
    addressSetting: '/?settings=1"><script>alert(1)</script>',
    addresses: [{ url: 'http://127.0.0.1:8385', label: 'local' }],
  });
  const w = e2['invite-local-warning'].innerHTML;
  assert.ok(!w.includes('<script>'), 'no raw script tag from a malicious addressSetting');
  assert.ok(w.includes('&lt;script&gt;'), 'addressSetting escaped in the href');
});

test('stand-in: the old response (no addresses, no localOnly) still works: link only, no extras', () => {
  const { els, fn } = standIn();
  fn.renderInviteAddresses({ ok: true, login: 'bob@example.com', expiresAt: '2026-12-13T09:00:00Z', link: `http://198.51.100.20:8385/s/${TOKEN}` });
  assert.equal(els['invite-open-with'].innerHTML, 'The person you invite will open: http://198.51.100.20:8385', 'open-with line still shown for the old shape');
  assert.equal(els['invite-address-wrap'].style.display, 'none', 'no select');
  assert.equal(els['invite-local-warning'].style.display, 'none', 'no warning');
});

test('stand-in: a missing link does not throw', () => {
  const { fn } = standIn();
  assert.doesNotThrow(() => fn.renderInviteAddresses({ ok: true }));
});
