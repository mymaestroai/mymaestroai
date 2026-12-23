'use strict';

// wallet_swap order: every firewall check on the swap runs BEFORE an approval is signed; an approval that was
// sent and then not followed by a successful swap is set back to 0, and the result says so (or says it is still set).

process.env.HUB_WALLET_AGENTS = 'trader';
process.env.HUB_WALLET_OWNER = '0x' + '44'.repeat(20);   // a made-up owner address, built here so no literal address sits in the file
process.env.HUB_WALLET_OWNER_LABEL = 'owner.eth';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const viem = require('viem');
const { Keystore } = require('../lib/wallet/keystore');
const { WalletService, NETWORKS } = require('../lib/wallet/service');
const { NATIVE, rules } = require('../lib/wallet/firewall');
const tools = require('../lib/wallet/tools');

const ROUTER = NETWORKS.base.aggregator.router, USDC = NETWORKS.base.tokens.USDC;
const FAKE_TOKEN = '0x' + '0'.repeat(39) + '1';   // a made-up token, not on the allow-list
const PASS = 'test passphrase 123';

const swapCalldata = (self, dstToken, amount, minReturnAmount) => viem.encodeFunctionData({ abi: rules().get('0xe21fd0e9').abi, functionName: 'swap', args: [{ callTarget: ROUTER, approveTarget: ROUTER, targetData: '0x',
  desc: { srcToken: USDC, dstToken, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: self, amount, minReturnAmount, flags: 0n, permit: '0x' }, clientData: '0x' }] });

/**
 * Fake chain + aggregator. `onSend(tx, n)` runs for the n-th signed transaction (1-based): throw to fail at send,
 * or return a receipt status ('success' by default).
 */
// The service computes each hash itself: keccak256 of the signed bytes. The rig signs the k-th transaction as the 32-byte number k, so H(k) is its hash.
const ser = k => '0x' + k.toString(16).padStart(64, '0');
const H = k => viem.keccak256(ser(k));
function rig({ allowance = 0n, dstToken = NATIVE, onSend = () => 'success', onPrepare = () => {}, onSign = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wso-'));
  const ks = new Keystore({ file: path.join(dir, 'ks.json'), kdf: { N: 1024, r: 8, p: 1 }, backupDir: path.join(dir, 'bk') }); ks.init(PASS); const w = ks.createWallet('bot');
  const sent = []; const statuses = new Map();
  let allow = allowance;   // the fake chain's allowance: a sent, successful approve(spender, amount) sets it; a revoke sets 0; a reverted, pending or thrown send changes nothing
  const pub = {
    getBalance: async () => 10n ** 18n, getGasPrice: async () => 6_000_000n, estimateGas: async () => 150_000n, call: async () => ({ data: '0x' }),
    readContract: async ({ functionName }) => functionName === 'decimals' ? 6 : functionName === 'allowance' ? allow : 5_000_000n,
    waitForTransactionReceipt: async ({ hash }) => ({ status: statuses.get(hash) || 'success', gasUsed: 120_000n, transactionHash: hash }),
  };
  // `sent` holds the request of every transaction that reached sendRawTransaction (the broadcast); prepare/sign calls are counted separately.
  const prepared = [], signed = []; const bySer = new Map(); let signN = 0;
  const clientFactory = () => ({ public: pub, walletFor: () => ({
    sendTransaction: async () => { throw new Error('the service must not call walletClient.sendTransaction'); },
    prepareTransactionRequest: async req => { prepared.push(req); await onPrepare(req, prepared.length); const p = { ...req, nonce: 7, chainId: 8453, type: 'eip1559' }; bySer.set(p, req); return p; },
    signTransaction: async p => { signed.push(p); await onSign(p, signed.length); const s = ser(++signN); bySer.set(s, bySer.get(p)); return s; },
    sendRawTransaction: async ({ serializedTransaction: s }) => {
      const req = bySer.get(s); sent.push(req); const hash = viem.keccak256(s);
      const st = await onSend(req, sent.length); if (st) statuses.set(hash, st);
      if ((st || 'success') === 'success' && String(req.data).startsWith('0x095ea7b3')) allow = viem.decodeFunctionData({ abi: viem.erc20Abi, data: req.data }).args[1];
      return hash; } }) });
  const fetchImpl = async (url, init) => {
    let body;
    if (url.includes('/route/build')) {
      const { routeSummary: rs, slippageTolerance } = JSON.parse(init.body);
      body = { code: 0, data: { routerAddress: ROUTER, data: swapCalldata(w.address, dstToken, BigInt(rs.amountIn), BigInt(rs.amountOut) * BigInt(10000 - slippageTolerance) / 10000n), amountOut: '2760000', transactionValue: '0', gasUsd: '0.01' } };
    } else {
      const sp = new URL(url).searchParams;
      body = { code: 0, data: { routerAddress: ROUTER, routeSummary: { tokenIn: sp.get('tokenIn'), amountIn: sp.get('amountIn'), amountOut: '2760000', amountInUsd: 2.76, amountOutUsd: 2.75, gasUsd: '0.01' } } };
    }
    return { ok: true, json: async () => body };
  };
  const svc = new WalletService({ dataDir: dir, keystore: ks, clientFactory, fetchImpl, now: () => 1_700_000_000_000, sleep: async () => {} });
  const decode = tx => viem.decodeFunctionData({ abi: viem.erc20Abi, data: tx.data });
  return { svc, sent, decode, ks, prepared, signed };
}
const SWAP = { agent: 'trader', wallet: 'bot', tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '2.5' };
const RAW = 2_500_000n;

describe('wallet_swap: firewall before approval', () => {
  it('(a) a destination token that is not allow-listed: nothing is signed or sent, the firewall refusal comes back', async () => {
    const r = rig({ dstToken: FAKE_TOKEN });
    await assert.rejects(() => r.svc.swap(SWAP), /REFUSED \(firewall\).*desc\.dstToken .* is not an allow-listed token on chain 8453/);
    assert.strictEqual(r.sent.length, 0);
    // through the tool wrapper the agent sees the same refusal
    const spec = tools.toolSpecs(() => r.svc).find(s => s.name === 'wallet_swap');
    const text = await tools.runTool(spec, { wallet: 'bot', tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '2.5' }, 'trader');
    assert.match(text, /^\[WALLET ERROR\] REFUSED \(firewall\).*dstToken/); assert.strictEqual(r.sent.length, 0);
  });
  it('(a2) a refused swap is refused on a dry run too, even while an approval would be needed', async () => {
    const r = rig({ dstToken: FAKE_TOKEN });
    await assert.rejects(() => r.svc.swap({ ...SWAP, dryRun: true }), /REFUSED \(firewall\)/); assert.strictEqual(r.sent.length, 0);
  });
  it('(b) router not allow-listed (deactivated): nothing is signed or sent', async () => {
    const r = rig();
    r.svc.firewall.deactivate({ address: ROUTER, chainId: 8453, reason: 'test' }, PASS);
    await assert.rejects(() => r.svc.swap(SWAP), /REFUSED \(firewall\).*DEACTIVATED/);
    assert.strictEqual(r.sent.length, 0);
  });
  it('(b2) the aggregator naming another router is refused before anything is sent', async () => {
    const r = rig(); const orig = r.svc.fetch;
    r.svc.fetch = async (u, i) => { const res = await orig(u, i); if (!u.includes('/route/build')) return res; const b = await res.json(); b.data.routerAddress = FAKE_TOKEN; return { ok: true, json: async () => b }; };
    await assert.rejects(() => r.svc.swap(SWAP), /not the pinned router/); assert.strictEqual(r.sent.length, 0);
  });
});

describe('wallet_swap: revoke after a failed swap', () => {
  it('(c1) approval sent, swap refused at send: approve(router, 0) is sent and the error says so', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 2) throw new Error('rpc down'); return 'success'; } });
    await assert.rejects(() => r.svc.swap(SWAP), e => /rpc down/.test(e.message) && e.message.includes(`The approval was set back to 0 (transaction ${H(3)})`) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 3);
    const [ap, , rv] = r.sent.map(t => t.to === USDC ? r.decode(t) : null);
    assert.deepStrictEqual(ap.args, [ROUTER, RAW]); assert.deepStrictEqual(rv.args, [ROUTER, 0n]); assert.strictEqual(r.sent[2].to, USDC);
  });
  it('(c2) approval sent, swap reverts on-chain: revoke sent and the result says so', async () => {
    const r = rig({ onSend: (tx, n) => (n === 2 ? 'reverted' : 'success') });
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, false); assert.match(out.error, /REVERTED/); assert.ok(out.error.includes(`The approval was set back to 0 (transaction ${H(3)})`));
    assert.strictEqual(r.sent.length, 3); assert.deepStrictEqual(r.decode(r.sent[2]).args, [ROUTER, 0n]);
  });
  it('(c3) swap simulation fails after the approval: the approval is set back to 0', async () => {
    const r = rig(); let calls = 0; const pub = r.svc.clients('base').public;
    pub.call = async tx => { calls++; if (tx.to === ROUTER) { const e = new Error('revert'); e.shortMessage = 'execution reverted: STF'; throw e; } return { data: '0x' }; };
    await assert.rejects(() => r.svc.swap(SWAP), /Simulation failed.*STF.*The approval was set back to 0/s);
    assert.strictEqual(r.sent.length, 2); assert.deepStrictEqual(r.decode(r.sent[0]).args, [ROUTER, RAW]); assert.deepStrictEqual(r.decode(r.sent[1]).args, [ROUTER, 0n]);
  });
  it('(d) the revoke itself fails: the result says the approval is still set, with amount and router', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 2) throw new Error('rpc down'); if (n === 3) throw new Error('nonce too low'); return 'success'; } });
    await assert.rejects(() => r.svc.swap(SWAP), e => /rpc down/.test(e.message) && /setting the approval back to 0 FAILED \(nonce too low\)/.test(e.message)
      && e.message.includes(String(RAW)) && e.message.includes(ROUTER) && /STILL SET/.test(e.message) || assert.fail(e.message));
  });
  it('(d2) the revoke is mined but reverts: the result says the approval may still be set', async () => {
    const r = rig({ onSend: (tx, n) => (n === 2 ? 'reverted' : n === 3 ? 'reverted' : 'success') });
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, false); assert.match(out.error, /STILL BE SET/); assert.ok(out.error.includes(ROUTER) && out.error.includes(String(RAW)));
  });
});

describe('wallet_swap: unchanged paths', () => {
  it('(e) happy path: approval (exact amount) then swap, nothing else', async () => {
    const r = rig(); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(r.sent.length, 2);
    assert.strictEqual(r.sent[0].to, USDC); assert.deepStrictEqual(r.decode(r.sent[0]).args, [ROUTER, RAW]);
    assert.strictEqual(r.sent[1].to, ROUTER);
  });
  it('(e2) dry run with an approval needed: nothing is sent, and it says an approval would come first', async () => {
    const r = rig(); const out = await r.svc.swap({ ...SWAP, dryRun: true });
    assert.strictEqual(out.needsApproval, true); assert.strictEqual(r.sent.length, 0);
  });
  it('(f) allowance already sufficient: no approval; a failing swap sends no revoke', async () => {
    const ok = rig({ allowance: 10n ** 12n }); await ok.svc.swap(SWAP); assert.strictEqual(ok.sent.length, 1); assert.strictEqual(ok.sent[0].to, ROUTER);
    const bad = rig({ allowance: 10n ** 12n, onSend: () => { throw new Error('rpc down'); } });
    await assert.rejects(() => bad.svc.swap(SWAP), e => /rpc down/.test(e.message) && !/approval/i.test(e.message) || assert.fail(e.message));
    assert.strictEqual(bad.sent.length, 1);
    const rev = rig({ allowance: 10n ** 12n, onSend: () => 'reverted' }); const out = await rev.svc.swap(SWAP);
    assert.strictEqual(out.ok, false); assert.strictEqual(rev.sent.length, 1); assert.ok(!out.approvalNote);
  });
  it('(c) an approval that mined but reverted: nothing was approved, so NO revoke is sent and the swap is not attempted', async () => {
    const r = rig({ onSend: (tx, n) => (n === 1 ? 'reverted' : 'success') });
    await assert.rejects(() => r.svc.swap(SWAP), e => e.message === 'Token approval reverted; nothing was approved and the swap was not attempted.' || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 1); assert.deepStrictEqual(r.decode(r.sent[0]).args, [ROUTER, RAW]);
  });
  it('(d) the approval send throws (answer lost): outcome unknown, revoke sent, error names token/router/amount, revoke outcome and the original error', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 1) throw new Error('response lost'); return 'success'; } });
    await assert.rejects(() => r.svc.swap(SWAP), e => {
      const m = e.message;
      assert.match(m, /outcome is unknown/); assert.match(m, /response lost/);
      assert.ok(m.includes(USDC) && m.includes(ROUTER) && m.includes(String(RAW)), m);
      assert.ok(m.includes(`A revoke was sent and confirmed: the approval was set back to 0 (transaction ${H(2)})`), m); assert.match(m, /Swap not attempted/); return true;
    });
    assert.strictEqual(r.sent.length, 2); assert.deepStrictEqual(r.decode(r.sent[1]).args, [ROUTER, 0n]); assert.ok(r.sent.every(t => t.to === USDC));
    const p = rig({ onSend: (tx, n) => { if (n === 1) throw new Error('response lost'); return 'pending'; } });
    await assert.rejects(() => p.svc.swap(SWAP), e => /outcome is unknown/.test(e.message) && /but has not confirmed yet/.test(e.message) && /may still stand/.test(e.message) || assert.fail(e.message));
    const f = rig({ onSend: () => { throw new Error('response lost'); } });
    await assert.rejects(() => f.svc.swap(SWAP), e => /outcome is unknown/.test(e.message) && /response lost/.test(e.message) && /revoke failed too/.test(e.message) && /person must check/.test(e.message) && /STILL SET/.test(e.message) || assert.fail(e.message));
    assert.strictEqual(f.sent.length, 2);
  });
});

describe('wallet_swap: approval errors before vs after broadcast', () => {
  it('(p1) allowance 1_000_000n, approve simulation reverts (pre-broadcast): nothing sent, original error, no revoke', async () => {
    const r = rig({ allowance: 1_000_000n }); const pub = r.svc.clients('base').public;
    pub.call = async tx => { if (tx.to === USDC) { const e = new Error('revert'); e.shortMessage = 'execution reverted: APPROVE'; throw e; } return { data: '0x' }; };
    await assert.rejects(() => r.svc.swap(SWAP), e => /^Token approval was not sent: /.test(e.message) && /Simulation failed, so nothing was sent/.test(e.message) && /APPROVE/.test(e.message)
      && !/outcome is unknown|revoke|STILL SET/i.test(e.message) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 0);
  });
  it('(p2) trading paused at approval time: no revoke, no STILL SET wording', async () => {
    const r = rig(); const pub = r.svc.clients('base').public; const call = pub.call;
    pub.call = async tx => { if (tx.to === USDC) r.svc.setPaused(true); return call(tx); };
    await assert.rejects(() => r.svc.swap(SWAP), e => /^Token approval was not sent: /.test(e.message) && /PAUSED/.test(e.message)
      && !/outcome is unknown|revoke|STILL SET/i.test(e.message) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 0);
  });
  it('(p3) broadcast attempted, then the RPC throws: unknown outcome, revoke path', async () => {
    const r = rig({ allowance: 1_000_000n, onSend: (tx, n) => { if (n === 1) throw new Error('rpc dropped'); return 'success'; } });
    await assert.rejects(() => r.svc.swap(SWAP), e => /outcome is unknown/.test(e.message) && /rpc dropped/.test(e.message) && !/^Token approval was not sent/.test(e.message) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 2); assert.deepStrictEqual(r.decode(r.sent[1]).args, [ROUTER, 0n]);
  });
});

describe('wallet_swap: pending receipts and nonce order', () => {
  it('(g) approval receipt pending: revoke sent at once, swap not sent, message has hash, token, router, amount', async () => {
    const r = rig({ onSend: (tx, n) => (n === 1 ? 'pending' : 'success') });
    await assert.rejects(() => r.svc.swap(SWAP), e => {
      const m = e.message;
      assert.ok(m.includes(`The approval transaction ${H(1)} did not confirm in time; `), m);
      assert.ok(m.includes(USDC) && m.includes(ROUTER) && m.includes(String(RAW)), m);
      assert.ok(m.includes(`The approval was then set back to 0 (transaction ${H(2)}).`), m); assert.match(m, /Swap not attempted/);
      return true;
    });
    assert.strictEqual(r.sent.length, 2);
    assert.deepStrictEqual(r.decode(r.sent[0]).args, [ROUTER, RAW]); assert.deepStrictEqual(r.decode(r.sent[1]).args, [ROUTER, 0n]);
    assert.ok(r.sent.every(t => t.to === USDC), 'the swap was never sent');
  });
  it('(g2) approval pending and the revoke send fails: the still-set warning is in the message', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 1) return 'pending'; throw new Error('rpc down'); } });
    await assert.rejects(() => r.svc.swap(SWAP), e => /did not confirm in time/.test(e.message) && /STILL SET/.test(e.message) && e.message.includes(ROUTER) && e.message.includes(String(RAW)) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 2);
  });
  it('(h) swap receipt pending after an approval: revoke sent after the swap; result stays ok/pending with the note', async () => {
    const r = rig({ onSend: (tx, n) => (n === 2 ? 'pending' : 'success') });
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(out.status, 'pending');
    assert.strictEqual(out.note, `The swap is still pending; the approval was set back to 0 after it (transaction ${H(3)}).`);
    assert.ok(!/either way/.test(out.note)); assert.strictEqual(out.swapTxHash, H(2)); assert.strictEqual(out.revokeTxHash, H(3));
    assert.strictEqual(r.sent.length, 3); assert.strictEqual(r.sent[1].to, ROUTER); assert.strictEqual(r.sent[2].to, USDC); assert.deepStrictEqual(r.decode(r.sent[2]).args, [ROUTER, 0n]);
  });
  it('(h1) swap pending and the revoke pending too: no "either way" promise, both hashes, may-still-stand wording', async () => {
    const r = rig({ onSend: (tx, n) => (n >= 2 ? 'pending' : 'success') });
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(out.status, 'pending'); assert.ok(!/either way/.test(out.note));
    assert.strictEqual(out.note, `The swap is still pending; a transaction setting the approval back to 0 was sent after it (${H(3)}) but has not confirmed yet: until it does, the approval of ${RAW} (raw units) of ${USDC} to router ${ROUTER} may still stand.`);
    assert.strictEqual(out.swapTxHash, H(2)); assert.strictEqual(out.revokeTxHash, H(3));
  });
  it('(g3) approval pending and the revoke pending too: the message says the revoke has not confirmed and the approval may still stand', async () => {
    const r = rig({ onSend: () => 'pending' });
    await assert.rejects(() => r.svc.swap(SWAP), e => /did not confirm in time/.test(e.message) && e.message.includes(`A transaction setting it back to 0 was sent after it (${H(2)}) but has not confirmed yet: until it does, the approval may still stand`) || assert.fail(e.message));
  });
  it('(h2) swap pending after an approval and the revoke send fails: still ok/pending, with the still-set warning', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 2) return 'pending'; if (n === 3) throw new Error('rpc down'); return 'success'; } });
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(out.status, 'pending'); assert.match(out.note, /The swap is still pending\. WARNING.*STILL SET/);
  });
  it('(h3) swap pending but no approval was needed: no revoke is sent', async () => {
    const r = rig({ allowance: 10n ** 12n, onSend: () => 'pending' });
    const out = await r.svc.swap(SWAP); assert.strictEqual(out.status, 'pending'); assert.strictEqual(r.sent.length, 1); assert.ok(!out.note);
  });
  it('(n) nonce order: no transaction (approval, swap or revoke) carries an explicit nonce, so viem takes the PENDING transaction count (blockTag "pending") and the revoke mines after earlier pending ones', async () => {
    const r = rig({ onSend: (tx, n) => (n === 2 ? 'reverted' : 'success') }); await r.svc.swap(SWAP);
    assert.strictEqual(r.sent.length, 3);
    for (const t of r.sent) { assert.strictEqual(t.nonce, undefined); assert.strictEqual(t.nonceManager, undefined); assert.strictEqual(t.blockTag, undefined); }
    // and the source of the nonce is viem's own default, which reads the pending count
    const src = fs.readFileSync(require.resolve('viem/actions').replace(/index\.js$/, '') + 'wallet/prepareTransactionRequest.js', 'utf8');
    assert.match(src, /getTransactionCount[\s\S]{0,200}blockTag: 'pending'/);
  });
});

describe('wallet_swap: only a failed broadcast is flagged (prepare and sign are not)', () => {
  const NOT_SENT = e => /^Token approval was not sent: /.test(e.message) && !/outcome is unknown|revoke|STILL SET/i.test(e.message);
  it('(r1) pending-nonce lookup fails while preparing the approval, allowance 1_000_000n: no flag, no revoke, nothing sent', async () => {
    const r = rig({ allowance: 1_000_000n, onPrepare: () => { throw new Error('getTransactionCount failed'); } });
    await assert.rejects(() => r.svc.swap(SWAP), e => (NOT_SENT(e) && /getTransactionCount failed/.test(e.message) && e.broadcastAttempted === undefined) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 0); assert.strictEqual(r.signed.length, 0); assert.strictEqual(r.prepared.length, 1);
  });
  it('(r2) signing fails: no flag, no revoke, nothing sent', async () => {
    const r = rig({ allowance: 1_000_000n, onSign: () => { throw new Error('signer locked'); } });
    await assert.rejects(() => r.svc.swap(SWAP), e => (NOT_SENT(e) && /signer locked/.test(e.message) && e.broadcastAttempted === undefined) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 0); assert.strictEqual(r.prepared.length, 1);
  });
  it('(r2b) trading paused while signing: swap stops before any submission, no flag, no revoke', async () => {
    const r = rig({ allowance: 1_000_000n, onSign: () => r.svc.setPaused(true) });
    await assert.rejects(() => r.svc.swap(SWAP), e => (NOT_SENT(e) && /PAUSED/.test(e.message) && e.broadcastAttempted === undefined) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 0); assert.strictEqual(r.signed.length, 1);
  });
  it('(r2c) trading paused while signing a plain sendTransaction: refused with the paused error, nothing submitted', async () => {
    const r = rig({ onSign: () => r.svc.setPaused(true) });
    await assert.rejects(() => r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', to: r.svc.walletAddress('bot'), network: 'base' }),
      e => (/Trading is PAUSED by the owner/.test(e.message) && e.broadcastAttempted === undefined) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 0);
  });
  it('(r3) sendRawTransaction throws: flagged with the local hash, revoke sent, message names the approval hash', async () => {
    const r = rig({ allowance: 1_000_000n, onSend: (tx, n) => { if (n === 1) throw new Error('rpc dropped'); return 'success'; } });
    await assert.rejects(() => r.svc.swap(SWAP), e => {
      assert.match(e.message, /outcome is unknown/); assert.ok(e.message.includes(`approval transaction hash ${H(1)}`), e.message); return true;
    });
    assert.strictEqual(r.sent.length, 2); assert.deepStrictEqual(r.decode(r.sent[1]).args, [ROUTER, 0n]);
  });
  it('(r3b) the flag and hash sit on the error itself, including when a non-object or frozen value is thrown', async () => {
    for (const thrown of ['plain string', Object.freeze(new Error('frozen'))]) {
      const r = rig({ allowance: 10n ** 12n, onSend: () => { throw thrown; } });
      await assert.rejects(() => r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', to: r.svc.walletAddress('bot'), network: 'base' }), e => {
        assert.strictEqual(e.broadcastAttempted, true); assert.strictEqual(e.txHash, H(1));
        if (typeof thrown === 'string') { assert.ok(e instanceof Error); assert.strictEqual(e.cause, thrown); assert.match(e.message, /plain string/); }
        else { assert.notStrictEqual(e, thrown); assert.strictEqual(e.cause, thrown); assert.match(e.message, /frozen/); }
        return true;
      });
    }
  });
  it('(r4) happy path: prepare, sign, broadcast in that order; the returned hash is the local hash and is the one the receipt is awaited on', async () => {
    const order = [], r = rig({ allowance: 10n ** 12n }); const pub = r.svc.clients('base').public; const wf = r.svc._clientFactory;
    r.svc._clients = {}; r.svc._clientFactory = n => { const c = wf(n); return { public: c.public, walletFor: pk => { const w = c.walletFor(pk); const o = {}; for (const k of ['prepareTransactionRequest', 'signTransaction', 'sendRawTransaction']) o[k] = async (...a) => { order.push(k); return w[k](...a); }; return o; } }; };
    void pub;
    const out = await r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', to: r.svc.walletAddress('bot'), network: 'base' });
    assert.deepStrictEqual(order, ['prepareTransactionRequest', 'signTransaction', 'sendRawTransaction']);
    assert.strictEqual(out.txHash, H(1)); assert.strictEqual(out.status, 'success');
  });
});
