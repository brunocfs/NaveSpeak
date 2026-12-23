import { useState } from "react";
import { Toggle } from "./Toggle.jsx";
import { AppWindow, Lock, Monitor } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  allowedScreenPresets,
  clampScreenQuality,
  DEFAULT_SCREEN_CONTENT_TYPE,
  SCREEN_CONTENT_TYPES,
} from "../api/media.js";
import { autoScreenFps } from "../utils/screenAutoQuality.js";
import { useTurboLimits } from "../context/AuthContext.jsx";
import { useMediaSession } from "../context/MediaSessionContext.jsx";
import { useOpenTurbo } from "../hooks/useOpenTurbo.js";
import NavespeakLogoV1 from "./NavespeakLogoV1.jsx";

// Modal pra escolher o que compartilhar + qualidade.
//
// `sources`: no Electron, lista de tela/janela pra escolher (getDisplayMedia
// não funciona lá - ver api/media.js). No navegador comum vem como array
// vazio: o seletor de JANELA é o nativo do próprio getDisplayMedia (mostra
// depois, ao confirmar), então aqui só sobra escolher a qualidade.
//
// `sources === "loading"`: o modal abre na hora do clique (listar as fontes
// no Electron leva ~0,5-2s) e mostra o foguete "decolando" até a lista chegar.
//
// Abas "Telas" / "Janelas" (só com `sources`): separadas pelo prefixo do id
// do desktopCapturer ('screen:' = tela inteira, o resto = janela). A grade da
// aba tem scroll PRÓPRIO (.source-grid), então com muitas janelas as opções de
// qualidade abaixo continuam sempre visíveis. Trocar de aba limpa a seleção.
//
// Checkbox de áudio: só faz sentido pro Electron (navegador comum já mostra
// "Compartilhar áudio" no seletor NATIVO dele - ver requestScreenStream em
// api/media.js).
//
// Qualidade: por padrão AUTOMÁTICA (ver utils/screenAutoQuality.js) - só o tipo
// de conteúdo é escolhido. Com o toggle desligado aparecem resolução, fps e
// bitrate manual. Na TROCA de fonte (já compartilhando) o modo e o tipo de
// conteúdo são os da sessão: toggle e tipo ficam ocultos.
const CONTENT_TYPE_KEY = "navespeak.screenContentType";
const AUTO_KEY = "navespeak.screenAuto";
function loadAuto() {
  try {
    return window.localStorage.getItem(AUTO_KEY) !== "0";
  } catch {
    return true;
  }
}

function loadContentType() {
  try {
    const v = window.localStorage.getItem(CONTENT_TYPE_KEY);
    return SCREEN_CONTENT_TYPES.includes(v) ? v : DEFAULT_SCREEN_CONTENT_TYPE;
  } catch {
    return DEFAULT_SCREEN_CONTENT_TYPE;
  }
}

export default function ScreenSourcePicker({
  sources,
  onSelect,
  onCancel,
  title,
  defaultWithAudio = false,
}) {
  const [selected, setSelected] = useState(null);
  const [tab, setTab] = useState("screen");
  const [withAudio, setWithAudio] = useState(defaultWithAudio);
  const { t } = useTranslation();
  const limits = useTurboLimits();
  const openTurbo = useOpenTurbo();
  // Teto vindo do servidor (nada de recalcular modo A/B aqui). Opções acima
  // dele ficam com cadeado e levam ao TurboPanel; o padrão já nasce dentro do teto.
  const presets = allowedScreenPresets(limits);
  // bitrateKbps definido: só aplica o teto de resolução/fps, sem o downscale do
  // bitrate automático (o manual abre no padrão 1080p30).
  const initial = clampScreenQuality({ bitrateKbps: 0 }, limits);
  const [resolution, setResolution] = useState(initial.resolution);
  const [frameRate, setFrameRate] = useState(initial.frameRate);
  const [contentType, setContentType] = useState(loadContentType);
  const [auto, setAuto] = useState(loadAuto);
  const { sharingScreen: switching, screenAutoRung, getScreenContentType } = useMediaSession();
  const autoMode = switching ? screenAutoRung != null : auto;
  const [customBitrate, setCustomBitrate] = useState("");

  const loading = sources === "loading";
  const list = loading ? [] : sources;
  const hasSources = list.length > 0;
  const screens = list.filter((s) => s.id.startsWith("screen:"));
  const windows = list.filter((s) => !s.id.startsWith("screen:"));
  const tabs = [
    { value: "screen", label: "Telas", items: screens, empty: "Nenhuma tela encontrada." },
    { value: "window", label: "Janelas", items: windows, empty: "Nenhuma janela aberta encontrada." },
  ];
  const activeTab = tabs.find((t) => t.value === tab);
  const canConfirm = !loading && (!hasSources || Boolean(selected));
  // Mesma conta do shareScreen: bitrate automático acima do teto do plano
  // baixa a resolução (mantendo o fps) - o aviso mostra isso antes de confirmar.
  // Na troca o tipo é o da sessão (mesmo que switchScreenSource usa), não o salvo.
  const effective = clampScreenQuality(
    { resolution, frameRate, contentType: switching ? getScreenContentType() : contentType },
    limits
  );
  const suggestedBitrate = effective.bitrateKbps;
  const downscaled = !customBitrate && effective.resolution !== resolution;
  const selectedIsWindow = Boolean(selected) && !selected.startsWith("screen:");

  function confirm(sourceId) {
    const bitrateKbps = customBitrate ? Math.max(500, Number(customBitrate)) : undefined;
    try {
      if (!switching) {
        window.localStorage.setItem(CONTENT_TYPE_KEY, contentType);
        window.localStorage.setItem(AUTO_KEY, auto ? "1" : "0");
      }
    } catch {
      // sem localStorage: só não lembra da preferência.
    }
    onSelect(
      sourceId,
      withAudio,
      autoMode ? { auto: true, contentType } : { auto: false, contentType, resolution, frameRate, bitrateKbps },
      list.find((s) => s.id === sourceId)?.name
    );
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true">
      <div className="modal-card">
        <h3>{title ?? t("screenPicker.title")}</h3>

        {loading && (
          <div className="mb-4 flex flex-col items-center gap-2 py-6" role="status">
            <NavespeakLogoV1
              title="Carregando"
              className="nvs-logo-launching h-14 w-14 text-slate-700 dark:text-slate-100"
            />
            <p className="text-sm text-slate-500 dark:text-slate-400">Carregando telas e janelas...</p>
          </div>
        )}

        {hasSources && (
          <>
            <div className="source-tabs" role="tablist">
              {tabs.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  role="tab"
                  className="source-tab"
                  aria-selected={tab === t.value}
                  onClick={() => {
                    setTab(t.value);
                    setSelected(null);
                  }}
                >
                  {t.label} ({t.items.length})
                </button>
              ))}
            </div>
            <div className="source-grid" role="tabpanel">
              {activeTab.items.length === 0 && (
                <p className="source-empty">{activeTab.empty}</p>
              )}
              {activeTab.items.map((source) => (
                <button
                  key={source.id}
                  className="source-option"
                  aria-pressed={selected === source.id}
                  onClick={() => setSelected(source.id)}
                  onDoubleClick={() => confirm(source.id)}
                >
                  {source.thumbnail ? (
                    <img src={source.thumbnail} alt="" />
                  ) : (
                    // Sem miniatura: monitor que o Chromium não enxerga ou
                    // janela minimizada (ver electron/winSources.js).
                    <span className="flex aspect-[5/3] w-full items-center justify-center rounded bg-slate-200 text-slate-400 dark:bg-slate-800 dark:text-slate-500">
                      {source.id.startsWith("screen:") ? <Monitor className="size-6" /> : <AppWindow className="size-6" />}
                    </span>
                  )}
                  <span>{source.name}</span>
                </button>
              ))}
            </div>
          </>
        )}

        {selectedIsWindow && (
          <p className="text-xs text-amber-600 dark:text-amber-400">{t("screenPicker.exclusiveFullscreen")}</p>
        )}

        <div className="flex flex-col gap-3">
          {!switching && (
          <div className="flex flex-col gap-1 text-sm">
            <span>{t("screenPicker.contentLabel")}</span>
            <div className="quality-pill-group">
              {SCREEN_CONTENT_TYPES.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="quality-pill"
                  aria-pressed={contentType === c}
                  onClick={() => setContentType(c)}
                >
                  {t(`screenPicker.${c}`)}
                </button>
              ))}
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400">{t(`screenPicker.${contentType}Hint`)}</span>
          </div>
          )}
          {!switching && (
          <div className="flex flex-col gap-1">
            <Toggle checked={auto} onChange={setAuto} label={t("screenPicker.autoLabel")} />
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {auto ? t("screenPicker.autoHint", { fps: autoScreenFps(contentType, limits) }) : t("screenPicker.manualHint")}
            </span>
          </div>
          )}
          {!autoMode && (
            <>
          <div className="flex flex-col gap-1 text-sm">
            <span>{t('screenPicker.resolutionLabel')}</span>
            <div className="quality-pill-group">
              {presets.resolutions.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  className="quality-pill"
                  aria-pressed={resolution === r.value}
                  title={r.allowed ? undefined : t("turbo.locked.cta")}
                  onClick={() => (r.allowed ? setResolution(r.value) : openTurbo())}
                >
                  {r.label}
                  {!r.allowed && <Lock className="ml-1 inline size-3" />}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <span>{t("screenPicker.fpsLabel")}</span>
            <div className="quality-pill-group">
              {presets.framerates.map(({ fps, allowed }) => (
                <button
                  key={fps}
                  type="button"
                  className="quality-pill"
                  aria-pressed={frameRate === fps}
                  title={allowed ? undefined : t("turbo.locked.cta")}
                  onClick={() => (allowed ? setFrameRate(fps) : openTurbo())}
                >
                  {fps} FPS
                  {!allowed && <Lock className="ml-1 inline size-3" />}
                </button>
              ))}
            </div>
          </div>

          {downscaled && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {t("screenPicker.downscaled", { resolution: effective.resolution, fps: frameRate })}
            </p>
          )}

          <label className="flex flex-col gap-1 text-sm">
            {t('screenPicker.bitrateLabel', { bitrate: suggestedBitrate })}
            <input
              type="number"
              min={500}
              max={presets.maxBitrateKbps}
              step={100}
              placeholder={String(suggestedBitrate)}
              value={customBitrate}
              onChange={(e) => setCustomBitrate(e.target.value)}
            />
          </label>
            </>
          )}

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={withAudio}
              onChange={(e) => setWithAudio(e.target.checked)}
            />
            {t("screenPicker.withAudio")}
          </label>
          <div className="flex gap-2">
            <button className="modal-cancel" onClick={onCancel}>{t("screenPicker.cancel")}</button>
            <button
              className="modal-confirm"
              disabled={!canConfirm}
              onClick={() => confirm(selected)}
            >
              {t("screenPicker.confirm")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
