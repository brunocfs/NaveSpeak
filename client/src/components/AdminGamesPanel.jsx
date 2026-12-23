import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Gamepad2 } from "lucide-react";
import { getAppSettings, updateAppSettings } from "../api/soundboard.js";

const input =
  "w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 dark:border-slate-700 dark:bg-[#0f1117] dark:text-white dark:placeholder:text-slate-500";
const label = "mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-300";
const dangerBtn =
  "cursor-pointer rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-60 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/40";
// Mesma regra do gameCatalogSchema (server/src/validation/schemas.js), que é
// quem valida de verdade.
const EXE_RE = /^[a-z0-9 _.()+'-]+\.exe$/;

// Catálogo GLOBAL da atividade "Jogando agora": .exe -> nome exibido. Cada
// alteração manda o catálogo inteiro (PATCH /admin/settings) e o servidor
// avisa todos os clients (games:catalogChanged).
export default function AdminGamesPanel() {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [exe, setExe] = useState("");
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    getAppSettings()
      .then((data) => setCatalog(data.settings.gameCatalog ?? {}))
      .catch((err) => setError(err.message || t("activity.admin.loadError")));
  }, []);

  async function save(next) {
    setBusy(true);
    setError(null);
    try {
      const data = await updateAppSettings({ gameCatalog: next });
      setCatalog(data.settings.gameCatalog);
      return true;
    } catch (err) {
      setError(err.message || t("activity.admin.saveError"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleAdd(e) {
    e.preventDefault();
    const key = exe.trim().toLowerCase();
    if (!EXE_RE.test(key)) {
      setError(t("activity.admin.invalidExe"));
      return;
    }
    if (await save({ ...catalog, [key]: name.trim() })) {
      setExe("");
      setName("");
    }
  }

  function handleRemove(key) {
    const next = { ...catalog };
    delete next[key];
    save(next);
  }

  const q = query.trim().toLowerCase();
  const entries = Object.entries(catalog ?? {})
    .filter(([k, v]) => !q || k.includes(q) || v.toLowerCase().includes(q))
    .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));

  return (
    <section className="rounded-2xl bg-white p-6 shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-800">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-900 dark:text-white">
          <Gamepad2 className="size-5" /> {t("activity.admin.title")}
        </h2>
        {catalog && (
          <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-semibold text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">
            {t("activity.admin.count", { count: Object.keys(catalog).length })}
          </span>
        )}
      </div>
      <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">{t("activity.admin.help")}</p>

      {catalog && (
        <form onSubmit={handleAdd} className="mb-5 grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div>
            <label htmlFor="game-exe" className={label}>{t("activity.admin.exe")}</label>
            <input
              id="game-exe"
              value={exe}
              onChange={(e) => setExe(e.target.value)}
              placeholder="valorant-win64-shipping.exe"
              maxLength={64}
              className={input}
            />
          </div>
          <div>
            <label htmlFor="game-name" className={label}>{t("activity.admin.name")}</label>
            <input
              id="game-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="VALORANT"
              maxLength={128}
              className={input}
            />
          </div>
          <button
            type="submit"
            disabled={busy || !exe.trim() || !name.trim()}
            className="cursor-pointer rounded-xl bg-purple-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-purple-700 disabled:opacity-60 dark:bg-purple-500 dark:hover:bg-purple-400"
          >
            {t("activity.admin.add")}
          </button>
        </form>
      )}

      {error && <p className="mb-3 text-xs text-red-500 dark:text-red-400">{error}</p>}

      {catalog && (
        <>
          <input
            type="search"
            aria-label={t("activity.admin.search")}
            placeholder={t("activity.admin.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className={`${input} mb-3`}
          />
          <ul className="space-y-2">
            {entries.map(([key, value]) => (
              <li
                key={key}
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-800 dark:bg-slate-800/60"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-800 dark:text-slate-200">{value}</p>
                  <p className="truncate font-mono text-xs text-slate-500 dark:text-slate-400">{key}</p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleRemove(key)}
                  className={dangerBtn}
                >
                  {t("activity.admin.remove")}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
