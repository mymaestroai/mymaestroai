'use strict';
// Pairing primitives of MyMaestroNet links (lib/net/pairing): CPace, codes, fingerprints, session.
// CPace vectors: draft-irtf-cfrg-cpace-21 appendix A.1/A.3 (string functions) and B.3 (ristretto255, SHA-512).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const P = '../lib/net/pairing';

// ---------------------------------------------------------------- cpace
{
  const cpace = require(P + '/cpace');
  const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
  const hx = (b) => Buffer.from(b).toString('hex');

  // B.3 inputs
  const PRS = Buffer.from('Password');
  const CI = hex('0b415f696e69746961746f720b425f726573706f6e646572');
  const SID = hex('7e4b4791d6a8ef019b936c79fb7f2c57');
  const ADA = Buffer.from('ADa');
  const ADB = Buffer.from('ADb');
  const YA_SCALAR = hex('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08');
  const YB_SCALAR = hex('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d');
  const G = hex('222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56');
  const YA = hex('d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157');
  const YB = hex('3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258');
  const K = hex('80b69a8a76457ab6a4d7f887a4bf6b55a2f80ac19c333f917a05fc9887c8b40f');
  const ISK_IR = hex(
    'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447',
  );

  test('cpace A.1.4 lv_cat vector and prepend_len (LEB128)', () => {
    assert.equal(hx(cpace.lvCat(Buffer.from('1234'), Buffer.from('5'), Buffer.alloc(0), Buffer.from('678'))), '043132333401350003363738');
    assert.equal(hx(cpace.prependLen(Buffer.alloc(0))), '00');
    const p127 = cpace.prependLen(Buffer.alloc(127, 7));
    assert.equal(p127[0], 0x7f);
    assert.equal(p127.length, 128);
    const p128 = cpace.prependLen(Buffer.from(Array.from({ length: 128 }, (_, i) => i)));
    assert.equal(hx(p128.subarray(0, 6)), '800100010203'); // 0x80 0x01 then bytes 00 01 02 03
    assert.equal(p128.length, 130);
    const p300 = cpace.prependLen(Buffer.alloc(300));
    assert.equal(hx(p300.subarray(0, 2)), 'ac02'); // 300 = 0b10_0101100 -> 0xAC 0x02
  });

  test('cpace A.3.5 transcript_ir vectors', () => {
    assert.equal(
      hx(cpace.transcriptIr(Buffer.from('123'), Buffer.from('PartyA'), Buffer.from('234'), Buffer.from('PartyB'))),
      '03313233065061727479410332333406506172747942',
    );
    assert.equal(
      hx(cpace.transcriptIr(Buffer.from('3456'), Buffer.from('PartyA'), Buffer.from('2345'), Buffer.from('PartyB'))),
      '043334353606506172747941043233343506506172747942',
    );
  });

  test('cpace B.3.1 generator_string and calculate_generator (encoded generator g)', () => {
    const gs = cpace.generatorString(cpace.DSI, PRS, CI, SID, 128);
    assert.equal(gs.length, 170);
    assert.equal(
      hx(gs),
      '11435061636552697374726574746f3235350850617373776f726464' +
        '00'.repeat(100) +
        '180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57',
    );
    const hash = crypto.createHash('sha512').update(gs).digest();
    assert.equal(
      hx(hash),
      'da6d3ddc8802fca9058755ffd3ebde08a9c2c74945901a258482a288b6663af06bf645c93cd1c51512307199c80e84908916d983b34af77205f90851a657ee27',
    );
    const g = cpace.calculateGenerator(PRS, CI, SID);
    assert.equal(hx(g.toRawBytes()), hx(G));
  });

  test('cpace B.3.2 / B.3.3 messages Ya and Yb from the given scalars', () => {
    const g = cpace.calculateGenerator(PRS, CI, SID);
    assert.equal(hx(cpace.scalarMult(YA_SCALAR, g)), hx(YA));
    assert.equal(hx(cpace.scalarMult(YB_SCALAR, g)), hx(YB));
  });

  test('cpace B.3.4 secret points K from both sides', () => {
    assert.equal(hx(cpace.scalarMultVfy(YA_SCALAR, YB)), hx(K));
    assert.equal(hx(cpace.scalarMultVfy(YB_SCALAR, YA)), hx(K));
  });

  test('cpace B.3.5 ISK, initiator/responder, through the full functions with the draft scalars', () => {
    const fixed = (scalar) => () => Buffer.from(scalar);
    const a = cpace.initiate({ prs: PRS, ci: CI, sid: SID, ad: ADA, random: fixed(YA_SCALAR) });
    assert.equal(hx(a.message), hx(YA));
    const b = cpace.respond({ prs: PRS, ci: CI, sid: SID, ad: ADB, random: fixed(YB_SCALAR) }, a.message, ADA);
    assert.equal(hx(b.message), hx(YB));
    assert.equal(hx(b.isk), hx(ISK_IR));
    const a2 = cpace.finish(a.state, b.message, ADB);
    assert.equal(hx(a2.isk), hx(ISK_IR));
    assert.equal(hx(cpace.deriveIsk(SID, K, YA, ADA, YB, ADB)), hx(ISK_IR));
    const input = Buffer.concat([cpace.lvCat(cpace.DSI_ISK, SID, K), cpace.transcriptIr(YA, ADA, YB, ADB)]);
    assert.equal(input.length, 146);
    assert.equal(hx(cpace.DSI_ISK), '435061636552697374726574746f3235355f49534b');
  });

  test('cpace B.3.10 scalar_mult with valid inputs', () => {
    const s = hex('7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05');
    const X = hex('2c3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c');
    const expected = '7c13645fe790a468f62c39beb7388e541d8405d1ade69d1778c5fe3e7f6b600e';
    assert.equal(hx(cpace.scalarMult(s, cpace.decodePoint(X))), expected);
    assert.equal(hx(cpace.scalarMultVfy(s, X)), expected);
  });

  test('cpace B.3.11 invalid inputs: scalar_mult_vfy gives the identity (null); both roles abort', () => {
    const s = hex('7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05');
    const Yi1 = hex('2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c');
    const Yi2 = Buffer.alloc(32); // G.I
    assert.equal(cpace.scalarMultVfy(s, Yi1), null);
    assert.equal(cpace.scalarMultVfy(s, Yi2), null);
    assert.throws(() => cpace.decodePoint(Yi1), { code: 'bad_point' });
    assert.throws(() => cpace.decodePoint(Yi2), { code: 'identity_point' });
    const rnd = () => Buffer.from(YB_SCALAR);
    assert.throws(() => cpace.respond({ prs: PRS, ci: CI, sid: SID, random: rnd }, Yi1), { code: 'bad_point' });
    assert.throws(() => cpace.respond({ prs: PRS, ci: CI, sid: SID, random: rnd }, Yi2), { code: 'identity_point' });
    for (const bad of [Yi1, Yi2]) {
      const a = cpace.initiate({ prs: PRS, ci: CI, sid: SID, random: () => Buffer.from(YA_SCALAR) });
      assert.throws(() => cpace.finish(a.state, bad), (e) => e.code === 'bad_point' || e.code === 'identity_point');
    }
  });

  test('cpace: more refused points (wrong length, non-canonical field element, negative s, high bit)', () => {
    assert.throws(() => cpace.decodePoint(Buffer.alloc(31, 1)), { code: 'bad_length' });
    assert.throws(() => cpace.decodePoint(Buffer.alloc(33, 1)), { code: 'bad_length' });
    assert.throws(() => cpace.decodePoint(Buffer.alloc(32, 0xff)), { code: 'bad_point' }); // s >= p
    const negative = Buffer.alloc(32);
    negative[0] = 1; // s = 1 is odd, i.e. negative
    assert.throws(() => cpace.decodePoint(negative), { code: 'bad_point' });
    const highBit = Buffer.from(YA);
    highBit[31] |= 0x80;
    assert.throws(() => cpace.decodePoint(highBit), { code: 'bad_point' });
    assert.doesNotThrow(() => cpace.decodePoint(YA));
  });

  test('cpace: scalar sampling clears the top four bits, resamples zero, refuses a short source', () => {
    const s = cpace.sampleScalar(() => Buffer.alloc(32, 0xff));
    assert.equal(s[31], 0x0f);
    const calls = [];
    const seq = [Buffer.alloc(32), Buffer.alloc(32, 5)];
    const s2 = cpace.sampleScalar(() => {
      const v = seq[calls.length];
      calls.push(1);
      return v;
    });
    assert.equal(calls.length, 2);
    assert.equal(s2[0], 5);
    const lastOnly = Buffer.alloc(32);
    lastOnly[31] = 0xf0;
    let n = 0;
    cpace.sampleScalar(() => (n++ === 0 ? lastOnly : Buffer.alloc(32, 9)));
    assert.equal(n, 2);
    assert.throws(() => cpace.sampleScalar(() => Buffer.alloc(31)), { code: 'bad_random' });
  });

  test("cpace: key confirmation per draft 10.4, tags over each side's own message and different by role", () => {
    const macKey = cpace.confirmationMacKey(ISK_IR, SID);
    assert.equal(macKey.length, 64);
    const ta = cpace.confirmationTag(macKey, YA, ADA);
    const tb = cpace.confirmationTag(macKey, YB, ADB);
    assert.equal(ta.length, 64);
    assert.notEqual(hx(ta), hx(tb));
    assert.ok(cpace.tagsEqual(ta, cpace.confirmationTag(macKey, YA, ADA)));
    assert.ok(!cpace.tagsEqual(ta, tb));
    assert.ok(!cpace.tagsEqual(ta, ta.subarray(0, 63)));
    const ref = crypto
      .createHmac('sha512', crypto.createHash('sha512').update(Buffer.concat([Buffer.from('CPaceMac'), SID, ISK_IR])).digest())
      .update(Buffer.concat([cpace.prependLen(YA), cpace.prependLen(ADA)]))
      .digest();
    assert.equal(hx(ta), hx(ref));
  });

  test('cpace: different PRS, CI or sid give different generators', () => {
    const r = () => Buffer.from(YA_SCALAR);
    const base = cpace.initiate({ prs: PRS, ci: CI, sid: SID, random: r }).message;
    assert.notEqual(hx(base), hx(cpace.initiate({ prs: Buffer.from('Passwore'), ci: CI, sid: SID, random: r }).message));
    assert.notEqual(hx(base), hx(cpace.initiate({ prs: PRS, ci: Buffer.concat([CI, Buffer.from([0])]), sid: SID, random: r }).message));
    assert.notEqual(hx(base), hx(cpace.initiate({ prs: PRS, ci: CI, sid: Buffer.alloc(16), random: r }).message));
  });

  test('cpace: finish() wipes the scalar on every path; destroyState() wipes it on demand', () => {
    const seeded = (seed) => (n) => crypto.createHash('sha512').update(seed).digest().subarray(0, n);
    const init = () => cpace.initiate({ prs: PRS, ci: CI, random: seeded('z') });
    const a = init();
    assert.ok(a.state.y.some((x) => x !== 0));
    const b = cpace.respond({ prs: PRS, ci: CI, random: seeded('w') }, a.message);
    cpace.finish(a.state, b.message);
    assert.ok(a.state.y.every((x) => x === 0));
    const c = init();
    assert.throws(() => cpace.finish(c.state, Buffer.alloc(32)), { code: 'identity_point' });
    assert.ok(c.state.y.every((x) => x === 0));
    const d = init();
    assert.throws(() => cpace.finish(d.state, Buffer.alloc(5)));
    assert.ok(d.state.y.every((x) => x === 0));
    const e = init();
    cpace.destroyState(e.state);
    cpace.destroyState(e.state);
    cpace.destroyState(null);
    assert.ok(e.state.y.every((x) => x === 0));
  });
}

// ---------------------------------------------------------------- code
{
  const code = require(P + '/code');

  test('code: alphabet is 32 Crockford symbols, no I L O U', () => {
    assert.equal(code.ALPHABET.length, 32);
    assert.equal(new Set(code.ALPHABET).size, 32);
    for (const bad of 'ILOU') assert.ok(!code.ALPHABET.includes(bad));
    assert.equal(code.ALPHABET, '0123456789ABCDEFGHJKMNPQRSTVWXYZ');
  });

  test('code: generated code is XXXX-XXXX-XXXX, 4 public + 8 secret (40 bits)', () => {
    for (let i = 0; i < 200; i++) {
      const c = code.generateCode();
      assert.match(c.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      assert.equal(c.pairingNumber, c.code.slice(0, 4));
      assert.equal(c.secret, c.code.slice(5).replace('-', ''));
      assert.equal(c.secret.length, 8);
    }
    assert.equal(code.SECRET_BITS, 40);
    assert.equal(code.CODE_LENGTH, 12);
  });

  test('code: every random byte maps uniformly (byte & 31); a short source is refused', () => {
    const all = Buffer.from(Array.from({ length: 12 }, (_, i) => i * 21 + 3));
    const c = code.generateCode(() => all);
    assert.equal(c.code.replace(/-/g, ''), [...all].map((b) => code.ALPHABET[b & 31]).join(''));
    assert.throws(() => code.generateCode(() => Buffer.alloc(11)));
    const counts = new Array(32).fill(0);
    for (let i = 0; i < 20000; i++) for (const ch of code.generateCode().code.replace(/-/g, '')) counts[code.ALPHABET.indexOf(ch)]++;
    const expected = (20000 * 12) / 32;
    for (const n of counts) assert.ok(Math.abs(n - expected) < expected * 0.1);
  });

  test('code: lenient parse (case, spaces, dashes, I/L as 1, O as 0)', () => {
    const want = { code: 'BKTR-WQXP-M7D3', pairingNumber: 'BKTR', secret: 'WQXPM7D3' };
    assert.deepEqual(code.parseCode('BKTR-WQXP-M7D3'), want);
    assert.deepEqual(code.parseCode('bktr wqxp m7d3'), want);
    assert.deepEqual(code.parseCode(' bktrwqxpm7d3 '), want);
    assert.deepEqual(code.parseCode('BKTR–WQXP–M7D3'), want);
    assert.deepEqual(code.parseCode('bktr-wqxp-m7d3'), want);
    assert.deepEqual(code.parseCode('LIOO-0011-ILOo'), { code: '1100-0011-1100', pairingNumber: '1100', secret: '00111100' });
    assert.equal(code.parseCode('BKTR-WQXP-M7D'), null);
    assert.equal(code.parseCode('BKTR-WQXP-M7D3X'), null);
    assert.equal(code.parseCode('BKTU-WQXP-M7D3'), null);
    assert.equal(code.parseCode('BKT!-WQXP-M7D3'), null);
    assert.equal(code.parseCode(null), null);
    assert.equal(code.parseCode(12), null);
    assert.equal(code.parseCode('A'.repeat(100)), null);
    assert.equal(code.parseSecret('wqxp-m7d3'), 'WQXPM7D3');
    assert.equal(code.parseSecret('WQXPM7D'), null);
    assert.equal(code.parsePairingNumber('bk7r'), 'BK7R');
    assert.equal(code.parsePairingNumber('BKTRW'), null);
  });

  test('code: compare is equal after normalising, unequal otherwise, never throws on junk', () => {
    assert.ok(code.codesEqual('BKTR-WQXP-M7D3', 'bktr wqxp m7d3'));
    assert.ok(code.codesEqual('WQXPM7D3', 'wqxp-m7d3'));
    assert.ok(!code.codesEqual('BKTR-WQXP-M7D3', 'BKTR-WQXP-M7D4'));
    assert.ok(!code.codesEqual('WQXPM7D3', 'WQXPM7D'));
    assert.ok(!code.codesEqual('!!', '!!'));
    assert.ok(!code.codesEqual(null, null));
    assert.ok(!code.codesEqual('', ''));
  });

  test('code: compare uses crypto.timingSafeEqual (no early-exit string compare)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'net', 'pairing', 'code.js'), 'utf8');
    assert.match(src, /timingSafeEqual/);
    const body = src.slice(src.indexOf('function codesEqual'), src.indexOf('module.exports'));
    assert.ok(!/[^=!]===?\s*nb\b|na\s*===\s*nb|ba\.equals|bb\.equals|localeCompare/.test(body));
    const orig = crypto.timingSafeEqual;
    let calls = 0;
    crypto.timingSafeEqual = (a, b) => {
      calls++;
      return orig(a, b);
    };
    try {
      assert.ok(code.codesEqual('WQXPM7D3', 'WQXPM7D3'));
      assert.ok(!code.codesEqual('WQXPM7D3', 'WQXPM7D4'));
    } finally {
      crypto.timingSafeEqual = orig;
    }
    assert.equal(calls, 2);
  });
}

// ---------------------------------------------------------------- fingerprint
{
  const fp = require(P + '/fingerprint');
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  // An Ed25519 SubjectPublicKeyInfo: fixed 12-byte prefix, then the key bytes 00 01 ... 1f.
  const SPKI = Buffer.from('302a300506032b6570032100' + Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join(''), 'hex');

  test('fingerprint: spkiFingerprint is SHA-256 over the DER SubjectPublicKeyInfo, known digest', () => {
    const d = fp.spkiFingerprint(SPKI);
    assert.equal(d.length, 32);
    assert.equal(d.toString('hex'), '9408457aefd071cec127c1f98539930861ad1ba94c940db975c972c09fc68b68');
    assert.equal(d.toString('hex'), crypto.createHash('sha256').update(SPKI).digest('hex'));
    assert.throws(() => fp.spkiFingerprint(Buffer.alloc(0)));
    assert.throws(() => fp.spkiFingerprint('abc'));
  });

  test('fingerprint: displayFingerprint is the first 140 bits as 28 characters in 7 groups of 4', () => {
    const d = fp.spkiFingerprint(SPKI);
    const shown = fp.displayFingerprint(d);
    assert.equal(shown, 'JG44 AYQF T1RW XG97 R7WR AECK 11GT');
    assert.match(shown, /^([0-9A-HJKMNP-TV-Z]{4} ){6}[0-9A-HJKMNP-TV-Z]{4}$/);
    const top = BigInt('0x' + d.toString('hex')) >> BigInt(256 - 140);
    let ref = '';
    for (let i = 27; i >= 0; i--) ref += ALPHABET[Number((top >> BigInt(5 * i)) & 31n)];
    assert.equal(shown.replace(/ /g, ''), ref);
    assert.equal(fp.displayFingerprint(Buffer.alloc(32)), '0000 0000 0000 0000 0000 0000 0000');
    assert.equal(fp.displayFingerprint(Buffer.alloc(32, 255)), 'ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ');
    assert.throws(() => fp.displayFingerprint(Buffer.alloc(31)));
  });

  test('fingerprint: only the first 140 bits are shown', () => {
    const a = Buffer.alloc(32, 0x55);
    const b = Buffer.from(a);
    b[31] ^= 1;
    b[18] ^= 0x80;
    assert.equal(fp.displayFingerprint(a), fp.displayFingerprint(b));
    const c = Buffer.from(a);
    c[0] ^= 0x80;
    assert.notEqual(fp.displayFingerprint(a), fp.displayFingerprint(c));
    const d = Buffer.from(a);
    d[17] ^= 0x10; // the last shown bit
    assert.notEqual(fp.displayFingerprint(a), fp.displayFingerprint(d));
  });

  test('fingerprint: pemToSpkiDer on a public key PEM gives the SPKI of the key', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    assert.equal(fp.pemToSpkiDer(pubPem).toString('hex'), der.toString('hex'));
    assert.equal(fp.pemToSpkiDer(Buffer.from(pubPem)).toString('hex'), der.toString('hex'));
    assert.throws(() => fp.pemToSpkiDer(privateKey.export({ type: 'pkcs8', format: 'pem' })));
    assert.throws(() => fp.pemToSpkiDer('not a pem'));
    assert.throws(() => fp.pemToSpkiDer(42));
  });

  test('fingerprint: pemToSpkiDer on a certificate PEM (fixed self-signed test certificate)', () => {
    const x = new crypto.X509Certificate(CERT_PEM);
    const der = x.publicKey.export({ type: 'spki', format: 'der' });
    assert.equal(fp.pemToSpkiDer(CERT_PEM).toString('hex'), der.toString('hex'));
    assert.equal(fp.spkiFingerprint(fp.pemToSpkiDer(CERT_PEM)).length, 32);
  });

  test('fingerprint: linkFingerprint is SHA-256(label || listener || dialer || exporter), order-sensitive, one per session', () => {
    const a = fp.spkiFingerprint(SPKI);
    const other = Buffer.from(SPKI);
    other[other.length - 1] ^= 1;
    const b = fp.spkiFingerprint(other);
    const x1 = crypto.randomBytes(32);
    const x2 = crypto.randomBytes(32);
    const lf = fp.linkFingerprint(a, b, x1);
    assert.ok(Buffer.isBuffer(lf));
    assert.equal(lf.length, 32);
    assert.equal(fp.LINK_FP_LABEL, 'mymaestronet-link-fp-v1');
    const ref = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('mymaestronet-link-fp-v1', 'ascii'), a, b, x1])).digest();
    assert.equal(lf.toString('hex'), ref.toString('hex'));
    assert.notEqual(lf.toString('hex'), fp.linkFingerprint(b, a, x1).toString('hex'), 'listener first');
    assert.notEqual(lf.toString('hex'), fp.linkFingerprint(a, a, x1).toString('hex'), 'a different dialer key');
    assert.notEqual(lf.toString('hex'), fp.linkFingerprint(b, b, x1).toString('hex'), 'a different listener key');
    assert.notEqual(lf.toString('hex'), fp.linkFingerprint(a, b, x2).toString('hex'), 'the same keys in another session (a reconnect) show another value');
    assert.equal(fp.linkFingerprint(Uint8Array.from(a), Uint8Array.from(b), Uint8Array.from(x1)).toString('hex'), lf.toString('hex'));
    assert.throws(() => fp.linkFingerprint(a, b), TypeError, 'the exporter is required');
    assert.throws(() => fp.linkFingerprint(a, b, Buffer.alloc(16)), TypeError);
  });

  const CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBhTCCASugAwIBAgIULU5ubyAZMFM9MPmhxHgK9U+QmRIwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMcGFpcmluZy10ZXN0MCAXDTI2MTExNjA0MTYyMloYDzIxMjYx
MDIzMDQxNjIyWjAXMRUwEwYDVQQDDAxwYWlyaW5nLXRlc3QwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAASIFAj6vygV5TdvF3dDFq/GXrbfmiMJ1dQiHhIs1muOmsN0
ITuZP0d8r23gWCv+FDdID+MvZZJFXFnGzX3TwUAOo1MwUTAdBgNVHQ4EFgQULB7t
bSVIQSic+jyajIv7BTnpIacwHwYDVR0jBBgwFoAULB7tbSVIQSic+jyajIv7BTnp
IacwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiBXAUuJWfxPn8yY
9mJfjDsc/Eo7ciWEFYlR1rTk/KvBuAIhAIxCBjnBUeE4ucsIoHdjsttyR5TGJGbK
MlsPlE3Z06OH
-----END CERTIFICATE-----
`;
}

// ---------------------------------------------------------------- session
{
  const session = require(P + '/session');
  const code = require(P + '/code');
  const fp = require(P + '/fingerprint');
  const cpace = require(P + '/cpace');

  const rnd = (seed) => {
    let n = 0;
    return (len) => crypto.createHash('sha512').update(seed + ':' + n++).digest().subarray(0, len);
  };
  const fpOf = (label) => crypto.createHash('sha256').update(label).digest();

  function base(over = {}) {
    return {
      listenerFp: fpOf('listener-key'),
      dialerFp: fpOf('dialer-key'),
      exporter: fpOf('exporter-1'),
      secret: 'WQXPM7D3',
      ...over,
    };
  }

  function pair(dialerOver = {}, listenerOver = {}) {
    return {
      d: session.dialerSide({ ...base(dialerOver), random: rnd('d') }),
      l: session.listenerSide({ ...base(listenerOver), random: rnd('l') }),
    };
  }

  // Runs the three messages; returns what happened at each step.
  function run(d, l) {
    const out = {};
    const start = d.start();
    out.answer = l.answer(start);
    try {
      out.confirm = d.answer(out.answer);
    } catch (e) {
      out.dialerError = e.code;
    }
    if (out.confirm) {
      try {
        out.listenerOk = l.confirm(out.confirm);
      } catch (e) {
        out.listenerError = e.code;
      }
    }
    return out;
  }

  test('session: channel input binds label, ALPN, listener fp, dialer fp, exporter, in this order', () => {
    const b = base();
    const ci = session.buildChannelInput(b);
    const lv = (x) => Buffer.concat([Buffer.from([x.length]), x]);
    const expected = Buffer.concat([
      lv(Buffer.from('mymaestronet-pairing-v1')),
      lv(Buffer.from('mmnet-pair/1')),
      lv(b.listenerFp),
      lv(b.dialerFp),
      lv(b.exporter),
    ]);
    assert.equal(ci.toString('hex'), expected.toString('hex'));
    assert.equal(session.CI_LABEL, 'mymaestronet-pairing-v1');
    assert.equal(session.ALPN_PAIR, 'mmnet-pair/1');
    assert.equal(session.EXPORTER_LABEL, 'EXPORTER-mymaestronet-pairing-v1');
    assert.throws(() => session.buildChannelInput(base({ exporter: Buffer.alloc(31) })), { code: 'bad_input_exporter' });
    assert.throws(() => session.buildChannelInput(base({ exporter: null })), { code: 'bad_input_exporter' });
    assert.throws(() => session.buildChannelInput(base({ listenerFp: Buffer.alloc(33) })), { code: 'bad_input_listener_fp' });
    assert.throws(() => session.buildChannelInput(base({ dialerFp: 'x' })), { code: 'bad_input_dialer_fp' });
    // swapping the two keys changes the identifier
    const swapped = session.buildChannelInput(base({ listenerFp: b.dialerFp, dialerFp: b.listenerFp }));
    assert.notEqual(swapped.toString('hex'), ci.toString('hex'));
  });

  test('session: full simulated pairing, both ends agree, payloads round-trip both ways', () => {
    const { d, l } = pair();
    const r = run(d, l);
    assert.equal(r.listenerOk, true);
    const payload = { linked: true, linkId: 'lk_0123456789abcdef' };
    assert.deepEqual(d.openPayloadJson(l.sealPayload(payload)), payload);
    const names = { name: 'Example' };
    assert.deepEqual(l.openPayloadJson(d.sealPayload(names)), names);
  });

  test('session: lenient secret input gives the same session (case, dashes, I/L/O)', () => {
    const { d, l } = pair({ secret: 'wqxp-m7d3' }, { secret: 'WQXPM7D3' });
    assert.equal(run(d, l).listenerOk, true);
  });

  test('session: messages are base64url strings of fixed size', () => {
    const { d, l } = pair();
    const start = d.start();
    assert.deepEqual(Object.keys(start), ['Ya']);
    assert.match(start.Ya, /^[A-Za-z0-9_-]{43}$/);
    const ans = l.answer(start);
    assert.deepEqual(Object.keys(ans).sort(), ['Yb', 'tag']);
    assert.match(ans.Yb, /^[A-Za-z0-9_-]{43}$/);
    assert.match(ans.tag, /^[A-Za-z0-9_-]{86}$/);
    const conf = d.answer(ans);
    assert.deepEqual(Object.keys(conf), ['tag']);
    assert.match(conf.tag, /^[A-Za-z0-9_-]{86}$/);
  });

  test('session: a wrong code fails confirmation', () => {
    const { d, l } = pair({}, { secret: 'WQXPM7D4' });
    const r = run(d, l);
    assert.equal(r.dialerError, 'confirm_failed');
    assert.equal(r.confirm, undefined);
    assert.throws(() => l.confirm({ tag: 'A'.repeat(86) }), { code: 'confirm_failed' });
  });

  const FIELDS = [
    ['exporter', { exporter: fpOf('exporter-2') }],
    ['listener key fingerprint', { listenerFp: fpOf('other-listener') }],
    ['dialer key fingerprint', { dialerFp: fpOf('other-dialer') }],
  ];

  // Both ends' ISK-derived keys for given inputs and a fixed scalar pair (so only the inputs differ).
  function keysOf(b, seed) {
    const ci = session.buildChannelInput(b);
    const prs = Buffer.from(b.secret, 'ascii');
    const a = cpace.initiate({ prs, ci, random: rnd('x' + seed) });
    const r = cpace.respond({ prs, ci, random: rnd('y' + seed) }, a.message);
    return session.deriveKeys(r.isk);
  }

  for (const [name, over] of FIELDS) {
    test(`session: same code but a different ${name} fails key confirmation on both sides`, () => {
      {
        const { d, l } = pair(over, {});
        const r = run(d, l);
        assert.equal(r.dialerError, 'confirm_failed');
        assert.throws(() => l.confirm({ tag: 'A'.repeat(86) }), { code: 'confirm_failed' });
      }
      {
        const { d, l } = pair({}, over);
        assert.equal(run(d, l).dialerError, 'confirm_failed');
      }
      const ka = keysOf(base(), 'a');
      const kb = keysOf({ ...base(), ...over }, 'a');
      assert.notEqual(ka.payload.toString('hex'), kb.payload.toString('hex'));
      assert.notEqual(ka.dialerConfirm.toString('hex'), kb.dialerConfirm.toString('hex'));
    });
  }

  test('session: role tags differ and the three derived keys are distinct', () => {
    const k = keysOf(base(), 'k');
    const set = new Set([k.dialerConfirm.toString('hex'), k.listenerConfirm.toString('hex'), k.payload.toString('hex')]);
    assert.equal(set.size, 3);
    const { d, l } = pair();
    const ans = l.answer(d.start());
    const conf = d.answer(ans);
    assert.notEqual(ans.tag, conf.tag);
    const p2 = pair();
    const ans2 = p2.l.answer(p2.d.start());
    assert.throws(() => p2.l.confirm({ tag: ans2.tag }), { code: 'confirm_failed' });
    const p3 = pair();
    const a3 = p3.l.answer(p3.d.start());
    const c3 = p3.d.answer(a3);
    assert.equal(p3.l.confirm(c3), true);
    const p4 = pair();
    const a4 = p4.l.answer(p4.d.start());
    assert.throws(() => p4.d.answer({ Yb: a4.Yb, tag: c3.tag }), { code: 'confirm_failed' });
  });

  test('session: payload sealing refuses a changed byte, other data, wrong key, truncation and bad input', () => {
    const key = crypto.randomBytes(32);
    const sealed = session.sealPayload(key, { x: 1 }, 'aad-5');
    assert.deepEqual(session.openPayloadJson(key, sealed, 'aad-5'), { x: 1 });
    assert.throws(() => session.openPayload(key, sealed, 'aad-6'), { code: 'bad_payload' });
    assert.throws(() => session.openPayload(crypto.randomBytes(32), sealed, 'aad-5'), { code: 'bad_payload' });
    const raw = Buffer.from(sealed, 'base64url');
    for (const i of [0, 11, 12, raw.length - 17, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[i] ^= 1;
      assert.throws(() => session.openPayload(key, bad.toString('base64url'), 'aad-5'), { code: 'bad_payload' }, 'byte ' + i);
    }
    assert.throws(() => session.openPayload(key, raw.subarray(0, 20).toString('base64url'), 'aad-5'), { code: 'bad_length' });
    assert.throws(() => session.openPayload(key, sealed + '=', 'aad-5'), { code: 'bad_encoding' });
    assert.throws(() => session.openPayload(key, '', 'aad-5'), { code: 'bad_length' });
    assert.throws(() => session.openPayload(key.subarray(0, 16), sealed, 'aad-5'), { code: 'bad_input_key' });
    assert.throws(() => session.openPayload(key, sealed, 42), { code: 'bad_input_aad' });
    assert.throws(() => session.sealPayload(key, Buffer.alloc(12 * 1024 + 1), 'aad-5'), { code: 'bad_length' });
    assert.notEqual(session.sealPayload(key, { x: 1 }, 'aad-5'), sealed); // fresh random nonce each time
    assert.equal(raw.length, 12 + JSON.stringify({ x: 1 }).length + 16);
  });

  test('session: a payload only opens in its own channel (different exporter, other key)', () => {
    const one = pair();
    one.l.confirm(one.d.answer(one.l.answer(one.d.start())));
    const sealed = one.l.sealPayload({ a: 1 });
    assert.deepEqual(one.d.openPayloadJson(sealed), { a: 1 });
    const k = session.deriveKeys(Buffer.alloc(64, 1));
    const aadA = crypto.createHash('sha256').update(session.buildChannelInput(base())).digest();
    const aadB = crypto.createHash('sha256').update(session.buildChannelInput(base({ exporter: fpOf('exporter-2') }))).digest();
    assert.throws(() => session.openPayload(k.payload, session.sealPayload(k.payload, { a: 1 }, aadA), aadB), { code: 'bad_payload' });
  });

  test('session: payloads cannot be sealed or opened before the confirmations', () => {
    const early = pair();
    assert.throws(() => early.l.sealPayload({ a: 1 }), { code: 'bad_state' });
    assert.throws(() => early.l.answer(early.d.start()), { code: 'failed' });
    assert.throws(() => early.d.openPayload('AAAA'), { code: 'bad_state' });
    const mid = pair();
    mid.l.answer(mid.d.start()); // the listener has not seen the dialer's tag yet
    assert.throws(() => mid.l.sealPayload({ a: 1 }), { code: 'bad_state' });
    const mid2 = pair();
    mid2.d.start();
    assert.throws(() => mid2.d.sealPayload({ a: 1 }), { code: 'bad_state' });
  });

  test('session: invalid and identity points are refused and the side fails closed', () => {
    const zero = Buffer.alloc(32).toString('base64url');
    const bad = Buffer.alloc(32, 0xff).toString('base64url');
    {
      const { l } = pair();
      assert.throws(() => l.answer({ Ya: zero }), { code: 'identity_point' });
      assert.throws(() => l.answer({ Ya: zero }), { code: 'failed' });
    }
    {
      const { l } = pair();
      assert.throws(() => l.answer({ Ya: bad }), { code: 'bad_point' });
    }
    {
      const { d } = pair();
      d.start();
      assert.throws(() => d.answer({ Yb: zero, tag: 'A'.repeat(86) }), { code: 'identity_point' });
      assert.throws(() => d.start(), { code: 'failed' });
    }
    {
      const { d } = pair();
      d.start();
      assert.throws(() => d.answer({ Yb: bad, tag: 'A'.repeat(86) }), { code: 'bad_point' });
    }
  });

  test('session: lengths, base64url form, types and order are checked', () => {
    const ok = pair().d.start().Ya;
    const cases = [
      [{ Ya: ok.slice(1) }, 'bad_length'],
      [{ Ya: ok + 'A' }, 'bad_length'],
      [{ Ya: ok.slice(0, 42) + '=' }, 'bad_encoding'],
      [{ Ya: ok.slice(0, 42) + '+' }, 'bad_encoding'],
      [{ Ya: ok.slice(0, 42) + '/' }, 'bad_encoding'],
      [{ Ya: 42 }, 'bad_length'],
      [{}, 'bad_length'],
      [null, 'bad_message'],
      [[ok], 'bad_message'],
      ['x', 'bad_message'],
    ];
    for (const [msg, want] of cases) assert.throws(() => pair().l.answer(msg), { code: want }, JSON.stringify(msg));
    const sym = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alt = sym[(sym.indexOf(ok[42]) + 1) % 64];
    assert.throws(() => pair().l.answer({ Ya: ok.slice(0, 42) + alt }), (e) => ['bad_encoding', 'bad_point'].includes(e.code));
    const { d, l } = pair();
    assert.throws(() => l.confirm({ tag: 'A'.repeat(86) }), { code: 'bad_state' });
    assert.throws(() => pair().d.answer({ Yb: ok, tag: 'A'.repeat(86) }), { code: 'bad_state' });
    d.start();
    assert.throws(() => d.start(), { code: 'bad_state' });
    assert.throws(() => d.start(), { code: 'failed' });
    const m = pair();
    const an = m.l.answer(m.d.start());
    assert.throws(() => m.d.answer({ Yb: an.Yb, tag: an.tag.slice(1) }), { code: 'bad_length' });
    const m2 = pair();
    m2.l.answer(m2.d.start());
    assert.throws(() => m2.l.confirm({ tag: 'A'.repeat(85) }), { code: 'bad_length' });
  });

  test('session: a listener answers once per run', () => {
    const { d, l } = pair();
    const start = d.start();
    l.answer(start);
    assert.throws(() => l.answer(start), { code: 'bad_state' });
  });

  test('session: bad construction inputs fail with short codes', () => {
    assert.throws(() => session.dialerSide({ ...base(), secret: 'SHORT' }), { code: 'bad_input_secret' });
    assert.throws(() => session.listenerSide({ ...base(), secret: 'WQXPM7DU' }), { code: 'bad_input_secret' });
    assert.throws(() => session.listenerSide({ ...base(), exporter: null }), { code: 'bad_input_exporter' });
  });

  test('session: a party in the middle who knows the code gets two different exporters and keys, the two owners see different fingerprints', () => {
    const dialerKey = fpOf('real-dialer-key');
    const listenerKey = fpOf('real-listener-key');
    const mitmTowardDialer = fpOf('mitm-key-as-listener');
    const mitmTowardListener = fpOf('mitm-key-as-dialer');
    const exporterA = fpOf('exporter leg A');
    const exporterB = fpOf('exporter leg B');
    const secret = 'WQXPM7D3';
    const legA = { secret, dialerFp: dialerKey, listenerFp: mitmTowardDialer, exporter: exporterA };
    const legB = { secret, dialerFp: mitmTowardListener, listenerFp: listenerKey, exporter: exporterB };
    {
      const d = session.dialerSide({ ...legA, random: rnd('dA') });
      const m = session.listenerSide({ ...legA, random: rnd('mA') });
      assert.equal(run(d, m).listenerOk, true);
    }
    {
      const m = session.dialerSide({ ...legB, random: rnd('mB') });
      const l = session.listenerSide({ ...legB, random: rnd('lB') });
      assert.equal(run(m, l).listenerOk, true);
    }
    {
      const d = session.dialerSide({ ...legA, random: rnd('dA2') });
      const wrong = session.listenerSide({ ...legB, random: rnd('x') });
      assert.equal(run(d, wrong).dialerError, 'confirm_failed');
    }
    {
      const wrong = session.dialerSide({ ...legA, random: rnd('y') });
      const l = session.listenerSide({ ...legB, random: rnd('lB2') });
      assert.equal(run(wrong, l).dialerError, 'confirm_failed');
    }
    for (const key of ['dialerFp', 'listenerFp', 'exporter']) {
      const d = session.dialerSide({ ...legA, random: rnd('dA3' + key) });
      const l = session.listenerSide({ ...legA, [key]: legB[key], random: rnd('lA3' + key) });
      assert.equal(run(d, l).dialerError, 'confirm_failed', key);
    }
    // what each owner compares: the link fingerprint over the keys that end saw
    const seenByDialer = fp.linkFingerprint(legA.listenerFp, legA.dialerFp, legA.exporter);
    const seenByListener = fp.linkFingerprint(legB.listenerFp, legB.dialerFp, legB.exporter);
    assert.notEqual(fp.displayFingerprint(seenByDialer), fp.displayFingerprint(seenByListener));
    const x = crypto.randomBytes(32);
    const same = fp.linkFingerprint(listenerKey, dialerKey, x);
    assert.equal(fp.displayFingerprint(same), fp.displayFingerprint(fp.linkFingerprint(listenerKey, dialerKey, x)));
  });

  test('session: without the code a party in the middle cannot pass (wrong secret)', () => {
    const b = { dialerFp: fpOf('a'), listenerFp: fpOf('b'), exporter: fpOf('c') };
    const d = session.dialerSide({ ...b, secret: 'WQXPM7D3', random: rnd('s') });
    const guess = session.listenerSide({ ...b, secret: code.parseCode('0000-0000-0000').secret, random: rnd('g') });
    assert.equal(run(d, guess).dialerError, 'confirm_failed');
  });

  const allZero = (b) => b.every((x) => x === 0);
  const retained = (side) => [
    side._common.prs,
    side._common.ci,
    side._common.aad,
    ...(side._keys ? Object.values(side._keys) : []),
    ...(side._cp ? [side._cp.y] : []),
    ...(side._dialerTag ? [side._dialerTag] : []),
  ];

  test('session: destroy() on the dialer wipes the scalar, keys, secret and channel input, and the side refuses everything', () => {
    const { d, l } = pair();
    const ans = l.answer(d.start());
    assert.ok(!allZero(d._cp.y));
    const mid = retained(d);
    d.destroy();
    assert.ok(mid.length >= 4 && mid.every(allZero));
    d.destroy();
    assert.throws(() => d.answer(ans), { code: 'failed' });
    assert.equal(d._cp, null);
    const p = pair();
    p.d.answer(p.l.answer(p.d.start()));
    const keys = Object.values(p.d._keys);
    assert.equal(keys.length, 3);
    assert.ok(keys.every((k) => !allZero(k)));
    const pre = retained(p.d);
    p.d.destroy();
    assert.ok(keys.every(allZero) && pre.every(allZero));
    assert.throws(() => p.d.openPayload('AAAA'), { code: 'failed' });
  });

  test('session: destroy() on the listener wipes keys, expected tag, secret and channel input', () => {
    const { d, l } = pair();
    const ans = l.answer(d.start());
    const pre = retained(l);
    assert.ok(pre.length >= 6 && pre.every((b) => !allZero(b)));
    l.destroy();
    assert.ok(pre.every(allZero));
    assert.throws(() => l.confirm(d.answer(ans)), { code: 'failed' });
    const q = pair();
    q.l.confirm(q.d.answer(q.l.answer(q.d.start())));
    assert.ok(q.l.sealPayload({ a: 1 }));
    const pre2 = retained(q.l);
    q.l.destroy();
    assert.ok(pre2.every(allZero));
    assert.throws(() => q.l.sealPayload({ a: 1 }), { code: 'failed' });
  });

  test('session: a dialer whose listener tag does not verify leaves no scalar and no key behind', () => {
    const { d, l } = pair({}, { secret: 'ZZZZZZZZ' });
    const start = d.start();
    const y = d._cp.y;
    const ans = l.answer(start);
    assert.throws(() => d.answer(ans), { code: 'confirm_failed' });
    assert.ok(allZero(y));
    assert.equal(d._keys, null);
  });
}
