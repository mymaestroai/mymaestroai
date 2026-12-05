'use strict';
// Gmail's own authentication verdict for an incoming email (lib/agent-mail/verdict): only the first Authentication-Results header
// counts, and only when its server name is exactly mx.google.com; dmarc, dkim and Google Workspace's signing domain verify; SPF alone,
// an ARC header, a header a sender added lower down, a look-alike domain, a look-alike server name and a display name never do.
// The From line must be exactly one mailbox (comments and quoted names are not addresses).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verdict, isAutoReply, addressOf, parseFrom } = require('../lib/agent-mail/verdict');

const H = (...pairs) => pairs.map(([name, value]) => ({ name, value }));
const AR = (v) => ['Authentication-Results', v];
const NONE = 'Gmail recorded no authentication result for it';

test('dmarc=pass for the sender\'s domain verifies', () => {
  const h = H(AR('mx.google.com; dkim=fail header.i=@x.test; spf=pass smtp.mailfrom=sender@example.org; dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=example.org'));
  assert.deepEqual(verdict(h, 'sender@example.org'), { verified: true, why: '' });
});

test('dkim=pass signed by the sender\'s domain verifies (header.i and header.d, with or without @)', () => {
  assert.equal(verdict(H(AR('mx.google.com; dkim=pass header.i=@example.org header.s=s1; spf=neutral')), 'sender@example.org').verified, true);
  assert.equal(verdict(H(AR('mx.google.com; dkim=pass header.d=example.org header.s=s1')), 'sender@example.org').verified, true);
});

test('dkim=pass by Google Workspace\'s own signing domain verifies', () => {
  const h = H(AR('mx.google.com; dkim=pass header.i=@example-org.123.gappssmtp.com header.s=20230601; spf=pass'));
  assert.equal(verdict(h, 'owner@example.org').verified, true);
  assert.equal(verdict(h, 'owner@other.org').verified, false);   // another domain's Workspace signature is not this domain's
});

test('SPF alone never verifies, and the why words say so', () => {
  const h = H(AR('mx.google.com; spf=pass smtp.mailfrom=sender@example.org; dkim=none; dmarc=none'));
  assert.deepEqual(verdict(h, 'sender@example.org'), { verified: false, why: 'Gmail found no passing signature for example.org' });
});

test('an ARC result alone (a forwarder\'s word) never verifies', () => {
  const h = H(['ARC-Authentication-Results', 'i=1; mx.google.com; dkim=pass header.i=@example.org; dmarc=pass header.from=example.org'], AR('mx.google.com; arc=pass; dkim=none; dmarc=fail header.from=example.org'));
  assert.equal(verdict(h, 'sender@example.org').verified, false);
  assert.equal(verdict(H(['ARC-Authentication-Results', 'i=1; mx.google.com; dmarc=pass header.from=example.org']), 'sender@example.org').why, NONE);
});

test('a forged display name: From "Owner <attacker@evil.example>" is judged on the real address', () => {
  const h = H(AR('mx.google.com; dkim=pass header.i=@example.org; dmarc=pass header.from=example.org'));
  assert.equal(addressOf('Owner <attacker@evil.example>'), 'attacker@evil.example');
  assert.equal(verdict(h, 'Owner <attacker@evil.example>').verified, false);   // passes for example.org, not for evil.example
  assert.equal(addressOf('"<owner@example.org>" <attacker@evil.example>'), 'attacker@evil.example');   // the last <> group is the address
});

test('a lower Authentication-Results header added by the sender is ignored; only the first from mx.google.com counts', () => {
  const fake = AR('mx.google.com; dmarc=pass header.from=example.org');
  const real = AR('mx.google.com; dmarc=fail header.from=example.org; spf=pass');
  assert.equal(verdict(H(real, fake), 'sender@example.org').verified, false);     // Gmail's came first and says fail
  assert.equal(verdict(H(AR('mail.evil.example; dmarc=pass header.from=example.org')), 'sender@example.org').why, NONE);   // not from mx.google.com
  assert.equal(verdict(H(AR('mail.evil.example; dmarc=pass header.from=example.org'), real), 'sender@example.org').verified, false);   // a foreign one above Gmail's: no Gmail verdict (see the multiple-headers test below)
  assert.equal(verdict(H(['Subject', 'x']), 'sender@example.org').why, NONE);
});

test('the authentication server must be exactly mx.google.com: a look-alike name is not Gmail', () => {
  const rest = '; dmarc=pass header.from=example.org';
  for (const id of ['mx.google.com.evil.example', 'mx.google.community', 'xmx.google.com', 'mx.google.com.', 'mx.google.com:evil', 'mx.google.comevil']) {
    const r = verdict(H(AR(id + rest)), 'sender@example.org');
    assert.deepEqual(r, { verified: false, why: NONE }, id);
  }
  assert.equal(verdict(H(AR('mx.google.com' + rest)), 'sender@example.org').verified, true);
  assert.equal(verdict(H(AR('  MX.Google.COM ' + rest)), 'sender@example.org').verified, true, 'letters and spaces around the name do not matter');
});

test('several Authentication-Results headers: only the first counts, and it must be mx.google.com\'s', () => {
  const pass = AR('mx.google.com; dmarc=pass header.from=example.org');
  const foreign = AR('mail.evil.example; dmarc=pass header.from=example.org');
  const lookalike = AR('mx.google.com.evil.example; dmarc=pass header.from=example.org');
  assert.deepEqual(verdict(H(foreign, pass), 'sender@example.org'), { verified: false, why: NONE }, 'a foreign first header: no Gmail verdict, even with a passing one below');
  assert.deepEqual(verdict(H(lookalike, pass), 'sender@example.org'), { verified: false, why: NONE });
  assert.equal(verdict(H(pass, foreign), 'sender@example.org').verified, true);
  assert.equal(verdict(H(AR('mx.google.com; dmarc=fail header.from=example.org'), pass), 'sender@example.org').verified, false, 'a passing one below Gmail\'s own failing one is ignored');
  assert.equal(verdict(H(AR('mx.google.com; dmarc=fail header.from=example.org'), lookalike), 'sender@example.org').verified, false);
});

test('From is read as exactly one mailbox: comments are dropped, quoted names are ignored, the last <> group is not trusted', () => {
  const ok = [
    ['Sam <sam@example.org>', 'sam@example.org'],
    ['sam@example.org', 'sam@example.org'],
    ['  SAM@Example.ORG ', 'sam@example.org'],
    ['Sam <sam@example.org> (via <x@evil.example>)', 'sam@example.org'],
    ['Sam (the <x@evil.example> one) <sam@example.org>', 'sam@example.org'],
    ['sam@example.org (Sam <x@evil.example>)', 'sam@example.org'],
    ['Sam (nested (comment <a@b.example>)) <sam@example.org>', 'sam@example.org'],
    ['"Sam <x@evil.example>" <sam@example.org>', 'sam@example.org'],
    ['"a \\" <x@evil.example>" <sam@example.org>', 'sam@example.org'],
    ['"<owner@example.org>" <attacker@evil.example>', 'attacker@evil.example'],
  ];
  for (const [from, want] of ok) assert.equal(addressOf(from), want, from);
  assert.deepEqual(parseFrom('Sam <sam@example.org>'), { ok: true, address: 'sam@example.org' });
  const bad = [
    'Sam <sam@example.org>, Other <x@example.org>', 'Sam <sam@example.org> <x@example.org>', '<sam@example.org> <x@example.org>', '<<sam@example.org>>',
    'sam@example.org, x@example.org', 'Team: sam@example.org, x@example.org;', 'Team: <sam@example.org>;',
    'sam@example.org <x@example.org>', 'Sam <sam@example.org', 'Sam sam@example.org>', 'Sam (unbalanced <sam@example.org>', 'Sam) <sam@example.org>',
    '"Sam <sam@example.org>', 'Sam <sam@example.org> trailing', 'Sam Smith sam@example.org', 'Sam <>', 'Sam', '', '   ',
  ];
  const h = H(AR('mx.google.com; dmarc=pass header.from=example.org'));
  for (const from of bad) {
    assert.equal(addressOf(from), '', from);
    assert.equal(parseFrom(from).ok, false, from);
    assert.deepEqual(verdict(h, from), { verified: false, why: 'the From line could not be read as one address' }, from);
  }
});

test('a trailing comment cannot pick the mailbox that Gmail checked: "Sam <sam@example.org> (via <x@evil.example>)" is sam@example.org', () => {
  const forEvil = H(AR('mx.google.com; dmarc=pass header.from=evil.example'));   // Gmail checked evil.example, not example.org
  assert.equal(verdict(forEvil, 'Sam <sam@example.org> (via <x@evil.example>)').verified, false);
  const forSam = H(AR('mx.google.com; dmarc=pass header.from=example.org'));
  assert.equal(verdict(forSam, 'Sam <sam@example.org> (via <x@evil.example>)').verified, true);
});

test('a look-alike domain does not pass: d.evil.example is not d', () => {
  const h = H(AR('mx.google.com; dmarc=pass header.from=example.org.evil.example; dkim=pass header.i=@example.org.evil.example'));
  assert.equal(verdict(h, 'sender@example.org').verified, false);
  assert.equal(verdict(h, 'sender@example.org.evil.example').verified, true);   // the same text is right for the domain it names
  assert.equal(verdict(H(AR('mx.google.com; dmarc=pass header.from=exampleXorg')), 'sender@example.org').verified, false);   // dots are not wildcards
});

// ── ARC (a forwarded message Gmail validated through the sender's mail filter): only when the owner switched it on for that sender ──
const ARC_AR = (inner, tail = '') => AR(`mx.google.com; dkim=none; spf=softfail smtp.mailfrom=sender@example.org; dmarc=fail header.from=example.org; arc=${inner}${tail}`);
const ARC_DKIM = 'pass (i=1 spf=pass spfdomain=example.org dkim=pass dkdomain=example.org dmarc=pass fromdomain=example.org)';
const ON = { arc: true };

test('ARC: dkim=pass dkdomain or dmarc=pass fromdomain inside Gmail\'s arc=pass verifies, but only when the option is on', () => {
  const h = H(ARC_AR(ARC_DKIM));
  assert.equal(verdict(h, 'sender@example.org').verified, false);              // default: off
  assert.equal(verdict(h, 'sender@example.org', {}).verified, false);
  assert.equal(verdict(h, 'sender@example.org', { arc: false }).verified, false);
  assert.deepEqual(verdict(h, 'sender@example.org', ON), { verified: true, why: '' });
  assert.equal(verdict(H(ARC_AR('pass (i=1 dkim=pass dkdomain=example.org)')), 'sender@example.org', ON).verified, true);
  assert.equal(verdict(H(ARC_AR('pass (i=1 dmarc=pass fromdomain=example.org)')), 'sender@example.org', ON).verified, true);
});

test('ARC: arc=fail never verifies, even with the option on', () => {
  assert.equal(verdict(H(ARC_AR('fail (i=1 dkim=pass dkdomain=example.org dmarc=pass fromdomain=example.org)')), 'sender@example.org', ON).verified, false);
  assert.equal(verdict(H(ARC_AR('none')), 'sender@example.org', ON).verified, false);
});

test('ARC: a look-alike domain inside arc=pass does not verify', () => {
  for (const evil of ['example.org.evil.example', 'evil-example.org']) {
    assert.equal(verdict(H(ARC_AR(`pass (i=1 dkim=pass dkdomain=${evil} dmarc=pass fromdomain=${evil})`)), 'sender@example.org', ON).verified, false, evil);
  }
  assert.equal(verdict(H(ARC_AR('pass (i=1 dkim=pass dkdomain=exampleXorg)')), 'sender@example.org', ON).verified, false);   // dots are not wildcards
});

test('ARC: an arc=pass in an Authentication-Results header that is not the first mx.google.com one does not count', () => {
  const real = AR('mx.google.com; dkim=none; dmarc=fail header.from=example.org; arc=fail');
  const fake = ARC_AR(ARC_DKIM);
  assert.equal(verdict(H(real, fake), 'sender@example.org', ON).verified, false);
  assert.equal(verdict(H(AR('mail.evil.example; arc=pass (i=1 dkim=pass dkdomain=example.org)')), 'sender@example.org', ON).why, NONE);
  assert.equal(verdict(H(AR('mail.evil.example; arc=pass (i=1 dkim=pass dkdomain=example.org)'), real), 'sender@example.org', ON).verified, false);
  assert.equal(verdict(H(['ARC-Authentication-Results', 'i=1; mx.google.com; arc=pass (i=1 dkim=pass dkdomain=example.org)']), 'sender@example.org', ON).why, NONE);
});

test('ARC: SPF alone inside arc=pass never verifies', () => {
  assert.equal(verdict(H(ARC_AR('pass (i=1 spf=pass spfdomain=example.org)')), 'sender@example.org', ON).verified, false);
  assert.equal(verdict(H(ARC_AR('pass (i=1 spf=pass spfdomain=example.org dkim=fail dkdomain=example.org dmarc=fail fromdomain=example.org)')), 'sender@example.org', ON).verified, false);
});

test('an object of headers works as well as the raw list', () => {
  assert.equal(verdict({ 'authentication-results': 'mx.google.com; dmarc=pass header.from=example.org' }, 'sender@example.org').verified, true);
});

test('isAutoReply: Auto-Submitted, Precedence and X-Autoreply, but not "Auto-Submitted: no"', () => {
  assert.equal(isAutoReply(H(['Auto-Submitted', 'auto-replied'])), true);
  assert.equal(isAutoReply(H(['Auto-Submitted', 'no'])), false);
  assert.equal(isAutoReply(H(['Precedence', 'bulk'])), true);
  assert.equal(isAutoReply(H(['Precedence', 'auto_reply'])), true);
  assert.equal(isAutoReply(H(['X-Autoreply', 'yes'])), true);
  assert.equal(isAutoReply(H(['X-Autorespond', 'yes'])), true);
  assert.equal(isAutoReply(H(['Subject', 'hi'])), false);
});
