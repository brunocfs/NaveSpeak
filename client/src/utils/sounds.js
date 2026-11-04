// Efeitos sonoros da aplicação - arquivos em client/public/sounds/, servidos
// root-relative (não passam pelo bundler, mesmo esquema de favicon.svg em
// public/). "message" ainda não tem arquivo (chega depois, som de
// notificação de mensagem) - tocar essa chave até lá só falha em silêncio
// (ver play() abaixo), nada quebra.
const SOUNDS = {
  calling: '/sounds/calling.wav', // ligação privada recebida (toca em loop enquanto chama)
  joinCall: '/sounds/joinCall.mp3', // entrou num canal de voz
  leaveCall: '/sounds/leaveCall.wav', // saiu de um canal de voz
  mute: '/sounds/mute.mp3', // ligou o "silenciar todos" (deafen)
  unmute: '/sounds/unmute.mp3', // desligou o "silenciar todos" (deafen)
  shareScreen: '/sounds/shareScreen.mp3', // começou a compartilhar tela
  message: '/sounds/message.mp3', // mensagem nova (arquivo ainda não existe)
};

// Sons gerados na hora (sem arquivo, nada a baixar) - entram no mesmo
// pipeline de buffer/loop/volume/saída dos arquivos acima.
// ringback: "chamando" de quem liga - tom de 425 Hz, 1s ligado / 4s
// desligado (padrão de chamada da telefonia no Brasil), em loop.
const SYNTHS = {
  ringback(ctx) {
    const rate = ctx.sampleRate;
    const buffer = ctx.createBuffer(1, rate * 5, rate);
    const data = buffer.getChannelData(0);
    const fade = Math.floor(rate * 0.01); // 10ms de rampa: sem "clique" nas bordas
    for (let i = 0; i < rate; i++) {
      const env = Math.min(1, i / fade, (rate - i) / fade);
      data[i] = 0.25 * env * Math.sin((2 * Math.PI * 425 * i) / rate);
    }
    return buffer;
  },
};

// Web Audio API em vez de `new Audio(src).play()` de propósito: um <audio>
// element só decodifica/buffeia sob demanda no primeiro play(), e pra
// arquivo grande (calling.wav tem 6.6MB) isso é um delay perceptível bem no
// instante em que o som deveria tocar. Aqui o fetch+decode acontece uma vez,
// adiantado (preloadSounds, chamado no fim deste arquivo assim que o módulo
// é importado) - quando playSound() é chamado de verdade, o AudioBuffer já
// está pronto em memória e o play em si (source.start) é instantâneo.
let audioCtx = null;
function getAudioContext() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
    applySinkId(); // contexto acabou de nascer - aplica saída pendente (ver setNotificationOutputDevice) na hora
  }
  return audioCtx;
}

// Volume master dos efeitos sonoros (Preferências > Geral > "Volume das
// notificações"), SEPARADO do volume de voz da chamada (esse é por-usuário,
// ver userVolumes em PreferencesContext/RemoteAudioPlayers.jsx - dois
// conceitos diferentes: aqui é join/leave/mute/mensagem etc., lá é o mic dos
// outros participantes). 0..1, PreferencesContext empurra aqui via
// setNotificationVolume sempre que a preferência muda.
let notificationVolume = 1;
export function setNotificationVolume(volumePercent) {
  notificationVolume = Math.min(100, Math.max(0, volumePercent)) / 100;
}

// Dispositivo de saída dos efeitos sonoros (Preferências > Geral >
// "Reproduzir notificações em uma saída de áudio diferente") - `null` = saída
// padrão (mesma lógica de reset do HTMLMediaElement.setSinkId('') em
// RemoteAudioPlayers.jsx, só que aqui É preciso poder VOLTAR ao padrão, já
// que esta troca pode ser ligada e desligada em runtime, diferente do
// outputDeviceId de chamada que nunca volta a null depois de setado).
// `AudioContext.setSinkId` é uma API mais nova que `HTMLMediaElement.
// setSinkId` (mesmo grupo Chrome/Edge, mas checado à parte) - se o navegador
// não suportar, fica tocando no padrão do sistema e a troca é ignorada em
// silêncio.
let pendingSinkId = null;
function applySinkId() {
  if (!audioCtx || typeof audioCtx.setSinkId !== 'function') return;
  audioCtx.setSinkId(pendingSinkId ?? '').catch(() => {});
}
export function setNotificationOutputDevice(deviceId) {
  pendingSinkId = deviceId || null;
  applySinkId();
}

// O navegador cria o AudioContext em estado "suspended" até a primeira
// interação do usuário com a página inteira (não precisa ser um clique num
// botão de som) - resume() em si é rápido, mas só roda depois desse gesto.
// Assim que QUALQUER clique/tecla/toque acontece em qualquer lugar do app,
// já tentamos retomar aqui, bem mais cedo do que o primeiro playSound() de
// verdade (ex.: clicar em "silenciar todos") - quando esse clique chegar, o
// contexto já está 'running' e não há mais essa espera no caminho crítico.
function primeAudioContextOnFirstGesture() {
  if (typeof window === 'undefined') return;
  const resumeOnce = () => {
    getAudioContext()
      .resume()
      .catch(() => {});
  };
  window.addEventListener('pointerdown', resumeOnce, { once: true, capture: true });
  window.addEventListener('keydown', resumeOnce, { once: true, capture: true });
}

// Amplitude abaixo disso é tratada como silêncio (~-34dB) - limiar generoso
// o bastante pra não confundir ruído de fundo/fade-in com "ainda não
// começou o som", mas suficiente pra pular o ar morto no início do arquivo.
const SILENCE_THRESHOLD = 0.02;
// Nunca recorta mais que isso do início - se nada passar do limiar nesse
// tanto de tempo, o arquivo provavelmente é só baixo mesmo (ou o limiar não
// bateu por algum motivo); mais seguro não recortar nada do que recortar o
// som inteiro.
const MAX_TRIM_SECONDS = 0.6;

// Boa parte do "ainda tem um delayzinho" depois do preload já não é mais
// rede/decode - é ar morto GRAVADO no início do próprio arquivo (silêncio de
// alguns décimos de segundo antes do som "de verdade" começar, comum em
// gravação/exportação de efeito sonoro). Aqui a gente varre as primeiras
// amostras decodificadas e acha onde o som realmente começa, uma vez só por
// arquivo - playSound() usa esse offset pra começar a tocar dali, não do
// frame 0 do arquivo.
function findOnsetSeconds(buffer) {
  const limit = Math.min(buffer.length, Math.floor(MAX_TRIM_SECONDS * buffer.sampleRate));
  let firstLoudSample = null;

  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < limit; i++) {
      if (Math.abs(data[i]) >= SILENCE_THRESHOLD) {
        if (firstLoudSample === null || i < firstLoudSample) firstLoudSample = i;
        break;
      }
    }
  }

  return firstLoudSample === null ? 0 : firstLoudSample / buffer.sampleRate;
}

const buffers = new Map(); // name -> AudioBuffer já decodificado
const onsets = new Map(); // name -> segundos de silêncio inicial a pular (ver findOnsetSeconds)
const loading = new Map(); // name -> Promise<AudioBuffer> em andamento

function loadBuffer(name) {
  if (buffers.has(name)) return Promise.resolve(buffers.get(name));
  if (SYNTHS[name]) {
    const buffer = SYNTHS[name](getAudioContext());
    buffers.set(name, buffer);
    onsets.set(name, 0);
    return Promise.resolve(buffer);
  }
  if (loading.has(name)) return loading.get(name);

  const promise = fetch(SOUNDS[name])
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    })
    .then((arrayBuffer) => getAudioContext().decodeAudioData(arrayBuffer))
    .then((buffer) => {
      buffers.set(name, buffer);
      const onset = findOnsetSeconds(buffer);
      onsets.set(name, onset);
      if (onset > 0) {
        console.log(`[sounds] "${name}": ${Math.round(onset * 1000)}ms de silêncio inicial recortado.`);
      }
      loading.delete(name);
      return buffer;
    })
    .catch((err) => {
      loading.delete(name);
      throw err;
    });

  loading.set(name, promise);
  return promise;
}

// Dispara o carregamento de todos os sons conhecidos - best-effort (um som
// que falhe, ex. "message" antes do arquivo existir, não afeta os outros).
// Chamado automaticamente no fim deste arquivo.
export function preloadSounds() {
  for (const name of Object.keys(SOUNDS)) {
    loadBuffer(name).catch((err) => {
      console.warn(`[sounds] Falha ao pré-carregar "${name}":`, err.message);
    });
  }
}

// Token por som "em loop" - permite que stopSound() cancele um playSound()
// ainda em voo (esperando o buffer carregar/o AudioContext retomar) antes
// dele sequer começar a tocar. Sem isso, aceitar uma ligação bem rápido
// (antes do "calling" terminar de carregar) deixaria o loop começando
// sozinho um instante depois de já ter sido aceita.
const loopTokens = new Map();
const activeLoopSources = new Map(); // name -> AudioBufferSourceNode ativo

// Quem chama playSound (ex.: handleVoiceUpdate em MediaSessionContext,
// reagindo a voice:update) às vezes não tem como garantir que o evento de
// origem só aconteça uma vez de verdade - reconexão de socket, uma
// atualização de presença chegando em duplicata, etc. podem gerar duas
// chamadas pro MESMO acontecimento real. Em vez de caçar cada fonte possível
// de evento duplicado, o player em si ignora uma repetição do mesmo som
// muito próxima da anterior - ninguém precisa ouvir "entrou no canal" duas
// vezes em 300ms. Não se aplica a loop (calling): ali quem controla
// início/fim é playSound/stopSound em pares bem definidos, não eventos
// externos repetíveis.
const DEDUPE_WINDOW_MS = 300;
const lastPlayedAt = new Map();

// Toca um efeito sonoro pelo nome (chaves de SOUNDS acima). Nunca lança -
// arquivo ausente/404, AudioContext bloqueado por autoplay (sem interação do
// usuário ainda) etc. só geram um aviso no console.
export async function playSound(name, { volume = 1, loop = false } = {}) {
  if (typeof window === 'undefined' || (!SOUNDS[name] && !SYNTHS[name])) return;

  if (!loop) {
    const now = Date.now();
    if (now - (lastPlayedAt.get(name) ?? 0) < DEDUPE_WINDOW_MS) return;
    lastPlayedAt.set(name, now);
  }

  let myToken;
  if (loop) {
    myToken = (loopTokens.get(name) ?? 0) + 1;
    loopTokens.set(name, myToken);
  }

  try {
    const ctx = getAudioContext();
    // Normalmente já 'running' a essa altura (primeAudioContextOnFirstGesture
    // resolveu isso no primeiro clique/tecla do app) - o resume() aqui é só
    // uma rede de segurança pro caso de playSound ser a própria primeira
    // interação do usuário com a página.
    if (ctx.state === 'suspended') await ctx.resume();

    const buffer = await loadBuffer(name); // já resolvido na prática (preload rodou no import do módulo)
    if (loop && loopTokens.get(name) !== myToken) return; // stopSound já foi chamado enquanto isso carregava

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    const onset = onsets.get(name) ?? 0;
    // Em loop, loopStart precisa ser setado à parte - o offset passado pra
    // start() só vale pra primeira volta; sem isso, cada repetição do loop
    // voltaria a incluir o silêncio inicial de novo.
    if (loop && onset > 0) source.loopStart = onset;

    const gain = ctx.createGain();
    gain.gain.value = volume * notificationVolume;
    source.connect(gain).connect(ctx.destination);
    source.start(0, onset);

    if (loop) activeLoopSources.set(name, source);
  } catch (err) {
    console.warn(`[sounds] Não foi possível tocar "${name}":`, err.message);
  }
}

// Volume master do SOUNDBOARD (Preferências > Geral > "Volume dos efeitos
// sonoros do servidor") - SEPARADO de notificationVolume acima (aquele é
// join/leave/mute/mensagem, efeitos fixos do próprio app; este é o som
// ARBITRÁRIO que um membro do servidor escolheu tocar, ver
// SoundboardPanel.jsx). 0..1, PreferencesContext empurra aqui via
// setSoundboardVolume sempre que a preferência muda.
let soundboardVolume = 1;
export function setSoundboardVolume(volumePercent) {
  soundboardVolume = Math.min(100, Math.max(0, volumePercent)) / 100;
}
// 0..1 - pra quem toca via <audio> (som de entrada TURBO) e precisa respeitar
// a mesma preferência sem passar pelo GainNode de playSoundboardSound.
export function getSoundboardVolume() {
  return soundboardVolume;
}

// Buffers de soundboard já decodificados, por URL (não por nome fixo como
// SOUNDS acima - o soundboard toca qualquer arquivo que o servidor mandar,
// ver handleSoundboardPlayed em MediaSessionContext.jsx). Sem limite de
// tamanho/expiração: são poucos arquivos por servidor (limite configurável
// por admin, hoje 20) e pequenos (poucos segundos), cabem tranquilo em
// memória pela duração da sessão.
const soundboardBuffers = new Map(); // url -> AudioBuffer
const soundboardLoading = new Map(); // url -> Promise<AudioBuffer> em andamento

function loadSoundboardBuffer(url) {
  if (soundboardBuffers.has(url)) return Promise.resolve(soundboardBuffers.get(url));
  if (soundboardLoading.has(url)) return soundboardLoading.get(url);

  const promise = fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    })
    .then((arrayBuffer) => getAudioContext().decodeAudioData(arrayBuffer))
    .then((buffer) => {
      soundboardBuffers.set(url, buffer);
      soundboardLoading.delete(url);
      return buffer;
    })
    .catch((err) => {
      soundboardLoading.delete(url);
      throw err;
    });

  soundboardLoading.set(url, promise);
  return promise;
}

// Toca um efeito sonoro de soundboard pela URL do arquivo (/uploads/soundboard/...,
// ver soundboard:played em MediaSessionContext.jsx). Nunca lança - mesma
// postura de playSound acima (404/decode inválido/autoplay bloqueado só
// avisam no console). Sem dedupe por nome (diferente de playSound): sons
// diferentes podem legitimamente tocar em sequência rápida, um do outro.
// Retorna a duração em segundos (pro anel roxo de quem tocou, ver
// MediaSessionContext.jsx) ou null se não tocou.
//
// `soundboardToken` segue a mesma ideia de loopTokens acima: stopSoundboardSounds
// (ao ensurdecer/sair da voz) invalida qualquer play ainda em voo (baixando/
// decodificando), senão o som começaria DEPOIS do deafen.
let soundboardToken = 0;
const activeSoundboardSources = new Set();
export async function playSoundboardSound(url) {
  if (typeof window === 'undefined' || !url) return null;
  const myToken = soundboardToken;
  try {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') await ctx.resume();

    const buffer = await loadSoundboardBuffer(url);
    if (myToken !== soundboardToken) return null;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = soundboardVolume;
    source.connect(gain).connect(ctx.destination);
    activeSoundboardSources.add(source);
    source.onended = () => activeSoundboardSources.delete(source);
    source.start(0);
    return buffer.duration;
  } catch (err) {
    console.warn(`[sounds] Não foi possível tocar o efeito sonoro "${url}":`, err.message);
    return null;
  }
}

// Corta todo efeito de soundboard tocando agora (e os ainda carregando).
export function stopSoundboardSounds() {
  soundboardToken++;
  for (const source of activeSoundboardSources) {
    try {
      source.stop();
    } catch {
      // já tinha terminado - nada a fazer.
    }
  }
  activeSoundboardSources.clear();
}

// Para um som em loop (hoje só "calling" - CallContext.jsx toca em loop
// enquanto a ligação está chamando e para assim que é aceita/recusada/
// cancelada).
export function stopSound(name) {
  loopTokens.set(name, (loopTokens.get(name) ?? 0) + 1); // invalida qualquer playSound(loop) ainda em voo

  const source = activeLoopSources.get(name);
  if (!source) return;
  try {
    source.stop();
  } catch {
    // já tinha terminado sozinho (loop nunca termina sozinho, mas por
    // segurança) - nada a fazer.
  }
  activeLoopSources.delete(name);
}

if (typeof window !== 'undefined') {
  preloadSounds();
  primeAudioContextOnFirstGesture();
}
