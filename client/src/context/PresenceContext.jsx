import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAuth } from "./AuthContext.jsx";
import { getSocket } from "../api/socket.js";
import { updateStatus as updateStatusRequest } from "../api/profile.js";
import { isElectron } from "../api/media.js";
import { usePreferences } from "./PreferencesContext.jsx";

const PresenceContext = createContext(null);

// 15min de inatividade -> status "Ausente" automático (regra pedida: só
// afeta quem está com preferência 'online' - ver onlineStore.getOwnStatus
// no servidor, que é a fonte de verdade real).
const IDLE_THRESHOLD_MS = 15 * 60 * 1000;
const POLL_INTERVAL_MS = 30 * 1000;
const ACTIVITY_EVENTS = ["mousemove", "mousedown", "keydown", "wheel", "touchstart"];

// Preferência própria de presença (online/busy/away/invisible) + detecção de
// inatividade. Montado ACIMA de <Routes> em App.jsx (mesmo padrão de
// MediaSessionProvider/NotificationProvider) - a detecção de inatividade
// precisa rodar não importa qual tela está aberta, e o status de amigos/
// membros exibido em qualquer tela depende do broadcast que ela dispara.
export function PresenceProvider({ children }) {
  const { user, updateUser } = useAuth();
  const [isIdle, setIsIdle] = useState(false);
  const lastActivityRef = useRef(Date.now());
  const isIdleRef = useRef(false);
  useEffect(() => {
    isIdleRef.current = isIdle;
  }, [isIdle]);

  // No Electron, usa powerMonitor.getSystemIdleTime() (inatividade REAL do
  // sistema operacional - mouse/teclado em QUALQUER janela, não só a do
  // app - ver electron/main.js). Fora dele (navegador comum), cai pro
  // fallback de escutar atividade dentro da própria página.
  useEffect(() => {
    if (isElectron() && window.naveSpeak?.getSystemIdleTime) {
      const interval = setInterval(async () => {
        try {
          const idleSeconds = await window.naveSpeak.getSystemIdleTime();
          setIsIdle(idleSeconds * 1000 >= IDLE_THRESHOLD_MS);
        } catch {
          // Best-effort - falha no IPC não deve travar nada, só mantém o
          // último valor conhecido.
        }
      }, POLL_INTERVAL_MS);
      return () => clearInterval(interval);
    }

    function markActive() {
      lastActivityRef.current = Date.now();
      if (isIdleRef.current) setIsIdle(false);
    }
    ACTIVITY_EVENTS.forEach((evt) =>
      window.addEventListener(evt, markActive, { passive: true }),
    );
    const interval = setInterval(() => {
      setIsIdle(Date.now() - lastActivityRef.current >= IDLE_THRESHOLD_MS);
    }, POLL_INTERVAL_MS);
    return () => {
      ACTIVITY_EVENTS.forEach((evt) => window.removeEventListener(evt, markActive));
      clearInterval(interval);
    };
  }, []);

  // Reporta a inatividade pro servidor (ver 'presence:idle' em
  // online.handler.js) - ele decide se isso vira 'away' de verdade (só
  // quando a preferência escolhida é 'online') e reemite pra amigos/
  // servidores.
  useEffect(() => {
    if (!user) return;
    getSocket().emit("presence:idle", { idle: isIdle });
  }, [isIdle, user]);

  // ---- "Jogando agora" -------------------------------------------------
  // O Electron detecta o jogo pelo .exe (electron/winSources.js) usando o
  // catálogo que vem do servidor; a versão web nunca tem atividade própria,
  // só enxerga a dos outros. `activities` = { userId: { name, startedAt } }
  // de amigos/co-membros, carregado pelo presence:sync e mantido pelo
  // presence:status (que já chega pra essa mesma audiência).
  const { detectGames, showActivity, showActivityTime } = usePreferences();
  const [catalog, setCatalog] = useState(null);
  const [myActivity, setMyActivity] = useState(null);
  const [activities, setActivities] = useState({});

  useEffect(() => {
    if (!user) return;
    const socket = getSocket();
    function sync() {
      socket.emit("presence:sync", (res) => {
        if (!res || res.error) return;
        setCatalog(res.catalog ?? null);
        setActivities(res.activities ?? {});
      });
    }
    function handleStatus({ userId, activity }) {
      setActivities((prev) => {
        if (!activity) {
          if (!(userId in prev)) return prev;
          const next = { ...prev };
          delete next[userId];
          return next;
        }
        return { ...prev, [userId]: activity };
      });
    }
    function handleCatalog({ catalog: next }) {
      setCatalog(next ?? null);
    }
    if (socket.connected) sync();
    socket.on("connect", sync);
    socket.on("presence:status", handleStatus);
    socket.on("games:catalogChanged", handleCatalog);
    return () => {
      socket.off("connect", sync);
      socket.off("presence:status", handleStatus);
      socket.off("games:catalogChanged", handleCatalog);
    };
  }, [user?.id]);

  // "Identificar jogos" desligado = catálogo null pro Electron, que para de
  // procurar. "Mostrar o que estou jogando" NÃO entra aqui: a detecção segue
  // pro share rápido acima do ping, só deixa de ir pro servidor.
  useEffect(() => {
    const bridge = window.naveSpeak?.activity;
    if (!bridge) return;
    const unsubscribe = bridge.onChanged(setMyActivity);
    bridge
      .setCatalog(detectGames && catalog ? catalog : null)
      .then((current) => setMyActivity(current ?? null))
      .catch(() => setMyActivity(null));
    return unsubscribe;
  }, [catalog, detectGames]);

  // Só nome (e início, se o tempo de sessão estiver ligado) vão pro servidor;
  // exe/janela ficam locais. Reenvia a cada reconexão: a atividade some do
  // Redis quando o último socket cai.
  const canShare = detectGames && showActivity;
  const activityName = canShare ? (myActivity?.name ?? null) : null;
  const activityStartedAt = canShare && showActivityTime ? (myActivity?.startedAt ?? null) : null;
  useEffect(() => {
    if (!user || !window.naveSpeak?.activity) return;
    const socket = getSocket();
    function send() {
      socket.emit(
        "presence:activity",
        activityName
          ? { name: activityName, ...(activityStartedAt ? { startedAt: activityStartedAt } : {}) }
          : null,
      );
    }
    if (socket.connected) send();
    socket.on("connect", send);
    return () => socket.off("connect", send);
  }, [user?.id, activityName, activityStartedAt]);

  // Troca manual pelo seletor (StatusSelector.jsx) - persiste no servidor e
  // já atualiza o `user` local (AuthContext) pra UI refletir na hora, sem
  // esperar o próprio broadcast voltar.
  const setStatus = useCallback(
    async (status) => {
      await updateStatusRequest(status);
      updateUser({ status });
    },
    [updateUser],
  );

  const preference = user?.status ?? "online";
  // Mesma regra do servidor (onlineStore.getOwnStatus) espelhada aqui: a
  // preferência escolhida continua sendo o que o SELETOR mostra
  // (StatusSelector.jsx usa `status`), mas o "status de verdade" (ex.: pra
  // um dot ao lado do próprio nome) já reflete o "Ausente" automático sem
  // esperar o round-trip do socket.
  const effectiveStatus = preference === "online" && isIdle ? "away" : preference;

  // myActivity (acima do ping) depende só de "Identificar jogos" - o Electron
  // já para, mas o estado local pode estar um tick atrasado.
  const ownActivity = detectGames ? myActivity : null;
  const value = useMemo(
    () => ({
      status: preference,
      effectiveStatus,
      isIdle,
      setStatus,
      myActivity: ownActivity,
      activities,
      catalog,
    }),
    [preference, effectiveStatus, isIdle, setStatus, ownActivity, activities, catalog],
  );

  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>;
}

export function usePresence() {
  const ctx = useContext(PresenceContext);
  if (!ctx) throw new Error("usePresence precisa estar dentro de <PresenceProvider>.");
  return ctx;
}
