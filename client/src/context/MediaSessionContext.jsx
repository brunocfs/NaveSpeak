import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Device } from 'mediasoup-client';
import { getSocket } from '../api/socket.js';
import { reportClientEvent, watchTransportState } from '../observability/telemetry.js';
import {
  requestScreenStream,
  requestCameraStream,
  requestMicStream,
  assertMediaDevicesAvailable,
  DEFAULT_SCREEN_QUALITY,
  SCREEN_RESOLUTIONS,
  suggestScreenBitrateKbps,
  clampScreenQuality,
  FALLBACK_SCREEN_LIMITS,
} from '../api/media.js';
import {
  AUTO_LADDER_HEIGHTS,
  autoRungKbps,
  autoScreenFps,
  buildScreenLadder,
  createScreenAutoController,
} from '../utils/screenAutoQuality.js';
import { useAuth } from './AuthContext.jsx';
import { useWindowPopout } from '../hooks/useWindowPopout.js';
import { usePreferences } from './PreferencesContext.jsx';
import { usePresence } from './PresenceContext.jsx';
import { createRnnoiseStream } from '../audio/rnnoise.js';
import { createGtcrnStream } from '../audio/gtcrn.js';
import { createDeepFilterNetStream } from '../audio/deepfilternet.js';
import { createNoiseGateStream } from '../audio/noiseGate.js';
import { createMicGainStream } from '../audio/micGain.js';
import { playSound, playSoundboardSound, stopSoundboardSounds } from '../utils/sounds.js';
import { isEditableTarget } from '../utils/shortcuts.js';
import { soundboardSrc } from '../api/soundboard.js';
import CameraSetupModal from '../components/CameraSetupModal.jsx';

// Producer de tela: bitrate/fps agora vêm da qualidade escolhida pelo
// usuário no <ScreenSourcePicker> (resolução/fps + bitrate avançado
// opcional) - ver screenProduceOptions abaixo. Conteúdo de jogo (alto
// movimento) precisa de bem mais banda que uma webcam pra não "lagar" pra
// quem assiste; a estimativa de banda (BWE) do WebRTC reduz sozinha se a
// rede real de quem compartilha não aguentar o bitrate pedido.
function screenProduceOptions(quality, codec) {
  // `quality` já vem de clampScreenQuality (teto do plano aplicado).
  const { resolution, frameRate, bitrateKbps, contentType } = { ...DEFAULT_SCREEN_QUALITY, ...quality };
  const maxBitrateKbps = bitrateKbps ?? suggestScreenBitrateKbps(resolution, frameRate, contentType);
  return {
    encodings: [{ maxBitrate: maxBitrateKbps * 1000, maxFramerate: frameRate }],
    codecOptions: {
      // ~60% do máximo: sobe rápido sem estourar a banda de quem compartilha.
      videoGoogleStartBitrate: Math.round(maxBitrateKbps * 0.6),
      videoGoogleMaxBitrate: maxBitrateKbps,
    },
    ...(codec && { codec }),
  };
}

// Tipo de conteúdo escolhido no picker. Jogo/vídeo: 'motion' + o encoder
// sacrifica resolução antes do fps ('maintain-framerate'). Texto/desktop:
// 'detail' + sacrifica fps antes da nitidez ('maintain-resolution').
// (Substitui a heurística antiga fps > 30.)
function screenContentHint(quality) {
  return quality?.contentType === 'text' ? 'detail' : 'motion';
}
function screenDegradationPreference(quality) {
  return quality?.contentType === 'text' ? 'maintain-resolution' : 'maintain-framerate';
}

// Aplica no RTCRtpSender do producer de tela: bitrate/fps (só na troca de
// fonte, o produce já nasce com eles) e degradationPreference. Falha aqui
// nunca derruba o share - só perde o ajuste fino.
async function applyScreenSenderParams(sender, quality, withEncodings) {
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.[0]) return;
    if (withEncodings) {
      const { maxBitrate, maxFramerate } = screenProduceOptions(quality).encodings[0];
      params.encodings[0].maxBitrate = maxBitrate;
      params.encodings[0].maxFramerate = maxFramerate;
    }
    params.degradationPreference = screenDegradationPreference(quality);
    await sender.setParameters(params);
  } catch (err) {
    console.warn('[screen] setParameters falhou:', err.message);
  }
}

// Aplica um degrau do modo automático: só scaleResolutionDownBy + maxBitrate
// (fps e captura nunca mudam). Erro: loga e segue, o controlador reaplica na
// próxima ação.
async function applyScreenRung(sender, { height, maxBitrateKbps }, captureHeight) {
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.[0]) return;
    params.encodings[0].scaleResolutionDownBy = Math.max(1, captureHeight / height);
    params.encodings[0].maxBitrate = maxBitrateKbps * 1000;
    await sender.setParameters(params);
  } catch (err) {
    console.warn('[screen] auto: setParameters falhou:', err.message);
  }
}

// encodingInfo.smooth - erro/API ausente conta como smooth (spec fase 7).
async function encodingSmooth(mimeType, height, fps, bitrateKbps, scalabilityMode) {
  try {
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: { contentType: mimeType, width: Math.round((height * 16) / 9), height, framerate: fps, bitrate: bitrateKbps * 1000, ...(scalabilityMode && { scalabilityMode }) },
    });
    return info.smooth !== false;
  } catch {
    return true;
  }
}

// Maior altura da escada em que o encoder diz smooth (descendo; 0 = só o
// piso). A própria altura da captura entra como candidata (degrau-topo).
async function hwMaxHeightFor(mimeType, fps, contentType, limits, captureHeight, scalabilityMode) {
  const candidates = [...new Set([...AUTO_LADDER_HEIGHTS.filter((h) => h <= captureHeight), captureHeight])].sort((a, b) => b - a);
  for (const h of candidates) {
    if (await encodingSmooth(mimeType, h, fps, autoRungKbps(h, fps, contentType, limits), scalabilityMode)) return h;
  }
  return 0;
}

// Refaz a escada do automático pra uma nova altura de captura (troca de fonte
// ou janela redimensionada), mantém o degrau de mesma altura e reaplica.
async function retargetScreenAuto(auto, captureHeight, sender) {
  const hwMaxHeight = await hwMaxHeightFor(auto.mimeType, auto.fps, auto.contentType, auto.limits, captureHeight, auto.scalabilityMode);
  const ladder = buildScreenLadder({
    captureHeight, fps: auto.fps, contentType: auto.contentType, limits: auto.limits, hwMaxHeight,
  });
  const action = auto.controller.setLadder(ladder, Date.now());
  auto.captureHeight = captureHeight;
  await applyScreenRung(sender, action, captureHeight);
  return action;
}

// Fase 6: camadas temporais L1T2 no share de tela - só a 60 fps, Chrome/Edge/
// Electron, com a flag do servidor ligada pro codec e o encoder aceitando L1T2
// (H264 por hardware precisa continuar powerEfficient). Qualquer dúvida/erro =
// sem camadas (comportamento de sempre). Spec: .maestri/fase6-layers.md
async function wantScreenLayers(device, screenLayers, codec, fps, height, bitrateKbps) {
  if (fps !== 60 || device?.handlerName !== 'Chrome111') return false;
  const mimeType = codec?.mimeType ?? 'video/VP8';
  if (!(screenLayers?.[mimeType.toLowerCase() === 'video/h264' ? 'h264' : 'vp8'] >= 2)) return false;
  try {
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: {
        contentType: mimeType, width: Math.round((height * 16) / 9), height, framerate: 60,
        bitrate: bitrateKbps * 1000, scalabilityMode: 'L1T2',
      },
    });
    return info.supported === true && (!codec || info.powerEfficient === true);
  } catch {
    return false;
  }
}

// H264 só se o encoder for POR HARDWARE (powerEfficient) - em software o
// H264 pesa mais que VP8 e piora o fps. Usa a entrada H264 registrada no
// device (perfil 42e01f/packetization-mode 1 se houver); sem hardware, sem
// entrada ou sem mediaCapabilities -> undefined = mantém o padrão (VP8).
async function pickScreenCodec(device, quality) {
  try {
    const entries = device?.rtpCapabilities?.codecs?.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
    if (!entries?.length || !navigator.mediaCapabilities?.encodingInfo) return undefined;
    const { resolution, frameRate, bitrateKbps } = quality;
    const { width, height } = SCREEN_RESOLUTIONS.find((r) => r.value === resolution) ?? SCREEN_RESOLUTIONS[1];
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: { contentType: 'video/H264', width, height, framerate: frameRate, bitrate: bitrateKbps * 1000 },
    });
    if (!info.supported || !info.powerEfficient) return undefined;
    return (
      entries.find((c) => c.parameters?.['profile-level-id'] === '42e01f' && c.parameters?.['packetization-mode'] === 1) ??
      entries[0]
    );
  } catch {
    return undefined;
  }
}

// window.naveSpeak.pushToTalk só existe dentro do app Electron (exposto por
// electron/preload.js) - fora dele (navegador comum) é sempre undefined.
// Quando existe, dá pra segurar/soltar a tecla via hook global do processo
// main (electron/main.js, uiohook-napi), que funciona mesmo com a janela
// sem foco/minimizada - o listener de keydown/keyup do PRÓPRIO navegador
// (usado de qualquer forma, ver efeito abaixo) só recebe eventos com a
// janela em foco, limitação do Chromium/qualquer navegador, não tem como
// contornar de dentro do renderer sozinho.
const hasGlobalPushToTalk =
  typeof window !== 'undefined' && Boolean(window.naveSpeak?.pushToTalk);

// Timeout: sem ele, um ack que nunca volta (handler do servidor que lançou
// antes de responder, socket caído no meio) deixava joinVoice/consumeProducer
// pendurados pra sempre - "conectando..." eterno ou tile preto sem erro.
const EMIT_TIMEOUT_MS = 10_000;

function emitAsync(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(EMIT_TIMEOUT_MS).emit(event, payload, (err, response) => {
      if (err) reject(new Error('O servidor não respondeu a tempo.'));
      else if (response?.error) {
        const e = new Error(response.error);
        e.fromAck = true; // resposta do servidor (≠ timeout/erro local)
        e.code = response.code;
        e.maxBitrateKbps = response.maxBitrateKbps;
        reject(e);
      }
      else resolve(response ?? {});
    });
  });
}

// Religa o ICE do transport quando ele cai - antes nada fazia isso: o
// transport de ENVIO morria sozinho (uplink saturado por tela/câmera, troca de
// rede) e ficava morto até sair e reentrar na voz. Sintoma: ícone
// "Conectando" (sem RTT no send), a pessoa ouvia/via todo mundo (recv é outro
// transport) mas ninguém a ouvia e a câmera dela congelava pros outros.
// 'disconnected' às vezes volta sozinho - espera um pouco antes de reiniciar.
function autoRestartIce(socket, channelId, transport, direction) {
  let timer = null;
  const restart = () => {
    if (transport.closed) return;
    // O estado disconnected/failed em si já é reportado por watchTransportState;
    // aqui só marca que o restart de fato disparou.
    reportClientEvent('webrtc_ice_connection_state_changed', {
      state: transport.connectionState,
      transport_direction: direction,
      message: 'ice_restart',
    });
    emitAsync(socket, 'media:restartIce', { channelId, transportId: transport.id })
      .then(({ iceParameters }) => !transport.closed && transport.restartIce({ iceParameters }))
      .catch((err) => console.error('[ice] restart falhou:', err));
  };
  transport.on('connectionstatechange', (state) => {
    clearTimeout(timer);
    if (state === 'failed') restart();
    else if (state === 'disconnected') timer = setTimeout(restart, 3000);
  });
}

// Estado inicial/"sem chamada" de networkStats - mesmo objeto reaproveitado
// em vários lugares abaixo (reset ao desconectar, antes da primeira medição).
const EMPTY_NETWORK_STATS = { ping: null, packetLoss: null, quality: 'unknown' };

const MediaSessionContext = createContext(null);
// networkStats muda a cada poll (3 s, ping em ms quase nunca repete) - fica
// num contexto separado pra não re-renderizar todo consumidor de
// useMediaSession() (RoomPage/chat, VoicePanel, roster...) a cada medição.
// Só o ConnectionStatusButton lê isso, via useNetworkStats().
const NetworkStatsContext = createContext(EMPTY_NETWORK_STATS);

// Encapsula toda a integração com mediasoup-client (voz na Fase 3; tela e
// câmera na Fase 4 reaproveitam o mesmo sendTransport via produceTrack).
//
// IMPORTANTE: este provider é montado uma única vez em App.jsx, ACIMA de
// <Routes> - não dentro de RoomPage. A conexão de voz é INDEPENDENTE não só
// do canal de texto sendo visualizado, mas da TELA inteira: trocar de rota
// (ex.: sala -> tela inicial) nunca desmonta este componente, então o efeito
// de limpeza no fim do arquivo só dispara quando o app inteiro desmonta (fechar
// a aba) ou por chamada explícita a leaveVoice(). Antes disso vivia como hook
// local em RoomPage, e cada saída da tela de sala desmontava o hook e derrubava
// a chamada - esse era o bug.

// good/fair/poor a partir de RTT e perda de pacote - limiares arbitrários
// (mesma régua informal usada por apps de chamada: <100ms é "bom", >250ms já
// incomoda em voz). packetLoss null (sem consumer nenhum pra medir, ex.:
// sozinho no canal) não deve derrubar a nota sozinho.
function classifyNetworkQuality(ping, packetLoss) {
  if (ping == null) return 'unknown';
  if (ping <= 100 && (packetLoss == null || packetLoss <= 1)) return 'good';
  if (ping <= 250 && (packetLoss == null || packetLoss <= 5)) return 'fair';
  return 'poor';
}

// RTT do par de candidatos ICE selecionado - primeiro tenta achar via
// stat 'transport' -> selectedCandidatePairId (caminho mais direto e
// confiável), com fallback pra varrer todos os 'candidate-pair' com
// state 'succeeded' (nem todo handler/browser expõe 'transport').
function extractRttMs(report) {
  let transportStat = null;
  for (const stat of report.values()) {
    if (stat.type === 'transport') {
      transportStat = stat;
      break;
    }
  }
  if (transportStat?.selectedCandidatePairId) {
    const pair = report.get(transportStat.selectedCandidatePairId);
    if (pair && typeof pair.currentRoundTripTime === 'number') {
      return Math.round(pair.currentRoundTripTime * 1000);
    }
  }
  for (const stat of report.values()) {
    if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && typeof stat.currentRoundTripTime === 'number') {
      return Math.round(stat.currentRoundTripTime * 1000);
    }
  }
  return null;
}

// % de perda somada de todos os inbound-rtp (áudio/vídeo recebido de outros
// participantes) - reflete o que o usuário está OUVINDO/VENDO agora, não o
// upload dele. null quando não há nenhum inbound-rtp ainda (ex.: sozinho no
// canal) - packetLoss "0%" ali seria enganoso (não é 0% de perda, é "nada
// pra medir").
function extractPacketLossPercent(report) {
  let lost = 0;
  let received = 0;
  let found = false;
  for (const stat of report.values()) {
    if (stat.type === 'inbound-rtp') {
      found = true;
      lost += stat.packetsLost ?? 0;
      received += stat.packetsReceived ?? 0;
    }
  }
  if (!found || lost + received === 0) return null;
  return Math.round((lost / (lost + received)) * 1000) / 10; // 1 casa decimal
}

export function MediaSessionProvider({ children }) {
  const turboLimitsRef = useRef(null);
  const { turbo, refetchTurbo } = useAuth();
  turboLimitsRef.current = turbo?.limits ?? null;
  const refetchTurboRef = useRef(refetchTurbo);
  refetchTurboRef.current = refetchTurbo;
  const [connected, setConnected] = useState(false);
  // Ping (RTT do transport de envio) e perda de pacotes (inbound do
  // transport de recebimento) - atualizado por polling enquanto `connected`
  // (ver efeito perto do fim do arquivo). Consumido pelo ícone de estado da
  // conexão em RoomPage (ConnectionStatusButton.jsx).
  const [networkStats, setNetworkStats] = useState(EMPTY_NETWORK_STATS);
  const [voiceChannelId, setVoiceChannelId] = useState(null);
  // Metadados só de exibição (nome da sala/canal) para a barra global
  // (VoiceStatusBar) conseguir mostrar "Na voz em X" e linkar de volta pra
  // sala mesmo quando a tela atual não é mais a da sala (ex.: tela inicial).
  // Não participam da lógica de mediasoup - só o que RoomPage passou ao
  // chamar joinVoice.
  const [voiceRoomId, setVoiceRoomId] = useState(null);
  const [voiceMeta, setVoiceMeta] = useState({ roomName: null, channelName: null });
  // Roster (userId/username) do canal de voz ao qual estamos conectados -
  // igual ao que RoomPage já mantinha por servidor em `voiceRosters`, mas
  // aqui filtrado só pro canal ativo e vivendo no provider global, para o
  // VoicePanel (também global, ver abaixo) montar a grade de participantes
  // sem depender de RoomPage estar montada.
  const [voiceRoster, setVoiceRoster] = useState([]);
  // Espelha voiceRoster em ref (handleVoiceUpdate compara contra isto, não
  // contra o state - o state só atualiza no próximo render) - usado só pra
  // detectar join/leave/começo de compartilhamento de tela de QUALQUER
  // participante e tocar o som certo pra todo mundo já conectado no canal,
  // não só pra quem fez a ação (ver handleVoiceUpdate). "Inicializado" evita
  // que o PRIMEIRO voice:update depois de entrar num canal já com gente lá
  // seja lido como "todo mundo acabou de entrar" - vira só a fotografia
  // inicial, sem som nenhum.
  const voiceRosterRef = useRef([]);
  const voiceRosterInitializedRef = useRef(false);
  // Nó DOM onde o VoicePanel embutido deve portar seu conteúdo quando NÃO
  // está destacado em popout - registrado por quem estiver exibindo a UI de
  // voz embutida no momento (hoje só RoomPage, quando é o canal de voz
  // ativo). null quando nenhuma tela está exibindo o painel embutido (ex.:
  // usuário na tela inicial) - nesse caso o VoicePanel só aparece se também
  // houver um popout aberto.
  const [panelAnchor, setPanelAnchor] = useState(null);
  // Janela destacada do painel de voz (ver useWindowPopout) - vive aqui, não
  // dentro de VoicePanel, para sobreviver à troca de tela: antes ficava presa
  // ao ciclo de vida de VoicePanel (montado só dentro de RoomPage) e por isso
  // fechava sozinha ao voltar pra tela inicial.
  const { popout, open: openPopout, close: closePopout } = useWindowPopout();
  const [muted, setMuted] = useState(false);
  const [remoteStreams, setRemoteStreams] = useState([]);
  const [error, setError] = useState(null);
  const [sharingScreen, setSharingScreen] = useState(false);
  // { sourceId, sourceName, surface, resolution, frameRate, startedAt } do MEU share
  // (ScreenShareStatus). Qualidade é a configurada; startedAt zera na troca
  // de fonte.
  const [screenShareInfo, setScreenShareInfo] = useState(null);
  // Share iniciando: o ref é a trava (clique duplo criaria 2 producers), o
  // estado só desabilita o botão.
  const screenStartingRef = useRef(false);
  const [screenStarting, setScreenStarting] = useState(false);
  // Áudio OPCIONAL do compartilhamento de tela (system/app audio, produzido
  // como um producer À PARTE do vídeo - ver shareScreen/startScreenAudio
  // abaixo). O volume é só de quem OUVE (local, per-listener, vive em
  // PreferencesContext igual userVolumes, ver getScreenAudioVolume/
  // setScreenAudioVolume lá) - quem compartilha não controla.
  const [screenAudioEnabled, setScreenAudioEnabled] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  // CameraSetupModal aberto (ver shareCamera).
  const [cameraSetupOpen, setCameraSetupOpen] = useState(false);
  const [localScreenStream, setLocalScreenStream] = useState(null);
  const [localCameraStream, setLocalCameraStream] = useState(null);
  // Stream CRUA do próprio mic (a capturada em joinVoice, antes do RNNoise -
  // ver denoiserRef abaixo) - só existe pra alimentar o anel de "falando" do
  // PRÓPRIO usuário (useSpeaking em VoiceRosterEntry/ParticipantTile), que
  // antes só acendia pros OUTROS participantes: `remoteStreams` (usado pra
  // achar o micStream de cada linha do roster/tile) nunca inclui o próprio
  // producer, ninguém consome o próprio áudio de volta. Precisa ser STATE
  // (não só localStreamRef) porque os componentes que desenham o anel
  // precisam re-renderizar quando a stream aparece/some (entrar/sair da voz).
  const [localMicStream, setLocalMicStream] = useState(null);
  // "Silenciar todos" (deafen): para de reproduzir o áudio de todo mundo.
  // Ao ativar, também silencia o próprio microfone (como no Discord); ao
  // desativar, só reativa o mic se ele não estava mutado por escolha do
  // usuário antes do deafen (guardado em wasMutedBeforeDeafenRef).
  const [deafened, setDeafened] = useState(false);
  const wasMutedBeforeDeafenRef = useRef(false);
  // Quem está assistindo a tela compartilhada de cada usuário (chave =
  // userId de quem compartilha, valor = [{userId, username}] de quem
  // assiste) - agregado pelo SERVIDOR (voice:screenViewers, ver
  // mediasoup.handler.js) a partir do que cada cliente reporta via
  // setWatchingScreen (VoicePanel.jsx decide "assistindo ou não": mídia
  // oculta/aguardando clique com autoplay desligado NÃO conta). Por isso
  // não é algo que dá pra derivar só do consumer local: o consumer de tela
  // fica ativo independente da UI estar mostrando o vídeo ou não.
  const [screenViewers, setScreenViewers] = useState({});
  // userIds tocando efeito de soundboard AGORA (anel roxo em ParticipantTile/
  // VoiceRosterEntry) - dura o tempo do som. Contagem por usuário porque o
  // mesmo usuário pode sobrepor sons (limitado pelo rate limit do servidor).
  const [soundboardSpeakers, setSoundboardSpeakers] = useState(() => new Set());
  const soundboardCountsRef = useRef(new Map());
  const soundboardTimersRef = useRef(new Set());
  const clearSoundboardActivity = useCallback(() => {
    stopSoundboardSounds();
    for (const t of soundboardTimersRef.current) clearTimeout(t);
    soundboardTimersRef.current.clear();
    soundboardCountsRef.current.clear();
    setSoundboardSpeakers((prev) => (prev.size ? new Set() : prev));
  }, []);
  // Espelham `muted`/`deafened` sempre atualizados, pra handleReconnect (mais
  // abaixo) ler o valor ATUAL sem precisar re-registrar os listeners de
  // socket a cada toggle (ele vive num useEffect com deps fixas, então uma
  // closure normal capturaria o valor do primeiro render pra sempre).
  const mutedRef = useRef(false);
  const deafenedRef = useRef(false);
  const cameraOnRef = useRef(false);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);
  useEffect(() => {
    deafenedRef.current = deafened;
    // Ensurdecido não ouve nem vê efeito de soundboard - corta o que estiver
    // tocando/carregando agora.
    if (deafened) clearSoundboardActivity();
  }, [deafened, clearSoundboardActivity]);
  useEffect(() => {
    cameraOnRef.current = cameraOn;
  }, [cameraOn]);
  // Travas de moderação (voice:moderateMute/voice:moderateMedia mode:'lock',
  // ver server/src/sockets/mediasoup.handler.js) sobre o PRÓPRIO usuário no
  // canal de voz atual - enquanto true, o próprio usuário não consegue
  // reverter sozinho (toggleMute/shareCamera/shareScreen abaixo recusam).
  const [audioLocked, setAudioLocked] = useState(false);
  const [mediaLocked, setMediaLocked] = useState(false);
  const audioLockedRef = useRef(false);
  useEffect(() => {
    audioLockedRef.current = audioLocked;
  }, [audioLocked]);
  // Push-to-talk: true enquanto a tecla atribuída está pressionada (ver
  // efeito de keydown/keyup mais abaixo). Independente de `muted` - é uma
  // camada por CIMA do mute manual, nunca o substitui (mutar manualmente
  // continua bloqueando transmissão mesmo com a tecla segurada).
  const [pttActive, setPttActive] = useState(false);
  const pttActiveRef = useRef(false);

  const deviceRef = useRef(null);
  const sendTransportRef = useRef(null);
  const recvTransportRef = useRef(null);
  const localStreamRef = useRef(null);
  // Controlador do grafo Web Audio do supressor de ruído WASM (RNNoise, GTCRN
  // ou DeepFilterNet3, ver audio/rnnoise.js, audio/gtcrn.js e
  // audio/deepfilternet.js) quando noiseSuppressionMode é
  // 'rnnoise'/'gtcrn'/'deepfilternet' - null no 'native'/'off'. Guardado à parte de
  // localStreamRef porque a stream "crua" continua sendo o dono da captura
  // de verdade (é ela que precisa ser parada ao sair da voz); esta é só o
  // grafo derivado que produz a track processada enviada de verdade.
  const denoiserRef = useRef(null);
  // Controlador do grafo do noise gate (sensibilidade do microfone, ver
  // audio/noiseGate.js) quando micGateEnabled - null caso contrário. Fica
  // DEPOIS do denoiser na cadeia (denoiser limpa ruído, gate silencia o que
  // sobrar abaixo do threshold), mas é um grafo à parte (destroy próprio) -
  // o gate não sabe nem precisa saber se rodou algum supressor antes dele.
  const gateRef = useRef(null);
  // Volume do mic (audio/micGain.js) - último estágio da cadeia.
  const gainRef = useRef(null);
  const micProducerRef = useRef(null);
  const screenProducerRef = useRef(null);
  const lastDisconnectRef = useRef(null); // { at, ctx } do último socket 'disconnect'
  // Modo automático (fase 7): { controller, fps, resolution, captureHeight, mimeType, contentType, limits }
  // - null no modo manual ou sem compartilhamento.
  const screenAutoRef = useRef(null);
  // Fase 6 (camadas temporais): flags do servidor ({vp8, h264}, vindas no
  // media:join), opções do produce de tela, "não pedir camadas neste share",
  // pós-checagem pendente ({ticks, hw}), ack do último produce de vídeo e a
  // última camada temporal que o servidor informou por producerId (viewer).
  const screenLayersRef = useRef(null);
  const screenProduceBaseRef = useRef(null);
  const screenNoLayersRef = useRef(false);
  const screenLayerCheckRef = useRef(null);
  const screenAckLayersRef = useRef(null);
  const screenReproducingRef = useRef(null); // promise do re-produce em andamento
  const consumerLayersRef = useRef(new Map());
  const [screenAutoRung, setScreenAutoRung] = useState(null);
  // Producer À PARTE pro áudio do compartilhamento de tela (kind 'audio',
  // appData.source 'screen-audio') - existe só enquanto screenAudioEnabled.
  const screenAudioProducerRef = useRef(null);
  // Track de vídeo/áudio ATUALMENTE em uso pelo compartilhamento de tela -
  // só existem pra guardar o listener 'ended' de trocar de fonte
  // (switchScreenSource abaixo) contra a PRÓPRIA troca: ao trocar, paramos a
  // track ANTIGA de propósito (t.stop() no cleanup do localScreenStream), o
  // que dispara 'ended' NELA também - sem checar "essa ended é da track
  // ATUAL?", esse 'ended' da antiga chamaria stopScreenShare/stopScreenAudio
  // e derrubaria o compartilhamento NOVO que acabou de substituí-la.
  const activeScreenVideoTrackRef = useRef(null);
  const activeScreenAudioTrackRef = useRef(null);
  const cameraProducerRef = useRef(null);
  const consumersRef = useRef(new Map());
  // producerId -> info de media:newProducer que chegou antes do recvTransport
  // existir (ver consumeProducer) - consumido no fim de joinVoice.
  const pendingProducersRef = useRef(new Map());
  // Trava de "join em andamento" (ver joinVoice).
  const joiningRef = useRef(false);
  // Guardam sempre a versão mais atual de stopScreenShare/stopScreenAudio/
  // stopCamera, para que os listeners 'ended' registrados no momento da
  // captura (que não podem depender de um valor de closure que muda a cada
  // render) chamem a implementação certa mesmo depois de reconexões/re-renders.
  const stopScreenShareRef = useRef(() => {});
  const stopScreenAudioRef = useRef(() => {});
  const stopCameraRef = useRef(() => {});
  // Idem, mas pra RELIGAR a câmera depois de uma reconexão (handleReconnect
  // abaixo) - shareCamera só existe como useCallback mais adiante no
  // arquivo, registrado num efeito próprio assim que definido.
  const shareCameraRef = useRef(() => {});
  // Sempre a versão mais atual de leaveVoice/joinVoice, para o handler de
  // reconexão do socket (registrado antes delas existirem) chamar a
  // implementação certa.
  const leaveVoiceRef = useRef(() => {});
  const joinVoiceRef = useRef(() => {});

  // Canal de voz atual (pode ser diferente do canal sendo visualizado).
  const channelIdRef = useRef(null);

  const socket = getSocket();
  // Preferência de dispositivo salva em Preferências > Dispositivos -
  // reaproveitada aqui ao entrar na voz (mic) e ao ligar a câmera. null =
  // padrão do sistema. O fallback de dispositivo removido acontece dentro
  // de requestMicStream/requestCameraStream (api/media.js).
  const {
    micDeviceId,
    cameraDeviceId,
    cameraBackground,
    cameraAskEveryTime,
    noiseSuppressionMode,
    noiseSuppressionLevel,
    micGateEnabled,
    micGateThresholdDb,
    pushToTalkEnabled,
    pushToTalkKey,
    micVolume,
    showActivity,
  } = usePreferences();
  const { myActivity } = usePresence();
  // Ref (não dep de buildMicChain): mudar o volume ajusta o GainNode ao vivo
  // (efeito mais abaixo), nunca recria a cadeia/reabre o microfone.
  const micVolumeRef = useRef(micVolume);
  micVolumeRef.current = micVolume;

  const addRemoteStream = useCallback((entry) => {
    setRemoteStreams((prev) => [...prev.filter((s) => s.producerId !== entry.producerId), entry]);
  }, []);

  const removeRemoteStream = useCallback((producerId) => {
    setRemoteStreams((prev) => prev.filter((s) => s.producerId !== producerId));
  }, []);

  const consumeProducer = useCallback(
    async (producerInfo) => {
      const { producerId, userId, username, kind, appData, paused } = producerInfo;
      if (!recvTransportRef.current || !deviceRef.current) {
        // media:newProducer que chega entre o ack do media:join e o
        // recvTransport existir - antes era descartado (quem começou a
        // compartilhar bem nessa hora ficava invisível/mudo pra gente).
        // joinVoice consome a fila assim que o transport fica pronto.
        if (channelIdRef.current) pendingProducersRef.current.set(producerId, producerInfo);
        return;
      }
      if (consumersRef.current.has(producerId)) return;
      try {
        const data = await emitAsync(socket, 'media:consume', {
          channelId: channelIdRef.current,
          transportId: recvTransportRef.current.id,
          producerId,
          rtpCapabilities: deviceRef.current.rtpCapabilities,
        });
        const consumer = await recvTransportRef.current.consume({
          id: data.id,
          producerId: data.producerId,
          kind: data.kind,
          rtpParameters: data.rtpParameters,
          appData: { source: appData?.source }, // só local: pollScreenStats acha o consumer de tela
        });
        consumersRef.current.set(producerId, consumer);
        await emitAsync(socket, 'media:resumeConsumer', {
          channelId: channelIdRef.current,
          consumerId: consumer.id,
        });

        const stream = new MediaStream([consumer.track]);
        // `paused` vem de quem chamou (listOtherProducers no media:join, ou
        // o payload de media:newProducer) - reflete o estado REAL do
        // producer no momento em que passamos a consumi-lo, não um "nasce
        // sempre tocando" hardcoded. Sem isso, entrar num canal com alguém
        // já mutado mostrava o mic dele como ativo até o próximo toggle.
        addRemoteStream({ producerId, userId, username, kind, appData, stream, paused: Boolean(paused) });
      } catch (err) {
        console.error('Falha ao consumir mídia remota:', err.message);
      }
    },
    [socket, addRemoteStream]
  );

  useEffect(() => {
    function handleNewProducer(payload) {
      consumeProducer(payload);
    }
    function handleProducerClosed({ producerId }) {
      pendingProducersRef.current.delete(producerId);
      const consumer = consumersRef.current.get(producerId);
      consumer?.close();
      consumersRef.current.delete(producerId);
      consumerLayersRef.current.delete(producerId);
      removeRemoteStream(producerId);
    }
    function handleStateChanged({ producerId, paused }) {
      setRemoteStreams((prev) => prev.map((s) => (s.producerId === producerId ? { ...s, paused } : s)));
    }
    // Lista de espectadores da tela de `targetUserId` mudou (alguém começou/
    // parou de assistir) - vem já pronta do servidor, agregada entre todo
    // mundo do canal (ver mediasoup.handler.js), só espelha por userId.
    function handleScreenViewers({ targetUserId, viewers }) {
      setScreenViewers((prev) => ({ ...prev, [targetUserId]: viewers ?? [] }));
    }
    // Roster do canal de voz conectado - só atualiza se for o canal em que
    // estamos (o servidor manda voice:update de todo canal de voz do
    // servidor, RoomPage usa o mesmo evento pra popular a barra lateral).
    //
    // Também é daqui que tocam os sons de entrar/sair/compartilhar tela pra
    // QUALQUER participante do canal (não só quem fez a ação) - o servidor
    // manda este mesmo evento pra todo mundo na room do canal
    // (broadcastVoicePresence em mediasoup.handler.js), então comparar o
    // roster novo contra o anterior aqui já cobre todo mundo de uma vez.
    // Exceção: "leaveCall" de quem SAIU não passa por aqui (o servidor tira o
    // socket da room ANTES de disparar este broadcast, então quem saiu nunca
    // recebe o próprio evento) - por isso leaveVoice ainda toca esse som
    // direto, só pra si mesmo; join e shareScreen não precisam disso, o
    // autor da ação já recebe o próprio broadcast normalmente.
    function handleVoiceUpdate(update) {
      if (update.channelId !== channelIdRef.current) return;
      const next = update.participants ?? [];

      if (!voiceRosterInitializedRef.current) {
        voiceRosterInitializedRef.current = true;
        voiceRosterRef.current = next;
        setVoiceRoster(next);
        return;
      }

      const prev = voiceRosterRef.current;
      const prevIds = new Set(prev.map((p) => p.userId));
      const nextIds = new Set(next.map((p) => p.userId));

      if (next.some((p) => !prevIds.has(p.userId))) playSound('joinCall');
      if (prev.some((p) => !nextIds.has(p.userId))) playSound('leaveCall');
      // "Começou" a compartilhar agora (estava false/ausente, virou true) -
      // não repete o som pra quem já estava compartilhando antes deste update.
      if (
        next.some((p) => {
          const before = prev.find((q) => q.userId === p.userId);
          return p.sharingScreen && !before?.sharingScreen;
        })
      ) {
        playSound('shareScreen');
      }

      voiceRosterRef.current = next;
      setVoiceRoster(next);
    }

    // Soundboard: o servidor manda este evento pra TODO MUNDO conectado à
    // chamada do canal (voiceRoomOf, ver mediasoup.handler.js), inclusive
    // quem tocou - reprodução é 100% client-local (ver playSoundboardSound
    // em utils/sounds.js), nunca um producer mediasoup. Filtra pelo canal
    // ativo igual handleVoiceUpdate acima (o servidor não filtra, só emite
    // pra room do canal). Ensurdecido ignora por completo (sem som e sem
    // anel roxo).
    async function handleSoundboardPlayed(update) {
      if (update.channelId !== channelIdRef.current || deafenedRef.current) return;
      const duration = await playSoundboardSound(soundboardSrc(update.filePath));
      const userId = update.playedBy?.id;
      if (!duration || !userId) return;

      const counts = soundboardCountsRef.current;
      counts.set(userId, (counts.get(userId) ?? 0) + 1);
      setSoundboardSpeakers(new Set(counts.keys()));
      const timer = setTimeout(() => {
        soundboardTimersRef.current.delete(timer);
        const left = (counts.get(userId) ?? 1) - 1;
        if (left > 0) counts.set(userId, left);
        else counts.delete(userId);
        setSoundboardSpeakers(new Set(counts.keys()));
      }, duration * 1000);
      soundboardTimersRef.current.add(timer);
    }

    // Reconexão do socket (queda de rede, ou o servidor reiniciou): o
    // transporte WebRTC anterior morreu junto com a conexão antiga, mediasoup
    // não tem como sobreviver a isso. Se o usuário estava numa chamada
    // (channelIdRef ainda setado - só é limpo por uma saída explícita),
    // refaz a entrada na voz automaticamente em vez de deixá-lo "preso" numa
    // chamada morta até ele perceber e reentrar na mão.
    async function handleReconnect() {
      const channelId = channelIdRef.current;
      if (!channelId) {
        // Fora da voz: sem rejoin, só reporta a queda guardada.
        const d = lastDisconnectRef.current;
        lastDisconnectRef.current = null;
        if (d) reportClientEvent('client_websocket_error', { error_code: 'SOCKET_DISCONNECT', message: `${d.ctx} downMs=${Date.now() - d.at}` });
        return;
      }
      reportClientEvent('webrtc_reconnect_attempted', { error_code: 'SOCKET_RECONNECTED' });
      // Captura ANTES de leaveVoiceRef - leaveVoice (chamado logo abaixo,
      // mesmo com keepMeta) sempre reseta muted/deafened pra false, porque
      // ele também serve pra sair de vez da chamada. joinVoice, por sua vez,
      // sempre cria o producer de mic NOVO e destravado. Sem recapturar e
      // reaplicar aqui, qualquer queda de rede (ou reinício do servidor, que
      // também derruba o socket) reconectava o usuário sempre destravado -
      // o mic voltava a transmitir de verdade e o ícone de ensurdecido
      // sumia pros outros, mesmo que ele tivesse mutado/ensurdecido de
      // propósito antes de cair.
      const wasMuted = mutedRef.current;
      const wasDeafened = deafenedRef.current;
      // Idem pra câmera: leaveVoice (chamado logo abaixo) sempre para a
      // track e zera cameraOn/localCameraStream, porque também serve pra
      // sair de vez da chamada - sem guardar aqui ANTES, uma queda de rede
      // sempre devolvia o usuário sem câmera, mesmo que ela estivesse ligada
      // um instante antes de cair.
      const wasCameraOn = cameraOnRef.current;
      // `startMuted` pede pro producer de mic já nascer pausado NO SERVIDOR
      // (media:produce, paused: true) - fecha de vez a janela que existia
      // antes aqui: producer nascia destravado, media:newProducer já
      // avisava o canal, e só DEPOIS um media:setProducerPaused separado
      // (que podia falhar/atrasar sob latência alta) tentava re-pausar. Sem
      // essa janela, quem nunca mutou (caso comum) não perde nada - segue o
      // mesmíssimo caminho de antes, sem round-trip a mais.
      const t0 = Date.now();
      const down = lastDisconnectRef.current;
      lastDisconnectRef.current = null;
      const downInfo = down ? `${down.ctx} downMs=${t0 - down.at} ` : '';
      try {
        await leaveVoiceRef.current({ keepMeta: true });
        await joinVoiceRef.current(channelId, { startMuted: wasMuted || wasDeafened });
        reportClientEvent('webrtc_reconnect_attempted', { error_code: 'SOCKET_REJOIN', message: `${downInfo}ok=true ms=${Date.now() - t0}` });
      } catch (err) {
        reportClientEvent('client_websocket_error', {
          error_code: 'SOCKET_REJOIN_FAILED',
          message: `${downInfo}ok=false ms=${Date.now() - t0} error=${err?.message ?? err}`.slice(0, 300),
        });
        throw err;
      }

      // Religa a câmera DEPOIS do rejoin (precisa do sendTransport novo, que
      // só existe a partir daqui) - pede o device salvo de novo via
      // requestCameraStream, sem gesto novo do usuário porque o navegador já
      // tinha concedido a permissão antes de cair. shareCamera já trata os
      // próprios erros (moderador bloqueou mídia enquanto caído, webcam
      // sumiu etc.) via setError - não precisa de try/catch aqui.
      if (wasCameraOn) {
        await shareCameraRef.current();
      }

      // Só reflete estado local/roster daqui pra baixo - o producer em si já
      // nasceu pausado (ou não) dentro de joinVoiceRef acima.
      if (wasMuted || wasDeafened) setMuted(true);
      if (wasDeafened) {
        setDeafened(true);
        socket.emit('media:setDeafened', { channelId, deafened: true });
      }
    }

    // Desconexão explícita do socket (hoje só acontece via disconnectSocket()
    // no logout, em AuthContext) - diferente de uma queda de rede, aqui não
    // há por que tentar reconectar, e como este provider vive acima de
    // <Routes> ele NÃO desmonta ao redirecionar para /login. Sem isso, uma
    // chamada ativa continuaria com câmera/mic ligados e transports "vivos"
    // no cliente mesmo depois do logout.
    function handleDisconnect(reason) {
      // Não reporta agora: a rede acabou de cair e o fetch se perderia.
      // handleReconnect envia junto com o log do rejoin.
      if (reason !== 'io client disconnect') lastDisconnectRef.current = {
        at: Date.now(),
        ctx: `reason=${reason} inVoice=${!!channelIdRef.current} share=${!!screenProducerRef.current} vis=${document.visibilityState} online=${navigator.onLine}`,
      };
      if (reason === 'io client disconnect' && channelIdRef.current) {
        leaveVoiceRef.current();
      }
    }

    // Moderação sobre o PRÓPRIO usuário (voice:moderateMute/voice:moderateMedia,
    // ver mediasoup.handler.js) - só reflete se for o canal em que estamos
    // conectados agora; um moderador travando um canal que nem estamos
    // ouvindo não deve acender indicador nenhum aqui.
    function handleAudioModerated({ channelId, muted, locked }) {
      if (channelId !== channelIdRef.current) return;
      setAudioLocked(Boolean(locked));
      if (muted) {
        micProducerRef.current?.pause();
        setMuted(true);
      }
    }
    function handleMediaModerated({ channelId, disabled, locked }) {
      if (channelId !== channelIdRef.current) return;
      setMediaLocked(Boolean(locked));
      if (disabled) {
        // O servidor já fechou os producers de vídeo (webcam/tela) - só
        // espelha o estado local (o produtor em si já morreu, o cleanup
        // completo roda via stopScreenShareRef/stopCameraRef).
        if (screenProducerRef.current) stopScreenShareRef.current();
        if (cameraProducerRef.current) stopCameraRef.current();
      }
    }
    // Desconectado da voz por um moderador (voice:moderateDisconnect).
    function handleKicked({ channelId }) {
      if (channelId !== channelIdRef.current) return;
      setError('Você foi desconectado da voz por um moderador.');
      leaveVoiceRef.current();
    }
    // Movido para outro canal de voz por um moderador (voice:moderateMove) -
    // sai do atual e entra no novo automaticamente.
    async function handleForceMove({ fromChannelId, toChannelId, toChannelName }) {
      if (fromChannelId !== channelIdRef.current) return;
      await leaveVoiceRef.current({ keepMeta: true });
      await joinVoiceRef.current(toChannelId, { channelName: toChannelName });
    }

    socket.on('media:newProducer', handleNewProducer);
    socket.on('media:producerClosed', handleProducerClosed);
    socket.on('media:producerStateChanged', handleStateChanged);
    // Camada temporal que o servidor está mandando pra ESTE viewer (null = nenhuma).
    function handleConsumerLayers({ producerId, temporalLayer }) {
      consumerLayersRef.current.set(producerId, temporalLayer ?? null);
    }
    socket.on('media:consumerLayers', handleConsumerLayers);
    // Só pra testes da fase 6: força a camada temporal de um consumer de tela.
    if (import.meta.env.DEV) {
      window.__nsSetScreenLayer = (producerId, temporalLayer) => {
        const consumer = consumersRef.current.get(producerId);
        if (!consumer) return Promise.reject(new Error('consumer não encontrado'));
        return emitAsync(socket, 'media:setConsumerPreferredLayers', {
          channelId: channelIdRef.current,
          consumerId: consumer.id,
          temporalLayer,
        });
      };
    }
    socket.on('voice:update', handleVoiceUpdate);
    socket.on('soundboard:played', handleSoundboardPlayed);
    socket.on('voice:screenViewers', handleScreenViewers);
    socket.on('voice:audioModerated', handleAudioModerated);
    socket.on('voice:mediaModerated', handleMediaModerated);
    socket.on('voice:kicked', handleKicked);
    socket.on('voice:forceMove', handleForceMove);
    socket.on('connect', handleReconnect);
    socket.on('disconnect', handleDisconnect);
    return () => {
      socket.off('media:newProducer', handleNewProducer);
      socket.off('media:producerClosed', handleProducerClosed);
      socket.off('media:producerStateChanged', handleStateChanged);
      socket.off('media:consumerLayers', handleConsumerLayers);
      if (import.meta.env.DEV) delete window.__nsSetScreenLayer;
      socket.off('voice:update', handleVoiceUpdate);
      socket.off('soundboard:played', handleSoundboardPlayed);
      socket.off('voice:screenViewers', handleScreenViewers);
      socket.off('voice:audioModerated', handleAudioModerated);
      socket.off('voice:mediaModerated', handleMediaModerated);
      socket.off('voice:kicked', handleKicked);
      socket.off('voice:forceMove', handleForceMove);
      socket.off('connect', handleReconnect);
      socket.off('disconnect', handleDisconnect);
    };
  }, [socket, consumeProducer, removeRemoteStream]);

  // Limpa toda a mídia local e avisa o servidor que saímos do canal de voz.
  // `keepMeta` é usado só pelo fluxo de reconexão (handleReconnect acima):
  // ele sai e volta a entrar no mesmo canal, então não faz sentido apagar e
  // reescrever voiceRoomId/voiceMeta - evita a barra global piscar.
  const leaveVoice = useCallback(
    async ({ keepMeta = false } = {}) => {
      const channelId = channelIdRef.current;
      if (channelId) socket.emit('media:leave', channelId);
      // Só toca se realmente havia uma chamada ativa - leaveVoice() também é
      // chamado defensivamente (ex.: início de joinVoice trocando de canal)
      // sem que o usuário estivesse conectado a nada. Diferente de
      // joinCall/shareScreen (que tocam via handleVoiceUpdate pra todo mundo
      // de uma vez): quem SAI não recebe o próprio voice:update de volta (o
      // servidor tira o socket da room antes de emitir esse broadcast, ver
      // mediasoup.handler.js) - por isso só pra si mesmo o som é disparado
      // aqui, direto; o restante do canal ouve pelo handleVoiceUpdate normal.
      if (channelId) playSound('leaveCall');

      // Sem chamada ativa não há mais o que mostrar no popout - fecha
      // explicitamente em vez de depender de VoicePanel desmontar (ele é
      // global agora, não desmonta por causa disso).
      closePopout();
      setVoiceRoster([]);
      voiceRosterRef.current = [];
      voiceRosterInitializedRef.current = false;

      denoiserRef.current?.destroy();
      denoiserRef.current = null;
      gateRef.current?.destroy();
      gateRef.current = null;
      gainRef.current?.destroy();
      gainRef.current = null;
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
      setLocalMicStream(null);
      micProducerRef.current = null;
      screenProducerRef.current = null;
      screenAutoRef.current = null;
      consumerLayersRef.current.clear();
      setScreenAutoRung(null);
      screenAudioProducerRef.current = null;
      activeScreenVideoTrackRef.current = null;
      activeScreenAudioTrackRef.current = null;
      cameraProducerRef.current = null;

      for (const consumer of consumersRef.current.values()) consumer.close();
      consumersRef.current.clear();
      pendingProducersRef.current.clear();
      joiningRef.current = false;

      sendTransportRef.current?.close();
      recvTransportRef.current?.close();
      sendTransportRef.current = null;
      recvTransportRef.current = null;
      deviceRef.current = null;

      setRemoteStreams([]);
      setConnected(false);
      setMuted(false);
      setSharingScreen(false);
      setScreenShareInfo(null);
      setScreenAudioEnabled(false);
      setCameraOn(false);
      setDeafened(false);
      wasMutedBeforeDeafenRef.current = false;
      setScreenViewers({});
      clearSoundboardActivity();
      setAudioLocked(false);
      setMediaLocked(false);
      setLocalScreenStream((stream) => {
        stream?.getTracks().forEach((t) => t.stop());
        return null;
      });
      setLocalCameraStream((stream) => {
        stream?.getTracks().forEach((t) => t.stop());
        return null;
      });
      channelIdRef.current = null;
      setVoiceChannelId(null);
      if (!keepMeta) {
        setVoiceRoomId(null);
        setVoiceMeta({ roomName: null, channelName: null });
      }
    },
    [socket, closePopout, clearSoundboardActivity]
  );

  useEffect(() => {
    leaveVoiceRef.current = leaveVoice;
  }, [leaveVoice]);

  // Monta captura crua do mic + supressor de ruído (se ligado) + noise gate
  // (se ligado) a partir dos valores ATUAIS de preferências - extraído de
  // dentro de joinVoice pra ser reaproveitado também por switchMic (troca ao
  // vivo, ver abaixo), sem duplicar a lógica de "qual supressor pra qual
  // modo" e "gate depois do supressor" nos dois lugares. Nunca toca em
  // refs/producer - só devolve as peças prontas, quem chama decide o que
  // fazer com elas (joinVoice: usa direto; switchMic: troca no producer
  // existente e só DEPOIS derruba a cadeia antiga, ver comentário lá).
  const buildMicChain = useCallback(
    async (deviceId) => {
      assertMediaDevicesAvailable();
      const { stream, fellBack } = await requestMicStream(deviceId, { noiseSuppressionMode });
      let audioTrack = stream.getAudioTracks()[0];
      let denoiser = null;
      let gate = null;

      // Modos 'rnnoise'/'gtcrn'/'deepfilternet': a captura acima já entra
      // com noiseSuppression nativo DESLIGADO (ver
      // media.js#micAudioConstraints) - o processamento de verdade é este
      // grafo WASM à parte. Falha aqui (ex.: AudioWorklet indisponível) não
      // pode derrubar a entrada na voz - segue com a track crua, só avisa.
      // (o 'deepfilternet' é o mais pesado dos três: baixa ~24MB de assets
      // sob demanda na primeira entrada em voz com esse modo - ver
      // audio/deepfilternet.js.)
      const DENOISER_BY_MODE = {
        rnnoise: [createRnnoiseStream, 'RNNoise'],
        gtcrn: [createGtcrnStream, 'GTCRN'],
        deepfilternet: [createDeepFilterNetStream, 'DeepFilterNet3'],
      };
      if (DENOISER_BY_MODE[noiseSuppressionMode]) {
        const [createDenoisedStream, label] = DENOISER_BY_MODE[noiseSuppressionMode];
        try {
          denoiser = await createDenoisedStream(stream, { level: noiseSuppressionLevel });
          audioTrack = denoiser.stream.getAudioTracks()[0];
        } catch (err) {
          console.error(err);
          setError(
            `Não foi possível ativar o supressor de ruído ${label} - entrando com o microfone sem esse processamento.`
          );
        }
      }

      // Sensibilidade do microfone (noise gate) - DEPOIS do supressor de
      // ruído acima, na track que vai mesmo pro producer (crua ou já
      // denoised). Falha aqui também não derruba a entrada na voz, mesmo
      // padrão do supressor.
      if (micGateEnabled) {
        try {
          gate = await createNoiseGateStream(new MediaStream([audioTrack]), {
            thresholdDb: micGateThresholdDb,
          });
          audioTrack = gate.stream.getAudioTracks()[0];
        } catch (err) {
          console.error(err);
          setError('Não foi possível ativar a sensibilidade do microfone - entrando sem esse processamento.');
        }
      }

      // Volume do mic - sempre criado (mesmo em 100%) pra poder ajustar ao
      // vivo sem recriar a cadeia. Falha não derruba a entrada na voz.
      let gain = null;
      try {
        gain = await createMicGainStream(new MediaStream([audioTrack]), micVolumeRef.current);
        audioTrack = gain.stream.getAudioTracks()[0];
      } catch (err) {
        console.error(err);
      }

      return { rawStream: stream, audioTrack, denoiser, gate, gain, fellBack };
    },
    [noiseSuppressionMode, noiseSuppressionLevel, micGateEnabled, micGateThresholdDb]
  );

  // Troca o microfone (dispositivo, modo/nível do supressor, ou sensibilidade)
  // AO VIVO, sem sair e reentrar no canal - monta a cadeia nova (captura +
  // supressor + gate) em paralelo à antiga, só troca no producer via
  // `replaceTrack` (mexe SÓ no RTCRtpSender local, mesmo producerId, ZERO
  // round-trip com o servidor e ZERO media:newProducer pros outros - mesma
  // técnica já usada por switchScreenSource) quando a nova já está pronta, e
  // só DEPOIS derruba a antiga - assim uma falha na captura nova (dispositivo
  // desconectado no meio do caminho, por exemplo) nunca deixa a chamada sem
  // mic nenhum.
  //
  // `rebuildGenerationRef` protege contra corrida: se o usuário trocar de
  // novo (ou sair da voz) enquanto uma troca anterior ainda está em
  // andamento, o resultado da mais antiga é descartado ao chegar (nunca
  // sobrescreve o que já é mais novo).
  const rebuildGenerationRef = useRef(0);
  const switchMic = useCallback(
    async (deviceId) => {
      if (!micProducerRef.current) return;
      const myGeneration = ++rebuildGenerationRef.current;
      setError(null);
      let built;
      try {
        built = await buildMicChain(deviceId);
      } catch (err) {
        console.error(err);
        setError(err.message ?? 'Não foi possível trocar de microfone.');
        return;
      }
      const { rawStream, audioTrack, denoiser, gate, gain, fellBack } = built;

      // Ficou obsoleta (outra troca começou depois desta, ou saiu da voz
      // enquanto isso rodava) - descarta sem tocar em nada que já está no ar.
      if (myGeneration !== rebuildGenerationRef.current || !micProducerRef.current) {
        rawStream.getTracks().forEach((t) => t.stop());
        denoiser?.destroy();
        gate?.destroy();
        gain?.destroy();
        return;
      }

      if (fellBack) {
        setError('O microfone salvo em Preferências não foi encontrado - usando o padrão do sistema.');
      }

      try {
        await micProducerRef.current.replaceTrack({ track: audioTrack });
      } catch (err) {
        console.error(err);
        setError(err.message ?? 'Não foi possível trocar de microfone.');
        rawStream.getTracks().forEach((t) => t.stop());
        denoiser?.destroy();
        gate?.destroy();
        gain?.destroy();
        return;
      }

      const oldDenoiser = denoiserRef.current;
      const oldGate = gateRef.current;
      const oldGain = gainRef.current;
      const oldRawStream = localStreamRef.current;
      denoiserRef.current = denoiser;
      gateRef.current = gate;
      gainRef.current = gain;
      localStreamRef.current = rawStream;
      setLocalMicStream(rawStream);

      oldDenoiser?.destroy();
      oldGate?.destroy();
      oldGain?.destroy();
      oldRawStream?.getTracks().forEach((t) => t.stop());
    },
    [buildMicChain]
  );

  // Dispara switchMic sozinho quando dispositivo/modo/sensibilidade do mic
  // mudam em Preferências ENQUANTO já conectado - `micLiveKeyRef` guarda a
  // última combinação vista, pra só agir numa mudança de verdade (nunca no
  // instante em que `connected` vira true logo após joinVoice, que já usou
  // os valores atuais por conta própria). Nível do supressor (só o número)
  // fica de fora deste combo de propósito - é ajustado ao vivo sem
  // reconstruir nada, ver efeito de `setLevel` logo abaixo (arrastar o
  // slider não pode reabrir o microfone a cada pixel).
  const micLiveKeyRef = useRef(`${micDeviceId}|${noiseSuppressionMode}|${micGateEnabled}|${micGateThresholdDb}`);
  useEffect(() => {
    const key = `${micDeviceId}|${noiseSuppressionMode}|${micGateEnabled}|${micGateThresholdDb}`;
    if (connected && micLiveKeyRef.current !== key) {
      switchMic(micDeviceId);
    }
    micLiveKeyRef.current = key;
  }, [micDeviceId, noiseSuppressionMode, micGateEnabled, micGateThresholdDb, connected, switchMic]);

  // Nível do supressor de ruído (RNNoise/GTCRN/DeepFilterNet) ao vivo, sem
  // reconstruir a cadeia inteira - os três `create*Stream` devolvem um
  // `setLevel(pct)` próprio pra isso (ver audio/rnnoise.js, audio/gtcrn.js,
  // audio/deepfilternet.js). Não usa `connected` na guarda: se não há
  // denoiser ativo agora, a chamada é só um no-op silencioso.
  useEffect(() => {
    denoiserRef.current?.setLevel(noiseSuppressionLevel);
  }, [noiseSuppressionLevel]);

  useEffect(() => {
    gainRef.current?.setVolume(micVolume);
  }, [micVolume]);

  // Só é chamado a partir de um clique explícito do usuário ("Entrar na
  // voz") - getUserMedia nunca dispara sozinho ao carregar a página. Recebe
  // o channelId do canal de voz alvo para que a conexão seja sempre
  // explícita, e opcionalmente `meta` ({ roomId, roomName, channelName }) -
  // só para exibição na barra global (VoiceStatusBar), sem efeito na lógica
  // de mediasoup.
  const joinVoice = useCallback(
    async (channelId, meta = {}) => {
      // Duplo clique / segundo join antes do primeiro terminar criava dois
      // conjuntos de transports e um producer de mic órfão (voz duplicada,
      // mute que não silenciava o antigo). leaveVoice zera a trava, então o
      // fluxo de reconexão (leave -> join) nunca fica bloqueado.
      if (joiningRef.current) return;
      joiningRef.current = true;
      // Se já estava em outra chamada de voz, sai primeiro para não ficar em
      // dois canais ao mesmo tempo.
      if (channelIdRef.current && channelIdRef.current !== channelId) {
        await leaveVoice();
      }
      setError(null);
      // `meta.startMuted`: só o reconnect passa isso (usuário já estava
      // mutado/ensurdecido antes de cair) - pedimos pro producer de mic já
      // nascer pausado no servidor (ver media:produce abaixo), fechando de
      // vez a janela em que o mic ficaria audível pros outros entre o
      // producer nascer e um media:setProducerPaused separado chegar depois.
      // Entrada normal nunca passa isso - fluxo de quem nunca mutou continua
      // idêntico, sem round-trip extra.
      const startMuted = Boolean(meta.startMuted);
      try {
        channelIdRef.current = channelId;
        if (meta.roomId !== undefined) setVoiceRoomId(meta.roomId);
        setVoiceMeta({ roomName: meta.roomName ?? null, channelName: meta.channelName ?? null });
        const joinData = await emitAsync(socket, 'media:join', channelId);

        const device = new Device();
        await device.load({ routerRtpCapabilities: joinData.rtpCapabilities });
        deviceRef.current = device;
        screenLayersRef.current = joinData.screenLayers ?? null;

        const sendParams = await emitAsync(socket, 'media:createTransport', {
          channelId,
          direction: 'send',
        });
        const sendTransport = device.createSendTransport(sendParams);
        sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
          emitAsync(socket, 'media:connectTransport', {
            channelId,
            transportId: sendTransport.id,
            dtlsParameters,
          })
            .then(() => callback())
            .catch(errback);
        });
        sendTransport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
          emitAsync(socket, 'media:produce', {
            channelId,
            transportId: sendTransport.id,
            kind,
            rtpParameters,
            appData,
            // Só se aplica ao producer de mic (kind 'audio') - câmera/tela
            // sempre nascem ligadas, `startMuted` nunca vale pra elas.
            paused: kind === 'audio' ? startMuted : false,
          })
            .then(({ id, temporalLayers }) => {
              if (kind === 'video' && appData?.source === 'screen') screenAckLayersRef.current = temporalLayers ?? null;
              callback({ id });
            })
            .catch(errback);
        });
        watchTransportState(sendTransport, 'send');
        autoRestartIce(socket, channelId, sendTransport, 'send');
        sendTransportRef.current = sendTransport;

        const recvParams = await emitAsync(socket, 'media:createTransport', {
          channelId,
          direction: 'recv',
        });
        const recvTransport = device.createRecvTransport(recvParams);
        recvTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
          emitAsync(socket, 'media:connectTransport', {
            channelId,
            transportId: recvTransport.id,
            dtlsParameters,
          })
            .then(() => callback())
            .catch(errback);
        });
        watchTransportState(recvTransport, 'recv');
        autoRestartIce(socket, channelId, recvTransport, 'recv');
        recvTransportRef.current = recvTransport;

        // Captura + supressor de ruído + gate, ver buildMicChain acima -
        // mesma lógica reaproveitada por switchMic (troca ao vivo).
        const { rawStream, audioTrack, denoiser, gate, gain, fellBack } = await buildMicChain(micDeviceId);
        if (fellBack) {
          setError('O microfone salvo em Preferências não foi encontrado - usando o padrão do sistema.');
        }
        localStreamRef.current = rawStream;
        setLocalMicStream(rawStream);
        denoiserRef.current = denoiser;
        gateRef.current = gate;
        gainRef.current = gain;

        const micProducer = await sendTransport.produce({ track: audioTrack, appData: { source: 'mic' } });
        // Espelha localmente o que já pedimos pro servidor (`paused` no
        // media:produce acima) - servidor já nasceu pausado, mas sem isso o
        // producer local seguiria codificando/mandando RTP à toa até o
        // próximo toggle (disableTrackOnPause do mediasoup-client também
        // desliga a track de verdade aqui, não só marca o producer).
        if (startMuted) micProducer.pause();
        micProducerRef.current = micProducer;

        // Em paralelo: em série eram N x 3 round-trips e numa sala cheia o
        // áudio/vídeo de cada um aparecia aos poucos por segundos.
        const toConsume = new Map(pendingProducersRef.current);
        pendingProducersRef.current.clear();
        for (const producer of joinData.producers) toConsume.set(producer.producerId, producer);
        await Promise.all(Array.from(toConsume.values(), (producer) => consumeProducer(producer)));

        setVoiceChannelId(channelId);
        setConnected(true);
        // Toca pra si mesmo direto - o PRIMEIRO voice:update que recebemos
        // depois de conectar é sempre tratado como "foto inicial" por
        // handleVoiceUpdate (pra não soar "todo mundo entrou" quando a gente
        // entra num canal já cheio), então quem acabou de entrar nunca ouve
        // o próprio som só pelo broadcast. O resto do canal ouve por lá
        // normalmente (esse mesmo voice:update não é o primeiro PARA ELES).
        playSound('joinCall');
        setAudioLocked(Boolean(joinData.audioLocked));
        setMediaLocked(Boolean(joinData.mediaLocked));
      } catch (err) {
        console.error(err);
        setError(err.message ?? 'Não foi possível entrar na voz.');
        await leaveVoice();
      } finally {
        joiningRef.current = false;
      }
    },
    [socket, consumeProducer, leaveVoice, micDeviceId, buildMicChain]
  );

  useEffect(() => {
    joinVoiceRef.current = joinVoice;
  }, [joinVoice]);

  // Pausa/retoma o producer de mic de verdade (local + servidor) - função
  // única usada tanto pelo mute manual (toggleMute) quanto pelo push-to-talk
  // (efeitos abaixo), para as duas fontes nunca aplicarem o pause direto por
  // conta própria e brigarem sobre o estado real do producer. Não mexe em
  // `muted` - quem chama decide se isso também é uma troca de mute manual.
  const applyProducerPause = useCallback(
    async (paused) => {
      const producer = micProducerRef.current;
      if (!producer) return false;
      // MUTAR é local-primeiro: pausa o producer AQUI, antes de qualquer
      // round-trip pro servidor. producer.pause() do mediasoup-client já
      // desliga a track de verdade (disableTrackOnPause) - o mic para de
      // mandar RTP na hora, sem esperar confirmação. Antes disso rodava
      // DEPOIS do await: cada mute (mesmo sem queda de conexão) deixava o
      // mic transmitindo de verdade durante 1 round-trip inteiro até o
      // servidor confirmar - imperceptível em rede local, mas audível de
      // verdade sob latência alta (ex.: usuário nos EUA), sem precisar de
      // nenhuma reconexão pra acontecer. Privacidade > sincronismo com o
      // servidor: preferimos mutar rápido demais a mutar tarde demais.
      // DESmutar continua servidor-primeiro (abaixo) - só volta a
      // transmitir depois que o servidor confirma, porque um moderador pode
      // recusar (audioLocked) e aí NUNCA se deve religar o mic sozinho.
      if (paused) producer.pause();
      try {
        await emitAsync(socket, 'media:setProducerPaused', {
          channelId: channelIdRef.current,
          producerId: producer.id,
          paused,
        });
        if (!paused) producer.resume();
        return true;
      } catch (err) {
        console.error(err);
        // Já pausamos local acima (se paused) - fica pausado mesmo com o ack
        // falhando: seguro por padrão. Quem chamou decide se tenta de novo.
        return false;
      }
    },
    [socket]
  );

  const toggleMute = useCallback(async () => {
    if (!micProducerRef.current) return false;
    const nextMuted = !muted;
    // Áudio travado por um moderador: só ele reverte (voice:moderateMute
    // mode:'lock' de novo) - o próprio usuário pode se mutar à vontade, só
    // não consegue se DESmutar sozinho.
    if (!nextMuted && audioLocked) {
      setError('Um moderador bloqueou seu áudio neste canal.');
      return false;
    }
    // Com push-to-talk ligado, desmutar manualmente não deve religar a
    // transmissão sozinho - só tira o mute manual da frente; a tecla
    // continua mandando (some devolve o controle pro push-to-talk, que por
    // padrão fica mudo até a tecla ser pressionada de novo).
    const shouldTransmit = !nextMuted && (!pushToTalkEnabled || pttActiveRef.current);
    const ok = await applyProducerPause(!shouldTransmit);
    if (ok) setMuted(nextMuted);
    return ok;
  }, [muted, audioLocked, pushToTalkEnabled, applyProducerPause]);

  // Push-to-talk inteiro num efeito só (arma/desarma + segurar tecla) DE
  // PROPÓSITO, não dois efeitos separados: com dois efeitos, desligar
  // pushToTalkEnabled com a tecla ainda segurada rodava a limpeza dos DOIS
  // fora de ordem - o de "arma/desarma" resumia o producer, mas em seguida
  // a limpeza do efeito de tecla via `pttActiveRef` ainda true e pausava de
  // novo (achando que era um "soltar tecla" comum), deixando o mic mudo de
  // verdade enquanto a UI (baseada em `pushToTalkEnabled=false`) já mostrava
  // como transmitindo. Um efeito só, uma limpeza só, sem essa corrida.
  //
  // Só ativo com push-to-talk ligado E chamada conectada (independe de já
  // ter tecla atribuída - sem tecla, simplesmente não há handler que
  // desmute, o mic fica mudo por padrão até o usuário atribuir uma).
  useEffect(() => {
    if (!connected || !pushToTalkEnabled) return;
    // Liga: mic começa mudo por padrão - só a tecla desmuta. Não mexe se já
    // estiver mutado manualmente ou travado por moderador (nada de "padrão
    // de push-to-talk" a aplicar por cima disso).
    if (!mutedRef.current && !audioLockedRef.current) applyProducerPause(true);

    function release() {
      if (!pttActiveRef.current) return;
      pttActiveRef.current = false;
      setPttActive(false);
      if (!mutedRef.current && !audioLockedRef.current) applyProducerPause(true);
    }
    // `target` aqui é `document.activeElement` tanto pro keydown de verdade
    // (janela em foco) quanto pro pulso do hook global (Electron, janela
    // OU sem foco) - decide se ignora por estar digitando num campo de
    // texto SEM depender de foco de janela, porque isso cobre os dois
    // casos de uma vez: digitando com o app em foco, e "estava digitando e
    // trocou de janela sem tirar o foco do campo" (o campo continua sendo
    // `document.activeElement` mesmo com a janela do app em segundo plano).
    function press(target) {
      if (!pushToTalkKey || pttActiveRef.current) return;
      if (isEditableTarget(target)) return;
      pttActiveRef.current = true;
      setPttActive(true);
      if (!mutedRef.current && !audioLockedRef.current) applyProducerPause(false);
    }
    // Atalho = um ou mais `code` unidos por "+": press quando todos estão
    // segurados juntos, release quando qualquer um solta.
    const combo = pushToTalkKey ? pushToTalkKey.split('+') : [];
    const held = new Set();
    function handleKeyDown(e) {
      held.add(e.code);
      if (!e.repeat && combo.length && combo.every((c) => held.has(c))) press(e.target);
    }
    function handleKeyUp(e) {
      held.delete(e.code);
      if (combo.includes(e.code)) release();
    }
    function clearHeld() {
      held.clear();
    }
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', clearHeld);

    // Fallback SÓ pra quando não há hook global (navegador comum, fora do
    // Electron): solta sozinho se a janela perder foco (alt-tab etc.), já
    // que sem o hook o keyup nunca chegaria e o mic ficaria "preso"
    // transmitindo. Com o hook global (abaixo) o keyup de VERDADE chega
    // mesmo sem foco - soltar aqui também derrubaria o mic assim que o
    // usuário trocasse de janela segurando a tecla, o oposto do que
    // push-to-talk deveria fazer.
    if (!hasGlobalPushToTalk) window.addEventListener('blur', release);

    let unsubscribeGlobalKeyDown;
    let unsubscribeGlobalKeyUp;
    if (hasGlobalPushToTalk) {
      // `supported` reflete se o processo main conseguiu mesmo ligar o hook
      // pra essa tecla (uiohook indisponível na plataforma, ou tecla sem
      // tradução pro hook global - ver DOM_CODE_TO_UIOHOOK_KEY em
      // electron/main.js) - logado pra dar pra diagnosticar pelo DevTools
      // (Ctrl+Shift+I) sem precisar instrumentar nada na hora.
      window.naveSpeak.pushToTalk
        .setWatchedKey(pushToTalkKey)
        .then((supported) => {
          console.log(
            `[push-to-talk] hook global ${supported ? 'ativo' : 'indisponível'} para "${pushToTalkKey}" - fora do foco só funciona se "ativo".`
          );
        })
        .catch((err) => console.error('[push-to-talk] Falha ao armar o hook global:', err));
      unsubscribeGlobalKeyDown = window.naveSpeak.pushToTalk.onKeyDown(() =>
        press(document.activeElement)
      );
      unsubscribeGlobalKeyUp = window.naveSpeak.pushToTalk.onKeyUp(release);
    }

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', clearHeld);
      if (!hasGlobalPushToTalk) window.removeEventListener('blur', release);
      if (hasGlobalPushToTalk) {
        window.naveSpeak.pushToTalk.setWatchedKey(null);
        unsubscribeGlobalKeyDown?.();
        unsubscribeGlobalKeyUp?.();
      }
      // Desliga (PTT desativado, desconectou, ou trocou a tecla): sempre
      // devolve o mic ao comportamento normal (transmite direto, só mute
      // manual/trava barram) - nunca deixa preso mudo por causa de um
      // "segurar" cujo efeito não existe mais.
      pttActiveRef.current = false;
      setPttActive(false);
      if (!mutedRef.current && !audioLockedRef.current) applyProducerPause(false);
    };
  }, [connected, pushToTalkEnabled, pushToTalkKey, applyProducerPause]);

  // Ao ensurdecer, força o próprio mic mudo (lembrando se ele já estava
  // mudo por escolha do usuário, para não reativá-lo à toa ao desligar o
  // deafen). O silenciamento do áudio recebido em si acontece na UI
  // (ParticipantTile), que consulta `deafened`.
  //
  // media:setDeafened avisa o servidor (fire-and-forget, sem ack - não é uma
  // ação que possa falhar de um jeito que precise desfazer o toggle local)
  // pra que o resto do servidor veja o ícone no roster (RoomPage.jsx lê
  // `p.deafened`, ver voicePresence.js) - antes isso era um estado 100%
  // local, então só o PRÓPRIO usuário via seu ícone de ensurdecido.
  // Nomes dos sons seguem o pedido original ("mute"/"unmute"), mas a troca é
  // de DEAFEN (silenciar todos), não do mic - toggleMute (mic) não tem som
  // próprio.
  const toggleDeafen = useCallback(async () => {
    const channelId = channelIdRef.current;
    if (!deafened) {
      wasMutedBeforeDeafenRef.current = muted;
      // Mute falhou (ack perdido - ex.: socket caiu no meio e o
      // setProducerPaused foi reenviado com o producerId antigo após o
      // reconnect, que recriou o mic DESTRAVADO): não ensurdece. Antes a UI
      // e o roster mostravam "ensurdecido" com o mic transmitindo de verdade.
      if (!muted && !(await toggleMute())) {
        setError('Não foi possível silenciar o microfone - tente de novo.');
        return;
      }
      setDeafened(true);
      playSound('mute');
      if (channelId) socket.emit('media:setDeafened', { channelId, deafened: true });
    } else {
      setDeafened(false);
      playSound('unmute');
      if (!wasMutedBeforeDeafenRef.current && muted) await toggleMute();
      if (channelId) socket.emit('media:setDeafened', { channelId, deafened: false });
    }
  }, [deafened, muted, toggleMute, socket]);

  // Avisa o servidor que este cliente começou/parou de assistir a tela
  // compartilhada de `targetUserId` - fire-and-forget (mesmo padrão de
  // toggleDeafen/media:setDeafened logo acima: o toggle local já é decidido
  // por VoicePanel.jsx, não há o que desfazer se isto não chegar). O
  // servidor agrega entre todos os espectadores e devolve pra TODO MUNDO no
  // canal via voice:screenViewers - é assim que o indicador "N assistindo"
  // no tile de quem compartilha (ParticipantTile.jsx) enxerga gente além do
  // próprio usuário.
  const setWatchingScreen = useCallback(
    (targetUserId, watching) => {
      const channelId = channelIdRef.current;
      if (!channelId) return;
      socket.emit('media:setScreenViewer', { channelId, targetUserId, watching: Boolean(watching) });
    },
    [socket],
  );

  // Toca um efeito sonoro do soundboard do servidor pra todo mundo no canal
  // de voz atual (ver SoundboardPanel.jsx). Com ack (diferente de
  // toggleDeafen/setWatchingScreen acima) porque aqui HÁ o que desfazer: sem
  // permissão, ensurdecido, rate limit etc. - o painel precisa mostrar por
  // que não tocou, não só falhar em silêncio.
  const triggerSoundboardSound = useCallback(
    (soundId) => {
      const channelId = channelIdRef.current;
      if (!channelId) return Promise.reject(new Error('Você não está em um canal de voz.'));
      return emitAsync(socket, 'soundboard:play', { channelId, soundId });
    },
    [socket],
  );

  const closeProducer = useCallback(
    async (producer, { reproduce = false } = {}) => {
      if (!producer) return;
      try {
        await emitAsync(socket, 'media:closeProducer', {
          channelId: channelIdRef.current,
          producerId: producer.id,
          ...(reproduce ? { reproduce: true } : {}),
        });
      } catch (err) {
        console.error(err);
      }
      producer.close();
    },
    [socket]
  );

  // Produz o áudio (já opcional) do compartilhamento de tela como um
  // producer À PARTE do vídeo (appData.source 'screen-audio'), com a track
  // crua da captura - sem ganho nem processamento: quem compartilha não
  // controla o volume da transmissão, só quem assiste (localmente). Falha
  // aqui (produce recusado etc.) não derruba o compartilhamento de vídeo -
  // só segue sem áudio.
  const startScreenAudio = useCallback(async (rawAudioTrack) => {
    try {
      activeScreenAudioTrackRef.current = rawAudioTrack;
      // Guard contra a própria troca de fonte - ver comentário de
      // activeScreenAudioTrackRef acima.
      rawAudioTrack.addEventListener('ended', () => {
        if (activeScreenAudioTrackRef.current !== rawAudioTrack) return;
        stopScreenAudioRef.current();
      });

      const producer = await sendTransportRef.current.produce({
        track: rawAudioTrack,
        appData: { source: 'screen-audio' },
      });
      // Share parou/trocou durante o produce: este áudio já não vale.
      if (activeScreenAudioTrackRef.current !== rawAudioTrack) {
        await closeProducer(producer);
        return;
      }
      screenAudioProducerRef.current = producer;
      setScreenAudioEnabled(true);
    } catch (err) {
      console.error(err);
      if (activeScreenAudioTrackRef.current !== rawAudioTrack) return;
      activeScreenAudioTrackRef.current = null;
      setScreenAudioEnabled(false);
      setError('Não foi possível incluir o áudio no compartilhamento de tela - seguindo só com o vídeo.');
    }
  }, [closeProducer]);

  const stopScreenAudio = useCallback(async () => {
    await closeProducer(screenAudioProducerRef.current);
    screenAudioProducerRef.current = null;
    activeScreenAudioTrackRef.current = null;
    setScreenAudioEnabled(false);
  }, [closeProducer]);

  useEffect(() => {
    stopScreenAudioRef.current = stopScreenAudio;
  }, [stopScreenAudio]);

  // Compartilhar tela: só pode ser chamado a partir de um clique explícito
  // do usuário ("Compartilhar tela") - é isso que dispara o prompt nativo do
  // navegador/SO para escolher e autorizar a captura, nunca automático.
  // Exige já estar conectado na voz (sendTransport criado em joinVoice).
  // `withAudio` pede o áudio do sistema/app junto (ver requestScreenStream
  // em api/media.js) - sempre opcional, sem áudio nenhum se omitido/recusado.
  const shareScreen = useCallback(
    async (sourceId, { withAudio = false, quality, sourceName, retried = false } = {}) => {
      if (!sendTransportRef.current) {
        setError('Entre na voz antes de compartilhar a tela.');
        return;
      }
      if (mediaLocked) {
        setError('Um moderador bloqueou sua mídia neste canal.');
        return;
      }
      if (!retried) {
        if (screenStartingRef.current) return;
        screenStartingRef.current = true;
        setScreenStarting(true);
      }
      // Saiu da voz (ou reentrou) enquanto iniciava = transport diferente.
      const transport = sendTransportRef.current;
      setError(null);
      if (!retried) screenNoLayersRef.current = false; // 'sem camadas neste share' vale também no retry do teto
      screenLayerCheckRef.current = null;
      // Teto resolvido pelo servidor (useTurboLimits), lido no INÍCIO do
      // compartilhamento: mudança de modo só vale no próximo.
      const q = clampScreenQuality(quality, turboLimitsRef.current);
      let stream = null;
      let producer = null;
      let captureEnded = false;
      try {
        // Automático: fps fixo (jogo 60/texto 30; 30 se 720p60 não for smooth no
        // codec escolhido) e captura na resolução-teto do plano; a escada de
        // degraus é montada depois, com a altura REAL capturada.
        let auto = null;
        if (q.auto) {
          const limits = { ...FALLBACK_SCREEN_LIMITS, ...turboLimitsRef.current };
          let fps = autoScreenFps(q.contentType, limits);
          // codec escolhido com referência 720p (a escada filtra o resto por smooth)
          const codec = await pickScreenCodec(deviceRef.current, {
            resolution: '720p',
            frameRate: fps,
            bitrateKbps: autoRungKbps(720, fps, q.contentType, limits),
          });
          const mimeType = codec?.mimeType ?? 'video/VP8';
          if (fps === 60 && !(await encodingSmooth(mimeType, 720, 60, autoRungKbps(720, 60, q.contentType, limits)))) fps = 30;
          auto = { fps, codec, mimeType, limits, resolution: limits.screenMaxResolution };
        }
        const captured = await requestScreenStream(sourceId, {
          withAudio,
          ...q,
          ...(auto && { resolution: auto.resolution, frameRate: auto.fps }),
        });
        stream = captured.stream;
        const { hasAudio, audioError } = captured;
        const [track] = stream.getVideoTracks();
        track.contentHint = screenContentHint(q);
        activeScreenVideoTrackRef.current = track;

        // Se o usuário parar a captura pelo controle nativo do navegador/SO
        // (em vez do nosso botão), sincronizamos o estado da UI também.
        // Guard contra a própria troca de fonte - ver comentário de
        // activeScreenVideoTrackRef acima.
        track.addEventListener('ended', () => {
          if (activeScreenVideoTrackRef.current !== track) return;
          stopScreenShareRef.current();
        });

        let produceOptions;
        let codec;
        if (auto) {
          codec = auto.codec;
          const captureHeight =
            track.getSettings().height ?? SCREEN_RESOLUTIONS.find((r) => r.value === auto.resolution)?.height ?? 1080;
          // Camadas (fase 6): decide ANTES do hwMaxHeight, que passa a medir com L1T2.
          if (
            !screenNoLayersRef.current &&
            (await wantScreenLayers(
              deviceRef.current, screenLayersRef.current, codec, auto.fps, 720,
              autoRungKbps(720, auto.fps, q.contentType, auto.limits)
            ))
          ) {
            auto.scalabilityMode = 'L1T2';
          }
          const hwMaxHeight = await hwMaxHeightFor(
            auto.mimeType, auto.fps, q.contentType, auto.limits, captureHeight, auto.scalabilityMode
          );
          const ladder = buildScreenLadder({
            captureHeight, fps: auto.fps, contentType: q.contentType, limits: auto.limits, hwMaxHeight,
          });
          const controller = createScreenAutoController(ladder, Date.now(), auto.fps);
          const topKbps = ladder[ladder.length - 1].bitrateKbps;
          // maxBitrate do topo durante o aquecimento: o estimador de banda sonda até lá.
          produceOptions = {
            encodings: [
              {
                maxBitrate: topKbps * 1000,
                maxFramerate: auto.fps,
                scaleResolutionDownBy: Math.max(1, captureHeight / controller.start.height),
                ...(auto.scalabilityMode && { scalabilityMode: auto.scalabilityMode }),
              },
            ],
            codecOptions: { videoGoogleStartBitrate: Math.round(topKbps * 0.6), videoGoogleMaxBitrate: topKbps },
            ...(codec && { codec }),
          };
          screenAutoRef.current = { controller, captureHeight, ...auto, contentType: q.contentType };
          setScreenAutoRung(controller.start.height);
        } else {
          codec = await pickScreenCodec(deviceRef.current, q);
          produceOptions = screenProduceOptions(q, codec);
          const { height } = SCREEN_RESOLUTIONS.find((r) => r.value === q.resolution) ?? SCREEN_RESOLUTIONS[1];
          if (
            !screenNoLayersRef.current &&
            (await wantScreenLayers(deviceRef.current, screenLayersRef.current, codec, q.frameRate, height, q.bitrateKbps))
          ) {
            produceOptions.encodings[0].scalabilityMode = 'L1T2';
          }
        }
        if (import.meta.env.DEV) console.info('[screen-stats] codec escolhido', codec?.mimeType ?? 'VP8 (padrão)');
        // Com camadas: stopTracks:false - um produce que falha ou um re-produce
        // sem camadas (pós-checagem) reaproveita a MESMA track, que o producer
        // pararia sozinho ao fechar. As tracks são paradas em stopScreenShare.
        const layered = Boolean(produceOptions.encodings[0].scalabilityMode);
        screenAckLayersRef.current = null;
        // Captura encerrada durante o início (ex.: na escolha do codec): aborta em
        // silêncio, o catch limpa. Sem isto o mediasoup recusa com erro técnico.
        const assertCaptureAlive = () => {
          if (track.readyState !== 'ended') return;
          captureEnded = true;
          throw new Error('A captura terminou durante o início do compartilhamento.');
        };
        assertCaptureAlive();
        try {
          producer = await transport.produce({
            track,
            ...produceOptions,
            ...(layered && { stopTracks: false }),
            appData: { source: 'screen' },
          });
        } catch (err) {
          // Falhou com scalabilityMode (erro que NÃO veio do ack do servidor):
          // uma nova tentativa sem camadas, mesma track.
          if (!layered || err.fromAck) throw err;
          assertCaptureAlive();
          console.warn('[screen] produce com L1T2 falhou, tentando sem camadas:', err.message);
          screenNoLayersRef.current = true;
          if (screenAutoRef.current) screenAutoRef.current.scalabilityMode = undefined;
          const enc = { ...produceOptions.encodings[0] };
          delete enc.scalabilityMode;
          produceOptions = { ...produceOptions, encodings: [enc] };
          producer = await transport.produce({ track, ...produceOptions, appData: { source: 'screen' } });
        }
        if (sendTransportRef.current !== transport) {
          producer.close();
          producer = null; // o catch limpa a captura
          throw new Error('Saiu da voz durante o início do compartilhamento.');
        }
        // Captura terminou durante o produce: o 'ended' dela rodou antes de haver
        // producer pra fechar, então fecha aqui (no servidor também) e aborta.
        if (track.readyState === 'ended') {
          await closeProducer(producer);
          producer = null;
          assertCaptureAlive();
        }
        screenProduceBaseRef.current = produceOptions;
        screenProducerRef.current = producer;
        // Logo após o produce: com stopTracks:false, sair da voz daqui pra frente
        // só para a track se o stream já estiver no estado (ver limpeza do leaveVoice).
        setLocalScreenStream(stream);
        await applyScreenSenderParams(producer.rtpSender, q, false);
        // Parou/saiu durante o await: quem parou já limpou tudo.
        if (screenProducerRef.current !== producer) return;
        if (produceOptions.encodings[0].scalabilityMode) {
          if (screenAckLayersRef.current === 1) {
            // Servidor removeu as camadas (flag mudou): não paga o custo à toa.
            try {
              const params = producer.rtpSender.getParameters();
              params.encodings[0].scalabilityMode = 'L1T1';
              await producer.rtpSender.setParameters(params);
            } catch (err) {
              console.warn('[screen] L1T1 falhou:', err.message);
            }
            if (screenProducerRef.current !== producer) return;
            if (screenAutoRef.current) screenAutoRef.current.scalabilityMode = undefined;
          } else {
            screenLayerCheckRef.current = { ticks: 0, hw: Boolean(codec) };
          }
        }
        setScreenShareInfo({
          sourceId,
          sourceName,
          surface: track.getSettings().displaySurface,
          resolution: auto?.resolution ?? q.resolution,
          frameRate: auto?.fps ?? q.frameRate,
          startedAt: Date.now(),
        });
        setSharingScreen(true);
        // "shareScreen" toca via handleVoiceUpdate (voice:update, mesmo
        // motivo do comentário em joinVoice acima) - o broadcast que marca
        // sharingScreen:true inclui quem iniciou.

        if (hasAudio) await startScreenAudio(stream.getAudioTracks()[0]);
        if (audioError) setError(audioError);
      } catch (err) {
        console.error(err);
        // produce recusado (moderador travou mídia, transport caiu): sem
        // isso a captura seguia viva - indicador de "compartilhando" do SO
        // aceso e loopback de áudio nativo mandando PCM à toa.
        if (!producer) {
          screenAutoRef.current = null;
          setScreenAutoRung(null);
        }
        if (!producer && stream) {
          if (stream.getVideoTracks().includes(activeScreenVideoTrackRef.current)) {
            activeScreenVideoTrackRef.current = null;
          }
          stream.getTracks().forEach((t) => t.stop());
        }
        // Saiu da voz ou encerrou a captura: sem retry nem erro.
        if (captureEnded || sendTransportRef.current !== transport) return;
        // O teto caiu no meio da sessão (TURBO revogado/modo trocado): usa o
        // teto que o servidor informou e tenta UMA vez de novo.
        if (err.code === 'screen_bitrate_limit' && !retried && err.maxBitrateKbps) {
          turboLimitsRef.current = { ...turboLimitsRef.current, screenMaxBitrateKbps: err.maxBitrateKbps };
          refetchTurboRef.current?.();
          // await: a trava só solta (finally) depois da nova tentativa.
          return await shareScreen(sourceId, { withAudio, quality: q, sourceName, retried: true });
        }
        if (err.name !== 'NotAllowedError') {
          setError(err.message ?? 'Não foi possível compartilhar a tela.');
        }
      } finally {
        if (!retried) {
          screenStartingRef.current = false;
          setScreenStarting(false);
        }
      }
    },
    [mediaLocked, startScreenAudio, closeProducer]
  );

  const stopScreenShare = useCallback(async () => {
    await screenReproducingRef.current; // re-produce sem camadas em andamento (fase 6)
    await closeProducer(screenProducerRef.current);
    screenProducerRef.current = null;
    screenAutoRef.current = null;
    setScreenAutoRung(null);
    activeScreenVideoTrackRef.current = null;
    await stopScreenAudioRef.current(); // mesmo sem producer: cancela um áudio ainda iniciando
    setLocalScreenStream((stream) => {
      stream?.getTracks().forEach((t) => t.stop());
      return null;
    });
    setSharingScreen(false);
    setScreenShareInfo(null);
  }, [closeProducer]);

  useEffect(() => {
    stopScreenShareRef.current = stopScreenShare;
  }, [stopScreenShare]);

  // A janela que compartilho é a do jogo detectado? O roster só mostra o nome
  // do jogo ao lado de "AO VIVO" nesse caso. Com "Mostrar o que estou jogando"
  // desligado é sempre false, inclusive na própria linha. No navegador não há
  // sourceId nem jogo detectado.
  const sharingGame = Boolean(
    sharingScreen && showActivity && screenShareInfo?.sourceId && screenShareInfo.sourceId === myActivity?.sourceId
  );
  const sentSharingGameRef = useRef(false);
  useEffect(() => {
    // Parou de compartilhar: o servidor já zera a flag sozinho.
    if (!sharingScreen) {
      sentSharingGameRef.current = false;
      return;
    }
    if (sentSharingGameRef.current === sharingGame) return;
    sentSharingGameRef.current = sharingGame;
    socket.emit('media:setSharingGame', { channelId: channelIdRef.current, sharingGame });
  }, [socket, sharingScreen, sharingGame]);

  // Fonte que transmito: se for a janela de um jogo, o Electron fixa a detecção
  // nela. Roda na montagem com null, pra limpar o estado depois de um reload.
  const sharedSourceId = screenShareInfo?.sourceId ?? null;
  useEffect(() => {
    window.naveSpeak?.activity?.setSharing?.(sharedSourceId);
  }, [sharedSourceId]);

  // Tipo de conteúdo da sessão de tela atual (o picker na troca de fonte usa
  // este, não o do localStorage).
  const getScreenContentType = useCallback(
    () =>
      screenAutoRef.current?.contentType ??
      (activeScreenVideoTrackRef.current?.contentHint === 'detail' ? 'text' : 'game'),
    []
  );

  // Troca a fonte compartilhada (outra tela/janela/app) SEM encerrar o
  // compartilhamento - o vídeo troca via producer.replaceTrack, que só mexe
  // no RTCRtpSender local: mesmo producerId, mesmo consumer do lado de quem
  // assiste, ZERO round-trip com o servidor e ZERO evento
  // media:newProducer/media:producerClosed pros outros participantes -
  // pra eles, o vídeo só "muda de conteúdo" no mesmo lugar, sem o piscar de
  // um recompartilhar do zero. O áudio (opcional) é a única parte que ainda
  // pode exigir um producer novo (não dá pra "replaceTrack" um producer que
  // não existe, nem "remover" áudio sem fechar o producer de verdade) - mas
  // isso nunca afeta o vídeo, que já trocou por replaceTrack acima.
  const switchScreenSource = useCallback(
    async (sourceId, { withAudio, quality, sourceName } = {}) => {
      await screenReproducingRef.current; // re-produce sem camadas em andamento (fase 6)
      if (!screenProducerRef.current) {
        // Sem compartilhamento ativo pra trocar - trata como um início normal.
        return shareScreen(sourceId, { withAudio, quality, sourceName });
      }
      setError(null);
      // Sessão automática: fps/resolução de captura ficam os do início. Sessão
      // manual: um quality "auto" do picker é ignorado (mantém o modo atual).
      const autoSession = screenAutoRef.current;
      // O tipo de conteúdo é o da SESSÃO (o picker não o oferece na troca): hint,
      // bitrate sugerido e degradationPreference seguem ele, não o do picker.
      const prevTrack = activeScreenVideoTrackRef.current;
      const sessionQ = { contentType: getScreenContentType() };
      const q =
        !autoSession && quality?.auto
          ? undefined
          : quality && clampScreenQuality({ ...quality, ...sessionQ }, turboLimitsRef.current);
      const wantAudio = withAudio ?? screenAudioEnabled;
      let stream = null;
      let replaced = false;
      try {
        const captured = await requestScreenStream(sourceId, {
          withAudio: wantAudio,
          ...(autoSession ? { resolution: autoSession.resolution, frameRate: autoSession.fps } : q),
        });
        stream = captured.stream;
        const { hasAudio, audioError } = captured;
        const [newTrack] = stream.getVideoTracks();
        // Compara a TRACK ativa, não o producer: o re-produce sem camadas troca
        // o producer com o share vivo; parar/sair/outra troca mudam a track.
        const stale = (track) => !screenProducerRef.current || activeScreenVideoTrackRef.current !== track;
        const stopNew = () => stream.getTracks().forEach((t) => t.stop());
        await screenReproducingRef.current;
        if (stale(prevTrack)) return stopNew();
        // Sem `quality` (troca só de fonte) mantém o hint da captura atual.
        newTrack.contentHint = screenContentHint(sessionQ);
        // ANTES de qualquer stop() da track antiga (mais abaixo) - é essa
        // atribuição que faz o 'ended' dela ser ignorado como "própria
        // troca", ver comentário de activeScreenVideoTrackRef no topo.
        activeScreenVideoTrackRef.current = newTrack;
        newTrack.addEventListener('ended', () => {
          if (activeScreenVideoTrackRef.current !== newTrack) return;
          stopScreenShareRef.current();
        });

        await screenProducerRef.current.replaceTrack({ track: newTrack });
        replaced = true;
        if (stale(newTrack)) return stopNew();

        // getTracks() (não só getVideoTracks()) de propósito: também para a
        // track de ÁUDIO crua da captura anterior, se havia uma - sem isso
        // ela ficava viva (capturando de verdade) mesmo depois do producer
        // dela já ter sido fechado abaixo, só porque nada mais segurava essa
        // referência pra parar. Logo após o replaceTrack (não no fim): se
        // algo abaixo falhar, a captura antiga já não está mais em uso.
        setLocalScreenStream((prevStream) => {
          prevStream?.getTracks().forEach((t) => {
            if (t !== newTrack) t.stop();
          });
          return stream;
        });
        // Sessão automática mantém a qualidade do início (o `q` do picker não vale).
        setScreenShareInfo((prev) => ({
          ...prev,
          sourceId,
          sourceName,
          surface: newTrack.getSettings().displaySurface,
          ...(!autoSession && q && { resolution: q.resolution, frameRate: q.frameRate }),
          startedAt: Date.now(),
        }));

        // replaceTrack troca só a track, não os parâmetros RTP - se o
        // usuário escolheu outra qualidade no picker, aplica o novo
        // maxBitrate/maxFramerate direto no RTCRtpSender por baixo do
        // producer (API padrão WebRTC, mediasoup-client expõe via
        // `producer.rtpSender`).
        if (autoSession) {
          // Escada nova com a altura capturada agora; reaplica o degrau (o scale muda).
          const action = await retargetScreenAuto(
            autoSession,
            newTrack.getSettings().height ?? autoSession.captureHeight,
            screenProducerRef.current.rtpSender
          );
          if (stale(newTrack)) return stopNew();
          setScreenAutoRung(action.height);
        } else if (q) await applyScreenSenderParams(screenProducerRef.current.rtpSender, { ...q, ...sessionQ }, true);
        if (stale(newTrack)) return stopNew();

        await stopScreenAudioRef.current();
        if (stale(newTrack)) return stopNew();
        if (hasAudio) await startScreenAudio(stream.getAudioTracks()[0]);
        if (audioError) setError(audioError);
      } catch (err) {
        console.error(err);
        // Falhou antes do replaceTrack: a captura nova nunca entrou no
        // producer - para ela e devolve o ref pra track antiga (senão o
        // 'ended' da antiga passava a ser ignorado e a UI dessincronizava).
        if (!replaced && stream) {
          // Se o share parou no meio, o ref já não é a track nova: não ressuscita a antiga.
          if (stream.getVideoTracks().includes(activeScreenVideoTrackRef.current)) {
            activeScreenVideoTrackRef.current = prevTrack;
          }
          stream.getTracks().forEach((t) => t.stop());
        }
        if (!screenProducerRef.current || screenProducerRef.current.closed) return; // parou no meio: sem erro
        if (err.name !== 'NotAllowedError') {
          setError(err.message ?? 'Não foi possível trocar a fonte compartilhada.');
        }
      }
    },
    [shareScreen, screenAudioEnabled, startScreenAudio]
  );

  // Liga a câmera de fato. Sem argumentos usa o que está salvo em Preferências
  // (também é o caminho da reconexão, sem abrir o modal); o CameraSetupModal
  // passa a escolha feita na hora.
  const startCamera = useCallback(async ({ deviceId = cameraDeviceId, background = cameraBackground } = {}) => {
    if (!sendTransportRef.current) {
      setError('Entre na voz antes de ligar a câmera.');
      return;
    }
    if (mediaLocked) {
      setError('Um moderador bloqueou sua mídia neste canal.');
      return;
    }
    setError(null);
    let stream = null;
    let producer = null;
    try {
      const captured = await requestCameraStream(deviceId, background);
      stream = captured.stream;
      const { fellBack, backgroundError } = captured;
      if (fellBack) {
        setError('A webcam salva em Preferências não foi encontrada - usando o padrão do sistema.');
      } else if (backgroundError) {
        setError(backgroundError);
      }
      const [track] = stream.getVideoTracks();
      track.addEventListener('ended', () => stopCameraRef.current());

      producer = await sendTransportRef.current.produce({
        track,
        // Teto de banda da webcam: sem ele o Chrome sobe até ~2,5 Mbps e
        // disputa o mesmo uplink com a tela compartilhada (tela caindo pra
        // poucos FPS, transport de envio perdendo o ICE).
        encodings: [{ maxBitrate: 1_000_000 }],
        appData: { source: 'camera' },
      });
      cameraProducerRef.current = producer;
      setLocalCameraStream(stream);
      setCameraOn(true);
    } catch (err) {
      console.error(err);
      // produce recusado: desliga a webcam (luz acesa) e o processador de
      // fundo, que seguiria processando frames sem destino.
      if (!producer) stream?.getTracks().forEach((t) => t.stop());
      if (err.name !== 'NotAllowedError') {
        setError(err.message ?? 'Não foi possível ligar a câmera.');
      }
    }
  }, [mediaLocked, cameraDeviceId, cameraBackground]);

  useEffect(() => {
    shareCameraRef.current = startCamera;
  }, [startCamera]);

  // Botão de câmera: abre o CameraSetupModal (preview + dispositivo + fundo)
  // ou, com "não perguntar mais" salvo, liga direto.
  const shareCamera = useCallback(async () => {
    if (cameraAskEveryTime && sendTransportRef.current && !mediaLocked) {
      setCameraSetupOpen(true);
    } else {
      await startCamera();
    }
  }, [cameraAskEveryTime, mediaLocked, startCamera]);

  // Lado da câmera ligada no celular - ver flipCamera abaixo.
  const cameraFacingRef = useRef('user');
  const stopCamera = useCallback(async () => {
    await closeProducer(cameraProducerRef.current);
    cameraProducerRef.current = null;
    setLocalCameraStream((stream) => {
      stream?.getTracks().forEach((t) => t.stop());
      return null;
    });
    setCameraOn(false);
    cameraFacingRef.current = 'user';
  }, [closeProducer]);

  useEffect(() => {
    stopCameraRef.current = stopCamera;
  }, [stopCamera]);

  // Troca a webcam AO VIVO (dispositivo mudou em Preferências ENQUANTO a
  // câmera já está ligada) - mesma técnica de switchScreenSource/switchMic:
  // captura a nova stream, `replaceTrack` no producer existente (mesmo
  // producerId, sem media:newProducer pros outros participantes), só depois
  // para a stream antiga. Se a câmera não está ligada agora, não faz nada -
  // da próxima vez que ligar, shareCamera já lê o cameraDeviceId atual
  // sozinho, não precisa desta função.
  const switchCamera = useCallback(async (deviceId, background) => {
    if (!cameraProducerRef.current) return;
    setError(null);
    try {
      const { stream, fellBack, backgroundError } = await requestCameraStream(deviceId, background);
      if (fellBack) {
        setError('A webcam salva em Preferências não foi encontrada - usando o padrão do sistema.');
      } else if (backgroundError) {
        setError(backgroundError);
      }
      const [newTrack] = stream.getVideoTracks();
      if (!cameraProducerRef.current) {
        // Câmera foi desligada enquanto a captura acima rodava.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      newTrack.addEventListener('ended', () => stopCameraRef.current());
      try {
        await cameraProducerRef.current.replaceTrack({ track: newTrack });
      } catch (err) {
        // Troca falhou: a captura nova nunca entrou no producer - desliga.
        stream.getTracks().forEach((t) => t.stop());
        throw err;
      }
      setLocalCameraStream((prevStream) => {
        prevStream?.getTracks().forEach((t) => t.stop());
        return stream;
      });
    } catch (err) {
      console.error(err);
      setError(err.message ?? 'Não foi possível trocar de webcam.');
    }
  }, []);

  // Celular: alterna câmera frontal/traseira ao vivo (mesmo producer, via
  // replaceTrack). Diferente de switchCamera, solta a câmera atual ANTES de
  // capturar a outra: a maioria dos Android não abre duas câmeras ao mesmo
  // tempo (NotReadableError).
  const localCameraStreamRef = useRef(null);
  useEffect(() => {
    localCameraStreamRef.current = localCameraStream;
  }, [localCameraStream]);
  const flipCamera = useCallback(async () => {
    if (!cameraProducerRef.current) return;
    const next = cameraFacingRef.current === 'environment' ? 'user' : 'environment';
    setError(null);
    localCameraStreamRef.current?.getTracks().forEach((t) => t.stop());
    let stream = null;
    try {
      const captured = await requestCameraStream(null, cameraBackground, next);
      stream = captured.stream;
      if (!cameraProducerRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const [track] = stream.getVideoTracks();
      track.addEventListener('ended', () => stopCameraRef.current());
      await cameraProducerRef.current.replaceTrack({ track });
      // fellBack = aparelho sem a câmera pedida (ex.: só frontal) - o padrão
      // do sistema entrou no lugar, então o lado "atual" não mudou.
      if (captured.fellBack) setError('Este dispositivo não tem outra câmera disponível.');
      else cameraFacingRef.current = next;
      if (captured.backgroundError) setError(captured.backgroundError);
      setLocalCameraStream(stream);
    } catch (err) {
      console.error(err);
      stream?.getTracks().forEach((t) => t.stop());
      setError(err.message ?? 'Não foi possível trocar de câmera.');
      // A câmera antiga já foi parada acima - desliga de vez em vez de
      // deixar o producer mandando uma track morta.
      stopCameraRef.current();
    }
  }, [cameraBackground]);

  const cameraLiveDeviceIdRef = useRef(cameraDeviceId);
  useEffect(() => {
    if (cameraOn && cameraLiveDeviceIdRef.current !== cameraDeviceId) {
      switchCamera(cameraDeviceId, cameraBackground);
    }
    cameraLiveDeviceIdRef.current = cameraDeviceId;
  }, [cameraDeviceId, cameraBackground, cameraOn, switchCamera]);

  // Sai da chamada de voz quando o provider desmonta - como ele vive em
  // App.jsx, acima de <Routes>, isso só acontece quando o app inteiro
  // desmonta (fechar/recarregar a aba), nunca por navegação interna. Nunca
  // deixa um producer/transport "vazado" tocando em background.
  //
  // Deps VAZIO de propósito, com leaveVoiceRef em vez de leaveVoice direto:
  // leaveVoice muda de identidade sempre que closePopout muda (que muda a
  // cada abrir/fechar de popout, via useWindowPopout). Com [leaveVoice] nas
  // deps, o cleanup deste efeito rodava (chamando a leaveVoice ANTIGA, ou
  // seja, saindo da chamada de verdade) toda vez que o popout abria/fechava
  // - era esse o bug de "abrir em nova janela desconecta a chamada".
  useEffect(() => () => leaveVoiceRef.current(), []);

  // Ações de moderação de voz (mover/mutar/desconectar/desligar mídia de
  // OUTRO usuário) - simples wrappers de emitAsync, chamados pelo menu de
  // contexto do roster (VoiceRosterEntry). Não dependem de o próprio
  // usuário estar conectado à voz; por isso recebem channelId explícito em
  // vez de usar channelIdRef.
  const moderateMute = useCallback(
    (channelId, targetUserId, muted, mode = 'once') =>
      emitAsync(socket, 'voice:moderateMute', { channelId, targetUserId, muted, mode }),
    [socket]
  );
  const moderateMedia = useCallback(
    (channelId, targetUserId, disabled, mode = 'once') =>
      emitAsync(socket, 'voice:moderateMedia', { channelId, targetUserId, disabled, mode }),
    [socket]
  );
  const moderateDisconnect = useCallback(
    (channelId, targetUserId) => emitAsync(socket, 'voice:moderateDisconnect', { channelId, targetUserId }),
    [socket]
  );
  const moderateMove = useCallback(
    (channelId, targetUserId, toChannelId) =>
      emitAsync(socket, 'voice:moderateMove', { channelId, targetUserId, toChannelId }),
    [socket]
  );

  // Se o mic está REALMENTE transmitindo agora - além de `muted`/`audioLocked`,
  // com push-to-talk ligado só é true enquanto a tecla está pressionada
  // (`pttActive`). Centralizado aqui pra VoicePanel/RoomPage não duplicarem
  // essa conta pra decidir o anel de "falando"/ícone do PRÓPRIO usuário.
  const micTransmitting =
    connected && !muted && !audioLocked && (!pushToTalkEnabled || pttActive);

  // Lê as estatísticas WebRTC (getStats()) dos transports mediasoup atuais e
  // atualiza networkStats - chamado em polling pelo efeito logo abaixo,
  // nunca direto por quem consome o context.
  const pollNetworkStats = useCallback(async () => {
    const sendTransport = sendTransportRef.current;
    if (!sendTransport) return;
    try {
      const sendReport = await sendTransport.getStats();
      const ping = extractRttMs(sendReport);

      // Perda de pacote vem do transport de RECEBIMENTO (o que chega dos
      // outros participantes) - pode não existir ainda mesmo com o send
      // conectado (ex.: entrou na voz mas ninguém mais fala/liga câmera).
      let packetLoss = null;
      const recvTransport = recvTransportRef.current;
      if (recvTransport) {
        const recvReport = await recvTransport.getStats();
        packetLoss = extractPacketLossPercent(recvReport);
      }

      const quality = classifyNetworkQuality(ping, packetLoss);
      // Mesmo resultado da medição anterior -> devolve o objeto antigo e o
      // React pula o re-render do ConnectionStatusButton.
      setNetworkStats((prev) =>
        prev.ping === ping && prev.packetLoss === packetLoss && prev.quality === quality
          ? prev
          : { ping, packetLoss, quality }
      );
    } catch {
      // getStats() pode falhar num instante de transição (transport
      // fechando por reconexão) - ignora, tenta de novo no próximo tick.
    }
  }, []);

  // Só mede enquanto há chamada ativa - ao desconectar, volta pro estado
  // "sem dados" em vez de deixar o último número (ping de uma chamada que já
  // acabou) exposto no ícone.
  useEffect(() => {
    if (!connected) {
      setNetworkStats(EMPTY_NETWORK_STATS);
      return;
    }
    pollNetworkStats();
    const interval = setInterval(pollNetworkStats, 3000);
    return () => clearInterval(interval);
  }, [connected, pollNetworkStats]);

  // Pós-checagem das camadas falhou (encoder caiu pra software / sem L1T2): fecha
  // o producer e produz de novo SEM camadas com a mesma track e o degrau atual
  // - setParameters('L1T1') não bastaria, o producer no servidor seguiria SVC.
  const reproduceScreenWithoutLayers = useCallback(() => {
    if (screenReproducingRef.current) return screenReproducingRef.current;
    const run = (async () => {
      const old = screenProducerRef.current;
      const base = screenProduceBaseRef.current;
      screenLayerCheckRef.current = null;
      screenNoLayersRef.current = true;
      const auto = screenAutoRef.current;
      if (auto) auto.scalabilityMode = undefined;
      if (!old || !base || !activeScreenVideoTrackRef.current || !sendTransportRef.current) return;
      try {
        let cur = {};
        try {
          cur = old.rtpSender?.getParameters().encodings?.[0] ?? {};
        } catch {
          // sem parâmetros atuais: usa os do produce original
        }
        const enc = { ...base.encodings[0] };
        delete enc.scalabilityMode;
        if (cur.maxBitrate) enc.maxBitrate = cur.maxBitrate;
        if (cur.scaleResolutionDownBy) enc.scaleResolutionDownBy = cur.scaleResolutionDownBy;
        await closeProducer(old, { reproduce: true });
        // Relê DEPOIS do close: o share pode ter parado (stopScreenShare) ou a
        // fonte trocado enquanto esperava.
        const track = activeScreenVideoTrackRef.current;
        if (!track || track.readyState === 'ended') return;
        const producer = await sendTransportRef.current.produce({
          track,
          ...base,
          encodings: [enc],
          appData: { source: 'screen' },
        });
        if (activeScreenVideoTrackRef.current !== track) {
          await closeProducer(producer); // share parou/trocou durante o produce
          return;
        }
        screenProduceBaseRef.current = { ...base, encodings: [enc] };
        screenProducerRef.current = producer;
        // Se o produce demorou, o servidor já desistiu de esperar e zerou a flag
        // (REPRODUCE_GRACE_MS); reenvia, já que pro client o valor não mudou.
        if (sentSharingGameRef.current) {
          socket.emit('media:setSharingGame', { channelId: channelIdRef.current, sharingGame: true });
        }
        await applyScreenSenderParams(
          producer.rtpSender,
          { contentType: auto?.contentType ?? (track.contentHint === 'detail' ? 'text' : 'game') },
          false
        );
        // A escada foi medida com L1T2 - refaz sem ele e reaplica o degrau.
        if (auto && screenAutoRef.current === auto) {
          const action = await retargetScreenAuto(auto, track.getSettings().height ?? auto.captureHeight, producer.rtpSender);
          setScreenAutoRung(action.height);
        }
        screenStatsPrevRef.current.delete('send');
      } catch (err) {
        console.error('[screen] re-produce sem camadas falhou:', err);
        stopScreenShareRef.current();
      }
    })().finally(() => {
      if (screenReproducingRef.current === run) screenReproducingRef.current = null;
    });
    screenReproducingRef.current = run;
    return run;
  }, [closeProducer, socket]);

  // Telemetria do compartilhamento de tela (Fase 0 FPS/qualidade) - SÓ leitura,
  // loga console.info('[screen-stats] send'|'recv', {...}) a cada 2s enquanto
  // há producer de tela (send) e/ou consumer de tela (recv). Taxas (bitrate,
  // QP médio, atraso de jitter buffer) são delta entre duas leituras.
  const screenStatsPrevRef = useRef(new Map());
  const screenPollingRef = useRef(false);
  const pollScreenStats = useCallback(async () => {
    if (screenPollingRef.current) return;
    screenPollingRef.current = true;
    try {
    const prevMap = screenStatsPrevRef.current;
    const rate = (key, stat, field, per) => {
      const prev = prevMap.get(key);
      if (!prev) return null;
      const dv = stat[field] - prev[field];
      const dp = per === 't' ? (stat.timestamp - prev.timestamp) / 1000 : stat[per] - prev[per];
      return dp > 0 ? dv / dp : null;
    };
    const round = (n, d = 1) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
    const perSec = (v) => (v == null ? null : v * 1000); // rate() null (1º tick) não vira 0
    const pick = (report, type, kind) => {
      for (const s of report.values()) {
        if (s.type === type && (!kind || (s.kind ?? s.mediaType) === kind)) return s;
      }
      return null;
    };
    const live = new Set();
    try {
      const producer = screenProducerRef.current;
      if (producer && !producer.closed) {
        const report = await producer.getStats();
        const out = pick(report, 'outbound-rtp', 'video');
        if (out) {
          live.add('send');
          const src = pick(report, 'media-source', 'video');
          const transport = pick(report, 'transport');
          const pair =
            (transport?.selectedCandidatePairId && report.get(transport.selectedCandidatePairId)) ||
            pick(report, 'candidate-pair');
          const local = pair && report.get(pair.localCandidateId);
          const codec = out.codecId && report.get(out.codecId);
          const sentBps = rate('send', out, 'bytesSent', 't');
          const stats = {
            codec: codec?.mimeType,
            encoder: out.encoderImplementation,
            powerEfficientEncoder: out.powerEfficientEncoder,
            fps: out.framesPerSecond,
            sourceFps: src?.framesPerSecond,
            size: `${out.frameWidth}x${out.frameHeight}`,
            limitReason: out.qualityLimitationReason,
            limitDurations: out.qualityLimitationDurations,
            avgQp: round(rate('send', out, 'qpSum', 'framesEncoded')),
            targetKbps: round(out.targetBitrate / 1000, 0),
            sentKbps: round(sentBps == null ? null : (sentBps * 8) / 1000, 0),
            availKbps: round(pair?.availableOutgoingBitrate / 1000, 0),
            rttMs: round(pair?.currentRoundTripTime * 1000, 0),
            protocol: local?.protocol,
            nack: out.nackCount,
            pli: out.pliCount,
            fir: out.firCount,
            // perda do envio: quem reporta é o lado remoto (remote-inbound-rtp)
            packetsLost: pick(report, 'remote-inbound-rtp', 'video')?.packetsLost,
            scalabilityMode: out.scalabilityMode,
            layers: screenAckLayersRef.current, // temporalLayers do ack do servidor
          };
          // Modo automático: este tick alimenta o controlador (fase 7).
          const auto = screenAutoRef.current;
          if (auto) {
            // Janela redimensionada: a altura capturada mudou -> escada nova.
            const liveHeight = activeScreenVideoTrackRef.current?.getSettings().height;
            let action = null;
            if (liveHeight && liveHeight !== auto.captureHeight) {
              action = await retargetScreenAuto(auto, liveHeight, producer.rtpSender);
            }
            const availBps = pair?.availableOutgoingBitrate;
            action ??= auto.controller.next(
              {
                fps: out.framesPerSecond,
                sourceFps: src?.framesPerSecond,
                limitReason: out.qualityLimitationReason,
                availKbps: availBps == null ? null : availBps / 1000,
              },
              Date.now()
            );
            if (action) {
              setScreenAutoRung(action.height);
              await applyScreenRung(producer.rtpSender, action, auto.captureHeight);
            }
            stats.auto = { phase: auto.controller.state.phase, height: action?.height ?? null, frameHeight: out.frameHeight };
          }
          if (import.meta.env.DEV) console.info('[screen-stats] send', stats);
          prevMap.set('send', out);
          // Pós-checagem das camadas no 3º tick (~6 s): hardware perdido ou
          // scalabilityMode diferente de L1T2 -> re-produce sem camadas.
          const check = screenLayerCheckRef.current;
          if (check && ++check.ticks >= 3) {
            if ((check.hw && out.powerEfficientEncoder === false) || out.scalabilityMode !== 'L1T2') {
              console.warn('[screen-stats] camadas reprovadas, re-produce sem L1T2', {
                powerEfficientEncoder: out.powerEfficientEncoder,
                scalabilityMode: out.scalabilityMode,
              });
              await reproduceScreenWithoutLayers();
            } else {
              screenLayerCheckRef.current = null;
            }
          }
        }
      }
      // recv só alimenta o log de DEV: em produção nem chama getStats.
      if (import.meta.env.DEV) for (const [producerId, consumer] of consumersRef.current) {
        if (consumer.appData?.source !== 'screen' || consumer.closed) continue;
        const report = await consumer.getStats();
        const inb = pick(report, 'inbound-rtp', 'video');
        if (!inb) continue;
        const key = `recv:${producerId}`;
        live.add(key);
        const codec = inb.codecId && report.get(inb.codecId);
        console.info('[screen-stats] recv', producerId, {
          codec: codec?.mimeType,
          fps: inb.framesPerSecond,
          size: `${inb.frameWidth}x${inb.frameHeight}`,
          framesDropped: inb.framesDropped,
          freezeCount: inb.freezeCount,
          totalFreezesDuration: inb.totalFreezesDuration,
          jitterBufferDelayMs: round(perSec(rate(key, inb, 'jitterBufferDelay', 'jitterBufferEmittedCount')), 0),
          packetsLost: inb.packetsLost,
          temporalLayer: consumerLayersRef.current.get(producerId) ?? null, // media:consumerLayers
        });
        prevMap.set(key, inb);
      }
    } catch {
      // transição (producer/consumer fechando) - tenta no próximo tick.
    }
    for (const key of prevMap.keys()) if (!live.has(key)) prevMap.delete(key);
    } finally {
      screenPollingRef.current = false;
    }
  }, [reproduceScreenWithoutLayers]);

  useEffect(() => {
    if (!connected) return;
    const interval = setInterval(pollScreenStats, 2000);
    return () => clearInterval(interval);
  }, [connected, pollScreenStats]);

  const value = useMemo(
    () => ({
      connected,
      voiceChannelId,
      voiceRoomId,
      voiceRoomName: voiceMeta.roomName,
      voiceChannelName: voiceMeta.channelName,
      voiceRoster,
      panelAnchor,
      setPanelAnchor,
      popout,
      openPopout,
      closePopout,
      muted,
      remoteStreams,
      error,
      joinVoice,
      leaveVoice,
      toggleMute,
      deafened,
      toggleDeafen,
      sharingScreen,
      screenStarting,
      sharingGame,
      screenShareInfo,
      localScreenStream,
      shareScreen,
      stopScreenShare,
      switchScreenSource,
      screenAudioEnabled,
      screenViewers,
      screenAutoRung,
      getScreenContentType,
      soundboardSpeakers,
      setWatchingScreen,
      triggerSoundboardSound,
      cameraOn,
      localCameraStream,
      shareCamera,
      stopCamera,
      flipCamera,
      buildMicChain,
      localMicStream,
      sendTransportRef,
      deviceRef,
      audioLocked,
      mediaLocked,
      moderateMute,
      moderateMedia,
      moderateDisconnect,
      moderateMove,
      pushToTalkActive: pttActive,
      micTransmitting,
    }),
    [
      connected,
      voiceChannelId,
      voiceRoomId,
      voiceMeta,
      voiceRoster,
      panelAnchor,
      popout,
      openPopout,
      closePopout,
      muted,
      remoteStreams,
      error,
      joinVoice,
      leaveVoice,
      toggleMute,
      deafened,
      toggleDeafen,
      sharingScreen,
      screenStarting,
      sharingGame,
      screenShareInfo,
      localScreenStream,
      shareScreen,
      stopScreenShare,
      switchScreenSource,
      screenAudioEnabled,
      screenViewers,
      screenAutoRung,
      getScreenContentType,
      soundboardSpeakers,
      setWatchingScreen,
      triggerSoundboardSound,
      cameraOn,
      localCameraStream,
      shareCamera,
      stopCamera,
      flipCamera,
      buildMicChain,
      localMicStream,
      audioLocked,
      mediaLocked,
      moderateMute,
      moderateMedia,
      moderateDisconnect,
      moderateMove,
      pttActive,
      micTransmitting,
    ]
  );

  return (
    <MediaSessionContext.Provider value={value}>
      <NetworkStatsContext.Provider value={networkStats}>{children}</NetworkStatsContext.Provider>
      {cameraSetupOpen && (
        <CameraSetupModal
          onConfirm={(choice) => {
            setCameraSetupOpen(false);
            startCamera(choice);
          }}
          onCancel={() => setCameraSetupOpen(false)}
        />
      )}
    </MediaSessionContext.Provider>
  );
}

export function useNetworkStats() {
  return useContext(NetworkStatsContext);
}

export function useMediaSession() {
  const ctx = useContext(MediaSessionContext);
  if (!ctx) throw new Error('useMediaSession precisa estar dentro de <MediaSessionProvider>.');
  return ctx;
}
