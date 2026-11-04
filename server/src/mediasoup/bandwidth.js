// Banda atual de mídia (diagnóstico admin): só 3 inteiros agregados em bits/s.
// Cache curto + promessa em voo: vários admins/polling não multiplicam IPC com
// o worker, e nada roda quando ninguém consulta.
const TTL_MS = 5000;

const STATS_TIMEOUT_MS = 2000;

// Channel do mediasoup não tem timeout: sem isso um getStats travado deixaria
// a promessa em voo pendurada e, pela dedupe, todo GET seguinte.
function withTimeout(p, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('getStats timeout')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function createBandwidthSampler(listTransports, { ttlMs = TTL_MS, now = Date.now, timeoutMs = STATS_TIMEOUT_MS } = {}) {
  let cached = null;
  let cachedAt = 0;
  let inflight = null;

  async function sample() {
    // Transport que fechou/falhou/estourou o timeout é ignorado (e não conta).
    const results = (await Promise.allSettled(
      listTransports().map((t) => withTimeout(Promise.resolve().then(() => t.getStats()), timeoutMs))
    )).filter((r) => r.status === 'fulfilled' && Array.isArray(r.value));
    let inBps = 0;
    let outBps = 0;
    for (const r of results) {
      for (const s of r.value) {
        inBps += Number(s?.recvBitrate) || 0;
        outBps += Number(s?.sendBitrate) || 0;
      }
    }
    return { inBps: Math.round(inBps), outBps: Math.round(outBps), transports: results.length };
  }

  return function getBandwidth() {
    if (cached && now() - cachedAt < ttlMs) return Promise.resolve(cached);
    inflight ??= sample()
      .then((v) => {
        cached = v;
        cachedAt = now();
        return v;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}
