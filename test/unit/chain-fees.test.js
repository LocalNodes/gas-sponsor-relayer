// The fees a send offers, from the real viem client over a stand-in node.
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChains } from '../../src/chain.js';
import { loadNetworks } from '../../src/config.js';

const CHAIN = 11155111;

test('chain: a send offers twice the latest base fee plus the tip, which lasts five blocks of the steepest rise', async () => {
  const base = 1_000_000n;
  const tip = 250n;
  const answers = {
    eth_chainId: `0x${CHAIN.toString(16)}`,
    eth_maxPriorityFeePerGas: `0x${tip.toString(16)}`,
    eth_getBlockByNumber: { number: '0x64', baseFeePerGas: `0x${base.toString(16)}`, transactions: [] },
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const { id, method } = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(method in answers ? { jsonrpc: '2.0', id, result: answers[method] } : { jsonrpc: '2.0', id, error: { code: -32601, message: method } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const chains = createChains({ config: { rpcUrls: { [CHAIN]: `http://127.0.0.1:${server.address().port}` }, account: null }, networks: loadNetworks() });
    const fees = await chains.get(CHAIN).publicClient.estimateFeesPerGas();
    assert.deepEqual([fees.maxFeePerGas, fees.maxPriorityFeePerGas], [2n * base + tip, tip]);
    let later = base;
    for (let i = 0; i < 5; i += 1) later += later / 8n;
    assert.ok(fees.maxFeePerGas > later, 'still enough five full blocks later');
  } finally {
    server.close();
  }
});
