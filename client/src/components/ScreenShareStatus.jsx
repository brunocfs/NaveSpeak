import { useEffect, useState } from "react";
import { Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatElapsed } from "./ActivityLine.jsx";
import LiveBadge from "./LiveBadge.jsx";

// displaySurface do navegador -> chave de tradução.
const SURFACE_KEYS = {
  monitor: "screenShareStatus.monitor",
  window: "screenShareStatus.window",
  browser: "screenShareStatus.browser",
};

// Status do MEU compartilhamento de tela (`info` = screenShareInfo do
// MediaSessionContext). Resolução/FPS são os configurados, não os medidos: a
// qualidade enviada pode ficar abaixo disso no modo automático.
export default function ScreenShareStatus({ info, withAudio }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [info.startedAt]);

  // Nome só existe no Electron; o navegador informa no máximo o tipo da fonte
  // (e alguns nem isso - aí vai o texto genérico).
  const label =
    info.sourceName ||
    t(SURFACE_KEYS[info.surface] ?? "screenShareStatus.generic");
  const audioLabel = t(
    withAudio ? "screenShareStatus.audioOn" : "screenShareStatus.audioOff",
  );
  const AudioIcon = withAudio ? Volume2 : VolumeX;

  return (
    <div className="flex min-w-0 flex-col gap-1 px-2 text-xs text-slate-500 dark:text-slate-400">
      <div className="flex min-w-0 items-center gap-1.5">
        <LiveBadge />
        <span
          className="truncate font-semibold text-slate-700 dark:text-slate-200"
          title={label}
        >
          {label}
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-1 whitespace-nowrap">
        <span>
          {info.resolution} · {info.frameRate} FPS
        </span>
        <span aria-hidden="true">·</span>
        <span role="img" aria-label={audioLabel} title={audioLabel}>
          <AudioIcon
            className={`size-3.5 ${withAudio ? "text-emerald-600 dark:text-emerald-400" : ""}`}
            aria-hidden="true"
          />
        </span>
        <span aria-hidden="true">·</span>
        <span className="truncate">
          {t("activity.playingFor", {
            time: formatElapsed(info.startedAt, now),
          })}
        </span>
      </div>
    </div>
  );
}
