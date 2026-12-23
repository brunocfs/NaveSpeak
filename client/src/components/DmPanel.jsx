import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  formatMessageFullDate,
  formatMessageTimestamp,
  isSameDay,
} from "../utils/messageTime.js";
import DateSeparator from "./DateSeparator.jsx";
import MessageActions, {
  isWithinEditWindow,
  markDeleted,
} from "./MessageActions.jsx";
import { Phone, PhoneOff, ArrowDown, BadgeCheck } from "lucide-react";
import { useAuth } from "../context/AuthContext.jsx";
import { useMediaSession } from "../context/MediaSessionContext.jsx";
import { useCall } from "../context/CallContext.jsx";
import { getSocket } from "../api/socket.js";
import { useTypingEmitter } from "../hooks/useTypingEmitter.js";
import { useChatScroll } from "../hooks/useChatScroll.js";
import {
  listConversation,
  clearConversation,
  markConversationRead,
} from "../api/dm.js";
import MessageInput from "./MessageInput.jsx";
import MessageContent from "./MessageContent.jsx";
import AttachmentDropZone from "./AttachmentDropZone.jsx";
import TypingIndicator from "./TypingIndicator.jsx";
import StatusDot from "./StatusDot.jsx";
import ActivityLine from "./ActivityLine.jsx";
import { usePresence } from "../context/PresenceContext.jsx";
import Avatar from "./Avatar.jsx";
import StyledUsername from "./StyledUsername.jsx";

// Ver mesma constante em ChatPanel.jsx.
const TYPING_EXPIRE_MS = 5000;

// Altura do painel da chamada embutido (arrastável pela divisória) -
// lembrada por navegador, é só conveniência visual.
const CALL_HEIGHT_KEY = "navespeak:dmCallHeight";
const CALL_MIN_HEIGHT = 180;
const CHAT_MIN_HEIGHT = 160;
function readCallHeight() {
  try {
    const saved = Number(localStorage.getItem(CALL_HEIGHT_KEY));
    return saved >= CALL_MIN_HEIGHT ? saved : 340;
  } catch {
    return 340;
  }
}

// Conversa privada com um amigo. Mesmo padrão do ChatPanel (histórico via
// REST, envio/recebimento em tempo real via socket) - só troca o canal de
// texto de um servidor pelo par (usuário logado, friend).
export default function DmPanel({ friend }) {
  const { user } = useAuth();
  const media = useMediaSession();
  const { startCall, leaveCall, isCall, callPeer, callExpanded } = useCall();
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [callBusy, setCallBusy] = useState(false);
  const [status, setStatus] = useState(friend.status ?? "offline");
  const { activities } = usePresence();
  // Conversa 1:1 - só existe "o amigo está digitando ou não" (sem lista).
  const [peerTyping, setPeerTyping] = useState(false);
  const peerTypingTimeoutRef = useRef(null);
  const {
    containerRef,
    bottomRef,
    onScroll,
    showJumpToBottom,
    hasNewMessage,
    scrollToBottom,
  } = useChatScroll(`dm:${friend.id}`, messages, loading);
  // Quem pode ser @mencionado numa DM - só os dois lados da conversa (ver
  // MessageContent.jsx).
  const mentionableUsernames = [user?.username, friend.username].filter(Boolean);
  // Sugestão de autocomplete (MessageInput.jsx) só oferece o amigo - não faz
  // sentido sugerir @mencionar a si mesmo numa conversa 1:1.
  const mentionCandidates = [{ id: friend.id, username: friend.username, avatarPath: friend.avatarPath }];
  const messageInputRef = useRef(null);

  // Sincroniza com o status atual ao trocar de amigo (o objeto `friend` vindo
  // de RoomsPage é um snapshot do momento da seleção - não se atualiza
  // sozinho depois).
  useEffect(() => {
    setStatus(friend.status ?? "offline");
  }, [friend.id, friend.status]);

  // Mesmo evento que FriendsPanel.jsx escuta pra reordenar a lista - aqui só
  // pra manter a bolinha do cabeçalho da conversa em dia enquanto ela fica
  // aberta (online/busy/away/offline - nunca 'invisible', ver
  // onlineStore.getPublicStatus no servidor).
  useEffect(() => {
    const socket = getSocket();

    function handleStatus({ userId, status: next }) {
      if (userId === friend.id) setStatus(next);
    }

    socket.on("presence:status", handleStatus);
    return () => socket.off("presence:status", handleStatus);
  }, [friend.id]);

  // Só uma chamada de voz por vez (mesma trava de RoomPage/MediaSessionContext:
  // entrar em outra sai da anterior) - então "em chamada" aqui é global, não
  // "em chamada COM ESTE amigo": se já há uma chamada ativa com QUALQUER
  // pessoa, o botão vira "Sair da chamada" independente de qual DM está
  // aberta no momento.
  const inAnyCall =
    media.connected && media.voiceChannelId?.startsWith("call:");
  // A chamada ativa é com ESTE amigo: o painel dela fica embutido aqui em
  // cima do chat (o VoicePanel global se porta pro anchor abaixo - ver
  // media.setPanelAnchor, mesmo mecanismo de RoomPage). Fora desta DM ele
  // vira o mini flutuante de sempre.
  const callHere = inAnyCall && isCall && callPeer?.id === friend.id;
  const callAnchorRef = useRef(null);
  useEffect(() => {
    if (!callHere) return undefined;
    const node = callAnchorRef.current;
    media.setPanelAnchor(node);
    return () => media.setPanelAnchor((current) => (current === node ? null : current));
  }, [callHere, media.setPanelAnchor]);

  // Divisória arrastável: mexe direto no style durante o arrasto (sem
  // re-renderizar a lista de mensagens a cada pixel) e só grava no fim.
  const [callHeight, setCallHeight] = useState(readCallHeight);
  const callDragRef = useRef(null);
  function handleDividerPointerDown(e) {
    if (e.button !== 0) return;
    const container = e.currentTarget.parentElement.getBoundingClientRect();
    callDragRef.current = {
      startY: e.clientY,
      startHeight: callAnchorRef.current.getBoundingClientRect().height,
      max: Math.max(CALL_MIN_HEIGHT, container.height - CHAT_MIN_HEIGHT),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function handleDividerPointerMove(e) {
    const drag = callDragRef.current;
    if (!drag) return;
    const next = Math.min(drag.max, Math.max(CALL_MIN_HEIGHT, drag.startHeight + e.clientY - drag.startY));
    callAnchorRef.current.style.height = `${next}px`;
  }
  function handleDividerPointerUp(e) {
    if (!callDragRef.current) return;
    callDragRef.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    const next = Math.round(callAnchorRef.current.getBoundingClientRect().height);
    setCallHeight(next);
    try {
      localStorage.setItem(CALL_HEIGHT_KEY, String(next));
    } catch {
      /* sem storage: só não lembra na próxima vez */
    }
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listConversation(friend.id)
      .then((data) => {
        if (!cancelled) setMessages(data.messages);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [friend.id]);

  // Mensagem digitada fora do DmPanel (UserProfilePreview.jsx) chega aqui
  // via friend.pendingMessage (mesmo state de navegação de openDmWith, ver
  // RoomsPage.jsx) - dispara o envio uma única vez por conversa aberta, sem
  // esperar o usuário digitar de novo no campo abaixo.
  const sentPendingForRef = useRef(null);
  useEffect(() => {
    const pending = friend.pendingMessage;
    if (!pending || sentPendingForRef.current === friend.id) return;
    sentPendingForRef.current = friend.id;
    handleSend(pending, []);
  }, [friend.id, friend.pendingMessage]);

  // Abrir a conversa marca as mensagens pendentes daquele amigo como lidas
  // (zera o badge na lista - ver FriendsPanel.jsx, que reage a esse mesmo
  // markConversationRead ao selecionar o amigo). Chamado de novo aqui,
  // independente do clique que abriu, para cobrir também o caso de troca de
  // amigo enquanto o DmPanel já está montado.
  useEffect(() => {
    markConversationRead(friend.id).catch(() => {});
  }, [friend.id]);

  useEffect(() => {
    const socket = getSocket();

    function handleIncoming(message) {
      // Mensagens de QUALQUER conversa do usuário chegam nesta room pessoal
      // (ver dm.handler.js) - só aceita a que pertence à conversa aberta.
      const belongsHere =
        message.sender_id === friend.id || message.recipient_id === friend.id;
      if (!belongsHere) return;
      setMessages((prev) => [...prev, message]);
    }

    function belongs(m) {
      return m.sender_id === friend.id || m.recipient_id === friend.id;
    }

    function handleUpdated(message) {
      if (!belongs(message)) return;
      setMessages((prev) => prev.map((m) => (m.id === message.id ? message : m)));
    }

    function handleDeleted({ id, sender_id, recipient_id }) {
      if (!belongs({ sender_id, recipient_id })) return;
      setMessages((prev) => prev.map((m) => (m.id === id ? markDeleted(m) : m)));
    }

    socket.on("dm:message", handleIncoming);
    socket.on("dm:messageUpdated", handleUpdated);
    socket.on("dm:messageDeleted", handleDeleted);
    return () => {
      socket.off("dm:message", handleIncoming);
      socket.off("dm:messageUpdated", handleUpdated);
      socket.off("dm:messageDeleted", handleDeleted);
    };
  }, [friend.id]);

  function emitWithAck(event, payload) {
    return new Promise((resolve) => {
      getSocket().emit(event, payload, (response) => {
        resolve(response ?? { error: "Sem resposta do servidor." });
      });
    });
  }

  async function handleEdit(message, content) {
    const res = await emitWithAck("dm:edit", { messageId: message.id, content });
    if (res.ok && res.message) {
      setMessages((prev) => prev.map((m) => (m.id === message.id ? res.message : m)));
    }
    return res;
  }

  async function handleDelete(message) {
    const res = await emitWithAck("dm:delete", { messageId: message.id });
    if (res.ok) {
      setMessages((prev) => prev.map((m) => (m.id === message.id ? markDeleted(m) : m)));
    }
    return res;
  }

  // Recebe "o amigo está digitando" - já chega só pra room pessoal deste
  // usuário (ver dm.handler.js), então nunca precisa filtrar eco da própria
  // digitação.
  useEffect(() => {
    const socket = getSocket();

    function clearPeerTypingTimeout() {
      if (peerTypingTimeoutRef.current) {
        clearTimeout(peerTypingTimeoutRef.current);
        peerTypingTimeoutRef.current = null;
      }
    }

    function handleTyping({ userId, typing }) {
      if (userId !== friend.id) return;
      clearPeerTypingTimeout();

      if (!typing) {
        setPeerTyping(false);
        return;
      }
      setPeerTyping(true);
      // Rede de segurança: se o "parou" se perder, some sozinho (ver
      // TYPING_EXPIRE_MS/ChatPanel.jsx).
      peerTypingTimeoutRef.current = setTimeout(() => setPeerTyping(false), TYPING_EXPIRE_MS);
    }

    socket.on("dm:typing", handleTyping);
    return () => {
      socket.off("dm:typing", handleTyping);
      clearPeerTypingTimeout();
    };
  }, [friend.id]);

  // Trocar de amigo não deve carregar indicador de "digitando" de uma
  // conversa pra outra.
  useEffect(() => {
    setPeerTyping(false);
  }, [friend.id]);

  const emitTyping = useCallback(
    (typing) => getSocket().emit("dm:typing", { userId: friend.id, typing }),
    [friend.id],
  );
  const { notifyTyping, stop: stopTyping } = useTypingEmitter(emitTyping);
  // Trocar de amigo (sem desmontar o DmPanel) avisa "parou" na conversa
  // anterior antes de emitir qualquer coisa na nova.
  useEffect(() => () => stopTyping(), [friend.id, stopTyping]);

  async function handleSend(content, attachments) {
    const socket = getSocket();
    return new Promise((resolve) => {
      socket.emit("dm:send", { userId: friend.id, content, attachments }, (response) => {
        resolve(response ?? { error: "Sem resposta do servidor." });
      });
    });
  }

  async function handleCallClick() {
    if (inAnyCall) {
      await leaveCall();
      return;
    }
    setCallBusy(true);
    setError(null);
    try {
      const res = await startCall(friend);
      if (res?.error) setError(res.error);
    } finally {
      setCallBusy(false);
    }
  }

  async function handleClearHistory() {
    const confirmed = window.confirm(
      `Limpar o histórico da conversa com ${friend.username}? Isso só afeta a sua visualização - ${friend.username} continua vendo as mensagens normalmente.`,
    );
    if (!confirmed) return;

    try {
      await clearConversation(friend.id);
      setMessages([]);
    } catch (err) {
      setError(err.message);
    }
  }
  // <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
  return (
    <AttachmentDropZone
      onFilesDropped={(fileList) => messageInputRef.current?.addDroppedFiles(fileList)}
      disabled={loading}
      className="flex h-full min-h-[500px] flex-col"
    >
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <h3 className="flex min-w-0 items-center gap-2 truncate text-sm font-semibold text-slate-900 dark:text-white">
          <span className="relative inline-flex shrink-0">
            <Avatar avatarPath={friend.avatarPath} username={friend.username} size="sm" />
            <StatusDot
              status={status}
              className="absolute -right-0.5 -bottom-0.5 ring-2 ring-white dark:ring-slate-900"
            />
          </span>
          <span className="flex min-w-0 flex-col">
            <StyledUsername username={friend.username} style={friend.nameStyle} className="truncate" />
            {status !== "offline" && <ActivityLine activity={activities[friend.id]} className="font-normal" />}
          </span>
          {friend.isSystem && (
            <BadgeCheck
              className="size-4 shrink-0 text-sky-500"
              title="Conta oficial do NaveSpeak"
            />
          )}
        </h3>
        <div className="flex min-w-0 items-center gap-1">
          {error && <p className="error-text truncate text-xs" title={error}>{error}</p>}
          {/* Ligar não faz sentido pra conta oficial (não atende) - some só o
              botão de INICIAR chamada; "Sair da chamada" continua visível se
              já houver uma chamada em andamento com outra pessoa. */}
          {!callHere && (inAnyCall || !friend.isSystem) && (
            <button
              type="button"
              onClick={handleCallClick}
              disabled={callBusy}
              title={
                inAnyCall ? "Sair da chamada" : `Ligar para ${friend.username}`
              }
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition disabled:cursor-not-allowed disabled:opacity-60 ${
                inAnyCall
                  ? "bg-red-600 hover:bg-red-700"
                  : "bg-emerald-600 hover:bg-emerald-700"
              }`}
            >
              {inAnyCall ? (
                <PhoneOff className="size-3.5" />
              ) : (
                <Phone className="size-3.5" />
              )}
              {inAnyCall ? "Sair da chamada" : "Ligar"}
            </button>
          )}
          <button
            type="button"
            onClick={handleClearHistory}
            className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            Limpar histórico
          </button>
        </div>
      </div>

      {callHere && (
        <>
          {/* Sem filhos próprios de propósito: o conteúdo é do VoicePanel
              (portal). Com a janela desacoplada aberta o anchor some (fica
              montado, só escondido) e sobra só o aviso abaixo. */}
          <div
            ref={callAnchorRef}
            style={callExpanded ? undefined : { height: callHeight }}
            className={`min-h-0 shrink-0 overflow-hidden ${callExpanded ? "flex-1" : ""} ${media.popout ? "hidden" : ""}`}
          />
          {media.popout ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-4 py-2 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
              Chamada aberta em outra janela.
              <button
                type="button"
                onClick={media.closePopout}
                className="cursor-pointer rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                Encaixar de volta
              </button>
            </div>
          ) : (
            !callExpanded && (
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="Redimensionar chamada"
                onPointerDown={handleDividerPointerDown}
                onPointerMove={handleDividerPointerMove}
                onPointerUp={handleDividerPointerUp}
                className="h-1.5 shrink-0 cursor-row-resize touch-none bg-slate-200 transition hover:bg-purple-400 dark:bg-slate-800 dark:hover:bg-purple-500"
              />
            )
          )}
        </>
      )}

      {/* Chamada expandida esconde o chat (sem desmontar: rascunho e scroll
          continuam como estavam ao recolher). */}
      <div className={`flex min-h-0 flex-1 flex-col ${callHere && callExpanded && !media.popout ? "hidden" : ""}`}>
      <div className="relative min-h-0 flex-1">
      <div
        ref={containerRef}
        onScroll={onScroll}
        className="h-full space-y-4 overflow-y-auto px-4 py-4 sm:px-5"
      >
        {loading && <p className="hint">Carregando mensagens...</p>}
        {!loading && messages.length === 0 && (
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Nenhuma mensagem ainda. Diga oi para {friend.username}!
          </p>
        )}
        {messages.map((message, index) => (
          <Fragment key={message.id}>
          {(index === 0 ||
            !isSameDay(messages[index - 1].created_at, message.created_at)) && (
            <DateSeparator date={message.created_at} />
          )}
          <div className="group relative flex items-start gap-3">
            <Avatar
              avatarPath={message.senderAvatarPath}
              username={message.sender_username}
              size="sm"
              className="mt-0.5"
            />
            <div className="min-w-0">
              <div className="flex items-baseline gap-2">
                <StyledUsername
                  username={message.sender_username}
                  style={message.senderNameStyle}
                  className={`text-sm font-semibold ${
                    message.sender_id === user?.id
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-slate-900 dark:text-white"
                  }`}
                />
                <span
                  title={formatMessageFullDate(message.created_at)}
                  className="text-xs text-slate-500 dark:text-slate-400"
                >
                  {formatMessageTimestamp(message.created_at)}
                </span>
              </div>
              <MessageActions
                content={message.content}
                hasAttachments={message.attachments?.length > 0}
                deleted={Boolean(message.deleted_at)}
                editedAt={message.edited_at}
                canEdit={
                  message.sender_id === user?.id &&
                  !friend.isSystem &&
                  isWithinEditWindow(message.created_at)
                }
                canDelete={message.sender_id === user?.id && !friend.isSystem}
                onEdit={(content) => handleEdit(message, content)}
                onDelete={() => handleDelete(message)}
              >
                <MessageContent
                  content={message.content}
                  attachments={message.attachments}
                  mentionableUsernames={mentionableUsernames}
                />
              </MessageActions>
            </div>
          </div>
          </Fragment>
        ))}
        <div ref={bottomRef} />
      </div>
      {showJumpToBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          title="Ir para a mensagem mais recente"
          className="absolute bottom-3 right-4 flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 shadow-lg transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          <ArrowDown className="size-3.5" />
          {hasNewMessage && (
            <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-emerald-500" />
          )}
        </button>
      )}
      </div>

      <TypingIndicator usernames={peerTyping ? [friend.username] : []} />
      {friend.isSystem ? (
        <p className="px-4 pb-4 text-center text-xs text-slate-400 dark:text-slate-500 sm:px-5">
          Comunicados oficiais - não é possível responder por aqui.
        </p>
      ) : (
        <div className="px-4 pb-4 sm:px-5">
          <MessageInput
            ref={messageInputRef}
            onSend={handleSend}
            onTyping={notifyTyping}
            disabled={loading}
            mentionCandidates={mentionCandidates}
          />
        </div>
      )}
      </div>
    </AttachmentDropZone>
  );
}
