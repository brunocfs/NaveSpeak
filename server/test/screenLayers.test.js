import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeVideoLayers } from '../src/utils/screenLayers.js';

const rtp = (mimeType, scalabilityMode, n = 1) => ({
  codecs: [{ mimeType }],
  encodings: Array.from({ length: n }, () => ({ ...(scalabilityMode ? { scalabilityMode } : {}), maxBitrate: 1 })),
});
const off = { vp8: 1, h264: 1 };
const on = { vp8: 2, h264: 1 };
const run = (p, isScreen, flags) => [sanitizeVideoLayers(p, { isScreen, flags }), p.encodings?.[0]?.scalabilityMode];

test('flag off strips layers on screen', () => {
  const [r, mode] = run(rtp('video/VP8', 'L1T2'), true, off);
  assert.deepEqual([r.temporalLayers, mode], [1, undefined]);
});
test('flag on keeps L1T2 for vp8, strips for h264 (flag 1)', () => {
  assert.deepEqual(run(rtp('video/VP8', 'L1T2'), true, on).map((x) => x.temporalLayers ?? x), [2, 'L1T2']);
  assert.equal(run(rtp('video/H264', 'L1T2'), true, on)[1], undefined);
});
test('L1T3 is reduced to the allowed value', () => {
  const [r, mode] = run(rtp('video/VP8', 'L1T3'), true, on);
  assert.deepEqual([r.temporalLayers, mode], [2, 'L1T2']);
});
test('camera never gets layers', () => {
  assert.equal(run(rtp('video/VP8', 'L1T2'), false, on)[1], undefined);
});
test('spatial layers, simulcast and bad mode are refused or normalized', () => {
  assert.ok(run(rtp('video/VP8', 'L2T1'), true, on)[0].error);
  assert.ok(run(rtp('video/VP8', null, 2), true, on)[0].error);
  assert.equal(run(rtp('video/VP8', 'banana'), true, on)[1], undefined);
});
test('h264 with flag 2 keeps L1T2; unknown codec (VP9) falls to 1 layer', () => {
  const both = { vp8: 1, h264: 2 };
  assert.deepEqual(run(rtp('video/H264', 'L1T2'), true, both).map((x) => x.temporalLayers ?? x), [2, 'L1T2']);
  const [r, mode] = run(rtp('video/VP9', 'L1T2'), true, { vp8: 2, h264: 2 });
  assert.deepEqual([r.temporalLayers, mode], [1, undefined]);
});
test('missing/non-array encodings is invalid data, not simulcast', () => {
  assert.equal(sanitizeVideoLayers({ codecs: [] }, { isScreen: true, flags: on }).error, 'Dados inválidos.');
  assert.match(run(rtp('video/VP8', null, 2), true, on)[0].error, /Simulcast/);
});
test('no scalabilityMode is untouched', () => {
  assert.equal(run(rtp('video/VP8'), true, on)[0].temporalLayers, 1);
});
