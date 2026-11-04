import { useEffect, useRef } from "react";
import {
  MicOff,
  Pin,
  PinOff,
  HeadphoneOff,
  Volume2,
  VolumeX,
  Eye,
  EyeOff,
  Users,
  Play,
  AppWindow,
  Lock,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useBenefit } from "../context/AuthContext.jsx";
import { useOpenTurbo } from "../hooks/useOpenTurbo.js";
import { useSpeaking } from "../hooks/useSpeaking.js";
import Avatar from "./Avatar.jsx";

// Um "quadradinho" da chamada, no estilo Discord: representa UMA pessoa (com
// câmera ligada ou avatar com iniciais) OU uma tela compartilhada - nunca os
// dois juntos no mesmo tile (uma tela compartilhada é sempre um tile à parte,
// rotulado com o nome de quem está compartilhando). kind='person' desenha o
// anel verde de "está falando" a partir de `micStream` - a REPRODUÇÃO do áudio
// em si não mora aqui (ver RemoteAudioPlayers.jsx): este tile pode desmontar
// (ex.: "esconder quem está sem câmera/tela" em VoicePanel.jsx) sem cortar o
// som de ninguém.
export default function ParticipantTile({
  username,
  avatarPath = null,
  videoStream = null,
  micStream = null,
  micMuted = false,
  // Tocando efeito de soundboard agora (anel roxo, ver soundboardSpeakers
  // em MediaSessionContext.jsx).
  soundboardActive = false,
  isLocal = false,
  // Estado de deafen de QUEM ESTÁ VENDO este painel (sempre o usuário
  // LOCAL, o mesmo valor em todo tile) - controla só `playbackMuted`
  // abaixo (silenciar a REPRODUÇÃO recebida). Nunca usar pra decidir o
  // ícone de um participante REMOTO - ver `participantDeafened`.
  deafened = false,
  // Estado de deafen DESTE participante específico (self ou remoto,
  // resolvido em VoicePanel.jsx a partir de `p.deafened` do roster) - só
  // decide o ÍCONE exibido no tile, nunca a reprodução de áudio de quem
  // está vendo.
  participantDeafened = false,
  kind = "person",
  pinned = false,
  onTogglePin,
  // Só usados em kind='screen': se este compartilhamento tem áudio (ver
  // appData.source 'screen-audio' em MediaSessionContext.jsx) e o controle
  // de volume de ESCUTA (getScreenAudioVolume/setScreenAudioVolume em
  // PreferencesContext) - só tiles REMOTOS passam `onAudioVolumeChange`; o
  // tile local mostra só o ícone, sem slider.
  hasAudio = false,
  audioVolume = 100,
  onAudioVolumeChange,
  // Só em kind='screen': quem está assistindo ESTA tela agora - agregado
  // pelo SERVIDOR entre todos os espectadores da chamada (media:setScreenViewer/
  // voice:screenViewers, ver MediaSessionContext.jsx), não é algo que dá pra
  // derivar só do lado de quem compartilha. [{userId, username}] - a contagem
  // é só o tamanho da lista, o hover mostra os nomes.
  viewers = [],
  // Só no tile da PRÓPRIA tela em modo automático: altura atual do degrau.
  autoRung = null,
  // Ocultar (webcam OU tela, conforme quem monta o tile decide - ver
  // VoicePanel.jsx) é uma escolha 100% LOCAL de quem está vendo: nunca
  // chega no servidor, nunca afeta o que os outros participantes veem.
  // Passar `onToggleHiddenMedia` já é o que decide se o botão de olho
  // aparece - tiles locais (a própria câmera/tela) nunca recebem esse prop.
  hiddenMedia = false,
  onToggleHiddenMedia,
  // "Precisa de início manual": mídia disponível mas NÃO tocando ainda,
  // porque a preferência de autoplay (webcam/tela, ver PreferencesContext)
  // está desligada e ninguém clicou pra assistir esta ainda (estado
  // efêmero, vive em VoicePanel.jsx). Só faz sentido quando `hiddenMedia`
  // for false - oculto sempre tem prioridade sobre "aguardando clique".
  needsManualStart = false,
  onStartWatching,
  // Mute LOCAL do mic (kind='person', remoto) - silencia só a REPRODUÇÃO
  // pra quem aplicou, nunca o producer real de quem fala (esse seria
  // moderação/mute de verdade, outro mecanismo, ver VoiceRosterEntry.jsx).
  locallyMuted = false,
  onToggleLocalMute,
  // Janela separada (nova aba/janela) SÓ pra este tile - ver
  // useTilePopouts.js/VoicePanel.jsx. Botão só aparece pra tile REMOTO
  // (`!isLocal` abaixo) - não faz sentido abrir a PRÓPRIA câmera/tela numa
  // janela à parte. É sempre quem MONTA o grid (SimpleVideoGrid/
  // VideoLayoutManager) que passa este prop, nunca o próprio objeto de tile.
  poppedOut = false,
  onTogglePopout,
  // Cor do anel de fala (benefício speakingRing de quem fala) - null = verde padrão.
  ringColor = null,
  className = "",
  style,
}) {
  const videoRef = useRef(null);
  const { t } = useTranslation();
  const popoutBenefit = useBenefit("mediaPopout");
  const openTurbo = useOpenTurbo();
  // Ensurdecido não vê o anel de "falando" dos outros (sem stream o
  // useSpeaking também não roda um AnalyserNode à toa).
  const speaking = useSpeaking(
    kind === "person" && !(deafened && !isLocal) ? micStream : null,
  );

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !videoStream) return;
    el.srcObject = videoStream;
    el.play?.().catch(() => {});
  }, [videoStream]);

  // Reprodução local sempre muda (não ecoar o próprio mic/câmera); a de
  // qualquer participante remoto some com "silenciar todos" (deafen) ativo.
  const playbackMuted = isLocal || deafened;
  const hasVideo = Boolean(videoStream);
  // Oculto tem prioridade sobre "aguardando clique" - ver comentário de
  // needsManualStart acima. `gated` só controla a VISIBILIDADE do <video>
  // (classe CSS, ver abaixo) - o elemento em si fica sempre montado quando
  // hasVideo, nunca desmontado por isso. Importante: o efeito que faz
  // `el.srcObject = videoStream` só depende de [videoStream], não do estado
  // de gate - se o <video> fosse desmontado/remontado ao sair do gate (ex.:
  // renderização condicional `{!gated && <video/>}`), o elemento NOVO
  // nasceria sem srcObject nenhum (o efeito não re-executaria, já que
  // videoStream não mudou) e a mídia nunca apareceria depois de assistir.
  // Manter o nó sempre vivo e só trocar a exibição visual evita essa classe
  // inteira de bug.
  // Tile aberto em janela separada também conta como gate: o mesmo stream
  // era decodificado/desenhado duas vezes (grid + popout), dobrando o custo
  // de composição justamente em telas grandes.
  const gated = hasVideo && (hiddenMedia || needsManualStart || poppedOut);

  // Gate só escondia o <video> via CSS - o elemento seguia tocando (e
  // decodificando) por baixo. Pausa de verdade enquanto não é exibido.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !videoStream) return;
    if (gated) el.pause();
    else el.play?.().catch(() => {});
  }, [gated, videoStream]);

  // Anel do tile: mesmo indicador visual pra "falando" e pros status de
  // áudio deste participante (visível pra TODOS, não só localmente - vem de
  // `participantDeafened`/`micMuted`, que já chegam resolvidos por
  // participante desde VoicePanel.jsx). Prioridade: deafened (vermelho
  // sólido, o mais severo - nem ouve nem fala) > mic mudo (vermelho claro)
  // > tocando soundboard (roxo) > falando (verde) > neutro. Só faz sentido
  // pra kind='person' - tela compartilhada não tem mic/deafen próprio.
  const ringClass =
    kind === "person" && participantDeafened
      ? "ring-red-500"
      : kind === "person" && micMuted
        ? "ring-red-300"
        : kind === "person" && soundboardActive
          ? "ring-purple-500"
          : speaking
            ? ringColor
              ? "ring-(--speak-ring)"
              : "ring-green-400"
            : "ring-transparent";

  return (
    <div
      className={`group relative aspect-video w-full  items-center justify-center overflow-hidden rounded-xl bg-[#191a1e] ring-3 transition ${ringClass} ${className}`}
      style={ringColor ? { "--speak-ring": ringColor, ...style } : style}
    >
      {hasVideo && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={playbackMuted}
          // Espelha só a PRÓPRIA câmera (efeito "espelho", como o resto do
          // mercado - Discord/Meet/Zoom fazem igual): é só um flip visual
          // deste elemento <video>, a track que sai pro sendTransport nunca
          // é tocada, então quem recebe continua vendo do jeito normal.
          // Nunca aplica em tela compartilhada (kind='screen') - inverter a
          // própria tela ficaria ilegível. `gated` some com o vídeo via
          // CSS (não desmonta - ver comentário acima).
          className={`h-full w-full ${gated ? "hidden" : ""} ${kind === "screen" ? "object-contain bg-black" : "object-cover"} ${
            isLocal &&
            kind === "person" &&
            // Câmera traseira do celular (ver flipCamera) não espelha - é o
            // mundo à frente, não o próprio rosto.
            videoStream?.getVideoTracks()[0]?.getSettings?.().facingMode !==
              "environment"
              ? "-scale-x-100"
              : ""
          }`}
        />
      )}
      {(!hasVideo || gated) && (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#191a1e]">
          {/* Foto de perfil como estado visual padrão - de quem está sem
              câmera/tela, de mídia OCULTADA, ou aguardando clique pra
              assistir (autoplay desligado, ver needsManualStart acima). */}
          <Avatar
            avatarPath={avatarPath}
            username={username}
            size="xl"
            className="!bg-slate-600 !text-slate-100"
          />
          {hasVideo && hiddenMedia && (
            <span className="flex items-center gap-1 rounded-full bg-black/50 px-2 py-1 text-[11px] font-medium text-slate-200">
              <EyeOff className="size-3" /> Mídia oculta
            </span>
          )}
          {hasVideo && !hiddenMedia && poppedOut && (
            <span className="flex items-center gap-1 rounded-full bg-black/50 px-2 py-1 text-[11px] font-medium text-slate-200">
              <AppWindow className="size-3" /> Aberto em outra janela
            </span>
          )}
          {hasVideo && !hiddenMedia && !poppedOut && needsManualStart && (
            <button
              onClick={onStartWatching}
              title="Clique para assistir"
              className="flex items-center gap-1.5 rounded-full bg-blue-600/90 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-500"
            >
              <Play className="size-3.5" /> Assistir
            </button>
          )}
        </div>
      )}

      <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/70 to-transparent px-2 py-1.5">
        <span className="truncate text-xs font-medium text-white">
          {username}
        </span>
        <div className="flex items-center gap-2">
          {kind === "person" && micMuted && (
            <MicOff className="size-3.5 shrink-0 text-red-400" />
          )}
          {kind === "person" && participantDeafened && (
            <HeadphoneOff className="size-3.5 shrink-0 text-red-400" />
          )}
          {kind === "person" && locallyMuted && (
            <VolumeX
              className="size-3.5 shrink-0 text-orange-400"
              title="Mutado localmente (só pra você)"
            />
          )}
          {/* Quantidade de espectadores desta tela - sempre visível (mesmo
              zero), pra QUALQUER um que veja a chamada, não só quem
              compartilha (ver `viewers` acima). Passar o mouse em cima
              mostra a lista de nomes, num popover CSS puro (mesmo padrão
              group-hover do slider de volume ao lado) - sem tooltip nativo
              (`title`) junto, ficaria duplicado. */}
          {kind === "screen" && autoRung != null && (
            <span className="rounded-full bg-black/50 px-2 py-0.5 text-[11px] font-semibold text-white">
              {t("screenPicker.autoBadge", { resolution: `${autoRung}p` })}
            </span>
          )}
          {kind === "screen" && (
            <div className="group/viewers relative flex items-center gap-1 rounded-full bg-black/50 px-1.5 py-0.5 text-[11px] font-medium text-white">
              <Users className="size-3 shrink-0" />
              {viewers.length}
              <div className="pointer-events-none absolute bottom-full right-0 z-10 mb-1.5 hidden min-w-max max-w-48 flex-col gap-0.5 rounded-lg bg-slate-900/95 px-2 py-1.5 text-left text-[11px] font-normal text-slate-100 shadow-lg group-hover/viewers:flex">
                {viewers.length === 0 ? (
                  <span className="text-slate-400">
                    Ninguém assistindo ainda
                  </span>
                ) : (
                  viewers.map((v) => (
                    <span key={v.userId} className="truncate">
                      {v.username}
                    </span>
                  ))
                )}
              </div>
            </div>
          )}
          {/* Indicador visual + controle de volume do áudio compartilhado -
              só em tiles de tela que de fato carregam áudio. Slider some por
              padrão (só o ícone fica), aparece no hover pra não ocupar
              espaço da barra o tempo todo - mesmo padrão do botão de pin. */}
          {kind === "screen" && hasAudio && (
            <div
              className="group/vol flex items-center gap-1.5"
              title="Áudio compartilhado"
            >
              <Volume2 className="size-3.5 shrink-0 text-white" />
              {onAudioVolumeChange && (
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={audioVolume}
                  onChange={(e) => onAudioVolumeChange(Number(e.target.value))}
                  onClick={(e) => e.stopPropagation()}
                  title={`Volume: ${audioVolume}%`}
                  className="h-1 w-0 cursor-pointer accent-blue-500 opacity-0 transition-all duration-150 group-hover/vol:w-16 group-hover/vol:opacity-100"
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Ações LOCAIS por participante - só pra tiles remotos (nunca a
          própria câmera/tela/mic). Empilhadas no canto superior direito,
          junto do pin: ocultar mídia (webcam OU tela, quem monta o tile
          decide QUAL - ver VoicePanel.jsx) e, só em kind='person', mutar
          o mic localmente. Nenhuma delas afeta os outros participantes -
          são só preferências de audição/visualização de quem clica,
          persistidas em PreferencesContext. */}
      <div
        className={`absolute right-1.5 top-1.5 flex gap-1 transition ${
          pinned || hiddenMedia || locallyMuted || poppedOut
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100"
        }`}
      >
        {onTogglePopout && !isLocal && popoutBenefit.locked && (
          <button
            onClick={openTurbo}
            title={t("turbo.locked.cta")}
            className="rounded-lg bg-black/50 p-1.5 text-white transition hover:bg-black/70"
          >
            <Lock className="size-3.5 text-fuchsia-300" />
          </button>
        )}
        {onTogglePopout && !isLocal && popoutBenefit.has && (
          <button
            onClick={onTogglePopout}
            title={
              poppedOut
                ? "Fechar janela separada"
                : "Abrir numa janela separada"
            }
            className="rounded-lg bg-black/50 p-1.5 text-white transition hover:bg-black/70"
          >
            <AppWindow
              className={`size-3.5 ${poppedOut ? "text-blue-400" : ""}`}
            />
          </button>
        )}
        {onToggleLocalMute && (
          <button
            onClick={onToggleLocalMute}
            title={
              locallyMuted
                ? "Reativar áudio (só pra você)"
                : "Mutar localmente (só pra você)"
            }
            className="rounded-lg bg-black/50 p-1.5 text-white transition hover:bg-black/70"
          >
            {locallyMuted ? (
              <VolumeX className="size-3.5" />
            ) : (
              <Volume2 className="size-3.5" />
            )}
          </button>
        )}
        {onToggleHiddenMedia && (
          <button
            onClick={onToggleHiddenMedia}
            title={
              hiddenMedia
                ? "Mostrar esta mídia"
                : "Ocultar esta mídia (só pra você)"
            }
            className="rounded-lg bg-black/50 p-1.5 text-white transition hover:bg-black/70"
          >
            {hiddenMedia ? (
              <EyeOff className="size-3.5" />
            ) : (
              <Eye className="size-3.5" />
            )}
          </button>
        )}
        {onTogglePin && (
          <button
            onClick={onTogglePin}
            title={pinned ? "Desafixar" : "Fixar (deixar maior)"}
            className="rounded-lg bg-black/50 p-1.5 text-white transition hover:bg-black/70"
          >
            {pinned ? (
              <PinOff className="size-3.5" />
            ) : (
              <Pin className="size-3.5" />
            )}
          </button>
        )}
      </div>
    </div>
  );
}
