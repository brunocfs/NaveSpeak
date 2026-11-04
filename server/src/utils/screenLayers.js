import { parseScalabilityMode } from 'mediasoup';

// Fase 6: camadas temporais (L1T2) só no vídeo de tela, por codec, atrás de flag.
// Muta rtpParameters.encodings[0] (apaga/reduz scalabilityMode) - é o interruptor
// de emergência: flags em 1 => producer volta a ser SIMPLE mesmo com client
// antigo/adulterado. Devolve { error } ou { temporalLayers } efetivo.
export function sanitizeVideoLayers(rtpParameters, { isScreen, flags }) {
  const encodings = rtpParameters?.encodings;
  if (!Array.isArray(encodings)) return { error: 'Dados inválidos.' };
  if (encodings.length !== 1) return { error: 'Simulcast não é suportado.' };
  const enc = encodings[0];
  const mime = String(rtpParameters.codecs?.[0]?.mimeType ?? '').toLowerCase();
  const allowed = isScreen ? (mime === 'video/vp8' ? flags.vp8 : mime === 'video/h264' ? flags.h264 : 1) : 1;

  if (enc.scalabilityMode === undefined) return { temporalLayers: 1 };
  let parsed;
  try {
    parsed = parseScalabilityMode(enc.scalabilityMode);
  } catch {
    return { error: 'Modo de escalabilidade inválido.' };
  }
  if (parsed.spatialLayers > 1) return { error: 'Camadas espaciais não são suportadas.' };
  // L1T1 e strings que o parser não reconhece (vira 1x1) = sem camadas: normaliza.
  if (parsed.temporalLayers === 1) {
    delete enc.scalabilityMode;
    return { temporalLayers: 1 };
  }
  if (parsed.temporalLayers <= allowed) return { temporalLayers: parsed.temporalLayers };
  if (allowed === 1) {
    delete enc.scalabilityMode;
    return { temporalLayers: 1 };
  }
  enc.scalabilityMode = `L1T${allowed}`;
  return { temporalLayers: allowed };
}
