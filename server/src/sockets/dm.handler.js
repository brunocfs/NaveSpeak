import { findUserByPublicId, getTurboState } from "../db/users.repo.js";
import { TURBO_LIMITS, messageTooLong } from "../utils/turbo.js";
import { areFriends } from "../db/friends.repo.js";
import { shareCommonRoom } from "../db/rooms.repo.js";
import { isBlockedEitherDirection } from "../db/blocks.repo.js";
import {
  createPrivateMessage,
  findPrivateMessageForModeration,
  updatePrivateMessageContent,
  softDeletePrivateMessage,
  privateMessageHasAttachments,
} from '../db/privateMessages.repo.js';
import { redis } from "../config/redis.js";
import { canModifyMessage } from '../utils/permissions.js';
import { userIdParamSchema, messageIdSchema, messageContentSchema, attachmentsArraySchema } from "../validation/schemas.js";
import { resolveAttachments } from "../utils/resolveAttachments.js";
import { logSocketRateLimited } from "../observability/sockets.js";
import { logError } from "../observability/errors.js";

const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_MESSAGES = 15;

// Mesma contenção de flood do chat de canal (chat.handler.js), chave própria
// para não compartilhar o mesmo orçamento de 15 mensagens/10s.
async function isRateLimited(socket) {
  const key = `ratelimit:dm:socket:${socket.id}`;
  try {
    const count = await redis.incr(key);
    if (count === 1) await redis.pexpire(key, RATE_LIMIT_WINDOW_MS);
    return count > RATE_LIMIT_MAX_MESSAGES;
  } catch {
    return false;
  }
}

// Quem pode trocar DM: amigos, OU (novo) qualquer par que compartilhe pelo
// menos um servidor em comum - não precisa mais ser amigo pra falar com
// alguém que está junto num mesmo servidor.
async function canDirectMessage(userA, userB) {
  return (await areFriends(userA, userB)) || (await shareCommonRoom(userA, userB));
}

export function registerDmHandlers(io, socket) {
  const user = socket.data.user;

  // Indicador de "está digitando" na DM - mesmo repasse efêmero de
  // chat.handler.js, mas entregue só na room pessoal do destinatário
  // (user:<publicId>, ver online.handler.js): nunca ecoa pra própria room do
  // remetente, então não precisa filtrar client-side por "sou eu mesmo".
  // Mesma checagem de bloqueio/amizade do dm:send - conversa pode ter sido
  // desfeita desde que o campo de texto foi aberto.
  socket.on("dm:typing", async (payload) => {
    const peerIdResult = userIdParamSchema.safeParse(payload?.userId);
    if (!peerIdResult.success) return;
    const typing = Boolean(payload?.typing);

    const peer = await findUserByPublicId(peerIdResult.data);
    if (!peer || peer.id === user.internalId) return;
    if (peer.isSystem) return;
    if (await isBlockedEitherDirection(user.internalId, peer.id)) return;
    if (!(await canDirectMessage(user.internalId, peer.id))) return;

    io.to(`user:${peer.publicId}`).emit("dm:typing", {
      userId: user.id,
      username: user.username,
      typing,
    });
  });

  socket.on("dm:send", async (payload, callback) => {
    const ack = typeof callback === "function" ? callback : () => {};

    if (await isRateLimited(socket)) {
      logSocketRateLimited("direct_message");
      return ack({
        error: "Você está enviando mensagens rápido demais. Aguarde um pouco.",
      });
    }

    const peerIdResult = userIdParamSchema.safeParse(payload?.userId);
    if (!peerIdResult.success) return ack({ error: "ID de usuário inválido." });

    const attachmentsResult = attachmentsArraySchema.safeParse(payload?.attachments ?? []);
    if (!attachmentsResult.success) {
      return ack({ error: attachmentsResult.error.issues[0]?.message ?? "Anexo inválido." });
    }
    const hasAttachments = attachmentsResult.data.length > 0;

    // Mesma regra de chat.handler.js: conteúdo só é obrigatório se não
    // houver anexo nenhum.
    const rawContent = typeof payload?.content === "string" ? payload.content : "";
    let content = "";
    if (rawContent.trim().length > 0) {
      const contentResult = messageContentSchema.safeParse(rawContent);
      if (!contentResult.success) {
        return ack({
          error: contentResult.error.issues[0]?.message ?? "Mensagem inválida.",
        });
      }
      content = contentResult.data;
      // Só consulta o plano quando passa do limite grátis.
      if (content.length > TURBO_LIMITS.messageMaxChars) {
        const tooLong = messageTooLong(content, (await getTurboState(user.internalId))?.limits ?? TURBO_LIMITS);
        if (tooLong) return ack(tooLong);
      }
    } else if (!hasAttachments) {
      return ack({ error: "Mensagem vazia." });
    }

    const peer = await findUserByPublicId(peerIdResult.data);
    if (!peer || peer.id === user.internalId) {
      return ack({ error: "Usuário não encontrado." });
    }

    // Conta oficial do sistema é só emissora - ninguém manda mensagem PARA
    // ela, nem admin (a única forma de mandar "como" ela é o painel admin,
    // que grava direto via privateMessages.repo.js, sem passar por aqui).
    if (peer.isSystem) {
      return ack({ error: "Não é possível enviar mensagens para o Astronauta Zeno." });
    }

    // Bloqueio em qualquer direção e "não são amigos" são checados a cada
    // envio (nunca só uma vez no client) - amizade pode ter sido desfeita ou
    // um bloqueio pode ter acontecido depois que a conversa foi aberta.
    if (await isBlockedEitherDirection(user.internalId, peer.id)) {
      return ack({ error: "Não é possível enviar mensagem para este usuário." });
    }
    if (!(await canDirectMessage(user.internalId, peer.id))) {
      return ack({
        error: "Vocês precisam ser amigos ou estar num mesmo servidor para conversar.",
      });
    }

    let attachments = [];
    if (hasAttachments) {
      const resolved = await resolveAttachments(attachmentsResult.data);
      if (resolved.error) return ack({ error: resolved.error });
      attachments = resolved.attachments;
    }

    try {
      const message = await createPrivateMessage({
        senderId: user.internalId,
        recipientId: peer.id,
        content,
        attachments,
      });
      // Entrega para as duas "rooms pessoais" (user:<publicId>, ver
      // online.handler.js) - cobre todas as abas/janelas de ambos os lados.
      io.to(`user:${user.id}`).to(`user:${peer.publicId}`).emit("dm:message", message);
      return ack({ ok: true, message });
    } catch (err) {
      logError("direct_message_send_failed", err, {}, "Direct message could not be sent");
      return ack({ error: "Não foi possível enviar a mensagem." });
    }
  });

  // DM: só o autor edita/apaga. Revalida bloqueio a cada ação.
  async function authorizeModify(action, rawId) {
    const idResult = messageIdSchema.safeParse(rawId);
    if (!idResult.success) return { error: 'ID de mensagem inválido.' };
    const msg = await findPrivateMessageForModeration(idResult.data);
    // Só o autor enxerga/age: mensagem alheia responde igual a inexistente.
    if (!msg || msg.authorId !== user.id) return { error: msg ? 'Sem permissão.' : 'Mensagem não encontrada.' };
    const peer = await findUserByPublicId(msg.recipientPublicId);
    // Bloqueio impede editar, mas o autor sempre pode apagar a própria DM.
    if (!peer || (action === 'edit' && (await isBlockedEitherDirection(user.internalId, peer.id)))) {
      return { error: 'Não é possível alterar esta mensagem.' };
    }
    const check = canModifyMessage({ action, message: msg, user, moderation: false });
    if (!check.ok) return { error: check.error };
    return { msg };
  }

  socket.on('dm:edit', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    if (await isRateLimited(socket)) {
      logSocketRateLimited('direct_message');
      return ack({ error: 'Você está enviando mensagens rápido demais. Aguarde um pouco.' });
    }
    const raw = typeof payload?.content === 'string' ? payload.content : '';
    const rawEmpty = raw.trim() === '';
    const contentResult = messageContentSchema.safeParse(raw);
    if (!contentResult.success && !rawEmpty) {
      return ack({ error: contentResult.error.issues[0]?.message ?? 'Mensagem inválida.' });
    }
    const content = rawEmpty ? '' : contentResult.data;
    if (content.length > TURBO_LIMITS.messageMaxChars) {
      const tooLong = messageTooLong(content, (await getTurboState(user.internalId))?.limits ?? TURBO_LIMITS);
      if (tooLong) return ack(tooLong);
    }
    try {
      const auth = await authorizeModify('edit', payload?.messageId);
      if (auth.error) return ack({ error: auth.error });
      if (!content && !(await privateMessageHasAttachments(auth.msg.id))) return ack({ error: 'Mensagem vazia.' });
      const message = await updatePrivateMessageContent(auth.msg.id, content);
      if (!message) return ack({ error: 'Mensagem já apagada.' });
      io.to(`user:${user.id}`).to(`user:${auth.msg.recipientPublicId}`).emit('dm:messageUpdated', message);
      return ack({ ok: true, message });
    } catch (err) {
      logError('direct_message_edit_failed', err, {}, 'Direct message could not be edited');
      return ack({ error: 'Não foi possível editar a mensagem.' });
    }
  });

  socket.on('dm:delete', async (payload, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    if (await isRateLimited(socket)) {
      logSocketRateLimited('direct_message');
      return ack({ error: 'Você está enviando mensagens rápido demais. Aguarde um pouco.' });
    }
    try {
      const auth = await authorizeModify('delete', payload?.messageId);
      if (auth.error) return ack({ error: auth.error });
      if (!(await softDeletePrivateMessage(auth.msg.id, user.internalId))) return ack({ error: 'Mensagem já apagada.' });
      io.to(`user:${user.id}`).to(`user:${auth.msg.recipientPublicId}`).emit('dm:messageDeleted', {
        id: auth.msg.id,
        sender_id: user.id,
        recipient_id: auth.msg.recipientPublicId,
      });
      return ack({ ok: true });
    } catch (err) {
      logError('direct_message_delete_failed', err, {}, 'Direct message could not be deleted');
      return ack({ error: 'Não foi possível apagar a mensagem.' });
    }
  });
}
