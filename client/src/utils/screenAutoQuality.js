// Modo "Automático" do compartilhamento de tela (Fase 7) - módulo PURO (sem
// WebRTC/React) pra testar com amostras sintéticas. O fps é fixo; o
// controlador só escolhe degrau (altura + maxBitrate) ao longo da sessão.
// Spec: .maestri/fase7-auto-quality.md
import { FALLBACK_SCREEN_LIMITS, suggestScreenBitrateKbps } from './screenBitrate.js';

// Constantes de calibração (limiares são estimativa inicial, ver spec §11).
const WARMUP_MS = 3000;
const COOLDOWN_MS = 10_000;
const PROBE_MS = 6000;
const PROBATION_MS = 16_000;
const BAD_TICKS_DOWN = 3; // 3 ticks seguidos = 6 s
const BAD_TICKS_PROBATION = 2; // acumulados dentro da PROBATION
const UP_WAIT_MIN_MS = 30_000;
const UP_WAIT_MAX_MS = 300_000;
const FIT_MARGIN = 0.85;
const BW_BAD_RATIO = 0.8;
const FPS_BAD_RATIO = 0.85;
const FPS_BAD_MIN_DIFF = 2;
const FPS_GOOD_RATIO = 0.95;
const AVAIL_GOOD_RATIO = 0.95;
const PROBE_OK_RATIO = 0.9;

export const AUTO_LADDER_HEIGHTS = [540, 720, 1080, 1440];

const has = Number.isFinite;

// fps fixo do automático: jogo até 60, texto até 30, sempre dentro do plano.
export function autoScreenFps(contentType, limits) {
  const { screenMaxFps } = { ...FALLBACK_SCREEN_LIMITS, ...limits };
  return Math.min(contentType === 'text' ? 30 : 60, screenMaxFps);
}

// Bitrate de uma altura, já limitado ao teto do plano. Altura fora da tabela
// (captura de janela, ex.: 1000p) usa o degrau de tabela ACIMA dela.
export function autoRungKbps(height, fps, contentType, limits) {
  const l = { ...FALLBACK_SCREEN_LIMITS, ...limits };
  const step = AUTO_LADDER_HEIGHTS.find((h) => h >= height) ?? AUTO_LADDER_HEIGHTS[AUTO_LADDER_HEIGHTS.length - 1];
  return Math.min(suggestScreenBitrateKbps(`${step}p`, fps, contentType), l.screenMaxBitrateKbps);
}

// ladder: [{ height, bitrateKbps }] crescente. 540p é o piso e sempre existe.
// Se a captura não cai num degrau da tabela (janela de 1000px), ela mesma vira
// o degrau-topo: sem isso a captura seria sempre reduzida (1000px enviaria 720p).
// hwMaxHeight: maior altura em que o encoder diz "smooth" (0 = só o piso).
export function buildScreenLadder({ captureHeight, fps, contentType, limits, hwMaxHeight = Infinity }) {
  const l = { ...FALLBACK_SCREEN_LIMITS, ...limits };
  const planHeight = parseInt(l.screenMaxResolution, 10);
  const cap = l.screenMaxBitrateKbps;
  const floor = AUTO_LADDER_HEIGHTS[0];
  // 0,85 × bitrate de tabela precisa caber no teto do plano (folga de 15%)
  const fits = (h) => {
    const step = AUTO_LADDER_HEIGHTS.find((x) => x >= h) ?? AUTO_LADDER_HEIGHTS[AUTO_LADDER_HEIGHTS.length - 1];
    return FIT_MARGIN * suggestScreenBitrateKbps(`${step}p`, fps, contentType) <= cap;
  };
  if (captureHeight < floor) return [{ height: captureHeight, bitrateKbps: autoRungKbps(floor, fps, contentType, l) }];
  const heights = [...AUTO_LADDER_HEIGHTS, captureHeight]
    .filter((h, i, all) => all.indexOf(h) === i)
    .sort((a, b) => a - b)
    .filter((h) => h === floor || (h <= planHeight && h <= captureHeight && h <= hwMaxHeight && fits(h)));
  return heights.map((height) => ({ height, bitrateKbps: autoRungKbps(height, fps, contentType, l) }));
}

// Devolve { next(sample, nowMs) -> { height, maxBitrateKbps } | null, setLadder, state, start }.
// sample: { fps, sourceFps, limitReason, availKbps } - campo ausente nunca
// conta como "ruim" nem "bom".
export function createScreenAutoController(initialLadder, nowMs, fpsTarget) {
  let ladder = initialLadder;
  const top = () => ladder.length - 1;
  const startIdx = () => {
    const i = ladder.findLastIndex((r) => r.height <= 720);
    return i === -1 ? Math.min(0, top()) : i;
  };
  const state = { phase: 'WARMUP', idx: startIdx(), phaseStart: nowMs, badTicks: 0, goodSince: null, upWaitMs: UP_WAIT_MIN_MS };
  const act = (i) => ({ height: ladder[i].height, maxBitrateKbps: ladder[i].bitrateKbps });
  const go = (phase, now) => {
    state.phase = phase;
    state.phaseStart = now;
    state.badTicks = 0;
    state.goodSince = null;
  };
  const backoff = () => {
    state.upWaitMs = Math.min(state.upWaitMs * 2, UP_WAIT_MAX_MS);
  };
  const fitIndex = (availKbps) => {
    if (!has(availKbps)) return null;
    let fit = 0;
    ladder.forEach((r, i) => {
      if (r.bitrateKbps <= FIT_MARGIN * availKbps) fit = i;
    });
    return fit;
  };

  function next(sample, now) {
    const { fps, sourceFps, limitReason, availKbps } = sample;
    const rung = ladder[state.idx];
    const fpsRef = Math.min(fpsTarget, has(sourceFps) ? sourceFps : fpsTarget);
    const cpuBad = limitReason === 'cpu';
    const bwBad = limitReason === 'bandwidth' && has(availKbps) && availKbps < BW_BAD_RATIO * rung.bitrateKbps;
    // diferença absoluta mínima: em fps baixo o ratio sozinho é ruído
    const fpsBad = has(fps) && fps < FPS_BAD_RATIO * fpsRef && fpsRef - fps >= FPS_BAD_MIN_DIFF;
    const bad = cpuBad || bwBad || fpsBad;
    // Sem availableOutgoingBitrate (fora do Chromium): "good" só pelo fps.
    const good =
      !bad && has(fps) && fps >= FPS_GOOD_RATIO * fpsRef && (!has(availKbps) || availKbps >= AVAIL_GOOD_RATIO * rung.bitrateKbps);
    const elapsed = now - state.phaseStart;

    switch (state.phase) {
      case 'WARMUP':
        if (elapsed < WARMUP_MS) return null;
        state.idx = Math.min(fitIndex(availKbps) ?? state.idx, top());
        go('COOLDOWN', now);
        return act(state.idx);

      case 'COOLDOWN':
        if (elapsed >= COOLDOWN_MS) go('STEADY', now);
        return null;

      case 'STEADY':
        if (bad) {
          state.badTicks++;
          state.goodSince = null;
          if (state.badTicks >= BAD_TICKS_DOWN && state.idx > 0) {
            state.idx = Math.max(0, bwBad ? Math.min(state.idx - 1, fitIndex(availKbps) ?? state.idx - 1) : state.idx - 1);
            go('COOLDOWN', now);
            return act(state.idx);
          }
          return null;
        }
        state.badTicks = 0;
        if (!good) state.goodSince = null;
        else state.goodSince ??= now;
        if (state.goodSince != null && now - state.goodSince >= state.upWaitMs && state.idx < top()) {
          go('PROBE', now);
          // sonda: mesma resolução, bitrate do degrau seguinte
          return { height: rung.height, maxBitrateKbps: ladder[state.idx + 1].bitrateKbps };
        }
        return null;

      case 'PROBE': {
        // maxBitrate elevado: 'bandwidth' é esperado, só CPU/fps reprovam.
        const failed = cpuBad || fpsBad;
        if (!failed && elapsed < PROBE_MS) return null;
        if (!failed && (!has(availKbps) || availKbps >= PROBE_OK_RATIO * ladder[state.idx + 1].bitrateKbps)) {
          state.idx++;
          go('PROBATION', now);
          return act(state.idx);
        }
        backoff();
        go('STEADY', now);
        return act(state.idx); // restaura o maxBitrate do degrau
      }

      case 'PROBATION':
        if (bad) state.badTicks++;
        if (state.badTicks >= BAD_TICKS_PROBATION) {
          state.idx--;
          backoff();
          go('COOLDOWN', now);
          return act(state.idx);
        }
        if (elapsed >= PROBATION_MS) {
          state.upWaitMs = UP_WAIT_MIN_MS;
          go('STEADY', now);
        }
        return null;
    }
    return null;
  }

  // Troca de fonte: escada nova (captureHeight mudou) - mantém a altura atual
  // se ainda existir, senão o maior degrau abaixo; COOLDOWN e reaplica.
  function setLadder(newLadder, now) {
    const height = ladder[state.idx].height;
    ladder = newLadder;
    const i = ladder.findLastIndex((r) => r.height <= height);
    state.idx = i === -1 ? 0 : i;
    go('COOLDOWN', now);
    return act(state.idx);
  }

  return { next, setLadder, state, start: { idx: state.idx, height: ladder[state.idx].height } };
}
