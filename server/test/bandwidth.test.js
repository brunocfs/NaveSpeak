import test from 'node:test';
import assert from 'node:assert/strict';
import { createBandwidthSampler } from '../src/mediasoup/bandwidth.js';

test('soma, ignora falha, cacheia e deduplica', async () => {
  let calls = 0;
  const ok = (r, s) => ({ getStats: async () => { calls++; return [{ recvBitrate: r, sendBitrate: s, ip: '1.2.3.4' }]; } });
  const bad = { getStats: async () => { throw new Error('closed'); } };
  let t = 0;
  const get = createBandwidthSampler(() => [ok(100.4, 5), ok(50, 7), bad], { now: () => t });

  const [a, b] = await Promise.all([get(), get()]);
  assert.deepEqual(a, { inBps: 150, outBps: 12, transports: 2 });
  assert.equal(a, b);
  assert.equal(calls, 2);

  await get();
  assert.equal(calls, 2); // cache
  t = 6000;
  await get();
  assert.equal(calls, 4); // expirou
});

test('listTransports lança uma vez: rejeita e não envenena', async () => {
  let boom = true;
  const get = createBandwidthSampler(() => {
    if (boom) { boom = false; throw new Error('x'); }
    return [{ getStats: async () => [{ recvBitrate: 8, sendBitrate: 1 }] }];
  });
  await assert.rejects(get(), /x/);
  assert.deepEqual(await get(), { inBps: 8, outBps: 1, transports: 1 });
});

test('getStats que nunca resolve vira falha e não trava', async () => {
  const hang = { getStats: () => new Promise(() => {}) };
  const ok = { getStats: async () => [{ recvBitrate: 4, sendBitrate: 2 }] };
  const get = createBandwidthSampler(() => [hang, ok], { timeoutMs: 20 });
  assert.deepEqual(await get(), { inBps: 4, outBps: 2, transports: 1 });
});
