import { io } from 'socket.io-client';
import { getAccessToken, refreshSession } from './http.js';
import { API_URL } from './config.js';
import { reportClientEvent } from '../observability/telemetry.js';

let socket = null;
let refreshTried = false;
let manualDisconnect = false; // true após disconnectSocket() até o próximo connectSocket()

// Sessão morta - mesmo caminho do 'account:forceLogout' (AuthContext limpa
// token/usuário e volta ao login).
function forceLogout() {
  socket.listeners('account:forceLogout').forEach((fn) => fn({ message: 'Sua sessão expirou. Entre novamente.' }));
}

function retryLater() {
  setTimeout(() => {
    if (!manualDisconnect && !socket.connected) socket.connect();
  }, 5000 + Math.random() * 5000);
}

// Conexão única e reaproveitada pelo app inteiro. `auth` como função é
// reavaliada a cada tentativa de (re)conexão, então se o access token for
// renovado nesse meio tempo o socket reconecta com o token novo em vez de um
// já expirado.
export function getSocket() {
  if (!socket) {
    // "" || undefined -> undefined: socket.io-client interpreta uri
    // undefined como "mesma origem da página", que é o que queremos em
    // produção (API_URL vazio). Passar "" direto não teria esse efeito.
    socket = io(API_URL || undefined, {
      autoConnect: false,
      auth: (cb) => cb({ token: getAccessToken() }),
    });
    // Falha de conexão (servidor fora, token recusado) - amostrada em telemetry.js.
    socket.on('connect_error', (err) => {
      const unauthorized = err?.message === 'unauthorized';
      reportClientEvent('client_websocket_error', {
        error_code: unauthorized ? 'WS_UNAUTHORIZED' : err?.message === 'auth_unavailable' ? 'WS_AUTH_UNAVAILABLE' : 'WS_CONNECT_ERROR',
      });
      // Token expirado na reconexão: renova (mesmo refresh do interceptor HTTP)
      // e reconecta. 1 tentativa por sequência de erros; zera no 'connect'.
      if (unauthorized && refreshTried) {
        // Já renovou e o servidor recusou de novo: sessão morta.
        if (!manualDisconnect) forceLogout();
      } else if (unauthorized) {
        refreshTried = true;
        refreshSession()
          .then((r) => {
            if (manualDisconnect) return; // logout durante o refresh
            if (r === 'ok') return socket.connect();
            if (r === 'denied') return forceLogout();
            // 5xx/429: blip do servidor, não desloga.
            refreshTried = false;
            retryLater();
          })
          .catch(() => {
            // Erro de rede: libera nova tentativa e reagenda.
            refreshTried = false;
            retryLater();
          });
      }
      // DB fora no handshake: socket.io não reconecta sozinho após erro de middleware.
      if (err?.message === 'auth_unavailable') {
        retryLater();
      }
    });
    socket.on('connect', () => {
      refreshTried = false;
    });
  }
  return socket;
}

export function connectSocket() {
  const s = getSocket();
  manualDisconnect = false;
  if (!s.connected) s.connect();
  return s;
}

export function disconnectSocket() {
  manualDisconnect = true;
  socket?.disconnect();
}
