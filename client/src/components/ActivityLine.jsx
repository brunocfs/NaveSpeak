import { useEffect, useState } from "react";
import { Gamepad2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { usePreferences } from "../context/PreferencesContext.jsx";

// "12 min" / "1h 05min" desde `startedAt` (epoch ms).
export function formatElapsed(startedAt, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}min`;
}

// "Jogando **X**" (atividade vinda do PresenceContext). `withElapsed` mostra
// o tempo de sessão ao lado (re-renderiza a cada 30s) - some se o usuário
// desligou "Mostrar tempo de jogo" (não vê o de ninguém) ou se quem joga
// desligou (o startedAt nem chega do servidor).
export default function ActivityLine({ activity, withElapsed = false, className = "" }) {
  const { t } = useTranslation();
  const { showActivityTime } = usePreferences();
  const [now, setNow] = useState(Date.now);
  const showTime = withElapsed && showActivityTime && Boolean(activity?.startedAt);

  useEffect(() => {
    if (!showTime) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [showTime]);

  if (!activity?.name) return null;
  return (
    <p
      className={`flex min-w-0 items-center gap-1 text-xs text-slate-500 dark:text-slate-400 ${className}`}
      title={activity.name}
    >
      <Gamepad2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
      <span className="truncate">
        {t("activity.playing")}{" "}
        <span className="font-semibold text-slate-700 dark:text-slate-200">{activity.name}</span>
        {showTime && (
          <> · {t("activity.playingFor", { time: formatElapsed(activity.startedAt, now) })}</>
        )}
      </span>
    </p>
  );
}
