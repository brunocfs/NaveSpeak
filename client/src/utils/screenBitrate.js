// Tabela de bitrate/limites de tela - módulo puro (sem Electron/React) pra
// api/media.js e utils/screenAutoQuality.js (testável em node) compartilharem.
// 'game' = jogo/vídeo (movimento, ~0,07 bpp em H264); 'text' = texto/desktop
// (pouco movimento, nitidez). Default 'game'.
export const SCREEN_CONTENT_TYPES = ['game', 'text'];
export const DEFAULT_SCREEN_CONTENT_TYPE = 'game';

const SCREEN_BITRATE_SUGGESTIONS_KBPS = {
  text: {
    '540p:15': 700, '540p:30': 1000, '540p:60': 1500, // 540p: só o automático
    '720p:15': 1000, '720p:30': 1500, '720p:60': 2500,
    '1080p:15': 1500, '1080p:30': 2500, '1080p:60': 4000,
    '1440p:15': 2500, '1440p:30': 4000, '1440p:60': 6000,
  },
  game: {
    '540p:15': 1000, '540p:30': 1500, '540p:60': 2500,
    '720p:15': 1500, '720p:30': 2500, '720p:60': 4500,
    '1080p:15': 2500, '1080p:30': 5000, '1080p:60': 8000,
    '1440p:15': 4000, '1440p:30': 8000, '1440p:60': 12000,
  },
};

// Bitrate sugerido (kbps) pra combinação resolução+fps+tipo de conteúdo -
// ponto de partida quando o usuário não mexe nas configurações avançadas.
// NÃO aplica o teto do plano (ver clampScreenQuality).
export function suggestScreenBitrateKbps(resolution, frameRate, contentType = DEFAULT_SCREEN_CONTENT_TYPE) {
  return SCREEN_BITRATE_SUGGESTIONS_KBPS[contentType]?.[`${resolution}:${frameRate}`] ?? 3000;
}

// Teto de tela do usuário (turbo.limits do GET /users/me, já resolvido pelo
// servidor - o client não recalcula modo A/B). Sem limits (ainda carregando):
// 1080p/30/4000, o mesmo teto do plano grátis mais restrito.
export const FALLBACK_SCREEN_LIMITS = { screenMaxResolution: '1080p', screenMaxFps: 30, screenMaxBitrateKbps: 4000 };
