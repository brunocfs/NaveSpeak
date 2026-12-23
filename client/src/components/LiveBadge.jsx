import { useTranslation } from "react-i18next";

// Selo "AO VIVO" com ponto pulsando - roster de voz (VoiceRosterEntry) e
// status do próprio compartilhamento (ScreenShareStatus).
export default function LiveBadge() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[11px] leading-none font-semibold text-red-700 uppercase dark:bg-red-500/15 dark:text-red-300">
      <span className="relative flex size-1.5" aria-hidden="true">
        <span className="absolute inset-0 animate-ping rounded-full bg-red-500/75 motion-reduce:animate-none" />
        <span className="relative size-1.5 rounded-full bg-red-500" />
      </span>
      {t("voice.live")}
    </span>
  );
}
