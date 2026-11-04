// node --test src/utils/screenAutoQuality.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildScreenLadder, createScreenAutoController } from './screenAutoQuality.js';

const FPS = 60;
const limits = { screenMaxResolution: '1440p', screenMaxFps: 60, screenMaxBitrateKbps: 12000 };
// escada: 540 (2500), 720 (4500), 1080 (8000), 1440 (12000)
const ladder = () => buildScreenLadder({ captureHeight: 1440, fps: FPS, contentType: 'game', limits });
const ok = (rung) => ({ fps: 60, sourceFps: 60, limitReason: 'none', availKbps: rung.bitrateKbps * 2 });
const bad = { fps: 30, sourceFps: 60, limitReason: 'none', availKbps: 20000 };

// controlador já em STEADY no degrau `idx` (t = 0 no início do STEADY)
function steady(idx = 2) {
  const l = ladder();
  const c = createScreenAutoController(l, 0, FPS);
  c.next({ availKbps: l[idx].bitrateKbps / 0.85 + 1 }, 4000); // WARMUP -> escolhe idx
  c.next(ok(l[idx]), 15_000); // COOLDOWN -> STEADY
  assert.equal(c.state.phase, 'STEADY');
  assert.equal(c.state.idx, idx);
  return { c, l };
}

test('1. WARMUP escolhe o degrau por availKbps; sem availKbps mantém o inicial', () => {
  const l = ladder();
  const c = createScreenAutoController(l, 0, FPS);
  assert.equal(c.start.height, 720);
  assert.equal(c.next(ok(l[1]), 1000), null);
  assert.deepEqual(c.next({ availKbps: 9500 }, 4000), { height: 1080, maxBitrateKbps: 8000 });
  const c2 = createScreenAutoController(l, 0, FPS);
  assert.deepEqual(c2.next({}, 4000), { height: 720, maxBitrateKbps: 4500 });
});

test('2. 3 ticks ruins descem; 2 ruins + 1 bom não', () => {
  const { c } = steady();
  assert.equal(c.next(bad, 16_000), null);
  assert.equal(c.next(bad, 18_000), null);
  assert.equal(c.next(bad, 20_000).height, 720);

  const s = steady();
  s.c.next(bad, 16_000);
  s.c.next(bad, 18_000);
  s.c.next(ok(s.l[2]), 20_000);
  assert.equal(s.c.next(bad, 22_000), null);
  assert.equal(s.c.state.idx, 2);
});

test('3. queda forte de banda salta mais de um degrau', () => {
  const { c } = steady(3);
  const s = { fps: 50, sourceFps: 60, limitReason: 'bandwidth', availKbps: 3000 };
  c.next(s, 16_000);
  c.next(s, 18_000);
  assert.equal(c.next(s, 20_000).height, 540); // 3000*0.85 só cabe o piso
});

test('4. limitação por CPU desce exatamente 1 degrau', () => {
  const { c } = steady(3);
  const s = { fps: 60, sourceFps: 60, limitReason: 'cpu', availKbps: 30000 };
  c.next(s, 16_000);
  c.next(s, 18_000);
  assert.equal(c.next(s, 20_000).height, 1080);
});

test('5. tela parada (fps = sourceFps baixo) não desce', () => {
  const { c } = steady();
  for (let t = 16_000; t < 40_000; t += 2000) {
    assert.equal(c.next({ fps: 5, sourceFps: 5, limitReason: 'none', availKbps: 30000 }, t), null);
  }
  assert.equal(c.state.idx, 2);
});

test('6. COOLDOWN ignora amostras ruins', () => {
  const l = ladder();
  const c = createScreenAutoController(l, 0, FPS);
  c.next(ok(l[1]), 4000); // -> COOLDOWN
  for (let t = 6000; t < 14_000; t += 2000) assert.equal(c.next(bad, t), null);
  assert.equal(c.state.phase, 'COOLDOWN');
});

// leva o controlador até a PROBE (idx 1, 720p)
function toProbe() {
  const { c, l } = steady(1);
  assert.equal(c.next(ok(l[1]), 20_000), null);
  const probe = c.next(ok(l[1]), 50_000); // 30 s de "bom" desde 20_000
  assert.equal(c.state.phase, 'PROBE');
  assert.deepEqual(probe, { height: 720, maxBitrateKbps: 8000 });
  return { c, l, t0: c.state.phaseStart };
}

test('7. sonda falha: não sobe, upWaitMs dobra, maxBitrate restaurado', () => {
  const { c, l, t0 } = toProbe();
  const r = c.next({ fps: 60, sourceFps: 60, limitReason: 'bandwidth', availKbps: 5000 }, t0 + 6000);
  assert.deepEqual(r, { height: 720, maxBitrateKbps: l[1].bitrateKbps });
  assert.equal(c.state.idx, 1);
  assert.equal(c.state.phase, 'STEADY');
  assert.equal(c.state.upWaitMs, 60_000);
});

test('8. sonda passa: sobe e entra em PROBATION', () => {
  const { c, t0 } = toProbe();
  const r = c.next({ fps: 60, sourceFps: 60, limitReason: 'bandwidth', availKbps: 9000 }, t0 + 6000);
  assert.deepEqual(r, { height: 1080, maxBitrateKbps: 8000 });
  assert.equal(c.state.phase, 'PROBATION');
});

test('9. PROBATION reprovada volta e dobra upWaitMs; aprovada zera', () => {
  let p = toProbe();
  p.c.next({ fps: 60, sourceFps: 60, limitReason: 'none', availKbps: 9000 }, p.t0 + 6000);
  const t1 = p.c.state.phaseStart;
  p.c.next({ ...bad }, t1 + 2000);
  const r = p.c.next({ ...bad }, t1 + 4000);
  assert.equal(r.height, 720);
  assert.equal(p.c.state.upWaitMs, 60_000);
  assert.equal(p.c.state.phase, 'COOLDOWN');

  p = toProbe();
  p.c.state.upWaitMs = 90_000;
  p.c.next({ fps: 60, sourceFps: 60, limitReason: 'none', availKbps: 9000 }, p.t0 + 6000);
  const t2 = p.c.state.phaseStart;
  assert.equal(p.c.next(ok(p.l[2]), t2 + 16_000), null);
  assert.equal(p.c.state.phase, 'STEADY');
  assert.equal(p.c.state.upWaitMs, 30_000);
});

test('10. nunca passa do topo nem abaixo do piso', () => {
  const { c } = steady(0);
  for (let t = 16_000; t < 60_000; t += 2000) assert.equal(c.next(bad, t), null);
  assert.equal(c.state.idx, 0);

  const top = steady(3);
  for (let t = 16_000; t < 200_000; t += 2000) top.c.next(ok(top.l[3]), t);
  assert.ok(top.c.state.idx <= 3);
  assert.equal(top.c.state.phase === 'PROBE', false);
});

test('11. buildScreenLadder respeita teto, captura, hw e sempre tem 540p', () => {
  const free = buildScreenLadder({
    captureHeight: 1080, fps: 60, contentType: 'game',
    limits: { screenMaxResolution: '1080p', screenMaxFps: 60, screenMaxBitrateKbps: 4000 },
  });
  assert.deepEqual(free.map((r) => r.height), [540, 720]); // 1080p60 = 8000*0.85 > 4000
  assert.ok(free.every((r) => r.bitrateKbps <= 4000));

  const l = buildScreenLadder({ captureHeight: 1440, fps: 60, contentType: 'game', limits, hwMaxHeight: 720 });
  assert.deepEqual(l.map((r) => r.height), [540, 720]);
  const cap = buildScreenLadder({ captureHeight: 720, fps: 60, contentType: 'game', limits });
  assert.deepEqual(cap.map((r) => r.height), [540, 720]);
  const tiny = buildScreenLadder({ captureHeight: 400, fps: 30, contentType: 'text', limits });
  assert.deepEqual(tiny.map((r) => r.height), [400]);
});

test('12. captura fora da tabela vira degrau-topo; hw 0 = só o piso', () => {
  const l = buildScreenLadder({ captureHeight: 1000, fps: 60, contentType: 'game', limits });
  assert.deepEqual(l.map((r) => r.height), [540, 720, 1000]);
  assert.equal(l[2].bitrateKbps, 8000); // degrau de tabela acima (1080p)
  const hw = buildScreenLadder({ captureHeight: 1000, fps: 60, contentType: 'game', limits, hwMaxHeight: 720 });
  assert.deepEqual(hw.map((r) => r.height), [540, 720]);
  const none = buildScreenLadder({ captureHeight: 1440, fps: 60, contentType: 'game', limits, hwMaxHeight: 0 });
  assert.deepEqual(none.map((r) => r.height), [540]);
  const free = buildScreenLadder({
    captureHeight: 1000, fps: 60, contentType: 'game',
    limits: { screenMaxResolution: '1080p', screenMaxFps: 60, screenMaxBitrateKbps: 4000 },
  });
  assert.ok(free.every((r) => r.bitrateKbps <= 4000));
  assert.deepEqual(free.map((r) => r.height), [540, 720]); // 1000p: 8000*0.85 > 4000
});

test('13. fps ruim exige diferença absoluta >= 2', () => {
  const l = ladder();
  const mk = () => {
    const c = createScreenAutoController(l, 0, 10);
    c.next({ availKbps: l[1].bitrateKbps / 0.85 + 1 }, 4000);
    c.next({}, 15_000);
    return c;
  };
  const noisy = mk();
  const s1 = { fps: 8.4, sourceFps: 10, limitReason: 'none', availKbps: 20000 }; // <85% mas só 1,6 fps abaixo
  for (let t = 16_000; t < 30_000; t += 2000) assert.equal(noisy.next(s1, t), null);
  assert.equal(noisy.state.idx, 1);
  const real = mk();
  const s2 = { fps: 7, sourceFps: 10, limitReason: 'none', availKbps: 20000 };
  real.next(s2, 16_000);
  real.next(s2, 18_000);
  assert.equal(real.next(s2, 20_000).height, 540);
});

test('14. sem availKbps (não-Chromium) "good" vale só pelo fps e a sonda sobe', () => {
  const l = ladder();
  const c = createScreenAutoController(l, 0, FPS);
  c.next({}, 4000);
  c.next({}, 15_000);
  const g = { fps: 60, sourceFps: 60, limitReason: 'none' };
  c.next(g, 20_000);
  assert.deepEqual(c.next(g, 50_000), { height: 720, maxBitrateKbps: 8000 });
  assert.equal(c.state.phase, 'PROBE');
  assert.deepEqual(c.next(g, 56_000), { height: 1080, maxBitrateKbps: 8000 });
  assert.equal(c.state.phase, 'PROBATION');
});
