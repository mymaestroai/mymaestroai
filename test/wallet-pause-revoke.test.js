'use strict';

// While trading is paused, the ONE transaction that still goes through is an exact ERC-20 approve(spender, 0) on an allow-listed token
// (a revoke). Everything else is refused at both pause checks. The decision is made from the transaction alone.

process.env.HUB_WALLET_AGENTS = 'trader';
process.env.HUB_WALLET_OWNER = '0x' + '44'.repeat(20);   // made-up owner, built at runtime
process.env.HUB_WALLET_OWNER_LABEL = 'owner.eth';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const viem = require('viem');
const { Keystore } = require('../lib/wallet/keystore');
const { WalletService, NETWORKS } = require('../lib/wallet/service');
const { NATIVE, rules } = require('../lib/wallet/firewall');

const ROUTER = NETWORKS.base.aggregator.router, USDC = NETWORKS.base.tokens.USDC;
const FAKE_TOKEN = '0x' + '0'.repeat(39) + '1';   // made-up token, not on the allow-list
const PASS = 'test passphrase 123';
const ser = k => '0x' + k.toString(16).padStart(64, '0');
const H = k => viem.keccak256(ser(k));
const enc = (fn, args) => viem.encodeFunctionData({ abi: viem.erc20Abi, functionName: fn, args });

const swapCalldata = (self, dstToken, amount, minReturnAmount) => viem.encodeFunctionData({ abi: rules().get('0xe21fd0e9').abi, functionName: 'swap', args: [{ callTarget: ROUTER, approveTarget: ROUTER, targetData: '0x',
  desc: { srcToken: USDC, dstToken, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: self, amount, minReturnAmount, flags: 0n, permit: '0x' }, clientData: '0x' }] });

function rig({ onSend = () => 'success', onSign = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpr-'));
  const ks = new Keystore({ file: path.join(dir, 'ks.json'), kdf: { N: 1024, r: 8, p: 1 }, backupDir: path.join(dir, 'bk') }); ks.init(PASS); const w = ks.createWallet('bot');
  let allow = 0n;   // chain-like: a sent, successful approve(spender, amount) sets the allowance the fake returns; a revoke sets 0
  const sent = [], signed = []; const statuses = new Map(); const bySer = new Map(); let signN = 0;
  const pub = {
    getBalance: async () => 10n ** 18n, getGasPrice: async () => 6_000_000n, estimateGas: async () => 150_000n, call: async () => ({ data: '0x' }),
    readContract: async ({ functionName }) => functionName === 'decimals' ? 6 : functionName === 'allowance' ? allow : 5_000_000n,
    waitForTransactionReceipt: async ({ hash }) => ({ status: statuses.get(hash) || 'success', gasUsed: 120_000n, transactionHash: hash }),
  };
  const clientFactory = () => ({ public: pub, walletFor: () => ({
    prepareTransactionRequest: async req => { const p = { ...req, nonce: 7, chainId: 8453, type: 'eip1559' }; bySer.set(p, req); return p; },
    signTransaction: async p => { signed.push(p); await onSign(p, signed.length); const s = ser(++signN); bySer.set(s, bySer.get(p)); return s; },
    sendRawTransaction: async ({ serializedTransaction: s }) => { const req = bySer.get(s); sent.push(req); const hash = viem.keccak256(s); const st = await onSend(req, sent.length); if (st) statuses.set(hash, st); if ((st || 'success') === 'success' && String(req.data).startsWith('0x095ea7b3')) allow = viem.decodeFunctionData({ abi: viem.erc20Abi, data: req.data }).args[1]; return hash; } }) });
  const fetchImpl = async (url, init) => {
    let body;
    if (url.includes('/route/build')) {
      const { routeSummary: rs, slippageTolerance } = JSON.parse(init.body);
      body = { code: 0, data: { routerAddress: ROUTER, data: swapCalldata(w.address, NATIVE, BigInt(rs.amountIn), BigInt(rs.amountOut) * BigInt(10000 - slippageTolerance) / 10000n), amountOut: '2760000', transactionValue: '0', gasUsd: '0.01' } };
    }
    else { const sp = new URL(url).searchParams; body = { code: 0, data: { routerAddress: ROUTER, routeSummary: { tokenIn: sp.get('tokenIn'), amountIn: sp.get('amountIn'), amountOut: '2760000', amountInUsd: 2.76, amountOutUsd: 2.75, gasUsd: '0.01' } } }; }
    return { ok: true, json: async () => body };
  };
  const svc = new WalletService({ dataDir: dir, keystore: ks, clientFactory, fetchImpl, now: () => 1_700_000_000_000, sleep: async () => {} });
  const audit = () => fs.readFileSync(svc.auditFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { svc, sent, signed, audit, net: svc.net('base') };
}
const send = (r, o) => r.svc.sendTransaction({ agent: 'trader', wallet: 'bot', network: 'base', ...o });
const PAUSED = /Trading is PAUSED/;

for (const mode of ['global', 'per-wallet']) {
  const pause = r => (mode === 'global' ? r.svc.setPaused(true) : r.svc.setPaused(true, 'owner', 'bot'));
  describe(`pause revoke exception (${mode} pause)`, () => {
    it('approve(router, 0) on an allow-listed token is signed and sent; the audit row says it passed as a revoke', async () => {
      const r = rig(); pause(r); assert.ok(r.svc.isPaused('bot'));
      const out = await send(r, { to: USDC, data: enc('approve', [ROUTER, 0n]) });
      assert.strictEqual(out.ok, true); assert.strictEqual(r.sent.length, 1); assert.strictEqual(r.sent[0].to, USDC);
      const row = r.audit().filter(x => x.action === 'SEND_TX').pop(); assert.strictEqual(row.params.pausePassed, 'revoke'); assert.strictEqual(row.ok, true);
    });
    it('a caller-supplied _meta.pausePassed cannot fake the audit mark on a normal send', async () => {
      const r = rig();
      await send(r, { to: USDC, data: enc('approve', [ROUTER, 5n]), _meta: { pausePassed: 'revoke' } });
      assert.strictEqual(r.audit().filter(x => x.action === 'SEND_TX').pop().params.pausePassed, undefined);
    });
    it('refused while paused: approve(router, 1), approve(router, 0) with value, trailing byte, transfer(x, 0), other call, token not on the list', async () => {
      const cases = {
        'approve(router, 1)': { to: USDC, data: enc('approve', [ROUTER, 1n]) },
        'approve(router, 0) with ETH value': { to: USDC, value: '0.001', data: enc('approve', [ROUTER, 0n]) },
        'approve(router, 0) + trailing byte': { to: USDC, data: enc('approve', [ROUTER, 0n]) + '00' },
        'transfer(x, 0)': { to: USDC, data: enc('transfer', ['0x' + '44'.repeat(20), 0n]) },
        'other call (balanceOf)': { to: USDC, data: enc('balanceOf', [ROUTER]) },
        'approve(router, 0) on a token not on the list': { to: FAKE_TOKEN, data: enc('approve', [ROUTER, 0n]) },
        'plain ETH to self': { to: null },
      };
      for (const [name, tx] of Object.entries(cases)) {
        const r = rig(); pause(r); if (tx.to === null) tx.to = r.svc.walletAddress('bot');
        await assert.rejects(() => send(r, tx), () => true, name);
        assert.strictEqual(r.sent.length, 0, name); assert.strictEqual(r.signed.length, 0, name);
        assert.strictEqual(r.audit().filter(x => x.action === 'SEND_TX' || x.action === 'FIREWALL_REFUSED').pop().params.pausePassed, undefined, name);
      }
    });
    it('the pause refusal itself (not only the firewall) stops approve(router, 1), and approve(router, 0) is the only one that gets through', async () => {
      const r = rig(); pause(r);
      await assert.rejects(() => send(r, { to: USDC, data: enc('approve', [ROUTER, 1n]) }), PAUSED);
      assert.strictEqual(r.sent.length, 0);
    });
    it('the second pause check also lets the revoke through: paused while signing, still sent', async () => {
      const r = rig({ onSign: () => pause(r) });
      const out = await send(r, { to: USDC, data: enc('approve', [ROUTER, 0n]) });
      assert.strictEqual(out.ok, true); assert.strictEqual(r.sent.length, 1);
      const r2 = rig({ onSign: () => pause(r2) });
      await assert.rejects(() => send(r2, { to: USDC, data: enc('approve', [ROUTER, 7n]) }), PAUSED); assert.strictEqual(r2.sent.length, 0);
    });
    it('the token is deactivated and the wallet paused while signing: the exemption is recomputed, refused as paused, nothing sent', async () => {
      const r = rig({ onSign: () => { r.svc.firewall.deactivate({ address: USDC, chainId: 8453, reason: 'test' }, PASS); pause(r); } });
      await assert.rejects(() => send(r, { to: USDC, data: enc('approve', [ROUTER, 0n]) }), PAUSED);
      assert.strictEqual(r.sent.length, 0);
    });
    it('a forged _meta.pausePassed does not survive on a firewall-refused row', async () => {
      const r = rig();
      await assert.rejects(() => send(r, { to: FAKE_TOKEN, data: enc('approve', [ROUTER, 0n]), _meta: { pausePassed: 'revoke' } }), () => true);
      const rows = r.audit().filter(x => x.action === 'FIREWALL_REFUSED'); assert.ok(rows.length);
      for (const row of rows) assert.strictEqual(row.params.pausePassed, undefined);
    });
  });
}

describe('pause revoke exception: the helper and the firewall', () => {
  it('isPauseExemptRevoke decides from the transaction alone', () => {
    const r = rig(), net = r.net, ok = enc('approve', [ROUTER, 0n]);
    assert.strictEqual(r.svc.isPauseExemptRevoke({ net, to: USDC, value: 0n, data: ok }), true);
    assert.strictEqual(r.svc.isPauseExemptRevoke({ net, to: USDC.toLowerCase(), value: 0n, data: ok }), true);
    for (const t of [{ to: USDC, value: 1n, data: ok }, { to: USDC, value: 0n, data: ok + '00' }, { to: USDC, value: 0n, data: ok.slice(0, -2) }, { to: USDC, value: 0n, data: enc('approve', [ROUTER, 1n]) },
      { to: USDC, value: 0n, data: enc('transfer', [ROUTER, 0n]) }, { to: USDC, value: 0n, data: '0x' }, { to: USDC, value: 0n, data: undefined }, { to: USDC, value: '0', data: ok },
      { to: FAKE_TOKEN, value: 0n, data: ok }, { to: ROUTER, value: 0n, data: ok }, { to: USDC, value: 0n, data: 'not hex' }]) assert.strictEqual(r.svc.isPauseExemptRevoke({ net, ...t }), false, JSON.stringify(t, (k, v) => typeof v === 'bigint' ? String(v) : v));
  });
  it('a deactivated token entry is not a listed token', () => {
    const r = rig(); assert.strictEqual(r.svc.firewall.isListedToken(8453, USDC), true); assert.strictEqual(r.svc.firewall.isListedToken(8453, ROUTER), false);
    r.svc.firewall.deactivate({ address: USDC, chainId: 8453, reason: 'test' }, PASS);
    assert.strictEqual(r.svc.firewall.isListedToken(8453, USDC), false);
  });
});

describe('pause revoke exception: the swap path', () => {
  it('paused after the approval is sent: the swap is refused, the revoke goes through, and the result says set back to 0', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 1) r.svc.setPaused(true); return 'success'; } });
    await assert.rejects(() => r.svc.swap({ agent: 'trader', wallet: 'bot', tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '2.5' }),
      e => (PAUSED.test(e.message) && e.message.includes(`The approval was set back to 0 (transaction ${H(2)})`) && !/STILL SET/.test(e.message)) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 2); assert.ok(r.sent.every(t => t.to === USDC), 'the swap was never sent');
    assert.deepStrictEqual(viem.decodeFunctionData({ abi: viem.erc20Abi, data: r.sent[1].data }).args, [ROUTER, 0n]);
    assert.strictEqual(r.audit().filter(x => x.action === 'SEND_TX' && x.params.step === 'revoke approval').pop().params.pausePassed, 'revoke');
  });
  it('same with a per-wallet pause', async () => {
    const r = rig({ onSend: (tx, n) => { if (n === 1) r.svc.setPaused(true, 'owner', 'bot'); return 'success'; } });
    await assert.rejects(() => r.svc.swap({ agent: 'trader', wallet: 'bot', tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '2.5' }), e => (PAUSED.test(e.message) && /set back to 0/.test(e.message)) || assert.fail(e.message));
    assert.strictEqual(r.sent.length, 2);
  });
});
