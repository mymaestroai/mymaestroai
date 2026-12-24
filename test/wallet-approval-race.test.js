'use strict';

// Approve-then-act race: the node that simulates the next transaction may not show an approval whose receipt came from another node.
// After an approval, swap() / deposit() / deleverage wait until the allowance read shows it (waitForAllowance), then send; the send that
// spends it retries a simulation that reverts only for want of the allowance (sendAfterApproval). If the allowance never shows, nothing is
// sent and the approval is set back to 0. Fake chains only: no network, no real waiting (sleep is a recorder).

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
const { HyperliquidService, HlError, RELAY } = require('../lib/wallet/hyperliquid');
const { WalletExecutor, ExecutorError, AAVE_BASE: A } = require('../lib/wallet/executor');
const { privateKeyToAccount, generatePrivateKey } = require('viem/accounts');

const ROUTER = NETWORKS.base.aggregator.router, USDC = NETWORKS.base.tokens.USDC;
const PASS = 'test passphrase 123';
const APPROVE_SELECTOR = '0x095ea7b3';
const LATE = 'the approval had not reached the node after 15 s';
const STF = 'execution reverted: TransferHelper: TRANSFER_FROM_FAILED';
const UNKNOWN = 'Execution reverted for an unknown reason';
const SIM_AAVE = 'Simulation failed, so nothing was sent: Execution reverted with reason: arithmetic underflow or overflow';
const boom = (broadcastAttempted) => Object.assign(new Error('rpc exploded'), broadcastAttempted ? { broadcastAttempted: true } : {});

const swapCalldata = (self, dstToken, amount, minReturnAmount) => viem.encodeFunctionData({ abi: rules().get('0xe21fd0e9').abi, functionName: 'swap', args: [{ callTarget: ROUTER, approveTarget: ROUTER, targetData: '0x',
  desc: { srcToken: USDC, dstToken, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: self, amount, minReturnAmount, flags: 0n, permit: '0x' }, clientData: '0x' }] });
const ser = k => '0x' + k.toString(16).padStart(64, '0');
const rejection = async p => { try { await p; } catch (e) { return e; } assert.fail('expected a rejection'); };
const repeat = (n, v) => Array.from({ length: n }, () => v);

/**
 * Fake chain + aggregator, like test/wallet-swap-order.test.js, plus:
 *  lag         the first N allowance reads after an approval still answer with the old value (Infinity: never)
 *  readErrors  the first N allowance reads after an approval throw
 *  hang        'never' | 'late': the allowance read after an approval never settles / rejects 500 ms later (after within() gave up)
 *  readCost    each allowance read after an approval moves now() by this many ms
 *  sleepAdvances  every pause moves now() by its length
 *  jump        after an approval every now() call moves the clock by this many ms (so a hung read gets a short real timer)
 *  approveSets what a successful approve(spender, amount) sets the allowance to (default: amount)
 *  simFails    the first N simulations of the swap revert with simMessage
 */
function rig({ allowance = 0n, lag = 0, readErrors = 0, hang = null, readCost = 0, sleepAdvances = false, jump = 0, approveSets = a => a, simFails = 0, simMessage = STF, onSend = () => 'success', onRead = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'war-'));
  const ks = new Keystore({ file: path.join(dir, 'ks.json'), kdf: { N: 1024, r: 8, p: 1 }, backupDir: path.join(dir, 'bk') }); ks.init(PASS); const w = ks.createWallet('bot');
  const sent = [], statuses = new Map(), sleeps = [];
  const st = { now: 1_700_000_000_000, allow: allowance, old: allowance, armed: false, lagLeft: 0, errLeft: 0, readsAfter: 0, sims: 0, simLeft: simFails };
  const pub = {
    getBalance: async () => 10n ** 18n, getGasPrice: async () => 6_000_000n, estimateGas: async () => 150_000n,
    call: async tx => {
      if (tx.to === ROUTER) { st.sims++; if (st.simLeft > 0) { st.simLeft--; const e = new Error('revert'); e.shortMessage = simMessage; throw e; } }
      return { data: '0x' };
    },
    readContract: async ({ functionName }) => {
      if (functionName === 'decimals') return 6;
      if (functionName !== 'allowance') return 5_000_000n;
      if (!st.armed) return st.allow;
      st.readsAfter++; st.now += readCost; onRead(st.readsAfter);
      if (hang === 'never') return new Promise(() => {});
      if (hang === 'late') return new Promise((_, rej) => setTimeout(() => rej(new Error('late rejection')), 500));
      if (st.errLeft > 0) { st.errLeft--; throw new Error(`rpc read failed (${st.readsAfter})`); }
      if (st.lagLeft > 0) { st.lagLeft--; return st.old; }
      return st.allow;
    },
    waitForTransactionReceipt: async ({ hash }) => ({ status: statuses.get(hash) || 'success', gasUsed: 120_000n, transactionHash: hash }),
  };
  const bySer = new Map(); let signN = 0;
  const clientFactory = () => ({ public: pub, walletFor: () => ({
    prepareTransactionRequest: async req => { const p = { ...req, nonce: 7, chainId: 8453, type: 'eip1559' }; bySer.set(p, req); return p; },
    signTransaction: async p => { const s = ser(++signN); bySer.set(s, bySer.get(p)); return s; },
    sendRawTransaction: async ({ serializedTransaction: s }) => {
      const req = bySer.get(s); sent.push(req); const hash = viem.keccak256(s);
      const status = await onSend(req, sent.length); if (status) statuses.set(hash, status);
      if ((status || 'success') === 'success' && String(req.data).startsWith(APPROVE_SELECTOR)) {
        const amt = viem.decodeFunctionData({ abi: viem.erc20Abi, data: req.data }).args[1];
        st.old = st.allow; st.allow = amt === 0n ? 0n : approveSets(amt);
        if (amt !== 0n) { st.armed = true; st.lagLeft = lag; st.errLeft = readErrors; }
      }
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
  const now = () => { if (jump && st.armed) st.now += jump; return st.now; };
  const sleep = async ms => { sleeps.push(ms); if (sleepAdvances) st.now += ms; };
  const svc = new WalletService({ dataDir: dir, keystore: ks, clientFactory, fetchImpl, now, sleep });
  const kinds = () => sent.map(t => t.to === ROUTER ? 'swap' : String(t.data).startsWith(APPROVE_SELECTOR) ? (viem.decodeFunctionData({ abi: viem.erc20Abi, data: t.data }).args[1] === 0n ? 'revoke' : 'approve') : 'other');
  const audit = () => fs.readFileSync(svc.auditFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { svc, sent, sleeps, st, kinds, audit };
}
const SWAP = { agent: 'trader', wallet: 'bot', tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '2.5' };
const RAW = 2_500_000n;

describe('swap: the approval has to show on the node before the simulation', () => {
  it('(1) no lag: exactly one allowance read after the approval, no pause, approve then swap', async () => {
    const r = rig(); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(r.st.readsAfter, 1); assert.deepStrictEqual(r.sleeps, []);
    assert.deepStrictEqual(r.kinds(), ['approve', 'swap']);
  });
  it('(2) a lag of 5 reads that resolves: 5 pauses of 500, approve then swap, no revoke', async () => {
    const r = rig({ lag: 5 }); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.sleeps, repeat(5, 500)); assert.strictEqual(r.st.readsAfter, 6);
    assert.deepStrictEqual(r.kinds(), ['approve', 'swap']); assert.ok(!out.approvalNote);
  });
  it('(3) a lag that never resolves: no swap is sent, the approval is set back to 0, the texts say so, at most 31 reads, the SWAP audit row is not ok', async () => {
    const r = rig({ lag: Infinity });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes(LATE), e.message); assert.ok(e.message.includes('The approval was set back to 0'), e.message); assert.match(e.message, /^Swap not sent: /);
    assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']); assert.ok(r.st.readsAfter <= 31, String(r.st.readsAfter)); assert.strictEqual(r.st.allow, 0n);
    const rows = r.audit().filter(x => x.action === 'SWAP'); assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].ok, false); assert.ok(rows[0].error.includes(LATE));
  });
  it('(4) the time limit by clock: slow reads and pauses that move now() stop the wait after about 15 s, well before 31 reads', async () => {
    const r = rig({ lag: Infinity, readCost: 4000, sleepAdvances: true });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes(LATE), e.message); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']);
    assert.ok(r.st.readsAfter >= 3 && r.st.readsAfter <= 5, String(r.st.readsAfter));
  });
  it('(5a) reads that throw for a while, then answer: resolves', async () => {
    const r = rig({ readErrors: 3 }); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(r.st.readsAfter, 4); assert.deepStrictEqual(r.sleeps, repeat(3, 500)); assert.deepStrictEqual(r.kinds(), ['approve', 'swap']);
  });
  it('(5b) reads that always throw: the message names the last read error and the approval is revoked', async () => {
    const r = rig({ readErrors: Infinity });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes(`${LATE} (last read failed: rpc read failed (31))`), e.message); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']);
  });
  it('(6) a read that never settles does not hang the swap', async () => {
    const t0 = Date.now(); const r = rig({ hang: 'never', jump: 14_500 });   // the clock jumps, so within() gets about 500 ms of real time
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
    assert.ok(e.message.includes(`${LATE} (last read failed: no answer from the node in time)`), e.message); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']);
  });
  it('(6b) a read that rejects after within() gave up is swallowed (no unhandled rejection)', async () => {
    let unhandled = null; const h = e => { unhandled = e; }; process.on('unhandledRejection', h);
    try {
      const r = rig({ hang: 'late', jump: 14_700 });   // real timer about 300 ms, the read rejects at 500 ms
      const e = await rejection(r.svc.swap(SWAP)); assert.ok(e.message.includes('no answer from the node in time'), e.message);
      await new Promise(res => setTimeout(res, 700)); assert.strictEqual(unhandled, null);
    } finally { process.off('unhandledRejection', h); }
  });
  it('(7) a partial allowance (amount minus 1) is not enough', async () => {
    const r = rig({ approveSets: a => a - 1n });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes(LATE), e.message); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']); assert.strictEqual(r.st.readsAfter, 31);
  });
  it('(8a) the read says yes but the simulation reverts with TRANSFER_FROM_FAILED once: one pause of 3000, second try sent, no revoke', async () => {
    const r = rig({ simFails: 1 }); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.sleeps, [3000]); assert.strictEqual(r.st.sims, 2); assert.deepStrictEqual(r.kinds(), ['approve', 'swap']);
  });
  it('(8b) six such reverts in a row (every try fails): nothing sent, revoked, the original error text kept', async () => {
    const r = rig({ simFails: 6 });
    const e = await rejection(r.svc.swap(SWAP));
    assert.match(e.message, /^Simulation failed, so nothing was sent: .*TRANSFER_FROM_FAILED/); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.strictEqual(r.st.sims, 6); assert.deepStrictEqual(r.sleeps, repeat(5, 3000)); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']);
  });
  it('(8c) the first simulation fails with a text that names no allowance, the second passes: one pause of 3000, approve then swap, no revoke', async () => {
    const r = rig({ simFails: 1, simMessage: UNKNOWN }); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.sleeps, [3000]); assert.strictEqual(r.st.sims, 2); assert.deepStrictEqual(r.kinds(), ['approve', 'swap']);
  });
  it('(8d) all six simulations fail with such a text: nothing sent, the approval is set back to 0, the error text is kept, five pauses', async () => {
    const r = rig({ simFails: 6, simMessage: UNKNOWN });
    const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes(UNKNOWN), e.message); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.strictEqual(r.st.sims, 6); assert.deepStrictEqual(r.sleeps, repeat(5, 3000)); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(8e) the simulation fails 5 times and passes on the 6th: one swap sent, five pauses of 3000, no revoke', async () => {
    const r = rig({ simFails: 5 }); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.strictEqual(r.st.sims, 6); assert.deepStrictEqual(r.sleeps, repeat(5, 3000));
    assert.deepStrictEqual(r.kinds(), ['approve', 'swap']); assert.ok(!out.approvalNote);
  });
  it('(8i) the real send asks beforeTry again after signing: a refusal there sends nothing, is not tried again and goes out unchanged', async () => {
    const r = rig(); let asked = 0; const refusal = new Error('too old');
    const args = { agent: 'trader', wallet: 'bot', to: NETWORKS.base.tokens.USDC, abi: viem.erc20Abi, functionName: 'approve', args: [ROUTER, RAW], network: 'base', _meta: { step: 'x' } };
    const e = await rejection(r.svc.sendAfterApproval(args, () => { if (++asked === 2) throw refusal; }));
    assert.strictEqual(e, refusal); assert.ok(!e.broadcastAttempted); assert.strictEqual(asked, 2); assert.deepStrictEqual(r.sent, []); assert.deepStrictEqual(r.sleeps, []);
    assert.strictEqual(r.st.allow, 0n);
    await r.svc.sendAfterApproval(args, () => { asked++; }); assert.strictEqual(asked, 4); assert.strictEqual(r.sent.length, 1);
  });
  it('(8f) swap audit rows: every SEND_TX row of step swap (failed tries too) carries allowancePolls and allowanceWaitedMs; the approve and revoke rows have neither key', async () => {
    const r = rig({ simFails: 6 }); const e = await rejection(r.svc.swap(SWAP));
    assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.strictEqual(r.audit().filter(x => x.action === 'SWAP').length, 0);
    const txs = r.audit().filter(x => x.action === 'SEND_TX' && x.params.step === 'swap');
    assert.strictEqual(txs.length, 6, JSON.stringify(txs.map(x => [x.action, x.ok])));
    assert.ok(txs.every(x => x.ok === false)); assert.deepStrictEqual(txs.map(x => x.params.attempt), [1, 2, 3, 4, 5, 6]);
    assert.ok(txs.every(x => typeof x.params.allowancePolls === 'number' && typeof x.params.allowanceWaitedMs === 'number'), JSON.stringify(txs.map(x => x.params)));
    for (const step of ['approve', 'revoke approval']) {
      const xs = r.audit().filter(x => x.action === 'SEND_TX' && x.params.step === step);
      assert.strictEqual(xs.length, 1, step);
      assert.ok(!('allowancePolls' in xs[0].params) && !('allowanceWaitedMs' in xs[0].params), JSON.stringify(xs[0].params));
    }
  });
  it('(8g) swap audit rows with an allowance that shows on the 4th read: allowancePolls 4 and allowanceWaitedMs 1500 (the stand-in clock moves with sleep)', async () => {
    const r = rig({ lag: 3, readCost: 0, sleepAdvances: true }); const out = await r.svc.swap(SWAP);
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.sleeps, repeat(3, 500));
    const xs = r.audit().filter(x => x.action === 'SEND_TX' && x.params.step === 'swap');
    assert.ok(xs.length >= 1); assert.ok(xs.every(x => x.params.allowancePolls === 4 && x.params.allowanceWaitedMs === 1500), JSON.stringify(xs.map(x => x.params)));
  });
  it('(8h) a swap that needed no approval has neither allowance key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'war-'));
    const ks = new Keystore({ file: path.join(dir, 'ks.json'), kdf: { N: 1024, r: 8, p: 1 }, backupDir: path.join(dir, 'bk') }); ks.init(PASS); const w = ks.createWallet('bot');
    const st = { now: 1_700_000_000_000 };
    const pub = {
      getBalance: async () => 10n ** 18n, getGasPrice: async () => 6_000_000n, estimateGas: async () => 150_000n, call: async () => ({ data: '0x' }),
      readContract: async ({ functionName }) => functionName === 'decimals' ? 6 : functionName === 'allowance' ? RAW : 5_000_000n,
      waitForTransactionReceipt: async ({ hash }) => ({ status: 'success', gasUsed: 120_000n, transactionHash: hash }),
    };
    const bySer = new Map(); let signN = 0;
    const clientFactory = () => ({ public: pub, walletFor: () => ({
      prepareTransactionRequest: async req => { const p = { ...req, nonce: 7, chainId: 8453, type: 'eip1559' }; bySer.set(p, req); return p; },
      signTransaction: async p => { const s = ser(++signN); bySer.set(s, bySer.get(p)); return s; },
      sendRawTransaction: async ({ serializedTransaction: s }) => viem.keccak256(s) }) });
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
    const svc = new WalletService({ dataDir: dir, keystore: ks, clientFactory, fetchImpl, now: () => st.now, sleep: async () => {} });
    const out = await svc.swap(SWAP);
    assert.strictEqual(out.ok, true);
    const xs = fs.readFileSync(svc.auditFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.action === 'SEND_TX' && x.params.step === 'swap');
    assert.ok(xs.length >= 1);
    assert.ok(xs.every(x => !('allowancePolls' in x.params) && !('allowanceWaitedMs' in x.params)), JSON.stringify(xs.map(x => x.params)));
  });
  it('(9) another simulation error is not retried: one simulation, then the revoke', async () => {
    for (const [msg, re] of [['execution reverted: Return amount is not enough', /Return amount is not enough/], ['execution reverted: TransactionExpired: the deadline has passed', /deadline/], ['insufficient funds for gas * price + value: have 5 want 9', /insufficient funds for gas/]]) {
      const r = rig({ simFails: 3, simMessage: msg });
      const e = await rejection(r.svc.swap(SWAP));
      assert.match(e.message, re); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
      assert.strictEqual(r.st.sims, 1); assert.deepStrictEqual(r.sleeps, []); assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']);
    }
  });
  it('(10) an error after the broadcast is never retried, even when it reads like a simulation failure about the allowance', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 2) throw new Error(`Simulation failed, so nothing was sent: ${STF}`); return 'success'; } });
    const e = await rejection(r.svc.swap(SWAP));
    assert.strictEqual(e.broadcastAttempted, true); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.deepStrictEqual(r.kinds(), ['approve', 'swap', 'revoke']); assert.deepStrictEqual(r.sleeps, []);
  });
  it('(11) the pause switch turned on during the wait: no swap is broadcast, the revoke still goes out', async () => {
    let r; r = rig({ lag: 2, onRead: n => { if (n === 1) r.svc.setPaused(true); } });
    const e = await rejection(r.svc.swap(SWAP));
    assert.match(e.message, /Trading is PAUSED/); assert.ok(e.message.includes('The approval was set back to 0'), e.message);
    assert.deepStrictEqual(r.kinds(), ['approve', 'revoke']); assert.strictEqual(r.st.allow, 0n);
  });
});

// ── deposit (Hyperliquid, through Relay) ──
function depositRig({ lag = 0, approveMode = null, revokeMode = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'war-hl-'));
  const keys = { bot: generatePrivateKey() }; const addr = n => privateKeyToAccount(keys[n]).address;
  const st = { sent: [], now: 1_700_000_000_000, allow: 0n, old: 0n, lagLeft: 0, reads: 0, sleeps: [], hlSleeps: [] };
  const keystore = { exists: () => true, isUnlocked: () => true, verify: () => true, list: () => [{ name: 'bot', address: addr('bot') }],
    withPrivateKey: async (n, fn) => fn(keys[n], addr(n)) };
  const service = {
    keystore, isPaused: () => false, walletAddress: n => addr(n), audit: () => {},
    net: () => ({ key: 'base', tokens: { USDC } }), now: () => st.now, sleep: async ms => { st.sleeps.push(ms); },
    clients: () => ({ public: { readContract: async () => { st.reads++; if (st.lagLeft > 0) { st.lagLeft--; return st.old; } return st.allow; } } }),
    waitForAllowance: WalletService.prototype.waitForAllowance, sendAfterApproval: WalletService.prototype.sendAfterApproval, allowanceLate: WalletService.prototype.allowanceLate, waitMeta: WalletService.prototype.waitMeta,
    sendTransaction: async tx => {
      st.sent.push(tx); const txHash = '0x' + String(st.sent.length).padStart(64, 'b');
      if (tx.functionName === 'approve') {
        const mode = tx.args[1] === 0n ? revokeMode : approveMode;
        if (mode === 'throw-plain') throw boom(false);
        if (mode === 'reverted') return { ok: false, status: 'reverted', txHash };
        st.old = st.allow; st.allow = tx.args[1]; if (tx.args[1] !== 0n) st.lagLeft = lag;   // pending and a thrown broadcast may still be mined
        if (mode === 'throw-broadcast') throw boom(true);
        if (mode === 'pending') return { ok: true, status: 'pending', txHash };   // the real sendTransaction: ok, not confirmed
      }
      return { ok: true, status: 'success', txHash };
    },
  };
  const ok = j => ({ ok: true, status: 200, json: async () => j });
  const fetchImpl = async (url, init) => {
    if (url.includes('/quote')) { const body = JSON.parse(init.body); return ok({ steps: [{ id: 'approve', requestId: 'req1', items: [{ data: { to: USDC, data: '0x095e', value: '0', chainId: 8453 } }] }, { id: 'deposit', requestId: 'req1', items: [{ data: { to: RELAY.baseDepository, data: '0xe801', value: '0', chainId: 8453 }, check: { endpoint: '/intents/status?requestId=req1' } }] }], details: { recipient: addr('bot'), currencyOut: { amountFormatted: String(Number(body.amount) / 1e6 - 1.2) } }, fees: { gas: { amountUsd: '0.01' }, relayer: { amountUsd: '1.2' } } }); }
    if (url.includes('/chains')) return ok({ chains: [{ id: 8453, protocol: { v2: { depository: RELAY.baseDepository } } }] });
    if (url.includes('/intents/status')) return ok({ status: 'success' });
    throw new Error('unexpected fetch ' + url);
  };
  const hl = new HyperliquidService({ dataDir: dir, service, fetchImpl, now: () => st.now, tokenCheck: () => false, sleep: async ms => { st.hlSleeps.push(ms); } });
  hl.configure({ env: 'mainnet', wallet: 'bot' }); const tools = {}; for (const t of ['hl_deposit', 'hl_order']) tools[t] = { enabled: true, dryRun: false }; hl.configure({ enabled: true, tools });
  const steps = () => st.sent.map(t => t._meta.step);
  return { hl, st, steps };
}

describe('deposit: the approval has to show on the node before the bridge call', () => {
  it('(12a) a lag that resolves: pauses of 500, then the bridge transaction, no revoke', async () => {
    const r = depositRig({ lag: 4 }); const d = await r.hl.deposit({ agent: 'trader', usdc: 20 });
    assert.strictEqual(d.ok, true); assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit relay']); assert.deepStrictEqual(r.st.sleeps, repeat(4, 500)); assert.strictEqual(r.st.reads, 5);
  });
  it('(12b) a timeout: 504, no bridge transaction, the approval is revoked', async () => {
    const r = depositRig({ lag: Infinity });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.ok(e instanceof HlError); assert.strictEqual(e.status, 504); assert.ok(e.message.includes(`Deposit not sent: ${LATE}.`), e.message); assert.match(e.message, /was revoked/);
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke']); assert.strictEqual(r.st.allow, 0n); assert.ok(r.st.reads <= 31);
    assert.strictEqual(r.hl.settings().depositedToday, 0);
  });
  it('(14a) the approval returns pending: refused, no bridge transaction, the revoke is sent', async () => {
    const r = depositRig({ approveMode: 'pending' });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.strictEqual(e.status, 500); assert.match(e.message, /Approval did not confirm \(pending\)/); assert.match(e.message, /was revoked/);
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke']);
  });
  it('(14b) the approval throws with broadcastAttempted: the revoke is sent', async () => {
    const r = depositRig({ approveMode: 'throw-broadcast' });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.ok(e.message.startsWith('rpc exploded'), e.message); assert.match(e.message, /was revoked/);
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(14c) the approval throws without that flag: nothing more is sent, no revoke', async () => {
    const r = depositRig({ approveMode: 'throw-plain' });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.strictEqual(e.message, 'rpc exploded'); assert.deepStrictEqual(r.steps(), ['hl-deposit approve']);
  });
  it('(14d) the approval returns reverted: no revoke', async () => {
    const r = depositRig({ approveMode: 'reverted' });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.strictEqual(e.status, 500); assert.match(e.message, /Approval did not confirm \(reverted\)/); assert.doesNotMatch(e.message, /revoked/);
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve']);
  });
  it('(14e) the revoke itself returns pending: the message says it has not confirmed, not "was revoked"', async () => {
    const r = depositRig({ lag: Infinity, revokeMode: 'pending' });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.ok(e.message.includes(LATE), e.message); assert.match(e.message, /has not confirmed \(pending\): until it does, the approval may still stand/); assert.doesNotMatch(e.message, /was revoked/);
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke']);
  });
  it('(14f) the revoke is mined but fails: the message says the allowance may still be set, not that it has not confirmed', async () => {
    const r = depositRig({ lag: Infinity, revokeMode: 'reverted' });
    const e = await rejection(r.hl.deposit({ agent: 'trader', usdc: 20 }));
    assert.match(e.message, /FAILED on-chain/); assert.match(e.message, /STILL BE SET/); assert.doesNotMatch(e.message, /was revoked|has not confirmed/);
    assert.deepStrictEqual(r.steps(), ['hl-deposit approve', 'hl-deposit revoke']);
  });
});

// ── executor deleverage ──
const usdc = n => BigInt(Math.round(n * 1e6));
function executorRig({ lag = 0, slowApprove = 0, bigRequote = false, simFails = 0, simMessage = SIM_AAVE, sleepAdvance = 0, signTime = 0, approveMode = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'war-wx-'));
  const lagFor = typeof lag === 'function' ? lag : () => lag;
  const st = { debt: usdc(180), aWeth: viem.parseEther('0.136'), now: 1_700_000_000_000, sent: [], tries: [], quotes: 0, quoteEth: '0.0075', allow: 0n, old: 0n, lagLeft: 0, approves: 0, reads: 0, sleeps: [], sims: 0, simLeft: simFails };
  const pub = {
    readContract: async ({ address, functionName, args }) => {
      const a = address.toLowerCase();
      if (functionName === 'getUserAccountData') return [377_60000000n, st.debt * 100n, 0n, 0n, 0n, viem.parseEther('1.74')];
      if (functionName === 'balanceOf') return a === A.usdcVariableDebt.toLowerCase() ? st.debt : st.aWeth;
      if (functionName === 'ADDRESSES_PROVIDER') return '0x' + '33'.repeat(20);
      if (functionName === 'getPriceOracle') return '0x' + '44'.repeat(20);
      if (functionName === 'getAssetPrice') return args[0].toLowerCase() === A.usdc.toLowerCase() ? 100000000n : 2773_00000000n;
      if (functionName === 'AUGUSTUS_REGISTRY') return '0x' + '55'.repeat(20);
      if (functionName === 'isValidAugustus') return true;
      if (functionName === 'allowance') { st.reads++; if (st.lagLeft > 0) { st.lagLeft--; return st.old; } return st.allow; }
      throw new Error('unexpected read ' + functionName);
    },
  };
  const service = {
    keystore: { isUnlocked: () => true, exists: () => true, verify: () => true },
    fetch: async url => { if (url.includes('/prices')) { st.quotes++; if (bigRequote && st.quotes >= 2) st.quoteEth = '0.0090'; }
      return { ok: true, status: 200, json: async () => url.includes('/prices') ? { priceRoute: { srcAmount: viem.parseEther(st.quoteEth).toString() } } : { to: '0x' + '22'.repeat(20), data: '0xbeef' } }; },
    clients: () => ({ public: pub }), net: () => ({ key: 'base' }), now: () => st.now, sleep: async ms => { st.sleeps.push(ms); st.now += sleepAdvance; },
    isPaused: () => false, walletAddress: () => '0x' + '11'.repeat(20), audit: () => {},
    waitForAllowance: WalletService.prototype.waitForAllowance, sendAfterApproval: WalletService.prototype.sendAfterApproval, allowanceLate: WalletService.prototype.allowanceLate,
    waitMeta: WalletService.prototype.waitMeta,
    sendTransaction: async ({ data, _meta }, beforeBroadcast = () => {}) => {
      if (_meta.step === 'swapAndRepay') {   // a failed simulation sends nothing: it is counted in st.sims, not listed in st.sent
        st.sims++; st.tries.push({ now: st.now, meta: { ..._meta } }); if (st.simLeft > 0) { st.simLeft--; throw new Error(simMessage); }
        st.now += signTime; await beforeBroadcast();   // as the real one: after simulating and signing
      }
      st.sent.push({ step: _meta.step }); const txHash = '0x' + String(st.sent.length).padStart(64, 'a');
      if (_meta.step.startsWith('approve')) st.now += slowApprove;
      if (_meta.step === 'swapAndRepay') st.debt -= usdc(20);
      if (String(data).startsWith(APPROVE_SELECTOR)) {
        const amt = viem.decodeFunctionData({ abi: viem.erc20Abi, data }).args[1];
        const mode = amt === 0n ? null : (typeof approveMode === 'function' ? approveMode(st.sent.filter(x => x.step.startsWith('approve')).length) : approveMode);
        if (mode === 'throw-plain') throw boom(false);
        if (mode === 'reverted') return { ok: false, status: 'reverted', txHash };
        st.old = st.allow; st.allow = amt; if (amt !== 0n) { st.approves++; st.lagLeft = lagFor(st.approves); }   // pending and a thrown broadcast may still be mined
        if (mode === 'throw-broadcast') throw boom(true);
        if (mode === 'pending') return { ok: true, status: 'pending', txHash };   // the real sendTransaction: ok, not confirmed
      }
      return { ok: true, txHash, status: 'success' };
    },
  };
  const wx = new WalletExecutor({ dataDir: dir, service, notify: () => {}, now: () => st.now });
  const token = wx.regenerateToken();
  wx.configure({ enabled: true, wallet: 'bot', actions: { deleverage: { enabled: true, dryRun: false } } });
  const run = () => wx.execute({ action: 'deleverage', params: { repayUsdc: 20 }, reason: 'test', token });
  return { st, run, steps: () => st.sent.map(s => s.step) };
}

describe('deleverage: the approval has to show on the node before swapAndRepay', () => {
  it('(13a) a lag that resolves: pauses of 500, then swapAndRepay, then the revoke', async () => {
    const r = executorRig({ lag: 3 }); const out = await r.run();
    assert.strictEqual(out.ok, true); assert.deepStrictEqual(r.steps(), ['approve', 'swapAndRepay', 'revoke approval']); assert.deepStrictEqual(r.st.sleeps, repeat(3, 500));
  });
  it('(13b) a timeout: 504, no swapAndRepay, the approval is revoked', async () => {
    const r = executorRig({ lag: Infinity });
    const e = await rejection(r.run());
    assert.ok(e instanceof ExecutorError); assert.strictEqual(e.status, 504); assert.ok(e.message.includes(`swapAndRepay not sent: ${LATE}.`), e.message);
    assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n); assert.ok(r.st.reads <= 31);
  });
  it('(13c) a re-quoted larger approval is waited for too: first and second approval each wait; a timeout on the second sends no swapAndRepay and revokes', async () => {
    const r = executorRig({ lag: i => (i === 1 ? 2 : 4), slowApprove: 31_000, bigRequote: true }); await r.run();
    assert.deepStrictEqual(r.steps(), ['approve', 'approve (re-quoted, larger)', 'swapAndRepay', 'revoke approval']);
    assert.deepStrictEqual(r.st.sleeps, [...repeat(2, 500), ...repeat(4, 500)]);
    const t = executorRig({ lag: i => (i === 1 ? 0 : Infinity), slowApprove: 31_000, bigRequote: true });
    const e = await rejection(t.run());
    assert.strictEqual(e.status, 504); assert.ok(e.message.includes(`swapAndRepay not sent: ${LATE}.`), e.message);
    assert.deepStrictEqual(t.steps(), ['approve', 'approve (re-quoted, larger)', 'revoke approval']);
  });
  it('(15a) the first swapAndRepay simulation fails (a simulation failure, nothing broadcast), the second passes: one pause of 3000, then the revoke', async () => {
    const r = executorRig({ simFails: 1 }); const out = await r.run();
    assert.strictEqual(out.ok, true); assert.strictEqual(r.st.sims, 2); assert.deepStrictEqual(r.st.sleeps, [3000]);
    assert.deepStrictEqual(r.steps(), ['approve', 'swapAndRepay', 'revoke approval']);
  });
  it('(15b) all six tries fail: no swapAndRepay was sent, the revoke is sent, the allowance ends at 0', async () => {
    const r = executorRig({ simFails: 6 });
    const e = await rejection(r.run());
    assert.ok(e.message.includes('arithmetic underflow or overflow'), e.message);
    assert.strictEqual(r.st.sims, 6); assert.deepStrictEqual(r.st.sleeps, repeat(5, 3000));
    assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(15d) fails 5 times then passes on the 6th with a clock that moves only by the sleeps (15 s in all, under 30 s): repaid once, then the revoke; its _meta carries the wait', async () => {
    const r = executorRig({ simFails: 5, lag: 0, slowApprove: 0, sleepAdvance: 3000 });
    const out = await r.run();
    assert.strictEqual(out.ok, true); assert.strictEqual(r.st.sims, 6);
    assert.deepStrictEqual(r.st.sleeps.filter(x => x === 3000), repeat(5, 3000));
    assert.deepStrictEqual(r.steps(), ['approve', 'swapAndRepay', 'revoke approval']);
    const ages = r.st.tries.map(t => t.now - 1_700_000_000_000);
    assert.deepStrictEqual(ages, [0, 3000, 6000, 9000, 12_000, 15_000]);
    const tryMeta = r.st.tries.map(t => t.meta);
    assert.ok(tryMeta.every(m => typeof m.allowancePolls === 'number' && typeof m.allowanceWaitedMs === 'number'), JSON.stringify(tryMeta));
  });
  it('(15e) the quote is already 20 s old when the first try starts (the clock advances 20 s during the approval) and the simulation always fails', async () => {
    const r = executorRig({ simFails: Infinity, slowApprove: 20_000, sleepAdvance: 3000 });
    const e = await rejection(r.run());
    assert.ok(e.message.includes('quote got too old'), e.message);
    const ages = r.st.tries.map(t => t.now - 1_700_000_000_000);
    assert.deepStrictEqual(ages, [20_000, 23_000, 26_000, 29_000], 'no try starts once the quote is over 30 s old');
    assert.strictEqual(r.st.debt, usdc(180), 'nothing was swapped');
    assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(15f) a try that starts at 29 s and is signed at 31 s is not broadcast: "got too old", revoked; signed at 30 s it is sent', async () => {
    const r = executorRig({ simFails: 3, slowApprove: 20_000, sleepAdvance: 3000, signTime: 2000 });
    const e = await rejection(r.run());
    assert.ok(e.message.includes('quote got too old'), e.message); assert.strictEqual(r.st.sims, 4); assert.strictEqual(r.st.debt, usdc(180));
    assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n);
    const ok = executorRig({ simFails: 3, slowApprove: 20_000, sleepAdvance: 3000, signTime: 1000 }); await ok.run();
    assert.deepStrictEqual(ok.steps(), ['approve', 'swapAndRepay', 'revoke approval']);
  });
  it('(15c) the quote passes the age limit during the retry pause: 409 "got too old", no repayment sent, revoked', async () => {
    const r = executorRig({ simFails: 3, sleepAdvance: 31_000 });
    const e = await rejection(r.run());
    assert.ok(e instanceof ExecutorError); assert.strictEqual(e.status, 409); assert.ok(e.message.includes('got too old'), e.message);
    assert.strictEqual(r.st.sims, 1); assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(16a) the first approval returns pending: refused, no repayment, the revoke is sent', async () => {
    const r = executorRig({ approveMode: 'pending' });
    const e = await rejection(r.run());
    assert.strictEqual(e.status, 500); assert.match(e.message, /approve did not confirm \(pending\)/);
    assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(16b) the approval throws with broadcastAttempted: the revoke is sent', async () => {
    const r = executorRig({ approveMode: 'throw-broadcast' });
    const e = await rejection(r.run());
    assert.strictEqual(e.message, 'rpc exploded'); assert.deepStrictEqual(r.steps(), ['approve', 'revoke approval']); assert.strictEqual(r.st.allow, 0n);
  });
  it('(16c) the approval throws without that flag: nothing more is sent, no revoke', async () => {
    const r = executorRig({ approveMode: 'throw-plain' });
    const e = await rejection(r.run());
    assert.strictEqual(e.message, 'rpc exploded'); assert.deepStrictEqual(r.steps(), ['approve']);
  });
  it('(16d) the approval returns reverted: no revoke', async () => {
    const r = executorRig({ approveMode: 'reverted' });
    const e = await rejection(r.run());
    assert.strictEqual(e.status, 500); assert.match(e.message, /approve did not confirm \(reverted\)/); assert.deepStrictEqual(r.steps(), ['approve']);
  });
  it('(16e) the larger re-approval reverts: the earlier approval is still revoked', async () => {
    const r = executorRig({ slowApprove: 31_000, bigRequote: true, approveMode: n => (n === 2 ? 'reverted' : null) });
    const e = await rejection(r.run());
    assert.strictEqual(e.status, 500); assert.match(e.message, /re-quoted, larger\) did not confirm \(reverted\)/);
    assert.deepStrictEqual(r.steps(), ['approve', 'approve (re-quoted, larger)', 'revoke approval']);
  });
});
