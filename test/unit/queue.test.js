// The serial nonce queue: ordering, reconcile, fee bumps, alerts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'viem';
import { createCap } from '../../src/cap.js';
import { openDb } from '../../src/db.js';
import { bumpFee, createQueue } from '../../src/queue.js';
import { rawWallet } from '../helpers/stub.js';
import { blockHash, finalBlocks, listed, refusal, setup as nodeSetup, topOf } from '../helpers/node.js';

const ME = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const CHAIN = 11155111;
const quiet = { info() {}, warn() {}, error() {} };

/** A chain stub with mutable state. `receipts` maps a hash to a receipt; sends are recorded. */
function fakeChain(o = {}) {
  const s = { latest: 5, pending: 5, block: 100n, receipts: {}, included: [], sent: [], failNext: 0, sendError: null, ...o };
  const publicClient = {
    async getTransactionCount({ blockTag }) { return blockTag === 'pending' ? s.pending : s.latest; },
    async getBlockNumber() { return s.block; },
    // The going rate, when the test gives one; else the read fails.
    async estimateFeesPerGas() { if (!s.rate) throw new Error('no fee estimate'); return s.rate; },
    async getTransactionReceipt({ hash }) { const r = s.receipts[hash]; if (!r) throw new Error('not found'); return r; },
    // Every block this fake has used is final (a receipt settles at finality).
    getBlock: finalBlocks(() => topOf(s.block, s.receipts), () => s.included),
  };
  const walletClient = rawWallet((tx, hash) => {
    if (s.failNext > 0) { s.failNext -= 1; throw refusal('insufficient funds for gas * price + value: rejected'); }
    if (s.sendError) throw s.sendError;
    s.sent.push(tx);
    if (s.hang) return new Promise(() => {});
    return hash;
  });
  return { state: s, chains: { get: (id) => (id === CHAIN ? { publicClient, walletClient } : null) } };
}

function setup({ dayWei = 10n ** 18n, ...o } = {}) {
  const db = openDb(':memory:');
  const cap = createCap({ db, caps: { dayWei, monthWei: 10n ** 19n }, now: () => 1_700_000_000_000 });
  const chain = fakeChain(o);
  const queue = createQueue({ db, chains: chain.chains, cap, address: ME, logger: quiet });
  return { db, cap, chain, queue };
}
/** A queue over the scriptable node (test/helpers/node.js), for the release proof. */
const proofSetup = (node) => nodeSetup({ node });
const tx = (n = 0) => ({ to: ME, data: '0x', value: 0n, gas: 21000n + BigInt(n), maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n });

describe('queue', () => {
  test('queue: three enqueues issued without awaiting get nonces n, n+1, n+2 in call order', async () => {
    const { chain, queue } = setup({ latest: 7, pending: 7 });
    const jobs = [queue.enqueue(CHAIN, () => tx(0)), queue.enqueue(CHAIN, () => tx(1)), queue.enqueue(CHAIN, () => tx(2))];
    const out = await Promise.all(jobs);
    assert.deepEqual(out.map((o) => o.nonce), [7, 8, 9]);
    assert.deepEqual(chain.state.sent.map((t) => [t.nonce, t.gas]), [[7, 21000n], [8, 21001n], [9, 21002n]]);
  });

  test('queue: an async buildTx still runs in call order', async () => {
    const { chain, queue } = setup();
    const slow = queue.enqueue(CHAIN, async () => { await new Promise((r) => setTimeout(r, 30)); return tx(0); });
    const fast = queue.enqueue(CHAIN, () => tx(1));
    await Promise.all([slow, fast]);
    assert.deepEqual(chain.state.sent.map((t) => t.gas), [21000n, 21001n]);
  });

  test('queue: a send the node rejects does not use up its nonce', async () => {
    const { chain, queue } = setup({ latest: 3, pending: 3 });
    chain.state.failNext = 1;
    await assert.rejects(queue.enqueue(CHAIN, () => tx(0)), (e) => /rejected/.test(e.cause?.details ?? ''));
    const ok = await queue.enqueue(CHAIN, () => tx(1));
    assert.equal(ok.nonce, 3);
    const after = await queue.enqueue(CHAIN, () => tx(2));
    assert.equal(after.nonce, 4, 'consecutive although the node still reports 3');
  });

  test('queue: a restart with two stored sends and a chain count of n+1 marks the first mined and keeps the second', async () => {
    const { db, cap, chain, queue } = setup({ latest: 11, pending: 11 });
    const r1 = cap.reserve(CHAIN, 5000n);
    const r2 = cap.reserve(CHAIN, 5000n);
    const base = { chainId: CHAIN, to: ME, data: '0x', value: 0n, gas: 21000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n, sentBlock: 90n, kind: 'send' };
    const h1 = `0x${'01'.repeat(32)}`;
    const h2 = `0x${'02'.repeat(32)}`;
    db.insertPending({ ...base, nonce: 10, hash: h1, spendId: r1.id });
    db.insertPending({ ...base, nonce: 11, hash: h2, spendId: r2.id });
    chain.state.receipts[h1] = listed(chain.state.included, { gasUsed: 21000n, effectiveGasPrice: 3n, status: 'success', transactionHash: h1, blockNumber: 101n, blockHash: blockHash(101n) });

    const out = await queue.reconcile();
    assert.deepEqual(out, { mined: 1, replaced: 0, rebroadcast: 1 });
    const rows = db.listPending();
    assert.equal(rows.find((r) => r.nonce === 10).status, 'mined');
    assert.equal(rows.find((r) => r.nonce === 11).status, 'pending');
    assert.equal(chain.state.sent.length, 1, 'the second send is no longer in the node\'s pool, so it goes out again');
    assert.equal(chain.state.sent[0].nonce, 11);
    // The first reservation became the real cost; the second is still the reservation.
    assert.equal(cap.status().spentDayWei, (21000n * 3n + 5000n).toString());
  });

  test('queue: a send overtaken by another transaction with its nonce, in a finalized block, is marked replaced and stored as an audit line', async () => {
    const { db, node, queue } = proofSetup({ latest: 12, pending: 12, base: 10, block: 120n, finalized: 110n, mined: [{ hash: `0x${'04'.repeat(32)}`, nonce: 10, block: 95n }, { hash: `0x${'05'.repeat(32)}`, nonce: 11, block: 96n }] });
    db.insertPending({ chainId: CHAIN, nonce: 10, hash: `0x${'03'.repeat(32)}`, to: ME, data: '0x', value: 0n, gas: 21000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n, sentBlock: 90n, kind: 'send' });
    const out = await queue.reconcile();
    assert.equal(out.replaced, 1);
    assert.equal(db.listPending()[0].status, 'replaced');
    assert.equal(db.listPending()[0].consumedBy, `0x${'04'.repeat(32)}`);
    assert.equal(db.listEvents()[0].kind, 'send_replaced');
    assert.equal(node.state.sent.length, 0);
  });

  test('queue: the bump of 1000000000 wei is 1125000000 and of 1 wei is 2', () => {
    assert.equal(bumpFee(1_000_000_000n), 1_125_000_000n);
    assert.equal(bumpFee(1n), 2n);
    assert.equal(bumpFee(0n), 1n);
    assert.equal(bumpFee(9n), 11n, 'rounded up: 10.125 -> 11');
    assert.equal(bumpFee(8n), 9n);
  });

  test('queue: a send not mined after 12 blocks is resent with the same nonce and higher fees, 3 times at most, then an alert', async () => {
    const { db, chain, queue } = setup({ latest: 5, pending: 5 });
    const { hash, nonce } = await queue.enqueue(CHAIN, () => tx(0));
    chain.state.block += 11n;
    await queue.tick();
    assert.equal(chain.state.sent.length, 1, '11 blocks: not yet');

    let fee = 1_000_000_000n;
    let tip = 100_000_000n;
    const seen = new Set([hash]);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      chain.state.block += 12n;
      await queue.tick();
      fee = bumpFee(fee);
      tip = bumpFee(tip);
      const last = chain.state.sent.at(-1);
      assert.equal(last.nonce, nonce);
      assert.equal(last.maxFeePerGas, fee);
      assert.equal(last.maxPriorityFeePerGas, tip);
      const row = db.listPending()[0];
      assert.equal(row.attempts, attempt);
      assert.equal(row.status, 'pending');
      seen.add(row.hash);
      assert.equal(row.hashes.length, attempt + 1);
    }
    assert.equal(seen.size, 4);
    assert.equal(db.listEvents().length, 0, 'no alert while bumps remain');

    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent.length, 4, 'the alert comes instead of a fourth raise');
    assert.equal(db.listPending()[0].status, 'stuck');
    const events = db.listEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'send_stuck');
  });

  const GWEI = 1_000_000_000n;
  const rate = (max, tip = GWEI / 10n) => ({ maxFeePerGas: max, maxPriorityFeePerGas: tip });
  /** A send that used up its three raises without a fee estimate, so it is stuck at 1.125^3 of its first fees. */
  async function stuck(o = {}) {
    const ctx = setup(o);
    const reservation = ctx.cap.reserve(CHAIN, 21000n * GWEI);
    const sent = await ctx.queue.enqueue(CHAIN, () => tx(0), { reservation });
    for (let i = 0; i < 4; i += 1) {
      ctx.chain.state.block += 12n;
      await ctx.queue.tick();
    }
    assert.equal(ctx.db.listPending()[0].status, 'stuck');
    assert.equal(ctx.chain.state.sent.length, 4);
    return { ...ctx, sent };
  }

  test('queue: each fee of a replacement goes to the going rate when that is more than an eighth above the last offer, else up by the eighth', async () => {
    const { chain, queue } = setup();
    await queue.enqueue(CHAIN, () => tx(0));
    chain.state.rate = rate(30n * GWEI);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent[1].maxFeePerGas, 30n * GWEI, 'the network asks 30 times as much');
    assert.equal(chain.state.sent[1].maxPriorityFeePerGas, bumpFee(GWEI / 10n), 'the tip still rises by the minimum a node takes');
    chain.state.rate = rate(31n * GWEI, 5n * GWEI);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent[2].maxFeePerGas, bumpFee(30n * GWEI), '31 is less than an eighth above 30');
    assert.equal(chain.state.sent[2].maxPriorityFeePerGas, 5n * GWEI);
  });

  test('queue: a stuck send is raised again while the going rate is above its offer, with one alert, and settles when it mines', async () => {
    const { db, cap, chain, queue, sent } = await stuck();
    chain.state.rate = rate(45n * GWEI);
    chain.state.block += 12n;
    await queue.tick();
    const last = chain.state.sent.at(-1);
    assert.equal(chain.state.sent.length, 5);
    assert.equal(last.nonce, sent.nonce);
    assert.equal(last.maxFeePerGas, 45n * GWEI);
    assert.equal(cap.status().spentDayWei, (21000n * 45n * GWEI).toString(), 'its whole maximum is reserved first');
    let row = db.listPending()[0];
    assert.equal(row.status, 'stuck', 'it stays listed for an operator until it mines');
    assert.equal(row.attempts, 4);
    await queue.tick();
    assert.equal(chain.state.sent.length, 5, 'not again within the interval');

    chain.state.receipts[row.hash] = listed(chain.state.included, { gasUsed: 20000n, effectiveGasPrice: 7n, status: 'success', transactionHash: row.hash, blockNumber: 101n, blockHash: blockHash(101n) });
    await queue.tick();
    row = db.listPending()[0];
    assert.equal(row.status, 'mined');
    assert.equal(cap.status().spentDayWei, '140000');
    assert.deepEqual(db.listEvents().map((e) => e.kind), ['send_stuck']);
  });

  test('queue: a stuck send is raised when only its tip is under the going rate', async () => {
    const { chain, queue } = await stuck();
    chain.state.rate = rate(GWEI, GWEI);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent.at(-1).maxPriorityFeePerGas, GWEI, 'the whole way, in one raise');
    assert.equal(chain.state.sent.at(-1).maxFeePerGas, bumpFee(bumpFee(bumpFee(bumpFee(GWEI)))), 'the maximum only by the minimum a node takes');
  });

  test('queue: a stuck send that offers the going rate, or whose rate cannot be read, goes out again unchanged', async () => {
    const { db, cap, chain, queue } = await stuck();
    const before = db.listPending()[0];
    const held = cap.status().spentDayWei;
    for (const r of [rate(GWEI), null]) {
      chain.state.rate = r;
      chain.state.block += 12n;
      await queue.tick();
      const row = db.listPending()[0];
      assert.equal(row.hash, before.hash);
      assert.deepEqual(row.hashes, before.hashes);
      assert.equal(row.attempts, 3);
    }
    assert.equal(chain.state.sent.length, 6, 'the same transaction, for a node that dropped it');
    assert.equal(chain.state.sent[5].maxFeePerGas, BigInt(before.maxFeePerGas));
    assert.equal(cap.status().spentDayWei, held);
  });

  test('queue: a stuck send is not raised past the spend cap, and is once the going rate fits', async () => {
    const { db, chain, queue } = await stuck();
    chain.state.rate = rate(10n ** 18n);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent.length, 5);
    assert.deepEqual(chain.state.sent[4], chain.state.sent[3], '21000 gas at that rate is far over the cap of 1e18 wei: only the last offer again');
    chain.state.rate = rate(45n * GWEI);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent.length, 6);
    assert.equal(db.listPending()[0].maxFeePerGas, (45n * GWEI).toString());
  });

  test('queue: a restarted relayer picks a stuck send up again', async () => {
    const { db, cap, chain } = await stuck();
    chain.state.rate = rate(45n * GWEI);
    chain.state.block += 12n;
    const again = createQueue({ db, chains: chain.chains, cap, address: ME, logger: quiet });
    await again.tick();
    assert.equal(chain.state.sent.at(-1).maxFeePerGas, 45n * GWEI);
  });

  test('queue: a refused replacement leaves the send, its hashes and its reservation as they were, and is tried again after a full interval', async () => {
    const { db, cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 21000n * GWEI);
    const { hash } = await queue.enqueue(CHAIN, () => tx(0), { reservation });
    let asked = 0;
    chain.state.sendError = refusal('replacement transaction underpriced');
    for (let i = 1n; i <= 5n; i += 1n) {
      chain.state.rate = rate((100n * i) * GWEI);
      chain.state.block += 12n;
      const sign = chain.chains.get(CHAIN).walletClient.signTransaction;
      chain.chains.get(CHAIN).walletClient.signTransaction = (t) => { asked += 1; return sign(t); };
      await queue.tick();
      await queue.tick();
      chain.chains.get(CHAIN).walletClient.signTransaction = sign;
      const row = db.listPending()[0];
      assert.deepEqual([row.hash, row.hashes, row.maxFeePerGas, row.attempts], [hash, [hash], GWEI.toString(), 0]);
      assert.equal(cap.status().spentDayWei, (21000n * GWEI).toString(), 'the peak is not held once the node refused it');
    }
    assert.equal(asked, 10, 'one raise per interval, and the send as it is after its refusal');
    chain.state.sendError = null;
    chain.state.rate = rate(12n * GWEI);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(chain.state.sent.at(-1).maxFeePerGas, 12n * GWEI);
    assert.equal(cap.status().spentDayWei, (21000n * 12n * GWEI).toString());
  });

  test('queue: a refusal takes back only its own increase: a replacement that may be live stays looked up and reserved', async () => {
    const { db, cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 21000n * GWEI);
    await queue.enqueue(CHAIN, () => tx(0), { reservation });
    chain.state.rate = rate(20n * GWEI);
    chain.state.sendError = new Error('the answer was lost');
    chain.state.block += 12n;
    await queue.tick();
    const live = db.listPending()[0];
    assert.equal(live.hashes.length, 2);
    chain.state.rate = rate(90n * GWEI);
    chain.state.sendError = refusal('insufficient funds for gas * price + value: balance 1');
    chain.state.block += 12n;
    await queue.tick();
    const row = db.listPending()[0];
    assert.deepEqual([row.hash, row.hashes, row.maxFeePerGas], [live.hash, live.hashes, (20n * GWEI).toString()]);
    assert.equal(cap.status().spentDayWei, (21000n * 20n * GWEI).toString());
  });

  /** The process stops after the node took a replacement (10 and 2 gwei) and before its answer; then a restart. */
  async function interrupted(o = {}) {
    const { db, cap, chain, queue } = setup(o);
    const reservation = cap.reserve(CHAIN, 21000n * GWEI);
    const sent = await queue.enqueue(CHAIN, () => tx(0), { reservation, dedupeKey: 'one' });
    chain.state.rate = rate(10n * GWEI, 2n * GWEI);
    chain.state.block += 12n;
    chain.state.hang = true;
    queue.tick();
    await new Promise((done) => setImmediate(done));
    const live = chain.state.sent.at(-1);
    assert.deepEqual([live.maxFeePerGas, live.maxPriorityFeePerGas], [10n * GWEI, 2n * GWEI]);
    chain.state.hang = false;
    chain.state.pending = sent.nonce + 1; // the node holds one of them
    return { db, cap, chain, sent, queue, again: createQueue({ db, chains: chain.chains, cap, address: ME, logger: quiet }) };
  }

  test('queue: after a restart that lost the answer to a replacement, the next one is above it in both fees, whatever the rate', async () => {
    for (const r of [rate(GWEI), rate(10n * GWEI, 2n * GWEI), rate(15n * GWEI, 2n * GWEI), rate(11n * GWEI, 9n * GWEI), null]) {
      const { cap, chain, again } = await interrupted();
      chain.state.rate = r;
      chain.state.block += 12n;
      await again.tick();
      assert.equal(chain.state.sent.length, 3);
      const next = chain.state.sent.at(-1);
      // What a node asks of a replacement: at least a tenth more in both fees.
      assert.ok(next.maxFeePerGas * 10n >= 10n * GWEI * 11n);
      assert.ok(next.maxPriorityFeePerGas * 10n >= 2n * GWEI * 11n);
      assert.equal(cap.status().spentDayWei, (21000n * next.maxFeePerGas).toString());
    }
  });

  test('queue: a raise interrupted by a restart counts, and the next one waits a full interval', async () => {
    const { db, cap, chain, again } = await interrupted();
    const row = db.listPending()[0];
    assert.deepEqual([row.attempts, row.sentBlock, row.hashes.length], [1, chain.state.block.toString(), 2]);
    assert.equal(cap.status().spentDayWei, (21000n * 10n * GWEI).toString(), 'the reservation covers what may be live');
    await again.tick();
    chain.state.block += 11n;
    await again.tick();
    assert.equal(chain.state.sent.length, 2);
  });

  test('queue: after such a restart a refusal leaves the replacement that may be live looked up and reserved', async () => {
    const { db, cap, chain, again } = await interrupted();
    const before = db.listPending()[0];
    chain.state.rate = rate(90n * GWEI);
    chain.state.sendError = refusal('insufficient funds for gas * price + value: balance 1');
    chain.state.block += 12n;
    await again.tick();
    assert.deepEqual(db.listPending()[0], { ...before, sentBlock: chain.state.block.toString() });
    assert.equal(cap.status().spentDayWei, (21000n * 10n * GWEI).toString());
  });

  test('queue: a tip under the node\'s minimum is answered with the going tip, not with the same offer again', async () => {
    const { chain, queue } = setup();
    const wallet = chain.chains.get(CHAIN).walletClient;
    const send = wallet.sendRawTransaction;
    await queue.enqueue(CHAIN, () => ({ ...tx(0), maxPriorityFeePerGas: 144n }));
    const offers = [];
    const signTx = wallet.signTransaction;
    wallet.signTransaction = (t) => { offers.push(t.maxPriorityFeePerGas); return signTx(t); };
    wallet.sendRawTransaction = (a) => { if (offers.at(-1) < 250n) throw refusal('transaction underpriced'); return send(a); };
    for (const tip of [200n, 300n]) {
      chain.state.rate = rate(GWEI, tip);
      chain.state.block += 12n;
      await queue.tick();
    }
    assert.deepEqual(offers, [200n, 144n, 300n], 'the last offer again only after the going tip was refused too');
    assert.equal(chain.state.sent.length, 2);
  });

  test('queue: when the cap has no room for a raise, the send keeps its fees, hashes and attempts', async () => {
    const { db, chain, queue } = await stuck();
    const before = db.listPending()[0];
    chain.state.rate = rate(10n ** 18n);
    chain.state.block += 12n;
    await queue.tick();
    assert.deepEqual(db.listPending()[0], { ...before, sentBlock: chain.state.block.toString() });
  });

  /**
   * The process stops after a replacement (10 and 2 gwei) was stored and before the node had it: only the first
   * transaction is live. Then a restart.
   */
  async function neverArrived(o) {
    const ctx = await interrupted(o);
    ctx.lostOffer = ctx.chain.state.sent.pop();
    return ctx;
  }

  test('queue: a replacement that never reached the node is sent after the restart when the cap has no room for a higher one', async () => {
    const { db, cap, chain, again, lostOffer } = await neverArrived({ dayWei: 21000n * 10n * GWEI });
    await again.reconcile();
    assert.equal(chain.state.sent.length, 1, 'the first transaction still holds the nonce in the node\'s pool');
    chain.state.rate = rate(20n * GWEI);
    chain.state.block += 12n;
    await again.tick();
    assert.deepEqual(chain.state.sent.slice(1), [lostOffer]);
    const row = db.listPending()[0];
    assert.deepEqual([row.hash, row.hashes.length], [row.hashes[1], 2], 'the send is that replacement now');
    assert.equal(cap.status().spentDayWei, (21000n * 10n * GWEI).toString());
  });

  test('queue: a stored replacement sent again at boot becomes the send\'s own hash', async () => {
    const { db, chain, again, lostOffer } = await neverArrived();
    const row = db.listPending()[0];
    assert.equal(row.hash, row.hashes[0]);
    chain.state.pending = row.nonce;
    assert.equal((await again.reconcile()).rebroadcast, 1);
    assert.deepEqual(chain.state.sent.at(-1), lostOffer);
    assert.deepEqual(db.listPending()[0], { ...row, hash: row.hashes[1] });
    const repeated = await again.enqueue(CHAIN, () => tx(0), { dedupeKey: 'one' });
    assert.equal(repeated.hash, row.hashes[1]);
  });

  test('queue: a stored replacement refused at boot stays looked up, under the hash the send had', async () => {
    const { db, chain, again } = await neverArrived();
    const row = db.listPending()[0];
    chain.state.pending = row.nonce;
    chain.state.sendError = refusal('insufficient funds for gas * price + value: balance 1');
    assert.equal((await again.reconcile()).rebroadcast, 0);
    assert.deepEqual(db.listPending()[0], row);
  });

  /** As the version before this one left it: a replacement's hash and reservation stored, its fees not. */
  async function olderRow(o) {
    const ctx = await interrupted(o);
    const row = ctx.db.listPending()[0];
    const fees = { maxFeePerGas: bumpFee(GWEI), maxPriorityFeePerGas: bumpFee(GWEI / 10n) };
    const signed = await ctx.chain.chains.get(CHAIN).walletClient.signTransaction({ to: row.to, data: row.data, value: 0n, gas: 21000n, ...fees, nonce: row.nonce, type: 'eip1559' });
    ctx.db.updatePending(row.id, { ...row, maxFeePerGas: GWEI, maxPriorityFeePerGas: GWEI / 10n, hashes: [row.hashes[0], keccak256(signed)] });
    return { ...ctx, fees };
  }

  test('queue: a replacement an older version stored without its fees gives the send those fees before its next raise, also when the first check fails', async () => {
    for (const status of ['pending', 'stuck']) {
      const { db, chain, again, fees } = await olderRow();
      db.updatePending(1, { ...db.getPending(1), status });
      const before = db.listPending();
      chain.state.rate = rate(20n * GWEI, GWEI / 10n);
      const wallet = chain.chains.get(CHAIN).walletClient;
      const sign = wallet.signTransaction;
      // Signing reads the chain id from the node: here it cannot be reached at boot and in the first pass.
      wallet.signTransaction = async () => { throw new Error('unreachable'); };
      await again.reconcile();
      chain.state.block += 12n;
      await again.tick();
      assert.deepEqual(db.listPending(), before, 'nothing is raised from fees that were not checked');
      wallet.signTransaction = sign;
      await again.tick();
      const next = chain.state.sent.at(-1);
      assert.deepEqual([next.maxFeePerGas, next.maxPriorityFeePerGas], [20n * GWEI, bumpFee(fees.maxPriorityFeePerGas)]);
    }
  });

  test('queue: at boot a replacement an older version stored without its fees goes out again with them', async () => {
    const { db, chain, again, fees } = await olderRow();
    const row = db.listPending()[0];
    chain.state.pending = row.nonce;
    await again.reconcile();
    const next = chain.state.sent.at(-1);
    assert.deepEqual([next.maxFeePerGas, next.maxPriorityFeePerGas], [fees.maxFeePerGas, fees.maxPriorityFeePerGas]);
    assert.deepEqual([db.listPending()[0].hash, db.listPending()[0].hashes], [row.hashes[1], row.hashes]);
  });

  test('queue: a replacement that never reached the node is sent after the restart when the account cannot pay for a higher one', async () => {
    const { db, cap, chain, again, lostOffer } = await neverArrived();
    const wallet = chain.chains.get(CHAIN).walletClient;
    const send = wallet.sendRawTransaction;
    const sign = wallet.signTransaction;
    let offer;
    wallet.signTransaction = (t) => { offer = t.maxFeePerGas; return sign(t); };
    wallet.sendRawTransaction = (a) => { if (offer > 10n * GWEI) throw refusal('insufficient funds for gas * price + value: balance 1'); return send(a); };
    chain.state.block += 12n;
    await again.tick();
    assert.deepEqual(chain.state.sent.slice(1), [lostOffer]);
    const row = db.listPending()[0];
    assert.deepEqual([row.hash, row.hashes.length, row.attempts], [row.hashes[1], 2, 1]);
    assert.equal(cap.status().spentDayWei, (21000n * 10n * GWEI).toString());
  });

  test('queue: a refused raise is taken back before the send goes out again, so a failure in between leaves no fee that is not reserved', async () => {
    const { db, cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 21000n * GWEI);
    await queue.enqueue(CHAIN, () => tx(0), { reservation });
    const before = db.listPending()[0];
    const wallet = chain.chains.get(CHAIN).walletClient;
    const sign = wallet.signTransaction;
    wallet.signTransaction = (t) => { wallet.signTransaction = async () => { throw new Error('unreachable'); }; return sign(t); };
    chain.state.sendError = refusal('insufficient funds for gas * price + value: balance 1');
    chain.state.block += 12n;
    await queue.tick();
    assert.deepEqual(db.listPending()[0], { ...before, sentBlock: chain.state.block.toString() });
    assert.equal(cap.status().spentDayWei, (21000n * GWEI).toString());
  });

  test('queue: a raise whose reservation fails after it was written leaves no increase behind', async () => {
    const { db, cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 21000n * GWEI);
    await queue.enqueue(CHAIN, () => tx(0), { reservation });
    const before = db.listPending();
    const insert = db.insertSpend;
    db.insertSpend = (e) => { insert.call(db, e); throw new Error('disk'); };
    chain.state.block += 12n;
    await queue.tick();
    db.insertSpend = insert;
    assert.deepEqual(db.listPending(), before);
    assert.equal(chain.state.sent.length, 1);
    assert.equal(cap.status().spentDayWei, (21000n * GWEI).toString());
  });

  test('queue: reconcile and a pass of the poll loop never run side by side, so neither writes back an older row', async () => {
    const { db, chain, queue } = setup();
    await queue.enqueue(CHAIN, () => tx(0));
    const { publicClient } = chain.chains.get(CHAIN);
    const count = publicClient.getTransactionCount;
    let open;
    const gate = new Promise((done) => { open = done; });
    publicClient.getTransactionCount = async (a) => { await gate; return count(a); };
    const boot = queue.reconcile();
    chain.state.block += 12n;
    const pass = queue.tick();
    open();
    await Promise.all([boot, pass]);
    assert.equal((await boot).rebroadcast, 1);
    assert.equal(chain.state.sent.length, 2, 'the pass did nothing beside it: a later one raises the send');
    assert.equal(db.listPending()[0].hashes.length, 1);
    chain.state.hang = true;
    queue.tick();
    await new Promise((done) => setImmediate(done));
    const row = db.listPending()[0];
    assert.equal(row.hashes.length, 2);
    const beside = await Promise.race([queue.reconcile(), new Promise((done) => setTimeout(done, 200, 'still running'))]);
    assert.deepEqual(beside, { mined: 0, replaced: 0, rebroadcast: 0 });
    assert.deepEqual(db.listPending()[0], row);
  });

  test('queue: a request repeated while a replacement is on its way gets the hash the send keeps', async () => {
    const { db, queue, sent } = await interrupted();
    const repeated = await queue.enqueue(CHAIN, () => tx(0), { dedupeKey: 'one' });
    assert.deepEqual(repeated, { hash: sent.hash, nonce: sent.nonce, duplicate: true });
    assert.equal(db.findPendingByHash(repeated.hash).nonce, sent.nonce);
  });

  test('queue: a replacement that fails before its broadcast reserves nothing', async () => {
    const { db, cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 21000n * GWEI);
    await queue.enqueue(CHAIN, () => tx(0), { reservation });
    const wallet = chain.chains.get(CHAIN).walletClient;
    wallet.signTransaction = async () => { throw new Error('no key'); };
    chain.state.rate = rate(20n * GWEI);
    chain.state.block += 12n;
    await queue.tick();
    assert.equal(db.listPending()[0].hashes.length, 1);
    assert.equal(cap.status().spentDayWei, (21000n * GWEI).toString());
  });

  test('queue: a receipt under an earlier hash settles the send and records its real cost', async () => {
    const { db, cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 9999n);
    const { hash } = await queue.enqueue(CHAIN, () => tx(0), { reservation });
    chain.state.block += 12n;
    await queue.tick(); // bumped once: a second hash exists
    chain.state.receipts[hash] = listed(chain.state.included, { gasUsed: 20000n, effectiveGasPrice: 7n, status: 'success', transactionHash: hash, blockNumber: 101n, blockHash: blockHash(101n) });
    await queue.tick();
    assert.equal(db.listPending()[0].status, 'mined');
    assert.equal(cap.status().spentDayWei, '140000');
  });

  test('queue: a reverted receipt still counts: the gas was spent', async () => {
    const { cap, chain, queue } = setup();
    const reservation = cap.reserve(CHAIN, 9999n);
    const { hash } = await queue.enqueue(CHAIN, () => tx(0), { reservation });
    chain.state.receipts[hash] = listed(chain.state.included, { gasUsed: 30000n, effectiveGasPrice: 2n, status: 'reverted', transactionHash: hash, blockNumber: 101n, blockHash: blockHash(101n) });
    await queue.tick();
    assert.equal(cap.status().spentDayWei, '60000');
  });
});
