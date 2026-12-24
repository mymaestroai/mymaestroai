'use strict';

// Reverse race: right after this wallet's own swap, revoke or approve, a lagging RPC node can still show the OLD allowance (and an old
// transaction count). Fake chains only: no network, no real waiting (sleep is a recorder, the clock is a variable).
// The fake chain keeps the TRUE allowance (st.allow); reads and simulations answer from st.view when it is set (an older state), else from the truth.
// A swap that reaches the chain with a true allowance below its amount is mined as 'reverted'. A nonce used twice by a mined transaction makes
// sendRawTransaction throw 'nonce too low' (unless strictNonce is off). A pending or thrown transaction does not use up its nonce in the rig.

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
const { HyperliquidService, RELAY } = require('../lib/wallet/hyperliquid');
const { privateKeyToAccount, generatePrivateKey } = require('viem/accounts');

const ROUTER = NETWORKS.base.aggregator.router, USDC = NETWORKS.base.tokens.USDC;
const PASS = 'test passphrase 123';
const APPROVE_SELECTOR = '0x095ea7b3';
const LATE = 'the approval had not reached the node after 15 s';
const STF = 'execution reverted: TransferHelper: TRANSFER_FROM_FAILED';
const RAW = 2_500_000n;
const BIG = 10n * RAW;
const OTHER_TOKEN = '0x' + '55'.repeat(20), OTHER_SPENDER = '0x' + '66'.repeat(20);
const MIN = 60_000;
const boom = () => new Error('rpc exploded');

const swapCalldata = (self, dstToken, amount, minReturnAmount) => viem.encodeFunctionData({ abi: rules().get('0xe21fd0e9').abi, functionName: 'swap', args: [{ callTarget: ROUTER, approveTarget: ROUTER, targetData: '0x',
  desc: { srcToken: USDC, dstToken, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: self, amount, minReturnAmount, flags: 0n, permit: '0x' }, clientData: '0x' }] });
const ser = k => '0x' + k.toString(16).padStart(64, '0');
const rejection = async p => { try { await p; } catch (e) { return e; } assert.fail('expected a rejection'); };
const approveData = (spender, amt) => viem.encodeFunctionData({ abi: viem.erc20Abi, functionName: 'approve', args: [spender, amt] });

/**
 * Fake chain + aggregator (like test/wallet-approval-race.test.js), plus:
 *  st.allow     the TRUE allowance of USDC to the router
 *  st.view      null: reads and simulations see the truth; a bigint: they see this older value
 *  st.counts    the transaction counts the node answers to the next prepareTransactionRequest calls (a queue); empty: the chain's next nonce
 *  onSend(req, n) -> 'success' | 'reverted' | 'pending' | null (= success), or throws (a broadcast that threw)
 *  onPrepare()  runs inside prepareTransactionRequest
 *  onReceipt({ hash, onReplaced, idx }) -> a receipt (may call onReplaced first), throws, or undefined (= the default answer); idx = index in the sent list
 */
function rig({ allowance = 0n, simFails = 0, simMessage = STF, onSend = () => null, onPrepare = () => {}, strictNonce = true, onReceipt = () => undefined } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-'));
  const ks = new Keystore({ file: path.join(dir, 'ks.json'), kdf: { N: 1024, r: 8, p: 1 }, backupDir: path.join(dir, 'bk') }); ks.init(PASS); const w = ks.createWallet('bot');
  const sent = [], statuses = new Map(), byHash = new Map(), sleeps = [], rejected = [], used = new Set();
  const st = { now: 1_700_000_000_000, allow: allowance, view: null, counts: [], next: 7, sims: 0, simLeft: simFails };
  const shown = () => (st.view === null ? st.allow : st.view);
  const pub = {
    getBalance: async () => 10n ** 18n, getGasPrice: async () => 6_000_000n, estimateGas: async () => 150_000n,
    call: async tx => {
      if (tx.to === ROUTER) {
        st.sims++;
        if (st.simLeft > 0) { st.simLeft--; const e = new Error('revert'); e.shortMessage = simMessage; throw e; }
        if (shown() < RAW) { const e = new Error('revert'); e.shortMessage = STF; throw e; }
      }
      return { data: '0x' };
    },
    readContract: async ({ functionName }) => (functionName === 'decimals' ? 6 : functionName === 'allowance' ? shown() : 5_000_000n),
    waitForTransactionReceipt: async ({ hash, onReplaced }) => {
      const mine = await onReceipt({ hash, onReplaced, idx: sent.indexOf(byHash.get(hash)) });   // a test can answer for itself: a late, replaced or odd receipt
      if (mine !== undefined) return mine;
      const s = statuses.get(hash); if (!s || s === 'pending') throw new Error('not mined'); return { status: s, gasUsed: 120_000n, transactionHash: hash }; },
  };
  const bySer = new Map(); let signN = 0;
  const clientFactory = () => ({ public: pub, walletFor: () => ({
    prepareTransactionRequest: async req => { onPrepare(); const nonce = st.counts.length ? st.counts.shift() : st.next; const p = { ...req, nonce, chainId: 8453, type: 'eip1559' }; bySer.set(p, req); return p; },
    signTransaction: async p => { const s = ser(++signN); bySer.set(s, { ...bySer.get(p), nonce: p.nonce }); return s; },
    sendRawTransaction: async ({ serializedTransaction: s }) => {
      const req = bySer.get(s);
      if (strictNonce && used.has(req.nonce)) { rejected.push(req); throw new Error('nonce too low'); }
      sent.push(req); const hash = viem.keccak256(s);
      let status = (await onSend(req, sent.length)) || 'success';
      const isSwap = req.to === ROUTER, data = String(req.data || '');
      if (isSwap && status !== 'reverted' && st.allow < RAW) status = 'reverted';   // the router could not pull the tokens: mined, but it reverts
      if (status !== 'reverted') {
        if (isSwap) st.allow -= RAW;
        if (data.startsWith(APPROVE_SELECTOR)) { const [sp, amt] = viem.decodeFunctionData({ abi: viem.erc20Abi, data }).args; if (sp.toLowerCase() === ROUTER.toLowerCase()) st.allow = amt; }
      }
      statuses.set(hash, status); byHash.set(hash, req);
      if (status !== 'pending') { used.add(req.nonce); st.next = Math.max(st.next, req.nonce + 1); }
      return hash; } }) });
  const fetchImpl = async (url, init) => {
    let body;
    if (url.includes('/route/build')) {
      const { routeSummary: rs, slippageTolerance } = JSON.parse(init.body);
      body = { code: 0, data: { routerAddress: ROUTER, data: swapCalldata(w.address, NATIVE, BigInt(rs.amountIn), BigInt(rs.amountOut) * BigInt(10000 - slippageTolerance) / 10000n), amountOut: '2760000', transactionValue: '0', gasUsd: '0.01' } };
    } else {
      const sp = new URL(url).searchParams;
      body = { code: 0, data: { routerAddress: ROUTER, routeSummary: { tokenIn: sp.get('tokenIn'), amountIn: sp.get('amountIn'), amountOut: '2760000', amountInUsd: 2.76, amountOutUsd: 2.75, gasUsd: '0.01' } } };
    }
    return { ok: true, json: async () => body };
  };
  const now = () => st.now;
  const sleep = async ms => { sleeps.push(ms); };
  const svc = new WalletService({ dataDir: dir, keystore: ks, clientFactory, fetchImpl, now, sleep });
  const kinds = () => sent.map(t => t.to === ROUTER ? 'swap' : String(t.data).startsWith(APPROVE_SELECTOR) ? (viem.decodeFunctionData({ abi: viem.erc20Abi, data: t.data }).args[1] === 0n ? 'revoke' : 'approve') : 'other');
  const nonces = () => sent.map(t => t.nonce);
  const me = () => svc.walletAddress('bot');
  const ping = (wallet = 'bot') => svc.sendTransaction({ agent: 'trader', wallet, to: svc.walletAddress(wallet), value: '0.0001', network: 'base' });   // a plain ETH transfer to itself
  return { svc, ks, sent, rejected, sleeps, st, kinds, nonces, me, ping };
}
const SWAP = { agent: 'trader', wallet: 'bot', tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '2.5' };
const snap = svc => JSON.stringify([[...svc._allowanceTouched].map(([k, e]) => [k, e.at, [...e.pending]]), [...svc._nonceFloor]]);

describe('reverse race: swap after this wallet\'s own transaction', () => {
  // Before this change: the allowance read decided alone. With a node that still showed the first approval the second swap saw 'enough',
  // sent no approval, simulated on the old state, was broadcast and was mined as reverted.
  it('(1) two equal swaps in a row, the node still shows the first approval: the second sends its own approval and succeeds', async () => {
    const r = rig(); const a = await r.svc.swap(SWAP);
    assert.strictEqual(a.ok, true); assert.strictEqual(r.st.allow, 0n);   // the first swap used the approval up
    r.st.view = RAW;                                                       // the node still shows it
    const b = await r.svc.swap(SWAP);
    assert.strictEqual(b.ok, true); assert.strictEqual(b.status, 'success');
    assert.deepStrictEqual(r.kinds(), ['approve', 'swap', 'approve', 'swap']);
  });

  // Before: the retry read the old approval as enough, no approval, and the swap was mined as reverted.
  it('(2) a swap whose simulation fails for good is revoked; the node still shows the old approval; an immediate retry approves and swaps', async () => {
    const r = rig({ simFails: 6 });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes('The approval was set back to 0'), e.message); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']); assert.strictEqual(r.st.allow, 0n);
    r.st.view = RAW;
    const b = await r.svc.swap(SWAP);
    assert.strictEqual(b.ok, true); assert.strictEqual(b.status, 'success');
    assert.deepStrictEqual(r.kinds(), ['approve', 'revoke', 'approve', 'swap']);
  });

  // Before: the same (no memory at all), so this part is unchanged behaviour.
  it('(3) more than 60 s after a confirmed transaction the read is trusted again; at 59 s it is not', async () => {
    const r = rig(); await r.svc.swap(SWAP);
    r.st.allow = BIG; r.st.now += MIN + 1000;
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), false);
    const b = await r.svc.swap(SWAP);
    assert.strictEqual(b.ok, true); assert.deepStrictEqual(r.kinds(), ['approve', 'swap', 'swap']);
    const t = rig(); await t.svc.swap(SWAP);
    t.st.allow = BIG; t.st.now += MIN - 1000;
    await t.svc.swap(SWAP);
    assert.deepStrictEqual(t.kinds(), ['approve', 'swap', 'approve', 'swap']);
  });

  // Before: the same, unchanged.
  it('(4) a standing allowance and no own transaction before: no approval', async () => {
    const r = rig({ allowance: BIG });
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), false);
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.kinds(), ['swap']);
  });

  // Before: after any such swap the read was trusted at once.
  // A transaction with no receipt stays pending in the memory. A later confirmed transaction of the same account (any contract, even a plain
  // ETH transfer) settles every earlier one; here the next approval (confirmed, a later or equal nonce) does, and the swap after it too.
  async function inDoubtForGood(r) {
    r.st.allow = BIG;
    r.st.now += 10 * MIN;
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), true);   // 10 minutes later: still unknown
    const n = r.sent.length;
    await r.svc.swap(SWAP);
    assert.deepStrictEqual(r.kinds().slice(n), ['approve', 'swap']);       // in doubt: an exact approval first; the swap is confirmed and settles '*'
    r.st.allow = BIG; r.st.now += 30_000;
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), true);    // young
    r.st.now += 31_000;
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), false);   // 61 s after the confirmed swap
    const m = r.sent.length; await r.svc.swap(SWAP);
    assert.deepStrictEqual(r.kinds().slice(m), ['swap']);
  }
  it('(5a) a pending swap stays in doubt after 10 minutes, until a later confirmed transaction plus 60 s', async () => {
    const r = rig({ onSend: (req, n) => (n === 2 || n === 3 ? 'pending' : null) });   // the swap AND the revoke after it stay pending (a later confirmed one would settle the swap)
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.status, 'pending'); assert.deepStrictEqual(r.kinds(), ['approve', 'swap', 'revoke']);
    await inDoubtForGood(r);
  });
  it('(5b) a broadcast that threw stays in doubt after 10 minutes, until a later confirmed transaction plus 60 s', async () => {
    const r = rig({ onSend: (req, n) => { if (n === 2 || n === 3) throw boom(); return null; } });   // the revoke after the swap is lost too
    const e = await rejection(r.svc.swap(SWAP));
    assert.strictEqual(e.broadcastAttempted, true); assert.deepStrictEqual(r.kinds(), ['approve', 'swap', 'revoke']);
    await inDoubtForGood(r);
  });

  // Before: there was no memory; nothing was ever "in doubt".
  it('(6) another wallet, another token, another spender, another network: not in doubt', async () => {
    const r = rig(); const other = r.ks.createWallet('bot2');
    await r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', to: USDC, data: approveData(ROUTER, RAW), network: 'base' });   // an own approve for USDC only
    const q = o => r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER, ...o });
    assert.strictEqual(q({}), true);
    assert.strictEqual(q({ owner: other.address }), false);
    assert.strictEqual(q({ token: OTHER_TOKEN }), false);
    assert.strictEqual(q({ spender: OTHER_SPENDER }), false);
    assert.strictEqual(q({ network: 'base-sepolia' }), false);
    assert.strictEqual(q({ owner: r.me().toLowerCase(), token: USDC.toLowerCase(), spender: ROUTER.toLowerCase() }), true);   // case does not matter
  });

  it('(7) an approve sent through sendTransaction puts that token and spender in doubt; a plain ETH transfer does not', async () => {
    const r = rig(); await r.ping();
    assert.strictEqual(r.svc._allowanceTouched.size, 0);
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), false);
    await r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', to: USDC, data: approveData(ROUTER, RAW), network: 'base' });
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER }), true);
    // the keys: calldata always touches '*' of the contract called; approve, increaseAllowance, decreaseAllowance also the token and the named spender
    const pad = s => '0'.repeat(24) + s, amt = '0'.repeat(64), sp = '77'.repeat(20), me = r.me();
    const keys = data => r.svc._touchKeys('base', me, { to: USDC, data });
    for (const sel of ['0x095ea7b3', '0x39509351', '0xa457c2d7']) assert.deepStrictEqual(keys(sel + pad(sp) + amt), [`base:${me}:*:${USDC}`.toLowerCase(), `base:${me}:${USDC}:0x${sp}`.toLowerCase()]);
    assert.deepStrictEqual(keys('0x095ea7b3' + pad(sp).slice(0, 63)), [`base:${me}:*:${USDC}`.toLowerCase()]);   // too short to name a spender
    assert.deepStrictEqual(keys('0xa9059cbb' + pad(sp) + amt), [`base:${me}:*:${USDC}`.toLowerCase()]);   // transfer: no named spender
    assert.deepStrictEqual(keys('0x'), []); assert.deepStrictEqual(keys(undefined), []);
  });

  // Before: nothing was remembered, so nothing could be left behind either; these tests keep it that way.
  it('(8) a failed simulation, a firewall refusal and a pause leave no trace', async () => {
    const r = rig(); const quiet = () => { assert.strictEqual(r.svc._allowanceTouched.size, 0); assert.strictEqual(r.svc._nonceFloor.size, 0); assert.deepStrictEqual(r.sent, []); };
    const swapTx = { agent: 'trader', wallet: 'bot', to: ROUTER, data: swapCalldata(r.me(), NATIVE, RAW, 2_746_200n), network: 'base' };
    const e1 = await rejection(r.svc.sendTransaction(swapTx));   // no allowance on the chain: the simulation fails
    assert.match(e1.message, /Simulation failed/); quiet();
    const e2 = await rejection(r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', to: OTHER_TOKEN, data: approveData(OTHER_SPENDER, RAW), network: 'base' }));
    assert.match(e2.message, /./); assert.ok(!/Simulation failed/.test(e2.message), e2.message); quiet();
    r.svc.setPaused(true);
    const e3 = await rejection(r.ping()); assert.match(e3.message, /PAUSED/); quiet();
    let p; p = rig({ onPrepare: () => p.svc.setPaused(true) });   // paused while preparing: caught by the second check, right before the broadcast
    const e4 = await rejection(p.ping()); assert.match(e4.message, /PAUSED/);
    assert.strictEqual(p.svc._allowanceTouched.size, 0); assert.strictEqual(p.svc._nonceFloor.size, 0); assert.deepStrictEqual(p.sent, []);
  });

  // Before: a dry run with enough allowance went on to simulate the swap and did not say needsApproval.
  it('(9) a dry run in doubt says needsApproval, sends nothing, leaves no trace', async () => {
    const r = rig(); await r.svc.swap(SWAP);
    r.st.allow = BIG;
    const before = snap(r.svc), n = r.sent.length;
    const out = await r.svc.swap({ ...SWAP, dryRun: true });
    assert.strictEqual(out.dryRun, true); assert.strictEqual(out.needsApproval, true);
    assert.strictEqual(r.sent.length, n); assert.strictEqual(snap(r.svc), before);
  });
});

describe('reverse race: the nonce floor', () => {
  // Before: the nonce was whatever the node counted; a lagging node gave the same nonce again and sendRawTransaction threw 'nonce too low'.
  it('(10a) the node\'s count is old after a confirmed approval: the swap uses confirmed + 1', async () => {
    const r = rig(); r.st.counts = [7, 7];
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.kinds(), ['approve', 'swap']); assert.deepStrictEqual(r.nonces(), [7, 8]); assert.deepStrictEqual(r.rejected, []);
  });
  it('(10b) the revoke after the 15 s allowance timeout uses confirmed + 1 too', async () => {
    const r = rig(); r.st.view = 0n; r.st.counts = [7, 7];   // the node never shows the approval, and counts old
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes(LATE), e.message); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']); assert.deepStrictEqual(r.nonces(), [7, 8]); assert.deepStrictEqual(r.rejected, []); assert.strictEqual(r.st.allow, 0n);
  });
  it('(10c) a node count that is higher is used as it is', async () => {
    const r = rig(); r.st.counts = [20, 25];
    await r.ping(); await r.ping();
    assert.deepStrictEqual(r.nonces(), [20, 25]);
  });
  it('(10d) after a pending transaction, and after a thrown one, there is no floor', async () => {
    const p = rig({ onSend: (req, n) => (n === 1 ? 'pending' : null) }); p.st.counts = [7, 7];
    assert.strictEqual((await p.ping()).status, 'pending'); await p.ping();
    assert.deepStrictEqual(p.nonces(), [7, 7]); assert.strictEqual(p.svc._nonceFloor.size, 1);   // the second one (confirmed) made the only floor
    const t = rig({ onSend: (req, n) => { if (n === 1) throw boom(); return null; } }); t.st.counts = [7, 7];
    await rejection(t.ping()); assert.strictEqual(t.svc._nonceFloor.size, 0); await t.ping();
    assert.deepStrictEqual(t.nonces(), [7, 7]);
  });
  it('(10e) after 60 s the node\'s count is used; before that the floor holds', async () => {
    const r = rig({ strictNonce: false }); r.st.counts = [7, 7];
    await r.ping(); r.st.now += MIN + 1000; await r.ping();
    assert.deepStrictEqual(r.nonces(), [7, 7]);
    const s = rig({ strictNonce: false }); s.st.counts = [7, 7];
    await s.ping(); s.st.now += MIN - 1000; await s.ping();
    assert.deepStrictEqual(s.nonces(), [7, 8]);
  });
  it('(10f) two wallets do not share a floor', async () => {
    const r = rig({ strictNonce: false }); r.ks.createWallet('bot2'); r.st.counts = [7, 7, 7];
    await r.ping('bot'); await r.ping('bot2');
    assert.deepStrictEqual(r.nonces(), [7, 7]); assert.strictEqual(r.svc._nonceFloor.size, 2);
    await r.ping('bot2');   // its own floor: 8
    assert.deepStrictEqual(r.nonces(), [7, 7, 8]);
  });
});

describe('reverse race: receipts out of order, and replaced transactions', () => {
  const doubt = r => r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: r.me(), spender: ROUTER });
  const REPLACEMENT = '0x' + 'ab'.repeat(32);
  const approveTx = (amt = RAW) => ({ agent: 'trader', wallet: 'bot', to: USDC, data: approveData(ROUTER, amt), network: 'base' });
  const receipt = (extra = {}) => ({ status: 'success', gasUsed: 120_000n, ...extra });

  it('(12a) A (nonce 7) and B (nonce 8) run together; A\'s receipt comes late, B stays pending: still in doubt 10 minutes later, until a nonce 9 is confirmed plus 60 s', async () => {
    let release; const gate = new Promise(res => { release = res; });
    const r = rig({ onSend: (req, n) => (n === 2 ? 'pending' : null), onReceipt: async ({ idx }) => { if (idx === 0) { await gate; } return undefined; } });
    r.st.counts = [7, 8, 9];
    const a = r.svc.sendTransaction(approveTx(RAW)), b = r.svc.sendTransaction(approveTx(0n));
    const bOut = await b;                                                  // B was broadcast and has no receipt
    assert.strictEqual(bOut.status, 'pending'); assert.deepStrictEqual(r.nonces(), [7, 8]); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']);
    release(); const aOut = await a;                                       // A's receipt arrives late
    assert.strictEqual(aOut.status, 'success');
    r.st.now += 10 * MIN;
    assert.strictEqual(doubt(r), true);                                    // A's receipt did not clear B's mark
    await r.ping();                                                        // nonce 9, confirmed
    assert.deepStrictEqual(r.nonces(), [7, 8, 9]);
    r.st.now += 30_000; assert.strictEqual(doubt(r), true);                // young
    r.st.now += 31_000; assert.strictEqual(doubt(r), false);               // 61 s after the confirmed nonce 9
  });

  it('(12b) the other order: B (nonce 8) confirmed settles A (nonce 7) that never got a receipt', async () => {
    const r = rig({ onSend: (req, n) => (n === 1 ? 'pending' : null) }); r.st.counts = [7, 8];
    assert.strictEqual((await r.svc.sendTransaction(approveTx(RAW))).status, 'pending');
    r.st.now += 10 * MIN; assert.strictEqual(doubt(r), true);
    assert.strictEqual((await r.svc.sendTransaction(approveTx(0n))).status, 'success');
    assert.deepStrictEqual(r.nonces(), [7, 8]);
    r.st.now += MIN + 1000; assert.strictEqual(doubt(r), false);
  });

  it('(12c) a dropped swap (the broadcast threw) is settled by a later confirmed plain ETH transfer', async () => {
    const r = rig({ allowance: BIG, onSend: (req, n) => { if (n === 1) throw boom(); return null; } });
    const e = await rejection(r.svc.swap(SWAP));
    assert.strictEqual(e.broadcastAttempted, true); assert.deepStrictEqual(r.kinds(), ['swap']);
    r.st.now += 10 * MIN; assert.strictEqual(doubt(r), true);
    await r.ping(); assert.deepStrictEqual(r.nonces(), [7, 7]);
    r.st.now += 30_000; assert.strictEqual(doubt(r), true);
    r.st.now += 31_000; assert.strictEqual(doubt(r), false);
  });

  it('(12d) another wallet\'s or another network\'s confirmed transaction settles nothing here', async () => {
    const r = rig({ onSend: (req, n) => (n === 1 ? 'pending' : null) }); const other = r.ks.createWallet('bot2'); r.st.counts = [7, 50];
    await r.svc.sendTransaction(approveTx(RAW));                           // pending, nonce 7
    await r.ping('bot2');                                                  // another wallet, confirmed, nonce 50
    r.st.now += 10 * MIN; assert.strictEqual(doubt(r), true);
    assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base', token: USDC, owner: other.address, spender: ROUTER }), false);
    // another network, and a network key that is the start of another one: the colon keeps them apart
    const me = r.me(), tx = { to: USDC, data: approveData(ROUTER, RAW) };
    r.svc._touchAllowances('base-sepolia', me, tx, REPLACEMENT, 3);
    r.svc._settleAllowances('base', me, REPLACEMENT, 100); assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base-sepolia', token: USDC, owner: me, spender: ROUTER }), true);
    r.svc._settleAllowances('base-sepolia', me, '0x' + 'cd'.repeat(32), 100);
    r.st.now += 10 * MIN; assert.strictEqual(r.svc.allowanceInDoubt({ network: 'base-sepolia', token: USDC, owner: me, spender: ROUTER }), false);   // its own network settles it
    assert.strictEqual(doubt(r), false);                                   // base's own confirmed nonce 100 (the call above) did settle the pending nonce 7 there
  });

  it('(12e) an approval whose receipt is another transaction (cancelled), the node still showing a large allowance: no swap, the revoke is sent, the outcome is unknown, the nonce floor advanced', async () => {
    const r = rig({ onReceipt: ({ onReplaced, idx }) => { if (idx !== 1) return undefined; onReplaced({ reason: 'cancelled' }); return receipt({ transactionHash: REPLACEMENT }); } });
    r.st.counts = [7, 7, 7];
    await r.svc.sendTransaction(approveTx(RAW));                           // nonce 7; puts the token and router in doubt, so the swap approves again
    r.st.view = BIG;                                                       // the node shows an allowance that is large enough
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes('outcome is unknown'), e.message); assert.ok(e.message.includes(REPLACEMENT), e.message);
    assert.deepStrictEqual(r.kinds(), ['approve', 'approve', 'revoke']);   // no swap
    assert.deepStrictEqual(r.nonces(), [7, 8, 9]);                         // the replaced approval used nonce 8: the revoke goes after it
    assert.strictEqual(r.svc._nonceFloor.get(`base:${r.me().toLowerCase()}`).nonce, 10);
  });

  it('(12f) a replaced approval throws with the broadcast mark and the hash (the existing catch audits it as a failure)', async () => {
    const r = rig({ onReceipt: ({ onReplaced }) => { onReplaced({ reason: 'replaced' }); return receipt({ transactionHash: REPLACEMENT.toUpperCase().replace('0X', '0x') }); } });
    const e = await rejection(r.svc.sendTransaction(approveTx(RAW)));
    assert.strictEqual(e.broadcastAttempted, true); assert.strictEqual(e.txHash, viem.keccak256(ser(1)));
    assert.match(e.message, /was replaced by/);
  });

  it('(12g) replaced by our own repriced transaction: success, txHash and the link are the mined hash, the swap goes on', async () => {
    const r = rig({ onReceipt: ({ onReplaced, idx }) => { if (idx !== 0) return undefined; onReplaced({ reason: 'repriced' }); return receipt({ transactionHash: REPLACEMENT }); } });
    const out = await r.svc.sendTransaction(approveTx(RAW));
    assert.strictEqual(out.ok, true); assert.strictEqual(out.status, 'success'); assert.strictEqual(out.txHash, REPLACEMENT); assert.ok(out.explorer.endsWith(`/tx/${REPLACEMENT}`), out.explorer);
    const s = rig({ onReceipt: ({ onReplaced, idx }) => { if (idx !== 0) return undefined; onReplaced({ reason: 'repriced' }); return receipt({ transactionHash: REPLACEMENT }); } });
    const sw = await s.svc.swap(SWAP);
    assert.strictEqual(sw.ok, true); assert.deepStrictEqual(s.kinds(), ['approve', 'swap']);
  });

  it('(12h) a swap that was replaced: an error, and the approval is revoked', async () => {
    const r = rig({ onReceipt: ({ onReplaced, idx }) => { if (idx !== 1) return undefined; onReplaced({ reason: 'replaced' }); return receipt({ transactionHash: REPLACEMENT }); } });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes('was replaced by'), e.message); assert.ok(e.message.includes(REPLACEMENT), e.message);
    assert.deepStrictEqual(r.kinds(), ['approve', 'swap', 'revoke']); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
  });

  it('(12i) a fake receipt without transactionHash behaves as before', async () => {
    const r = rig({ onReceipt: () => receipt() });
    const out = await r.svc.sendTransaction(approveTx(RAW));
    assert.strictEqual(out.ok, true); assert.strictEqual(out.txHash, viem.keccak256(ser(1)));
    assert.strictEqual(r.svc._nonceFloor.size, 1);
  });

  it('(12j) an unrelated transaction is replaced by a revoke the owner sent from another app: the token is in doubt, the next swap approves again', async () => {
    const r = rig({ allowance: BIG, onReceipt: ({ onReplaced, idx }) => {
      if (idx !== 0) return undefined;
      r.st.allow = 0n; r.st.view = BIG;                                    // the revoke was mined; the node still shows the old allowance
      onReplaced({ reason: 'replaced', transaction: { hash: REPLACEMENT, to: USDC, input: approveData(ROUTER, 0n) } });
      return receipt({ transactionHash: REPLACEMENT }); } });
    const e = await rejection(r.ping());                                   // a plain ETH transfer: touches no allowance itself
    assert.ok(e.message.includes('was replaced by'), e.message);
    assert.strictEqual(doubt(r), true);
    const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(out.status, 'success'); assert.deepStrictEqual(r.kinds(), ['other', 'approve', 'swap']);
    r.st.now += MIN + 1000; assert.strictEqual(doubt(r), false);           // settled with its nonce: no doubt for good
  });
});

// ── deposit (Hyperliquid, through Relay) ──
// The fake service uses the REAL allowanceInDoubt / _touchKeys / _touchAllowances; its sendTransaction makes the same touches as the real one.
function depositRig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-hl-'));
  const keys = { bot: generatePrivateKey() }; const addr = n => privateKeyToAccount(keys[n]).address;
  const st = { sent: [], now: 1_700_000_000_000, allow: 0n, lag: 0, lagLeft: 0, old: 0n, sleeps: [], relayApprove: true };
  const keystore = { exists: () => true, isUnlocked: () => true, verify: () => true, list: () => [{ name: 'bot', address: addr('bot') }], withPrivateKey: async (n, fn) => fn(keys[n], addr(n)) };
  const P = WalletService.prototype;
  const service = {
    keystore, isPaused: () => false, walletAddress: n => addr(n), audit: () => {}, _allowanceTouched: new Map(),
    net: () => ({ key: 'base', tokens: { USDC } }), now: () => st.now, sleep: async ms => { st.sleeps.push(ms); },
    clients: () => ({ public: { readContract: async () => { if (st.lagLeft > 0) { st.lagLeft--; return st.old; } return st.allow; } } }),
    waitForAllowance: P.waitForAllowance, sendAfterApproval: P.sendAfterApproval, allowanceLate: P.allowanceLate, waitMeta: P.waitMeta,
    allowanceInDoubt: P.allowanceInDoubt, _touchKeys: P._touchKeys, _touchAllowances: P._touchAllowances, _settleAllowances: P._settleAllowances,
    sendTransaction: async tx => {
      st.sent.push(tx); const txHash = '0x' + String(st.sent.length).padStart(64, 'b'), nonce = st.sent.length;
      const data = tx.data || viem.encodeFunctionData({ abi: viem.erc20Abi, functionName: tx.functionName, args: tx.args });
      service._touchAllowances('base', addr('bot'), { to: tx.to, data }, txHash, nonce); service._settleAllowances('base', addr('bot'), txHash, nonce);   // confirmed at once
      if (tx.functionName === 'approve') { st.old = st.allow; st.allow = tx.args[1]; if (tx.args[1] !== 0n) st.lagLeft = st.lag; }
      return { ok: true, status: 'success', txHash };
    },
  };
  const ok = j => ({ ok: true, status: 200, json: async () => j });
  const fetchImpl = async (url, init) => {
    if (url.includes('/quote')) {
      const body = JSON.parse(init.body);
      const steps = [{ id: 'deposit', requestId: 'req1', items: [{ data: { to: RELAY.baseDepository, data: '0xe8010000', value: '0', chainId: 8453 }, check: { endpoint: '/intents/status?requestId=req1' } }] }];
      if (st.relayApprove) steps.unshift({ id: 'approve', requestId: 'req1', items: [{ data: { to: USDC, data: '0x095ea7b3', value: '0', chainId: 8453 } }] });
      return ok({ steps, details: { recipient: addr('bot'), currencyOut: { amountFormatted: String(Number(body.amount) / 1e6 - 1.2) } }, fees: { gas: { amountUsd: '0.01' }, relayer: { amountUsd: '1.2' } } });
    }
    if (url.includes('/chains')) return ok({ chains: [{ id: 8453, protocol: { v2: { depository: RELAY.baseDepository } } }] });
    if (url.includes('/intents/status')) return ok({ status: 'success' });
    throw new Error('unexpected fetch ' + url);
  };
  const hl = new HyperliquidService({ dataDir: dir, service, fetchImpl, now: () => st.now, tokenCheck: () => false, sleep: async () => {} });
  hl.configure({ env: 'mainnet', wallet: 'bot' }); const tools = {}; for (const t of ['hl_deposit', 'hl_order']) tools[t] = { enabled: true, dryRun: false }; hl.configure({ enabled: true, tools });
  const steps = () => st.sent.map(t => t._meta.step);
  return { hl, st, steps, service, addr: addr('bot') };
}

describe('reverse race: deposit through Relay', () => {
  // Before: Relay's quote decided alone. When its node still showed the old allowance it left the approve step out and the bridge call reverted.
  it('(11a) Relay leaves out the approve step right after a deposit: an exact approval is sent first', async () => {
    const r = depositRig();
    await r.hl.deposit({ agent: 'trader', usdc: 20 });
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit relay']);
    r.st.relayApprove = false;
    await r.hl.deposit({ agent: 'trader', usdc: 20 });
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit relay', 'hl-deposit approve', 'hl-deposit relay']);
    assert.strictEqual(r.st.sent[2].args[1], 20_000_000n); assert.strictEqual(r.st.sent[2].args[0].toLowerCase(), RELAY.baseDepository.toLowerCase());
  });
  it('(11b) Relay leaves out the approve step right after a revoke: an exact approval is sent first', async () => {
    const r = depositRig(); r.st.lag = Infinity;
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.strictEqual(e.status, 504); assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke']);
    r.st.lag = 0; r.st.relayApprove = false;
    await r.hl.deposit({ agent: 'trader', usdc: 20 });
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke', 'hl-deposit approve', 'hl-deposit relay']);
  });
  it('(11c) no own transaction before and no approve step: no approval, as today', async () => {
    const r = depositRig(); r.st.relayApprove = false;
    await r.hl.deposit({ agent: 'trader', usdc: 20 });
    assert.deepStrictEqual(r.steps(), ['hl-deposit relay']);
  });
  it('(11d) with an approve step: exactly one approval, in doubt or not', async () => {
    const r = depositRig();
    await r.hl.deposit({ agent: 'trader', usdc: 20 }); await r.hl.deposit({ agent: 'trader', usdc: 20 });   // the second one is in doubt AND has the step
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit relay', 'hl-deposit approve', 'hl-deposit relay']);
  });
});
