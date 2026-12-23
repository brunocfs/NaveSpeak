import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { ArrowDown } from "lucide-react";
import { apiRequest } from "../api/http.js";
import { getSocket } from "../api/socket.js";
import { markChannelRead } from "../api/messages.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useDisplayName } from "../context/NicknamesContext.jsx";
import { useTypingEmitter } from "../hooks/useTypingEmitter.js";
import { useChatScroll } from "../hooks/useChatScroll.js";
import MessageInput from "./MessageInput.jsx";
import MessageContent from "./MessageContent.jsx";
import AttachmentDropZone from "./AttachmentDropZone.jsx";
import TypingIndicator from "./TypingIndicator.jsx";
import StyledUsername from "./StyledUsername.jsx";
import Avatar from "./Avatar.jsx";

// Depois desse tempo sem receber um refresh de "digitando" de alguém, o
// indicador some sozinho aqui - rede de segurança pro caso do "parou" de
// quem estava digitando se perder (aba fechada, conexão caiu). O emissor
// (useTypingEmitter) reforça "digitando" no máximo a cada 2s enquanto ativo,
// então 5s de folga cobre bem essa janela.
const TYPING_EXPIRE_MS = 5000;

// Bit ADMINISTRATOR de PERMISSIONS (server/src/utils/permissions.js) -
// espelhado aqui só pra decidir a lista de sugestão de @menção (ver
// canMemberViewChannel abaixo); o servidor SEMPRE reconfere permissão de
// verdade em cada ação, isto aqui nunca é usado pra autorizar nada.
const ADMINISTRATOR_BIT = 1;

function memberPermissionBitmask(member, roles) {
  const permissionsByRoleId = new Map(roles.map((r) => [r.id, r.permissions]));
  return (member.roles ?? []).reduce(
    (mask, r) => mask | (permissionsByRoleId.get(r.id) ?? 0),
    0,
  );
}

// Mesma regra de canAccessChannel(action:'view') no servidor - só sugere pra
// @mencionar quem de fato consegue ver este canal (o pedido original: "é
// necessário considerar as permissões do usuário"). Dono do servidor e quem
// tem ADMINISTRATOR sempre veem tudo; canal sem role exigida (viewRoleId
// null) é aberto a todo membro; senão só quem tem a role exigida.
function canMemberViewChannel(member, channel, room, roles) {
  if (room?.created_by === member.id) return true;
  if (memberPermissionBitmask(member, roles) & ADMINISTRATOR_BIT) return true;
  if (!channel?.viewRoleId) return true;
  return (member.roles ?? []).some((r) => r.id === channel.viewRoleId);
}

export default function ChatPanel({
  channelId,
  members = [],
  channel = null,
  room = null,
  roles = [],
  canManageMessages = false,
}) {
  const { user } = useAuth();
  // Apelido deste servidor no lugar do username (autor e "digitando").
  // Menção (@username) continua pelo username - é o identificador.
  const displayName = useDisplayName(room?.id);
  // Estilo TURBO vem do membro (atualizado ao vivo via member:nameStyle em
  // RoomPage), não da mensagem - senão mensagens antigas mantêm o estilo da
  // hora do envio. Quem saiu do servidor cai no estilo gravado na mensagem.
  const nameStyleById = useMemo(
    () => new Map(members.map((m) => [m.id, m.nameStyle])),
    [members],
  );
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const {
    containerRef,
    bottomRef,
    onScroll,
    showJumpToBottom,
    hasNewMessage,
    scrollToBottom,
  } = useChatScroll(`channel:${channelId}`, messages, loading);
  const messageInputRef = useRef(null);
  // Quem está digitando NESTE canal agora: [{ userId, username }]. Ver
  // TYPING_EXPIRE_MS acima para o auto-expira de cada entrada.
  const [typingUsers, setTypingUsers] = useState([]);
  const typingTimeoutsRef = useRef(new Map());
  // Quem pode ser @mencionado neste canal, pra DESTACAR EM NEGRITO uma
  // menção já escrita (MessageContent.jsx) - todo membro do servidor, sem
  // filtro de permissão (é só cosmético: só muda se a palavra "acende" ou
  // não, o servidor nunca usa isto pra autorizar nada).
  const memberUsernames = members.map((m) => m.username);
  // Já a lista de SUGESTÃO (autocomplete ao digitar "@", ver
  // MessageInput.jsx) é filtrada por quem realmente vê este canal.
  const mentionCandidates = members
    .filter((m) => canMemberViewChannel(m, channel, room, roles))
    .map((m) => ({ id: m.id, username: m.username, avatarPath: m.avatarPath }));

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    apiRequest(`/channels/${channelId}/messages`)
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
  }, [channelId]);

  // Canal aberto: zera o cursor de leitura ao entrar - o badge de não lidas
  // (RoomPage.jsx) some para este canal mesmo depois de um F5. Chamado de
  // novo abaixo a cada mensagem nova recebida, com o canal ainda aberto.
  useEffect(() => {
    markChannelRead(channelId).catch(() => {});
  }, [channelId]);

  useEffect(() => {
    const socket = getSocket();

    function handleIncoming(message) {
      // O conteúdo renderizado abaixo passa só pelo JSX ({message.content}),
      // que o React escapa automaticamente - sem dangerouslySetInnerHTML,
      // então uma mensagem maliciosa não vira HTML/script executável aqui.
      if (message.channel_id !== channelId) return;
      setMessages((prev) => [...prev, message]);
      markChannelRead(channelId).catch(() => {});
    }

    // Edição/remoção (de qualquer cliente): sempre filtra por canal, pois
    // vários ChatPanel ficam montados na mesma conexão.
    function handleUpdated(message) {
      if (message.channel_id !== channelId) return;
      setMessages((prev) => prev.map((m) => (m.id === message.id ? message : m)));
    }

    function handleDeleted({ id, channel_id, deleted_by_moderator }) {
      if (channel_id !== channelId) return;
      setMessages((prev) => prev.map((m) => (m.id === id ? markDeleted(m, deleted_by_moderator) : m)));
    }

    socket.on("chat:message", handleIncoming);
    socket.on("chat:messageUpdated", handleUpdated);
    socket.on("chat:messageDeleted", handleDeleted);
    return () => {
      socket.off("chat:message", handleIncoming);
      socket.off("chat:messageUpdated", handleUpdated);
      socket.off("chat:messageDeleted", handleDeleted);
    };
  }, [channelId]);

  function emitWithAck(event, payload) {
    return new Promise((resolve) => {
      getSocket().emit(event, payload, (response) => {
        resolve(response ?? { error: "Sem resposta do servidor." });
      });
    });
  }

  async function handleEdit(message, content) {
    const res = await emitWithAck("chat:edit", { messageId: message.id, content });
    if (res.ok && res.message) {
      setMessages((prev) => prev.map((m) => (m.id === message.id ? res.message : m)));
    }
    return res;
  }

  async function handleDelete(message) {
    const res = await emitWithAck("chat:delete", { messageId: message.id });
    if (res.ok) {
      setMessages((prev) =>
        prev.map((m) => (m.id === message.id ? markDeleted(m, message.user_id !== user?.id) : m)),
      );
    }
    return res;
  }

  // Recebe "fulano está digitando" de outros membros deste canal. Ignora
  // eventos de outro canal (mesma conexão socket cobre todos os canais
  // abertos - RoomPage costuma manter mais de um ChatPanel montado por trás
  // de tabs) e do próprio usuário (outra aba dele mesmo).
  useEffect(() => {
    const socket = getSocket();
    const timeouts = typingTimeoutsRef.current;

    function handleTyping({
      channelId: eventChannelId,
      userId,
      username,
      typing,
    }) {
      if (eventChannelId !== channelId || userId === user?.id) return;

      const existing = timeouts.get(userId);
      if (existing) clearTimeout(existing);

      if (!typing) {
        timeouts.delete(userId);
        setTypingUsers((prev) => prev.filter((u) => u.userId !== userId));
        return;
      }

      setTypingUsers((prev) =>
        prev.some((u) => u.userId === userId)
          ? prev
          : [...prev, { userId, username }],
      );
      timeouts.set(
        userId,
        setTimeout(() => {
          timeouts.delete(userId);
          setTypingUsers((prev) => prev.filter((u) => u.userId !== userId));
        }, TYPING_EXPIRE_MS),
      );
    }

    socket.on("chat:typing", handleTyping);
    return () => {
      socket.off("chat:typing", handleTyping);
      for (const timeout of timeouts.values()) clearTimeout(timeout);
      timeouts.clear();
    };
  }, [channelId, user?.id]);

  // Trocar de canal não deve carregar indicador de "digitando" de um canal
  // pro outro.
  useEffect(() => {
    setTypingUsers([]);
  }, [channelId]);

  const emitTyping = useCallback(
    (typing) => getSocket().emit("chat:typing", { channelId, typing }),
    [channelId],
  );
  const { notifyTyping, stop: stopTyping } = useTypingEmitter(emitTyping);
  // Trocar de canal (sem desmontar o ChatPanel) avisa "parou" no canal
  // anterior antes de emitir qualquer coisa no novo - useTypingEmitter só
  // cobre desmontagem sozinho.
  useEffect(() => () => stopTyping(), [channelId, stopTyping]);

  async function handleSend(content, attachments) {
    const socket = getSocket();
    return new Promise((resolve) => {
      socket.emit(
        "chat:send",
        { channelId, content, attachments },
        (response) => {
          resolve(response ?? { error: "Sem resposta do servidor." });
        },
      );
    });
  }

  return (
    <AttachmentDropZone
      onFilesDropped={(fileList) =>
        messageInputRef.current?.addDroppedFiles(fileList)
      }
      disabled={loading}
      className="flex h-full min-h-[500px] flex-col"
    >
      <div className="relative min-h-0 flex-1">
        <div
          ref={containerRef}
          onScroll={onScroll}
          className="h-full space-y-4 overflow-y-auto px-4 py-4 sm:px-5"
        >
          {loading && <p className="hint">Carregando mensagens...</p>}
          {error && <p className="error-text">{error}</p>}
          {messages.map((message, index) => (
            <Fragment key={message.id}>
            {(index === 0 ||
              !isSameDay(messages[index - 1].created_at, message.created_at)) && (
              <DateSeparator date={message.created_at} />
            )}
            <div className="group relative flex items-start gap-3">
              <Avatar
                avatarPath={message.avatarPath}
                username={displayName(message.user_id, message.username)}
                size="sm"
                className="mt-0.5"
              />
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <StyledUsername
                    username={displayName(message.user_id, message.username)}
                    style={
                      nameStyleById.get(message.user_id) ?? message.nameStyle
                    }
                    className={`text-sm font-semibold ${
                      message.user_id === user?.id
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
                  deletedByModerator={message.deleted_by_moderator}
                  editedAt={message.edited_at}
                  canEdit={
                    message.user_id === user?.id &&
                    isWithinEditWindow(message.created_at)
                  }
                  canDelete={message.user_id === user?.id || canManageMessages}
                  onEdit={(content) => handleEdit(message, content)}
                  onDelete={() => handleDelete(message)}
                >
                  <MessageContent
                    content={message.content}
                    attachments={message.attachments}
                    mentionableUsernames={memberUsernames}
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
            className="fixed z-10 bottom-35 right-14 flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 shadow-lg transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <ArrowDown className="size-4.5" />
            {hasNewMessage && (
              <>
                <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-emerald-500"></span>
                Novas Mensagens
              </>
            )}
          </button>
        )}
      </div>
      <TypingIndicator
        usernames={typingUsers.map((u) => displayName(u.userId, u.username))}
      />
      <MessageInput
        ref={messageInputRef}
        onSend={handleSend}
        onTyping={notifyTyping}
        disabled={loading}
        mentionCandidates={mentionCandidates}
      />
    </AttachmentDropZone>
  );
}
