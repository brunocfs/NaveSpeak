import { useEffect, useState } from "react";
import { getProfile, updateProfile } from "../api/profile.js";
import { useToast } from "../context/ToastContext.jsx";
import GhostVoiceToggle from "./GhostVoiceToggle.jsx";
import { Toggle } from "./Toggle.jsx";
import { useTranslation } from "react-i18next";
import { usePreferences } from "../context/PreferencesContext.jsx";

const card =
  "rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-800 dark:bg-slate-800/60";
const hint = "mt-2 text-xs text-slate-500 dark:text-slate-400";

// Aba "Privacidade" das preferências. Diferente das outras abas, salva direto
// no servidor ao alternar (não entra no rascunho Cancelar/Salvar do modal):
// é o servidor que aplica a regra ao montar o preview de perfil dos outros.
export default function PrivacySettings() {
  const { showToast } = useToast();
  const { t } = useTranslation();
  const {
    detectGames,
    setDetectGames,
    showActivity,
    setShowActivity,
    showActivityTime,
    setShowActivityTime,
  } = usePreferences();
  const [showCommonServers, setShowCommonServers] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getProfile()
      .then((data) => {
        if (!cancelled) setShowCommonServers(data.user.showCommonServers !== false);
      })
      .catch((err) => {
        if (!cancelled)
          showToast(err.message || "Não foi possível carregar a privacidade.", {
            type: "error",
          });
      });
    return () => {
      cancelled = true;
    };
  }, [showToast]);

  async function handleChange(value) {
    setBusy(true);
    try {
      const data = await updateProfile({ showCommonServers: value });
      setShowCommonServers(data.user.showCommonServers);
    } catch (err) {
      showToast(err.message || "Não foi possível salvar.", { type: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-800 dark:bg-slate-800/60">
        <Toggle
          checked={Boolean(showCommonServers)}
          disabled={busy || showCommonServers === null}
          label="Mostrar servidores em comum"
          onChange={handleChange}
        />
        <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
          Outros usuários veem quantos servidores vocês têm em comum no seu
          perfil. Se desativar, você também deixa de ver essa informação no
          perfil dos outros.
        </p>
      </div>

      {/* Só no app desktop: a web não detecta jogo nenhum. Salva local
          (PreferencesContext), como o resto desta aba salva na hora. */}
      {window.naveSpeak?.activity && (
        <>
          <div className={card}>
            <Toggle
              checked={detectGames}
              label={t("activity.detectLabel")}
              onChange={setDetectGames}
            />
            <p className={hint}>{t("activity.detectHint")}</p>
          </div>
          {/* Sem identificação não há jogo pra mostrar - fica cinza. */}
          <div className={`${card} ${detectGames ? "" : "opacity-60"}`}>
            <Toggle
              checked={detectGames && showActivity}
              disabled={!detectGames}
              label={t("activity.showLabel")}
              onChange={setShowActivity}
            />
            <p className={hint}>{t("activity.showHint")}</p>
          </div>
        </>
      )}

      {/* Também vale na web: desligado, você não vê o tempo de ninguém. */}
      <div className={card}>
        <Toggle
          checked={showActivityTime}
          label={t("activity.timeLabel")}
          onChange={setShowActivityTime}
        />
        <p className={hint}>{t("activity.timeHint")}</p>
      </div>

      <GhostVoiceToggle />
    </div>
  );
}
