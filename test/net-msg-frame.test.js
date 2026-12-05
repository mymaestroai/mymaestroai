'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const F = require('../lib/net/msg/frame.js');

const B = (s) => Buffer.from(s, 'utf8');
const ID = 'ab'.repeat(16);
const EPOCH = '0123456789abcdef'.repeat(2);
const rec = (o) => B(JSON.stringify(o));
const b64 = (s) => B(s).toString('base64');
const codeOf = (code) => (e) => e.code === code;
const badJson = (s) => assert.throws(() => F.parseStrict(Buffer.isBuffer(s) ? s : B(s)), codeOf('bad_json'));
const prefixed = (body) => { const h = Buffer.alloc(4); h.writeUInt32BE(body.length); return Buffer.concat([h, body]); };

function collect() {
  const frames = [], errors = [];
  const d = F.createDecoder({ onFrame: (b) => frames.push(b), onError: (e) => errors.push(e) });
  return { d, frames, errors };
}

test('decoder: record split byte by byte', () => {
  const { d, frames, errors } = collect();
  const body = B('{"hello":"world"}');
  for (const byte of prefixed(body)) d.push(Buffer.from([byte]));
  assert.strictEqual(errors.length, 0);
  assert.strictEqual(frames.length, 1);
  assert.deepStrictEqual(frames[0], body);
});

test('decoder: two records in one chunk', () => {
  const { d, frames } = collect();
  d.push(Buffer.concat([prefixed(B('{"a":1}')), prefixed(B('{"b":2}'))]));
  assert.deepStrictEqual(frames.map(String), ['{"a":1}', '{"b":2}']);
});

test('decoder: 3-byte UTF-8 char split across chunks', () => {
  const { d, frames } = collect();
  const all = prefixed(B('{"a":"€"}'));
  const at = all.indexOf(0xE2); // first byte of the euro sign
  d.push(all.subarray(0, at + 1));
  d.push(all.subarray(at + 1, at + 2));
  d.push(all.subarray(at + 2));
  assert.strictEqual(frames.length, 1);
  assert.deepStrictEqual(F.parseStrict(frames[0]), { a: '€' });
});

test('decoder: length 0 rejected after the 4 prefix bytes only', () => {
  const { d, frames, errors } = collect();
  d.push(Buffer.from([0, 0, 0, 0]));
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].code, 'frame_size');
  assert.strictEqual(frames.length, 0);
});

test('decoder: length 32769 rejected after the 4 prefix bytes only', () => {
  const { d, errors } = collect();
  const h = Buffer.alloc(4); h.writeUInt32BE(32769);
  d.push(h);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].code, 'frame_size');
});

test('decoder: length 32768 accepted, huge length rejected', () => {
  const ok = collect();
  ok.d.push(prefixed(Buffer.alloc(32768, 0x61)));
  assert.strictEqual(ok.frames.length, 1);
  const big = collect();
  big.d.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  assert.strictEqual(big.errors[0].code, 'frame_size');
});

test('decoder: prefix split across chunks', () => {
  const { d, frames } = collect();
  const all = prefixed(B('{"a":1}'));
  d.push(all.subarray(0, 1)); d.push(all.subarray(1, 3)); d.push(all.subarray(3));
  assert.strictEqual(frames.length, 1);
});

test('decoder: later pushes ignored after an error', () => {
  const { d, frames, errors } = collect();
  d.push(Buffer.from([0, 0, 0, 0]));
  d.push(prefixed(B('{"a":1}')));
  d.push(Buffer.from([0, 0, 0, 0]));
  assert.strictEqual(frames.length, 0);
  assert.strictEqual(errors.length, 1);
});

test('parseStrict: duplicate keys at top and nested level', () => {
  badJson('{"a":1,"a":2}');
  badJson('{"x":{"a":1,"b":2,"a":3}}');
  badJson('{"x":[{"a":1,"a":1}]}');
  badJson('{"a":1,"\\u0061":2}'); // same decoded key
});

test('parseStrict: depth', () => {
  const nest = (n) => '{"a":' + '['.repeat(n) + ']'.repeat(n) + '}';
  assert.doesNotThrow(() => F.parseStrict(B(nest(15)))); // object + 15 arrays = depth 16
  badJson(nest(16)); // depth 17
});

test('parseStrict: array and object size limits', () => {
  const arr = (n) => '{"a":[' + Array(n).fill('1').join(',') + ']}';
  assert.doesNotThrow(() => F.parseStrict(B(arr(64))));
  badJson(arr(65));
  const objn = (n) => '{' + Array.from({ length: n }, (_, k) => `"k${k}":1`).join(',') + '}';
  assert.doesNotThrow(() => F.parseStrict(B(objn(64))));
  badJson(objn(65));
});

test('parseStrict: null, non-finite and out-of-range numbers', () => {
  badJson('{"a":null}');
  badJson('{"a":[null]}');
  badJson('{"a":1e400}');
  badJson('{"a":9007199254740992}');
  badJson('{"a":-9007199254740992}');
  badJson('{"a":123456789012345678901234567890}');
  badJson('{"a":01}');
  badJson('{"a":1.}');
  badJson('{"a":.5}');
  badJson('{"a":NaN}');
  assert.strictEqual(F.parseStrict(B('{"a":9007199254740991}')).a, 9007199254740991);
  assert.strictEqual(F.parseStrict(B('{"a":-9007199254740991}')).a, -9007199254740991);
  assert.strictEqual(F.parseStrict(B('{"a":1.5e3}')).a, 1500);
});

test('parseStrict: surrogates', () => {
  badJson('{"a":"\\ud800"}');
  badJson('{"a":"\\udc00\\ud800"}');
  badJson('{"a":"\\ud800x"}');
  badJson('{"a":"\\udc00"}');
  assert.strictEqual(F.parseStrict(B('{"a":"\\ud83d\\ude00"}')).a, '\u{1F600}');
});

test('parseStrict: invalid UTF-8, BOM, trailing garbage, whitespace', () => {
  badJson(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]));
  badJson(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), B('{"a":1}')]));
  badJson('{"a":1} x');
  badJson('{"a":1}{"b":2}');
  badJson('\f{"a":1}');
  badJson('[1]'); // top level must be an object
  assert.deepStrictEqual(F.parseStrict(B(' \t\r\n{"a":1}\n ')), { a: 1 });
});

test('parseStrict: forbidden keys', () => {
  badJson('{"__proto__":1}');
  badJson('{"x":{"constructor":1}}');
  badJson('{"prototype":1}');
});

test('parseStrict: string length limits', () => {
  badJson(`{"a":"${'x'.repeat(8193)}"}`);
  badJson(`{"a":"${'é'.repeat(4097)}"}`); // 8194 bytes
  assert.doesNotThrow(() => F.parseStrict(B(`{"a":"${'x'.repeat(8192)}"}`)));
  assert.strictEqual(F.parseStrict(B(`{"body":"${'x'.repeat(20000)}"}`)).body.length, 20000);
  badJson(`{"x":{"body":"${'x'.repeat(9000)}"}}`); // exempt only at top level
  assert.doesNotThrow(() => F.parseStrict(B(`{"data":"${'x'.repeat(9000)}"}`), { longKeys: ['data'] }));
  badJson(`{"data":"${'x'.repeat(9000)}"}`); // default is ['body']
});

test('parseStrict: syntax errors', () => {
  badJson('{"a":1,}');
  badJson('{"a" 1}');
  badJson("{'a':1}");
  badJson('{"a":"\\x"}');
  badJson('{"a":"line\nbreak"}');
  badJson('{"a":tru}');
  badJson('{"a":1');
  assert.deepStrictEqual(F.parseStrict(B('{"a":[true,false,"s\\n\\u0041"]}')), { a: [true, false, 's\nA'] });
});

const goodFrame = (over) => rec({ v: 1, lane: 0, type: 'rpc', id: ID, body: b64('{"a":1}'), ...over });

test('decodeFrame: accepts a good frame, stored and not', () => {
  const r = F.decodeFrame(goodFrame());
  assert.deepStrictEqual(r.body, { a: 1 });
  assert.deepStrictEqual(r.bodyBytes, B('{"a":1}'));
  assert.doesNotThrow(() => F.decodeFrame(goodFrame({ epoch: EPOCH, seq: 1 })));
  assert.doesNotThrow(() => F.decodeFrame(rec({ v: 1, lane: 3, type: 'chunk', id: ID, body: b64('{"transfer":"' + ID + '","index":1,"sha256":"' + '0'.repeat(64) + '","data":"AAAA"}') })));
});

test('decodeFrame: base64 must be canonical', () => {
  assert.strictEqual(F.decodeFrame(rec({ v: 1, lane: 0, type: 'ping', id: ID, body: 'e30=' })).digest.length, 64);
  const a = F.parseStrict(B('{"x":"QQ=="}')); // 'QQ==' is a valid encoding of 'A'
  assert.deepStrictEqual(Buffer.from(a.x, 'base64'), B('A'));
  const withBody = (body) => () => F.decodeFrame(goodFrame({ body }));
  assert.throws(withBody('QR=='), codeOf('bad_frame')); // non-zero pad bits
  assert.throws(withBody('e30='.slice(0, 2) + '\n' + '0='), codeOf('bad_frame'));
  assert.throws(withBody(b64('{"a":1}') + '\n'), codeOf('bad_frame'));
  assert.throws(withBody('e30'), codeOf('bad_frame')); // unpadded
  assert.throws(withBody('e30=='), codeOf('bad_frame'));
  assert.throws(withBody('e-0='), codeOf('bad_frame')); // url-safe alphabet
  assert.throws(withBody(5), codeOf('bad_frame'));
});

test('decodeFrame: epoch/seq rules', () => {
  assert.throws(() => F.decodeFrame(goodFrame({ epoch: EPOCH })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ seq: 1 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ epoch: EPOCH.toUpperCase(), seq: 1 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ epoch: EPOCH, seq: 0 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ epoch: EPOCH, seq: 1.5 })), codeOf('bad_frame'));
  // only rpc may be stored
  assert.throws(() => F.decodeFrame(rec({ v: 1, lane: 3, type: 'chunk', id: ID, body: b64('{}'), epoch: EPOCH, seq: 1 })),
    codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(rec({ v: 1, lane: 0, type: 'ack', id: ID, body: b64('{}'), epoch: EPOCH, seq: 1 })),
    codeOf('bad_frame'));
});

test('decodeFrame: type, lane, id, version, keys', () => {
  assert.throws(() => F.decodeFrame(goodFrame({ type: 'nope' })), codeOf('unknown_type'));
  assert.throws(() => F.decodeFrame(goodFrame({ type: 'bad type!' })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ type: 'ping', lane: 1 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ type: 'chunk', lane: 0 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ lane: 3 })), codeOf('bad_frame')); // rpc not on lane 3
  assert.throws(() => F.decodeFrame(goodFrame({ lane: 4 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ lane: '1' })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ id: ID.toUpperCase() })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ v: 2 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(goodFrame({ extra: 1 })), codeOf('bad_frame'));
  assert.throws(() => F.decodeFrame(rec({ v: 1, lane: 0, type: 'rpc', id: ID })), codeOf('bad_frame'));
  // an rpc body the strict parser refuses comes back as bodyError (the session refuses that one message); a control frame's
  // body still fails hard
  for (const body of [b64('{"a":null}'), b64('[1]')]) {
    const d = F.decodeFrame(goodFrame({ body }));
    assert.strictEqual(d.body, null);
    assert.ok(typeof d.bodyError === 'string' && d.bodyError.length > 0);
    assert.throws(() => F.decodeFrame(goodFrame({ type: 'ping', body })), codeOf('bad_json'));
  }
  assert.throws(() => F.decodeFrame(B('{"v":1,"v":1}')), codeOf('bad_json'));
});

test('decodeFrame: control frame size limits', () => {
  const big = b64(JSON.stringify({ a: 'x'.repeat(2500) }));
  const ctl = (type) => rec({ v: 1, lane: 0, type, id: ID, body: big });
  assert.ok(ctl('ping').length > F.CONTROL_MAX && ctl('ping').length <= F.HELLO_MAX);
  assert.throws(() => F.decodeFrame(ctl('ping')), codeOf('bad_frame'));
  assert.doesNotThrow(() => F.decodeFrame(ctl('hello'))); // hello may be up to 4096
  const huge = b64(JSON.stringify({ a: 'x'.repeat(5000), b: 'y'.repeat(100) }));
  assert.throws(() => F.decodeFrame(rec({ v: 1, lane: 0, type: 'hello', id: ID, body: huge })), codeOf('bad_frame'));
  assert.doesNotThrow(() => F.decodeFrame(rec({ v: 1, lane: 1, type: 'rpc', id: ID, body: huge })));
  // every lane 0 frame is bounded, also an rpc (case 116)
  assert.throws(() => F.decodeFrame(rec({ v: 1, lane: 0, type: 'rpc', id: ID, body: huge })), codeOf('bad_frame'));
});

test('contentDigest matches a hand-computed sha256', () => {
  const want = crypto.createHash('sha256')
    .update(Buffer.concat([B('rpc'), Buffer.from([0x00, 0x01]), B('{"a":1}')])).digest('hex');
  assert.strictEqual(F.contentDigest('rpc', 1, B('{"a":1}')), want);
  assert.match(want, /^[0-9a-f]{64}$/);
});

test('encodeFrame -> createDecoder -> decodeFrame round trip', () => {
  const enc = F.encodeFrame({ lane: 1, type: 'rpc', id: ID, bodyObj: { a: 'é€', n: [1, 2] }, epoch: EPOCH, seq: 7 });
  assert.deepStrictEqual(Object.keys(enc.frame), ['v', 'lane', 'type', 'id', 'body', 'epoch', 'seq']);
  assert.strictEqual(enc.bytes.readUInt32BE(0), enc.bytes.length - 4);
  const { d, frames, errors } = collect();
  for (let i = 0; i < enc.bytes.length; i += 5) d.push(enc.bytes.subarray(i, i + 5));
  assert.strictEqual(errors.length, 0);
  const dec = F.decodeFrame(frames[0]);
  assert.strictEqual(dec.digest, enc.digest);
  assert.deepStrictEqual(dec.body, { a: 'é€', n: [1, 2] });
  assert.deepStrictEqual(dec.frame, enc.frame);
});

test('encodeFrame: unstored frame has no epoch/seq; sizes enforced', () => {
  const e = F.encodeFrame({ lane: 0, type: 'rpc', id: ID, bodyObj: {}, epoch: EPOCH });
  assert.deepStrictEqual(Object.keys(e.frame), ['v', 'lane', 'type', 'id', 'body']);
  assert.throws(() => F.encodeFrame({ lane: 0, type: 'ping', id: ID, bodyObj: { a: 'x'.repeat(2000) } }),
    codeOf('frame_size'));
  assert.throws(() => F.encodeFrame({ lane: 0, type: 'hello', id: ID, bodyObj: { a: 'x'.repeat(3100) } }),
    codeOf('frame_size'));
  assert.throws(() => F.encodeFrame({ lane: 0, type: 'rpc', id: ID, bodyObj: { body: 'x'.repeat(30000) } }),
    (e) => e && (e.code === 'frame_size' || e.code === 'body_invalid'));   // refused either way: too big for lane 0, or unparseable
  // an rpc body the other side's strict parser would refuse is refused here (a string over 8192 bytes below the top level)
  assert.throws(() => F.encodeFrame({ lane: 1, type: 'rpc', id: ID, bodyObj: { result: { t: 'x'.repeat(8193) } } }), codeOf('body_invalid'));
  assert.doesNotThrow(() => F.encodeFrame({ lane: 1, type: 'rpc', id: ID, bodyObj: { result: { t: 'x'.repeat(8192) } } }));
  assert.doesNotThrow(() => F.encodeFrame({ lane: 3, type: 'chunk', id: ID, bodyObj: { transfer: ID, index: 0, sha256: '0'.repeat(64), data: Buffer.alloc(8192, 1).toString('base64') } }));   // 10924 characters: more than a plain string may hold
  assert.throws(() => F.encodeFrame({ lane: 3, type: 'chunk', id: ID, bodyObj: { data: 'x'.repeat(20000) } }), codeOf('bad_frame'));   // a chunk body is validated
});

test('exports', () => {
  assert.strictEqual(F.MAX_FRAME, 32768);
  assert.strictEqual(F.CONTROL_MAX, 2048);
  assert.strictEqual(F.HELLO_MAX, 4096);
  assert.deepStrictEqual(F.LANES, [0, 1, 2, 3]);
  assert.strictEqual(F.CONTROL_TYPES.length, 15);
  assert.deepStrictEqual(F.KNOWN_TYPES.slice(-2), ['rpc', 'chunk']);
});

test('parseStrict: Part.text (a text member of an item of a parts array) may be 16384 bytes; nothing else may pass as one', () => {
  const B = (o) => Buffer.from(JSON.stringify(o));
  assert.doesNotThrow(() => F.parseStrict(B({ result: { artifacts: [{ parts: [{ text: 'x'.repeat(16384) }] }] } })));
  assert.doesNotThrow(() => F.parseStrict(B({ params: { message: { parts: [{ text: 'x'.repeat(9000) }] } } })));
  assert.throws(() => F.parseStrict(B({ result: { artifacts: [{ parts: [{ text: 'x'.repeat(16385) }] }] } })), codeOf('bad_json'));
  // a wire key that looks like the parser's own marker gets no exemption (review round 2)
  assert.throws(() => F.parseStrict(B({ a: { 'parts[]': { text: 'x'.repeat(9000) } } })), codeOf('bad_json'));
  assert.throws(() => F.parseStrict(B({ parts: { text: 'x'.repeat(9000) } })), codeOf('bad_json'));   // parts must be an array
  assert.throws(() => F.parseStrict(B({ result: { text: 'x'.repeat(8193) } })), codeOf('bad_json'));
});

test('parseStrict: a parts array inside a Part (its data) holds no protocol Parts: its text keeps the 8192-byte cap (review round 3)', () => {
  const B = (o) => Buffer.from(JSON.stringify(o));
  assert.throws(() => F.parseStrict(B({ result: { artifacts: [{ parts: [{ data: { parts: [{ text: 'x'.repeat(9000) }] } }] }] } })), codeOf('bad_json'));
  assert.doesNotThrow(() => F.parseStrict(B({ result: { artifacts: [{ parts: [{ data: { parts: [{ text: 'x'.repeat(8192) }] } }] }] } })));
  assert.doesNotThrow(() => F.parseStrict(B({ result: { artifacts: [{ parts: [{ text: 'x'.repeat(16384) }, { data: { a: 1 } }] }] } })));
});

test('a real lane-3 chunk frame round-trips at 8192 and 6000 bytes (the data exemption reaches the chunk body)', () => {
  for (const n of [8192, 6000]) {
    const data = crypto.randomBytes(n).toString('base64');
    const e = F.encodeFrame({ lane: 3, type: 'chunk', id: ID, bodyObj: { transfer: ID, index: 0, sha256: '0'.repeat(64), data } });
    const d = F.decodeFrame(e.bytes.subarray(4));
    assert.strictEqual(d.body.data, data);
    assert.strictEqual(Buffer.from(d.body.data, 'base64').length, n);
  }
});
