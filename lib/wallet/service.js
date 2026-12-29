'use strict';

/**
 * service.js — on-chain wallet operations for the hub's trading agent.
 *
 * Owner's risk model: losses are capped by what each wallet holds, and (since
 * 2026-09-22) by the SIGNING FIREWALL in lib/wallet/firewall.js: every transaction,
 * dry run or not, must pay an allow-listed strategy contract with calldata whose
 * recipients are the wallet itself, or send plain ETH to the owner (settings.walletOwner)
 * or the wallet itself. Nothing else is simulated, let alone signed. There are no
 * spend limits; the agent decides sizes on its own. What this layer adds is the
 * machinery that stops money being lost to MISTAKES rather than to decisions:
 *
 *   - firewall first: `to` in the address book, calldata decoded, recipients checked
 *   - simulate first: every transaction is eth_call'd and gas-estimated from the
 *     wallet's address before signing; one that would revert is refused
 *   - dryRun: do everything except sign and broadcast (paper trading)
 *   - swaps go through one DEX aggregator, with a slippage cap, exact-amount token
 *     approvals, and a PINNED router address (a compromised API cannot redirect funds)
 *   - a pause switch that blocks every broadcast
 *   - an append-only audit log of every request, exportable as CSV
 *   - an alert when a wallet's balance drops without the hub having sent anything
 *     (the sign of a leaked key: refilling that wallet would just refill the thief)
 *
 * Private keys never leave lib/wallet/keystore.js except inside withPrivateKey().
 */

const fs = require('fs');
const path = require('path');
const { Firewall, FirewallError, OWNER } = require('./firewall');

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const NETWORKS = {
  base: {
    chainId: 8453, name: 'Base', explorer: 'https://basescan.org',
    rpcs: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
    aggregator: { api: 'https://aggregator-api.kyberswap.com/base/api/v1', router: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5' },
    tokens: { ETH: NATIVE, WETH: '0x4200000000000000000000000000000000000006', USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
              USDBC: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', DAI: '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', CBBTC: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf' },
  },
  'base-sepolia': {
    chainId: 84532, name: 'Base Sepolia (testnet)', explorer: 'https://sepolia.basescan.org',
    rpcs: ['https://sepolia.base.org'], aggregator: null,
    tokens: { ETH: NATIVE, WETH: '0x4200000000000000000000000000000000000006' },
  },
  // Hyperliquid's bridge chain: withdrawals from the exchange arrive here as USDC. No swaps in v1.
  arbitrum: {
    chainId: 42161, name: 'Arbitrum One (real money)', explorer: 'https://arbiscan.io',
    rpcs: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'], aggregator: null,
    tokens: { ETH: NATIVE, WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', USDCE: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8' },
  },
  // Recovery only: funds sent to a wallet's address on Zora by mistake. No swaps; bridge them to Base.
  zora: {
    chainId: 7777777, name: 'Zora (recovery only, real money)', explorer: 'https://explorer.zora.energy',
    rpcs: ['https://rpc.zora.energy'], aggregator: null,
    tokens: { ETH: NATIVE },
  },
};
const VIEM_CHAINS = { base: 'base', 'base-sepolia': 'baseSepolia', zora: 'zora', arbitrum: 'arbitrum' };
const DEFAULT_SLIPPAGE_BPS = 50;      // 0.5%
const MAX_SLIPPAGE_BPS = 2000;        // refuse obviously fat-fingered values (20%)
const ALLOWANCE_WAIT_MS = 15000;      // how long to wait for the node to show a fresh approval
const ALLOWANCE_DOUBT_MS = 60000;     // how long after this wallet's own approve, revoke or spend an allowance read, and a node's transaction count, may still be old
const ALLOWANCE_POLL_MS = 500;        // pause between allowance reads
const SPEND_TRIES = 6;                // simulations of the send that spends a fresh approval (the 1st plus 5 retries, 15 s of pauses); a live node was seen about 4 s behind its own allowance read
const SPEND_RETRY_MS = 3000;          // pause between those tries (same pause as the Hyperliquid deposit)
// A simulation that failed for one of these reasons will fail again: trying it again only costs time (a crash exit needs a new quote at once).
const NOT_A_LAG = /return amount|min(imum)? ?return|slippage|insufficient[_ ]output|too little received|expired|deadline|under-funded|insufficient funds/i;
/** May this failure be a node that does not show the approval yet? Only a failed simulation (nothing was sent), and not for a reason that will not change. */
const mayBeLag = (e) => { const msg = String((e && e.message) || ''); return !!e && e.broadcastAttempted !== true && msg.startsWith('Simulation failed') && !NOT_A_LAG.test(msg); };
// KyberSwap's /route/build rounds minReturnAmount a few wei BELOW the exact quote*(10000-bps)/10000 (seen 1 wei low on
// every live Base build: 363319356924986 vs exact 363319356924987). One extra bps of tolerance absorbs that rounding;
// a build that lowers minReturnAmount by more than a rounding unit is still refused.
const FLOOR_TOLERANCE_BPS = 1;
// Open-wallet rules (tier 'open'): the selectors that are decoded, and the ones refused outright.
const OPEN_SELECTORS = { '0xa9059cbb': 'transfer', '0x23b872dd': 'transferFrom', '0x095ea7b3': 'approve', '0x39509351': 'increaseAllowance', '0xa22cb465': 'setApprovalForAll' };
const OPEN_REFUSED_SELECTORS = { '0xd505accf': 'permit (ERC-2612)', '0x87517c45': 'Permit2 approve', '0x2b67b570': 'Permit2 permit', '0x2a2d80d1': 'Permit2 permit (batch)' };
const OPEN_APPROVAL_ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'increaseAllowance', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'addedValue', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'setApprovalForAll', stateMutability: 'nonpayable', inputs: [{ name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }], outputs: [] },
];
const OUTFLOW_GRACE_MS = 10 * 60 * 1000;

/** Flag an error from the broadcast step: broadcastAttempted + the locally computed tx hash. A thrown value that cannot carry properties (primitive, frozen) is wrapped in an Error with { cause }. */
function markBroadcast(err, txHash) {
  const set = o => { o.broadcastAttempted = true; o.txHash = txHash; return o; };
  if (err && typeof err === 'object' && Object.isExtensible(err)) { try { return set(err); } catch { /* fall through to wrapping */ } }
  const msg = err && typeof err === 'object' && err.message ? String(err.message) : String(err);
  return set(new Error(msg, { cause: err }));
}

/** Reject with 'no answer from the node in time' when `promise` has not settled after `ms`. The timer is always cleared; a late rejection is swallowed. */
function within(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer from the node in time')), ms);
    Promise.resolve(promise).then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

function viemClients(netKey) {
  const viem = require('viem'); const chains = require('viem/chains'); const { privateKeyToAccount } = require('viem/accounts');
  const net = NETWORKS[netKey]; const chain = chains[VIEM_CHAINS[netKey]];
  const transport = viem.fallback(net.rpcs.map(u => viem.http(u, { timeout: 15000, retryCount: 2 })));
  const pub = viem.createPublicClient({ chain, transport });
  return { public: pub, walletFor: pk => viem.createWalletClient({ account: privateKeyToAccount(pk), chain, transport }) };
}

class WalletService {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {import('./keystore').Keystore} o.keystore
   * @param {(net:string)=>{public:any, walletFor:(pk:string)=>any}} [o.clientFactory]  injectable for tests
   * @param {Function} [o.fetchImpl]
   * @param {(ms:number)=>Promise<void>} [o.sleep]  pause between allowance reads / spend retries; injectable for tests
   */
  constructor({ dataDir, keystore, clientFactory = viemClients, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms)), firewall } = {}) {
    this.dataDir = dataDir; this.keystore = keystore; this.fetch = fetchImpl; this.now = now; this.sleep = sleep;
    this._clientFactory = clientFactory; this._clients = {};
    this.auditFile = path.join(dataDir, 'wallet-audit.jsonl');
    this.stateFile = path.join(dataDir, 'wallet-state.json');
    this.allowlistFile = path.join(dataDir, 'wallet-allowlist.json');
    this.firewall = firewall || new Firewall({ file: this.allowlistFile, keystore, now });
    this._decimals = new Map(); this._lastHubTx = new Map(); this._snapshot = new Map(); this.alerts = [];
    this._allowanceTouched = new Map(); this._nonceFloor = new Map();
  }

  // ── plumbing ──
  net(key = 'base') { const k = String(key || 'base').toLowerCase(); if (!NETWORKS[k]) throw new Error(`Unknown network "${key}". Use one of: ${Object.keys(NETWORKS).join(', ')}.`); return { key: k, ...NETWORKS[k] }; }
  clients(key) { return this._clients[key] || (this._clients[key] = this._clientFactory(key)); }
  _state() { let s = { paused: false }; try { s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { /* fresh */ } if (!s.wallets || typeof s.wallets !== 'object') s.wallets = {}; return s; }
  /** Global pause, or the named wallet's own pause. No wallet name: the global switch only. */
  isPaused(wallet = null) { const s = this._state(); return !!s.paused || !!(wallet && s.wallets[wallet] && s.wallets[wallet].paused); }
  pausedWallets() { const s = this._state(); return Object.keys(s.wallets).filter(n => s.wallets[n] && s.wallets[n].paused); }
  /** Pause or resume everything (wallet = null) or one wallet by name. */
  setPaused(paused, by = 'owner', wallet = null) {
    const s = this._state(); const at = new Date(this.now()).toISOString();
    if (wallet) { this.walletAddress(wallet); s.wallets[wallet] = { paused: !!paused, at, by }; }
    else { s.paused = !!paused; s.at = at; s.by = by; }
    fs.mkdirSync(this.dataDir, { recursive: true }); fs.writeFileSync(this.stateFile, JSON.stringify(s));
    this.audit(by, paused ? 'PAUSE' : 'RESUME', wallet ? { wallet } : {}, { ok: true }); return !!paused;
  }

  audit(agent, action, params, result) {
    const row = { ts: new Date(this.now()).toISOString(), agent: agent || 'unknown', action, params, ...result };
    try { fs.mkdirSync(this.dataDir, { recursive: true }); fs.appendFileSync(this.auditFile, JSON.stringify(row, (k, v) => typeof v === 'bigint' ? v.toString() : v) + '\n', { mode: 0o600 }); } catch { /* an audit failure must not break trading or hide the original error */ }
    return row;
  }
  auditCsv() {
    let rows = []; try { rows = fs.readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { /* none yet */ }
    const cols = ['ts', 'agent', 'action', 'network', 'wallet', 'ok', 'dryRun', 'txHash', 'status', 'tokenIn', 'amountIn', 'tokenOut', 'amountOut', 'feeEth', 'to', 'valueEth', 'error'];
    const cell = v => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return [cols.join(',')].concat(rows.map(r => cols.map(c => cell(r[c] !== undefined ? r[c] : (r.params || {})[c])).join(','))).join('\n') + '\n';
  }

  resolveToken(net, t) {
    const viem = require('viem'); const s = String(t || '').trim();
    if (!s) throw new Error('Token is required (symbol or 0x address).');
    if (net.tokens[s.toUpperCase()]) return net.tokens[s.toUpperCase()];
    if (viem.isAddress(s)) return viem.getAddress(s);
    throw new Error(`Unknown token "${t}" on ${net.name}. Known symbols: ${Object.keys(net.tokens).join(', ')}. Any other token: pass its 0x contract address.`);
  }
  async decimals(net, token) {
    if (token === NATIVE) return 18;
    const k = net.key + ':' + token; if (this._decimals.has(k)) return this._decimals.get(k);
    const d = Number(await this.clients(net.key).public.readContract({ address: token, abi: require('viem').erc20Abi, functionName: 'decimals' }));
    this._decimals.set(k, d); return d;
  }
  walletAddress(name) { return this.walletInfo(name).address; }
  /** The keystore's view of a wallet: { name, address, tier ('guarded' | 'open'), fundingCapUsd, tierVerified, ... }. */
  walletInfo(name) { const w = this.keystore.list().find(x => x.name === name); if (!w) throw new Error(`No wallet named "${name}". Wallets: ${this.keystore.list().map(x => x.name).join(', ') || '(none yet: the owner creates them in the Wallet panel)'}.`); return w; }
  /** The keystore wallet that owns `address`, if any (any tier). */
  _walletAt(address) { const a = String(address || '').toLowerCase(); return this.keystore.list().find(w => String(w.address).toLowerCase() === a) || null; }

  // ── open wallets: no signing firewall, only the theft primitives are checked ──
  /**
   * The rules for a wallet of tier 'open'. Synchronous except for the "contract with code" test.
   * Refuses (FirewallError) when: plain ETH goes anywhere but the owner or a keystore wallet;
   * an ERC-20 transfer/transferFrom pays anyone but the owner or a keystore wallet; an approval
   * (approve / increaseAllowance / setApprovalForAll) names a spender that is not an active,
   * verified address-book router or executor on that chain; the calldata is a permit / Permit2
   * call; or ETH rides along a call to an address without code. Everything else is allowed.
   */
  async _checkOpen({ net, wallet, from, to, value = 0n, data } = {}) {
    const viem = require('viem');
    const no = why => { throw new FirewallError(`open wallet "${wallet}": ${why}`); };
    const lc = a => String(a || '').toLowerCase();
    const hex = data === undefined || data === null ? '' : String(data);
    if (hex && !/^0x[0-9a-fA-F]*$/.test(hex)) no('calldata is not valid hex');
    const bytes = hex.replace(/^0x/, ''); if (bytes.length % 2) no('calldata has an odd number of hex digits');
    const trusted = a => (!!OWNER && lc(a) === lc(OWNER)) || !!this._walletAt(a);
    const who = a => lc(a) === lc(OWNER) ? 'the owner' : (this._walletAt(a) || {}).name ? `keystore wallet "${this._walletAt(a).name}"` : a;
    if (!bytes.length) {
      if (!trusted(to)) no(`plain ETH may only go to the owner (${OWNER}) or another wallet in this keystore, not to ${to}.`);
      return { rule: 'open:eth-to-' + (lc(to) === lc(OWNER) ? 'owner' : 'keystore') };
    }
    const sel = ('0x' + bytes.slice(0, 8)).toLowerCase();
    const dec = abi => { try { return viem.decodeFunctionData({ abi, data: hex }); } catch (e) { no(`calldata for ${OPEN_SELECTORS[sel]} could not be decoded: ${e.shortMessage || e.message}`); } };
    if (sel === '0xa9059cbb' || sel === '0x23b872dd') {                       // transfer(to,amount) / transferFrom(from,to,amount)
      const d = dec(viem.erc20Abi); const recipient = sel === '0xa9059cbb' ? d.args[0] : d.args[1];
      if (!trusted(recipient)) no(`ERC-20 ${d.functionName} may only pay the owner (${OWNER}) or another wallet in this keystore, not ${recipient}.`);
      return { rule: `open:${d.functionName}-to-${lc(recipient) === lc(OWNER) ? 'owner' : 'keystore'}`, recipient, token: to, amount: d.args[d.args.length - 1] };
    }
    if (sel === '0x095ea7b3' || sel === '0x39509351' || sel === '0xa22cb465') { // approve / increaseAllowance / setApprovalForAll
      const d = dec(OPEN_APPROVAL_ABI); const spender = d.args[0];
      const e = this.firewall.book().find(x => x.active && x.verified !== 'locked' && lc(x.address) === lc(spender) && String(x.chainId) === String(net.chainId));
      if (!e || !['router', 'executor'].includes(e.role)) no(`${d.functionName} spender ${spender} is not an allow-listed router or executor on ${net.name}${e ? ` (it is listed as ${e.role})` : ''}. Add it to the address book with role router or executor first.`);
      return { rule: `open:${d.functionName}-${e.role}`, spender, label: e.label };
    }
    if (OPEN_REFUSED_SELECTORS[sel]) no(`${OPEN_REFUSED_SELECTORS[sel]} is refused for open wallets for now (signature-based approvals).`);
    const val = BigInt(value || 0);
    if (val > 0n && !trusted(to)) {
      let code = '0x'; try { code = (await this.clients(net.key).public.getCode({ address: viem.getAddress(to) })) || '0x'; } catch (e) { no(`could not check whether ${to} is a contract (${e.shortMessage || e.message}); ETH value only goes to contracts with code.`); }
      if (code === '0x' || code.length < 4) no(`ETH value may only ride along a call to a contract with code; ${to} has none (so this would be a plain payment to ${who(to)}).`);
    }
    return { rule: 'open:any-call', selector: sel };
  }
  /**
   * Funding cap: a guarded wallet paying an open wallet (plain ETH, or an ERC-20 transfer) may not
   * push the open wallet's ETH + USDC holdings above the cap the owner set at its creation. Money
   * the open wallet makes may sit above the cap; only inbound funding is capped.
   */
  async _checkFundingCap({ net, from, fromInfo, to, value = 0n, data } = {}) {
    const viem = require('viem');
    const hex = data === undefined || data === null ? '' : String(data); const bytes = hex.replace(/^0x/, '');
    let recipient = null, token = null, amount = 0n;
    if (!bytes.length) { recipient = to; token = NATIVE; amount = BigInt(value || 0); }
    else {
      const sel = ('0x' + bytes.slice(0, 8)).toLowerCase();
      if (sel !== '0xa9059cbb' && sel !== '0x23b872dd') return null;
      let d; try { d = viem.decodeFunctionData({ abi: viem.erc20Abi, data: hex }); } catch { return null; }
      recipient = sel === '0xa9059cbb' ? d.args[0] : d.args[1]; token = viem.getAddress(to); amount = BigInt(d.args[d.args.length - 1]);
    }
    const target = this._walletAt(recipient);
    if (!target || target.tier !== 'open' || amount <= 0n) return null;
    const cap = Number(target.fundingCapUsd);
    const no = why => { throw new FirewallError(`funding cap: ${why}`); };
    const usdc = net.tokens.USDC ? viem.getAddress(net.tokens.USDC) : null;
    const usdOf = async (tok, raw) => {
      if (raw <= 0n) return 0;
      if (usdc && tok === usdc) return Number(viem.formatUnits(raw, 6));
      const q = await this._usdQuote(net, tok, raw);
      if (typeof q !== 'number' || !(q >= 0)) no(`cannot value ${viem.formatUnits(raw, await this.decimals(net, tok))} of ${tok === NATIVE ? 'ETH' : tok} in USD on ${net.name}, so the transfer into open wallet "${target.name}" (cap $${cap}) is refused.`);
      return q;
    };
    const pub = this.clients(net.key).public;
    const inbound = await usdOf(token, amount);
    const held = await usdOf(NATIVE, await pub.getBalance({ address: target.address }))
      + (usdc ? await usdOf(usdc, await pub.readContract({ address: usdc, abi: viem.erc20Abi, functionName: 'balanceOf', args: [target.address] }).catch(() => 0n)) : 0);
    const after = held + inbound;
    if (after > cap + 1e-9) no(`open wallet "${target.name}" would hold about $${after.toFixed(2)} after this transfer (holds ~$${held.toFixed(2)}, receiving ~$${inbound.toFixed(2)}), above its funding cap of $${cap}. Send less, or create a new open wallet with a higher cap.`);
    return { rule: 'funding-cap', target: target.name, fundingCapUsd: cap, heldUsd: +held.toFixed(2), inboundUsd: +inbound.toFixed(2) };
  }
  /** USD value of `raw` units of `token` via the aggregator's quote (base's aggregator when this network has none: ETH is ETH). */
  async _usdQuote(net, token, raw) {
    const viem = require('viem');
    const qnet = net.aggregator ? net : this.net('base');
    const tin = token === NATIVE ? NATIVE : token, tout = qnet.tokens.USDC;
    if (!tout || tin === tout) return null;
    try { const d = await this._agg(qnet, `/routes?tokenIn=${tin}&tokenOut=${tout}&amountIn=${raw}`); const u = Number(d.routeSummary.amountInUsd); return Number.isFinite(u) ? u : null; }
    catch { return null; }
  }

  // ── reads ──
  status() {
    const pw = new Set(this.pausedWallets());
    return { keystore: { exists: this.keystore.exists(), unlocked: this.keystore.isUnlocked(), backupDir: this.keystore.backupDir || null, lastBackup: this.keystore.lastBackup ? this.keystore.lastBackup() : null }, paused: this.isPaused(), pausedWallets: [...pw],
             wallets: this.keystore.list().map(w => ({ ...w, paused: pw.has(w.name), ...(w.tier === 'open' ? { warning: 'OPEN: no signing firewall' } : {}) })),
             networks: Object.fromEntries(Object.entries(NETWORKS).map(([k, n]) => [k, { chainId: n.chainId, name: n.name, swaps: !!n.aggregator, tokens: Object.keys(n.tokens) }])), alerts: this.alerts.slice(-10) };
  }
  async balances({ wallet, tokens = [], network } = {}) {
    const viem = require('viem'); const net = this.net(network); const info = this.walletInfo(wallet); const address = info.address; const pub = this.clients(net.key).public;
    const out = { wallet, address, tier: info.tier, fundingCapUsd: info.fundingCapUsd, ...(info.tier === 'open' ? { warning: 'OPEN: no signing firewall' } : {}), paused: this.isPaused(wallet), network: net.key, balances: {} };
    out.balances.ETH = viem.formatEther(await pub.getBalance({ address }));
    const list = tokens.length ? tokens : Object.keys(net.tokens).filter(s => s !== 'ETH');
    for (const t of list) {
      const token = this.resolveToken(net, t); if (token === NATIVE) continue;
      try { const [raw, dec] = await Promise.all([pub.readContract({ address: token, abi: viem.erc20Abi, functionName: 'balanceOf', args: [address] }), this.decimals(net, token)]); out.balances[String(t).toUpperCase().startsWith('0X') ? token : String(t).toUpperCase()] = viem.formatUnits(raw, dec); }
      catch (e) { out.balances[t] = `error: ${e.shortMessage || e.message}`; }
    }
    return out;
  }
  _abi(abi) { const viem = require('viem'); if (!abi) throw new Error('abi is required: an array of human-readable signatures, e.g. ["function balanceOf(address) view returns (uint256)"], or a JSON ABI.'); return (Array.isArray(abi) && typeof abi[0] === 'string') ? viem.parseAbi(abi) : abi; }
  async readContract({ address, abi, functionName, args = [], network } = {}) {
    const net = this.net(network); const viem = require('viem');
    if (!viem.isAddress(String(address || ''))) throw new Error('address must be a 0x contract address.');
    const r = await this.clients(net.key).public.readContract({ address: viem.getAddress(address), abi: this._abi(abi), functionName, args });
    return JSON.parse(JSON.stringify({ result: r }, (k, v) => typeof v === 'bigint' ? v.toString() : v));
  }

  // ── writes ──
  /**
   * Send any transaction. Either raw `data`, or `abi` + `functionName` + `args`.
   * value: ETH as a decimal string ("0.01"). simulate defaults true; dryRun defaults false.
   * beforeBroadcast (hub code only, never a tool argument): asked once everything is signed; what it throws goes straight out and nothing is sent.
   */
  async sendTransaction({ agent, wallet, to, value = '0', data, abi, functionName, args = [], network, dryRun = false, simulate = true, _meta = {} } = {}, beforeBroadcast = () => {}) {
    const viem = require('viem'); const net = this.net(network); const from = this.walletAddress(wallet);
    const params = { network: net.key, wallet, to, valueEth: String(value), functionName: functionName || null, dryRun: !!dryRun, ..._meta };
    delete params.pausePassed; // never trusted from the caller; set below only when the exemption applies
    try {
      if (!viem.isAddress(String(to || ''))) throw new Error('"to" must be a 0x address.');
      const callData = data || (functionName ? viem.encodeFunctionData({ abi: this._abi(abi), functionName, args }) : undefined);
      const tx = { account: from, to: viem.getAddress(to), value: viem.parseEther(String(value || '0')), data: callData };
      // Signing firewall: before simulation, dry run or not. A refusal is audited under its own action.
      // A guarded wallet runs the full firewall (unchanged). An open wallet runs only the theft-primitive
      // checks; a guarded wallet paying an open one is also held to that open wallet's funding cap.
      await this._firewallCheck({ net, wallet, from, to: tx.to, value: tx.value, data: callData }, params);
      const pub = this.clients(net.key).public;
      let gas = null, feeEth = null;
      if (simulate || dryRun) {
        try { await pub.call(tx); gas = await pub.estimateGas(tx); }
        catch (e) {
          // The commonest cause by far is an under-funded wallet, and RPCs describe it badly. Say what it holds.
          let held = ''; try { const b = await pub.getBalance({ address: from }); held = ` The wallet holds ${viem.formatEther(b)} ETH and this transaction sends ${viem.formatEther(tx.value)} ETH plus gas` + (b <= tx.value ? ': it is under-funded.' : '.'); } catch { /* advisory */ }
          throw new Error(`Simulation failed, so nothing was sent: ${e.shortMessage || e.message}.${held}`);
        }
        try { const price = await pub.getGasPrice(); feeEth = viem.formatEther(gas * price); } catch { /* fee estimate is advisory */ }
      }
      if (dryRun) return this._done(agent, 'SEND_TX', params, { ok: true, dryRun: true, simulated: true, gasEstimate: gas && gas.toString(), feeEth, note: 'Dry run: simulated successfully against live chain state; NOT signed or broadcast.' });
      const pauseExempt = this.isPauseExemptRevoke({ net, to: tx.to, value: tx.value, data: tx.data });
      if (pauseExempt) params.pausePassed = 'revoke'; else delete params.pausePassed;
      if (!pauseExempt && this.isPaused(wallet)) throw new Error(`Trading is PAUSED by the owner${this.isPaused() ? '' : ` for wallet "${wallet}"`}. Dry runs still work; nothing can be broadcast until it is resumed.`);
      // Prepare (pending-nonce lookup, gas, chain id, fees) and sign are NOT broadcast: an error there means nothing reached the network.
      // BROADCAST BOUNDARY: only sendRawTransaction below hands anything to the RPC. An error from it may have reached the network, so it is
      // marked broadcastAttempted (swap() uses it to decide whether an approval's outcome is unknown) and carries the locally computed hash.
      let usedNonce = null;
      const hash = await this.keystore.withPrivateKey(wallet, async pk => {
        const wc = this.clients(net.key).walletFor(pk);
        const prepared = await wc.prepareTransactionRequest({ to: tx.to, value: tx.value, data: tx.data, ...(gas ? { gas: gas * 12n / 10n } : {}) });
        // A transaction with a receipt has used its nonce, so the next one is higher whatever a lagging node says. Only confirmed transactions
        // count (a dropped one must not leave a gap), and only for a short time (a chain reorganisation).
        const floor = this._nonceFloor.get(`${net.key}:${from.toLowerCase()}`);
        if (floor && this.now() - floor.at >= 0 && this.now() - floor.at < ALLOWANCE_DOUBT_MS && Number(prepared.nonce) < floor.nonce) prepared.nonce = floor.nonce;
        usedNonce = Number(prepared.nonce);
        const serializedTransaction = await wc.signTransaction(prepared);
        const localHash = viem.keccak256(serializedTransaction);
        await beforeBroadcast();   // before the pause recheck, which stays the last thing before the broadcast
        // Recheck the pause right before the broadcast: the owner may have paused while preparing/signing. Same refusal as above; nothing sent, no flag.
        // The exemption is recomputed here too: the token may have been deactivated while signing.
        if (!this.isPauseExemptRevoke({ net, to: tx.to, value: tx.value, data: tx.data }) && this.isPaused(wallet)) throw new Error(`Trading is PAUSED by the owner${this.isPaused() ? '' : ` for wallet "${wallet}"`}. Dry runs still work; nothing can be broadcast until it is resumed.`);
        this._touchAllowances(net.key, from, tx, localHash, usedNonce);
        try { await wc.sendRawTransaction({ serializedTransaction }); return localHash; }
        catch (se) { throw markBroadcast(se, localHash); }
      });
      this._lastHubTx.set(from.toLowerCase(), this.now());
      let receipt = null, replacedReason = null, replacement = null;
      try { receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90000, onReplaced: r => { replacedReason = r && r.reason; replacement = r && r.transaction; } }); } catch { /* still pending: report the hash */ }
      let minedHash = hash;
      if (receipt) {
        // What was mined instead may change allowances too (the owner revoked from another app with the same key): remember that transaction's effects.
        if (replacement && replacement.hash && String(replacement.hash).toLowerCase() === String(receipt.transactionHash).toLowerCase())
          this._touchAllowances(net.key, from, { to: replacement.to, data: replacement.input }, replacement.hash, usedNonce);
        this._settleAllowances(net.key, from, hash, usedNonce);
        if (Number.isSafeInteger(usedNonce)) {
          const fk = `${net.key}:${from.toLowerCase()}`; const old = this._nonceFloor.get(fk); const t = this.now();
          if (!(old && old.nonce > usedNonce + 1 && t - old.at >= 0 && t - old.at < ALLOWANCE_DOUBT_MS)) this._nonceFloor.set(fk, { nonce: usedNonce + 1, at: t });
        }
        // The receipt of a replaced transaction is the replacement's: the nonce is used either way. Our own repricing (same to, value, data)
        // did what we meant; a cancellation or any other replacement did not, so the caller must treat the outcome as unknown.
        if (typeof receipt.transactionHash === 'string' && receipt.transactionHash.toLowerCase() !== String(hash).toLowerCase()) {
          if (replacedReason === 'repriced') minedHash = receipt.transactionHash;
          else throw markBroadcast(new Error(`Transaction ${hash} was replaced by ${receipt.transactionHash}, so what it was meant to do did not happen or is not known.`), hash);
        }
      }
      const status = receipt ? receipt.status : 'pending';
      return this._done(agent, 'SEND_TX', params, { ok: status !== 'reverted', txHash: minedHash, status, gasUsed: receipt && receipt.gasUsed.toString(), feeEth, explorer: `${net.explorer}/tx/${minedHash}`,
        ...(status === 'reverted' ? { error: 'Transaction was mined but REVERTED on-chain (state changed between simulation and inclusion). Gas was spent.' } : {}) });
    } catch (e) {
      this.audit(agent, e instanceof FirewallError ? 'FIREWALL_REFUSED' : 'SEND_TX', params, { ok: false, error: e.message }); throw e;
    }
  }
  /** The keys (lower case) a transaction may change allowances for: `${netKey}:${from}:${token}:${spender}`. */
  _touchKeys(netKey, from, tx) {
    const data = String((tx && tx.data) || ''); const keys = [];
    if (data.length < 10 || !tx.to) return keys;
    const base = `${netKey}:${from}:`;
    keys.push(`${base}*:${tx.to}`.toLowerCase());                     // a call to a contract may spend any allowance given to it
    const sel = data.slice(0, 10).toLowerCase();
    if ((sel === '0x095ea7b3' || sel === '0x39509351' || sel === '0xa457c2d7') && data.length >= 74) keys.push(`${base}${tx.to}:0x${data.slice(34, 74)}`.toLowerCase());
    return keys;
  }
  /** Called right before the broadcast: every key this transaction may change remembers it as pending (hash -> nonce). */
  _touchAllowances(netKey, from, tx, hash, nonce) {
    for (const k of this._touchKeys(netKey, from, tx)) {
      let e = this._allowanceTouched.get(k); if (!e) { e = { at: 0, pending: new Map() }; this._allowanceTouched.set(k, e); }
      e.pending.set(hash, nonce); e.at = this.now();
    }
  }
  /**
   * A receipt came for `nonce`. A confirmed nonce decides every earlier one of the same account (mined or replaced), but says nothing about a
   * later one that is still pending. Applies to every entry of this network and wallet, whatever contract the confirmed transaction called.
   */
  _settleAllowances(netKey, from, hash, nonce) {
    const prefix = `${netKey}:${from}:`.toLowerCase();   // the colon keeps one network key from matching another that starts with it
    for (const [k, e] of this._allowanceTouched) {
      if (!k.startsWith(prefix)) continue;
      let removed = false;
      for (const [h, n] of [...e.pending]) if (h === hash || (Number.isSafeInteger(nonce) && Number.isSafeInteger(n) && n <= nonce)) { e.pending.delete(h); removed = true; }
      if (removed) e.at = this.now();
    }
  }
  /**
   * After this wallet's own transaction a lagging node can still show the allowance from before it. True when this wallet sent a transaction
   * that may have changed the allowance of `token` for `spender` (or called `spender`, which may spend it) and no receipt has settled it yet
   * (pending.size > 0: it may still be mined), or the entry is younger than ALLOWANCE_DOUBT_MS (a clock that went backwards counts as young).
   * The memory is this process's own, so after a restart the read is trusted again. Being wrong costs one extra exact approval; trusting an old read costs a failed swap and its gas.
   */
  allowanceInDoubt({ network, token, owner, spender }) {
    const net = this.net(network); const t = this.now();
    for (const k of [`${net.key}:${owner}:${token}:${spender}`, `${net.key}:${owner}:*:${spender}`]) {
      const e = this._allowanceTouched.get(k.toLowerCase());
      if (e && (e.pending.size > 0 || t - e.at < ALLOWANCE_DOUBT_MS)) return true;   // negative t - e.at (clock went back) is < the limit: young
    }
    return false;
  }
  /**
   * After an approval's receipt: ask the node the next simulation uses (the same client) until it shows the allowance. A receipt can come
   * from a node that is a block ahead. First read at once (no delay when there is no lag), then every ALLOWANCE_POLL_MS, at most ALLOWANCE_WAIT_MS.
   * A failed read counts as "not there yet". Reads only; never throws for the node's answers. -> { ok, polls, waitedMs, seen, error }
   */
  async waitForAllowance({ network, token, owner, spender, amount }) {
    const viem = require('viem'); const net = this.net(network); const pub = this.clients(net.key).public;
    const need = BigInt(amount); const start = this.now(); const maxReads = ALLOWANCE_WAIT_MS / ALLOWANCE_POLL_MS + 1;
    let polls = 0, seen = null, error = null;
    const result = ok => ({ ok, polls, waitedMs: this.now() - start, seen, error });
    for (;;) {
      const left = ALLOWANCE_WAIT_MS - (this.now() - start);
      polls++;
      try {
        const answer = await within(pub.readContract({ address: token, abi: viem.erc20Abi, functionName: 'allowance', args: [owner, spender] }), Math.max(1, left));
        seen = BigInt(answer); error = null;
        if (seen >= need) return result(true);
      } catch (e) { error = (e && (e.shortMessage || e.message)) || String(e); }
      // Stop when the time by this.now() is used up or the read count is spent (a now() that stands still must not loop forever).
      if (polls >= maxReads || this.now() - start >= ALLOWANCE_WAIT_MS) return result(false);
      await this.sleep(ALLOWANCE_POLL_MS);
      if (this.now() - start >= ALLOWANCE_WAIT_MS) return result(false);
    }
  }
  /**
   * The send that spends a fresh approval. One good allowance read is not enough: a public RPC address can be several machines, so the read
   * that saw the allowance and the simulation may be answered by different ones, and tokens word a missing allowance in many ways. A failed
   * simulation is therefore tried again (up to SPEND_TRIES) unless its reason is one that will not change (NOT_A_LAG). Nothing was sent when
   * a simulation failed, so trying again is safe. Every other error is thrown at once, unchanged.
   * beforeTry() runs at the start of every try and again right before its broadcast (simulating and signing take time too), and lets the caller
   * refuse (a quote that got too old); what it throws goes straight out.
   */
  async sendAfterApproval(args, beforeTry = () => {}) {
    for (let attempt = 1; ; attempt++) {
      await beforeTry();
      try { return await this.sendTransaction({ ...args, _meta: { ...((args && args._meta) || {}), attempt } }, beforeTry); }
      catch (e) {
        if (!(mayBeLag(e) && attempt < SPEND_TRIES)) throw e;
        await this.sleep(SPEND_RETRY_MS);
      }
    }
  }
  /** What an allowance wait found, for the audit row of the send that follows it: shows whether waiting helped. */
  waitMeta(w) { return { allowancePolls: w.polls, allowanceWaitedMs: w.waitedMs }; }
  /** The one text for an allowance wait that failed. */
  allowanceLate(w) {
    return `the approval had not reached the node after ${ALLOWANCE_WAIT_MS / 1000} s` + (w && w.error ? ` (last read failed: ${w.error})` : '');
  }
  /**
   * The ONLY transaction that may pass a trading pause: exactly ERC-20 approve(spender, 0) on a token on the firewall's token allow-list
   * for this chain, no ETH, and calldata of exactly selector + two 32-byte words. Decided from the transaction alone (no caller flag).
   */
  isPauseExemptRevoke({ net, to, value, data }) {
    try {
      const viem = require('viem');
      if (value !== 0n || typeof data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(data) || data.length !== 2 + 2 * (4 + 64)) return false;
      if (!this.firewall.isListedToken(net.chainId, to)) return false;
      const d = viem.decodeFunctionData({ abi: viem.erc20Abi, data });
      return d.functionName === 'approve' && Array.isArray(d.args) && d.args.length === 2 && d.args[1] === 0n;
    } catch { return false; }
  }
  _done(agent, action, params, result) { this.audit(agent, action, params, result); return result; }
  /** The signing firewall for one transaction (guarded: full firewall + funding cap; open: theft-primitive checks). Static: no RPC simulation, nothing signed. Fills `params` with the rule that allowed it. */
  async _firewallCheck({ net, wallet, from, to, value = 0n, data }, params = {}) {
    const info = this.walletInfo(wallet); params.tier = info.tier;
    if (info.tier === 'open') {
      const fw = await this._checkOpen({ net, wallet, from, to, value, data });
      params.firewall = fw.rule;
    } else {
      const peers = this.keystore.list().map(w => w.address).filter(a => String(a).toLowerCase() !== String(from).toLowerCase());
      const fw = this.firewall.check({ chainId: net.chainId, from, to, value, data, peers });
      params.firewall = fw.rule;
      const cap = await this._checkFundingCap({ net, from, fromInfo: info, to, value, data });
      if (cap) params.fundingCap = cap;
    }
  }
  /** Swap pre-flight: run the firewall on a transaction the swap WILL send, before the first one is signed. A refusal is audited like sendTransaction's. */
  async _preflight({ agent, net, wallet, from, to, value = '0', data, params = {} }) {
    const viem = require('viem');
    const p = { network: net.key, wallet, to, valueEth: String(value), dryRun: false, preflight: true, ...params };
    try { await this._firewallCheck({ net, wallet, from, to: viem.getAddress(to), value: viem.parseEther(String(value || '0')), data }, p); }
    catch (e) { this.audit(agent, e instanceof FirewallError ? 'FIREWALL_REFUSED' : 'SEND_TX', p, { ok: false, error: e.message }); throw e; }
  }

  // ── swaps (one aggregator, pinned router) ──
  async _agg(net, pathname, init) {
    if (!net.aggregator) throw new Error(`Swaps are not available on ${net.name} (no DEX aggregator / real liquidity there). Use network "base", with dryRun:true to paper-trade.`);
    const res = await this.fetch(net.aggregator.api + pathname, { ...init, headers: { 'Content-Type': 'application/json', 'x-client-id': 'agent-hub', ...(init && init.headers) } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.code !== 0) throw new Error(`Aggregator error: ${body.message || 'HTTP ' + res.status}`);
    return body.data;
  }
  async quoteSwap({ tokenIn, tokenOut, amountIn, network } = {}) {
    const viem = require('viem'); const net = this.net(network);
    const tin = this.resolveToken(net, tokenIn), tout = this.resolveToken(net, tokenOut);
    if (tin === tout) throw new Error('tokenIn and tokenOut are the same.');
    const [din, dout] = await Promise.all([this.decimals(net, tin), this.decimals(net, tout)]);
    const raw = viem.parseUnits(String(amountIn), din); if (raw <= 0n) throw new Error('amountIn must be greater than zero.');
    const d = await this._agg(net, `/routes?tokenIn=${tin}&tokenOut=${tout}&amountIn=${raw}`);
    const s = d.routeSummary;
    return { network: net.key, tokenIn: tin, tokenOut: tout, amountIn: String(amountIn), amountOut: viem.formatUnits(BigInt(s.amountOut), dout), amountInUsd: s.amountInUsd, amountOutUsd: s.amountOutUsd, gasUsd: s.gasUsd,
             priceImpactPct: s.amountInUsd > 0 ? +(((s.amountInUsd - s.amountOutUsd) / s.amountInUsd) * 100).toFixed(3) : null, _routeSummary: s, _router: d.routerAddress, _rawIn: raw, _decOut: dout };
  }
  /** Decode the SwapDescriptionV2 out of Kyber router calldata (swap / swapGeneric / swapSimpleMode); throws if it is anything else. */
  _kyberDesc(data) {
    const viem = require('viem'); const { rules } = require('./firewall');
    const hex = String(data || ''); const rule = rules().get(hex.slice(0, 10).toLowerCase());
    if (!rule || !/^swap(Generic|SimpleMode)?$/.test(rule.name)) throw new Error(`REFUSED: the aggregator built calldata for ${rule ? rule.display : 'an unknown function'}, not a Kyber swap.`);
    let d; try { d = viem.decodeFunctionData({ abi: rule.abi, data: hex }); } catch (e) { throw new Error(`REFUSED: the aggregator's calldata could not be decoded: ${e.shortMessage || e.message}`); }
    return rule.name === 'swapSimpleMode' ? d.args[1] : d.args[0].desc;
  }
  async swap({ agent, wallet, tokenIn, tokenOut, amountIn, slippageBps = DEFAULT_SLIPPAGE_BPS, network, dryRun = false } = {}) {
    const viem = require('viem'); const net = this.net(network); const from = this.walletAddress(wallet);
    const bps = Number(slippageBps); const meta = { tokenIn, tokenOut, amountIn: String(amountIn), slippageBps: bps };
    try {
      if (!Number.isInteger(bps) || bps < 1 || bps > MAX_SLIPPAGE_BPS) throw new Error(`slippageBps must be a whole number from 1 to ${MAX_SLIPPAGE_BPS} (50 = 0.5%).`);
      const q = await this.quoteSwap({ tokenIn, tokenOut, amountIn, network: net.key });
      const built = await this._agg(net, '/route/build', { method: 'POST', body: JSON.stringify({ routeSummary: q._routeSummary, sender: from, recipient: from, slippageTolerance: bps }) });
      if (String(built.routerAddress).toLowerCase() !== net.aggregator.router.toLowerCase()) throw new Error(`REFUSED: the aggregator asked to send funds to ${built.routerAddress}, which is not the pinned router ${net.aggregator.router}.`);
      // The calldata the aggregator built must carry the quote it gave us: the router only enforces what
      // is inside the calldata, so a build that silently lowers minReturnAmount or raises the input is refused.
      const desc = this._kyberDesc(built.data);
      const quoteOut = BigInt(q._routeSummary.amountOut), floor = quoteOut * BigInt(10000 - bps - FLOOR_TOLERANCE_BPS) / 10000n;
      if (BigInt(desc.amount) !== q._rawIn) throw new Error(`REFUSED: the built route spends ${desc.amount} of ${q.tokenIn} but the quote was for ${q._rawIn}.`);
      if (BigInt(desc.minReturnAmount) < floor) throw new Error(`REFUSED: the built route's minReturnAmount ${desc.minReturnAmount} is below the quoted floor ${floor} (quote ${quoteOut} minus ${bps} bps and ${FLOOR_TOLERANCE_BPS} bps rounding tolerance); the build does not match the quote.`);
      const minOut = viem.formatUnits(BigInt(desc.minReturnAmount), q._decOut);
      const out = { amountOutExpected: viem.formatUnits(BigInt(built.amountOut), q._decOut), amountOutMin: minOut, priceImpactPct: q.priceImpactPct, gasUsd: built.gasUsd };
      const pub = this.clients(net.key).public;
      const swapValue = viem.formatEther(BigInt(built.transactionValue || '0'));
      const router = net.aggregator.router;
      const approveData = viem.encodeFunctionData({ abi: viem.erc20Abi, functionName: 'approve', args: [router, q._rawIn] });
      const revokeData = viem.encodeFunctionData({ abi: viem.erc20Abi, functionName: 'approve', args: [router, 0n] });

      // ORDER: every static firewall check on every transaction this swap may send runs BEFORE anything is signed:
      // the swap itself (destination token, receiver, router allow-list, fees, minReturn), the approval, and the
      // revoke that undoes it. A refusal here means nothing has been sent on-chain.
      await this._preflight({ agent, net, wallet, from, to: router, value: swapValue, data: built.data, params: { step: 'swap', ...meta } });

      let needsApproval = false;
      if (q.tokenIn !== NATIVE) {                       // ERC-20 in: the router needs an allowance. Exact amount, never unlimited.
        const allowance = await pub.readContract({ address: q.tokenIn, abi: viem.erc20Abi, functionName: 'allowance', args: [from, router] });
        // A lagging node can still show the allowance from before this wallet's own last transaction: then approve again, exactly.
        needsApproval = allowance < q._rawIn || this.allowanceInDoubt({ network: net.key, token: q.tokenIn, owner: from, spender: router });
        if (needsApproval) {
          await this._preflight({ agent, net, wallet, from, to: q.tokenIn, data: approveData, params: { step: 'approve', ...meta } });
          await this._preflight({ agent, net, wallet, from, to: q.tokenIn, data: revokeData, params: { step: 'revoke approval', ...meta } });
          if (dryRun) return this._done(agent, 'SWAP', { network: net.key, wallet, ...meta, dryRun: true }, { ok: true, dryRun: true, ...out, needsApproval: true, note: 'Dry run: quote and route are valid and passed the firewall. A real swap would first approve exactly this amount to the router, then swap. The swap itself cannot be simulated until that approval exists.' });
        }
      }
      // Once an approval has been broadcast, any failure or doubt about the swap sets it back to 0.
      // revokeTx() sends approve(router, 0). sendTransaction uses viem's default nonce = the PENDING transaction count
      // (blockTag 'pending'), raised to the nonce floor (the last confirmed transaction's nonce + 1, for 60 s) when a lagging node
      // counts too low. So this revoke takes the next nonce after the approval and after the swap, even if either is still pending
      // or may have been broadcast: it mines after them, never before.
      const revokeTx = async () => {
        try {
          const rv = await this.sendTransaction({ agent, wallet, to: q.tokenIn, data: revokeData, network: net.key, _meta: { step: 'revoke approval', functionName: 'approve', ...meta } });
          if (rv.ok && rv.status === 'success') return { sentOk: true, confirmed: true, hash: rv.txHash, text: `The approval was set back to 0 (transaction ${rv.txHash}).` };
          if (rv.ok && rv.status === 'pending') return { sentOk: true, confirmed: false, hash: rv.txHash, text: `A transaction setting the approval back to 0 was sent (${rv.txHash}) but has not confirmed yet: until it does, the approval of ${q._rawIn} (raw units) of ${q.tokenIn} to router ${router} may still stand.` };
          const warning = `WARNING: the revoke transaction ${rv.txHash || ''} did not confirm (${rv.status}). The approval of ${q._rawIn} (raw units) of ${q.tokenIn} to router ${router} may STILL BE SET: check it and revoke it.`;
          return { sentOk: false, hash: rv.txHash, text: warning, warning };
        } catch (re) {
          const warning = `WARNING: setting the approval back to 0 FAILED (${re.shortMessage || re.message}). The approval of ${q._rawIn} (raw units) of ${q.tokenIn} to router ${router} is STILL SET: a person must revoke it.`;
          return { sentOk: false, hash: null, text: warning, warning };
        }
      };
      let approved = false;
      if (needsApproval) {
        const what = `${q._rawIn} (raw units) of ${q.tokenIn} to router ${router}`;
        let ap;
        try {
          ap = await this.sendTransaction({ agent, wallet, to: q.tokenIn, data: approveData, network: net.key, _meta: { step: 'approve', functionName: 'approve', ...meta } });
        } catch (ae) {
          // Nothing was handed to the RPC (simulation failed, paused, firewall, funding cap, prepare/sign): no approval exists, no revoke.
          if (!(ae && ae.broadcastAttempted === true)) { ae.message = `Token approval was not sent: ${ae.message}`; throw ae; }
          // No hash came back: the RPC may have accepted the approval and lost the answer. Its outcome is UNKNOWN, so the revoke goes out
          // (it mines after any approval that did land, by pending-nonce order; if none landed it only sets an allowance below the needed amount to 0).
          const rv = await revokeTx();
          const after = rv.confirmed ? `A revoke was sent and confirmed: the approval was set back to 0 (transaction ${rv.hash}).`
            : rv.sentOk ? `A revoke was sent (${rv.hash}) but has not confirmed yet: until it does, the approval may still stand.`
            : `The revoke failed too: the approval may still stand and a person must check it. ${rv.warning}`;
          throw new Error(`The approval's outcome is unknown: sending it failed (${ae.shortMessage || ae.message}), but it may have been accepted${ae.txHash ? ` (approval transaction hash ${ae.txHash})` : ''}. The approval of ${what} may be standing. ${after} Swap not attempted.`);
        }
        if (ap.status === 'reverted') throw new Error('Token approval reverted; nothing was approved and the swap was not attempted.');
        if (!ap.ok || ap.status !== 'success') {
          // The approval was broadcast (it has a hash) but is not confirmed as successful. The swap is not attempted, and the
          // revoke goes out at once: viem takes the nonce from the PENDING transaction count, so the revoke always mines
          // AFTER the approval (same account, next nonce) and can neither race nor replace it.
          const rv = await revokeTx();
          const after = rv.confirmed ? `The approval was then set back to 0 (transaction ${rv.hash}).` : rv.sentOk ? `A transaction setting it back to 0 was sent after it (${rv.hash}) but has not confirmed yet: until it does, the approval may still stand.` : rv.warning;
          const head = ap.status === 'pending' || !ap.status
            ? `The approval transaction ${ap.txHash} did not confirm in time`
            : `The approval transaction ${ap.txHash} did not succeed (${ap.status})`;
          throw new Error(`${head}; the approval of ${what} may be standing. ${after} Swap not attempted.`);
        }
        approved = true;
      }
      const revoke = async () => (await revokeTx()).text;
      let r;
      try {
        // The node that simulates may not show the approval yet: wait until it does, or do not send (the catch below revokes).
        let waited = null;
        if (approved) {
          waited = await this.waitForAllowance({ network: net.key, token: q.tokenIn, owner: from, spender: router, amount: q._rawIn });
          if (!waited.ok) throw new Error(`Swap not sent: ${this.allowanceLate(waited)}.`);
        }
        const args = { agent, wallet, to: router, data: built.data, value: swapValue, network: net.key, dryRun, _meta: { step: 'swap', ...meta, amountOut: out.amountOutExpected, ...(waited ? this.waitMeta(waited) : {}) } };
        r = await (approved ? this.sendAfterApproval(args) : this.sendTransaction(args));
      } catch (e) {
        if (approved) e.message += ' ' + await revoke();
        throw e;
      }
      if (approved && r.ok === false) {
        const note = await revoke();
        return { ...r, ...out, error: `${r.error || 'The swap did not succeed.'} ${note}`, approvalNote: note };
      }
      if (approved && r.status === 'pending') {
        // Swap broadcast but not confirmed: revoke now. It mines after the swap (nonce order). If the swap succeeds the exact
        // allowance is already used up and the revoke changes nothing; if it reverts the allowance goes back to 0.
        const rv = await revokeTx();
        const note = rv.confirmed ? `The swap is still pending; the approval was set back to 0 after it (transaction ${rv.hash}).`
          : rv.sentOk ? `The swap is still pending; a transaction setting the approval back to 0 was sent after it (${rv.hash}) but has not confirmed yet: until it does, the approval of ${q._rawIn} (raw units) of ${q.tokenIn} to router ${router} may still stand.`
          : `The swap is still pending. ${rv.warning}`;
        return { ...r, ...out, note, approvalNote: note, swapTxHash: r.txHash, revokeTxHash: rv.hash || null };
      }
      return { ...r, ...out };
    } catch (e) {
      if (!/Simulation failed|PAUSED|approval transaction 0x|Token approval reverted|approval's outcome is unknown/.test(e.message)) this.audit(agent, 'SWAP', { network: net.key, wallet, ...meta, dryRun: !!dryRun }, { ok: false, error: e.message });
      throw e;
    }
  }

  // ── leaked-key detector ──
  /** Call periodically. Raises an alert if ETH left a wallet and the hub did not send anything recently. */
  async checkOutflows(network = 'base') {
    const viem = require('viem'); const net = this.net(network); const pub = this.clients(net.key).public; const raised = [];
    for (const w of this.keystore.list()) {
      const key = net.key + ':' + w.address.toLowerCase(); let bal; try { bal = await pub.getBalance({ address: w.address }); } catch { continue; }
      const prev = this._snapshot.get(key); this._snapshot.set(key, bal);
      if (prev === undefined || bal >= prev) continue;
      const lastTx = this._lastHubTx.get(w.address.toLowerCase()) || 0;
      if (this.now() - lastTx <= OUTFLOW_GRACE_MS) continue;               // we spent it ourselves
      const alert = { ts: new Date(this.now()).toISOString(), wallet: w.name, address: w.address, network: net.key, droppedEth: viem.formatEther(prev - bal),
                      message: `ETH left wallet "${w.name}" but your Maestro sent nothing. If you did not move it yourself, the key is compromised: do NOT refill this wallet. Create a new one.` };
      this.alerts.push(alert); raised.push(alert); this.audit('hub', 'UNEXPECTED_OUTFLOW', { network: net.key, wallet: w.name }, { ok: false, error: alert.message, droppedEth: alert.droppedEth });
      console.warn(`[wallet] ALERT ${alert.message} (-${alert.droppedEth} ETH)`);
    }
    return raised;
  }
}

let _default = null;
function getWalletService() {
  if (_default) return _default;
  const { Keystore } = require('./keystore'); const dataDir = path.join(__dirname, '..', '..', 'data');
  _default = new WalletService({ dataDir, keystore: new Keystore({ file: path.join(dataDir, 'wallet-keystore.json') }) });
  return _default;
}

module.exports = { WalletService, getWalletService, NETWORKS, NATIVE, DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, Firewall, FirewallError, OWNER, SPEND_TRIES, SPEND_RETRY_MS, mayBeLag };
