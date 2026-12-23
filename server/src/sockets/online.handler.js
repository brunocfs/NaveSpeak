import { listRoomsForUser, listCoMemberPublicIds } from '../db/rooms.repo.js';
import { listFriendPublicIds } from '../db/friends.repo.js';
import { getAppSettings } from '../db/appSettings.repo.js';
import { redis } from '../config/redis.js';
import { presenceActivitySchema } from '../validation/schemas.js';
import { logSocketRateLimited } from '../observability/sockets.js';
import {
  markOnline,
  markOffline,
  setPreference,
  setIdle,
  setActivity,
  getPublicActivity,
  listOnlineUserIds,
} from './onlineStore.js';
import { listPendingCallInvites } from './callsStore.js';
import { broadcastUserStatus } from './presenceBroadcast.js';
import { logError } from '../observability/errors.js';

// Status ONLINE global (independente de canal/servidor - ver onlineStore.js),
// junto com o STATUS de presença (online/busy/away/invisible - ver
// StatusSelector.jsx e o PATCH /api/users/me/status em users.routes.js).
//
// Assim que o socket autentica, o usuário entra em TODAS as rooms socket.io
// dos servidores dele (não só a que estiver navegando no momento via
// server:join) - é isso que permite a UI mostrar o status de qualquer amigo/
// membro em qualquer servidor do usuário sem precisar abrir cada um. O
// evento só é reemitido para essas rooms, então usuários de servidores
// diferentes nunca veem o status uns dos outros.
const ACTIVITY_WINDOW_MS = 60_000;
const ACTIVITY_MAX = 10;

// Mesmo contador INCR+PEXPIRE do chat.handler.js, com chave própria pra não
// gastar a cota de mensagens. Fail-open sem Redis.
async function isActivityRateLimited(socket) {
  const key = `ratelimit:activity:${socket.id}`;
  try {
    const count = await redis.incr(key);
    if (count === 1) await redis.pexpire(key, ACTIVITY_WINDOW_MS);
    return count > ACTIVITY_MAX;
  } catch {
    return false;
  }
}

export function registerOnlineHandlers(io, socket) {
  const user = socket.data.user;

  // Toda conexão entra na própria "room pessoal" (user:<publicId>) - é assim
  // que outro usuário alcança este socket sem compartilhar servidor: pedido
  // de amizade (friends.routes.js), status de amigo e mensagem privada
  // (dm.handler.js) são todos entregues nela.
  socket.join(`user:${user.id}`);

  // Fora de socket.on, então sem o try/catch de instrumentConnection - uma
  // falha de banco/Redis aqui virava unhandledRejection e derrubava o processo.
  (async () => {
    await markOnline(user, socket.id);
    // Preferência gravada no banco (users.status) vira a preferência
    // efêmera desta conexão no Redis - dali em diante só é alterada pelo
    // PATCH /me/status (setPreference) ou pela inatividade (setIdle).
    await setPreference(user.id, user.status ?? 'online');

    const rooms = await listRoomsForUser(user.internalId);
    const roomIds = rooms.map((r) => r.id);
    for (const roomId of roomIds) socket.join(roomId);

    // Se o usuário escolheu 'invisible', o status público emitido aqui já
    // sai como 'offline' (ver onlineStore.getPublicStatus) - ninguém vê
    // "online" indevidamente.
    await broadcastUserStatus(io, user);

    // Reentrega convites de chamada privada ainda não respondidos - cobre
    // quem recebeu a chamada offline e só vê o socket.emit ao vivo (evento
    // já perdido) depois de reconectar (ver calls.handler.js/callsStore.js).
    const pendingCalls = await listPendingCallInvites(user.id);
    for (const invite of pendingCalls) {
      socket.emit('call:invite', invite);
    }
  })().catch((err) => logError('websocket_connection_setup_failed', err, { connection_id: socket.id }, 'Socket connection setup failed'));

  // Emitido pelo PresenceContext.jsx quando detecta 15min de inatividade
  // (DOM, ou powerMonitor.getSystemIdleTime no Electron) e de novo quando a
  // atividade volta. Só rebaixa pra 'away' quem está com preferência
  // 'online' (ver onlineStore.getOwnStatus) - busy/away/invisible escolhidos
  // manualmente não são mexidos por inatividade.
  socket.on('presence:idle', async (payload) => {
    await setIdle(user.id, Boolean(payload?.idle));
    await broadcastUserStatus(io, user);
  });

  // Jogo detectado pelo Electron (ver PresenceContext.jsx). O Electron só
  // emite na troca de jogo; o limite segura um client adulterado em loop.
  socket.on('presence:activity', async (payload) => {
    if (await isActivityRateLimited(socket)) {
      logSocketRateLimited('presence_activity');
      return;
    }
    const parsed = presenceActivitySchema.safeParse(payload ?? null);
    if (!parsed.success) return;
    await setActivity(user.id, parsed.data);
    await broadcastUserStatus(io, user);
  });

  // Carga inicial do client: catálogo de jogos (pro Electron detectar) e o
  // que amigos/co-membros online estão jogando agora - dali em diante vem
  // pelo presence:status. Mesma audiência do broadcast, nunca todo mundo.
  socket.on('presence:sync', async (callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};
    const [settings, friends, coMembers, online] = await Promise.all([
      getAppSettings(),
      listFriendPublicIds(user.internalId),
      listCoMemberPublicIds(user.internalId),
      listOnlineUserIds(),
    ]);
    const visible = new Set([...friends, ...coMembers]);
    const activities = {};
    for (const id of online) {
      if (id === user.id || !visible.has(id)) continue;
      const activity = await getPublicActivity(id);
      if (activity) activities[id] = activity;
    }
    return ack({ catalog: settings.gameCatalog, activities });
  });

  socket.on('disconnect', async () => {
    const wentOffline = await markOffline(user.id, socket.id);
    if (!wentOffline) return; // outro socket (aba) do mesmo usuário ainda está conectado

    await broadcastUserStatus(io, user);
  });
}
