import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Pencil, Trash2, X } from "lucide-react";
import { formatMessageFullDate } from "../utils/messageTime.js";

// Janela em que o autor ainda pode editar (o servidor reforça a mesma regra).
export const EDIT_WINDOW_MS = 60 * 60 * 1000;

export function isWithinEditWindow(createdAt) {
  return Date.now() - new Date(createdAt).getTime() <= EDIT_WINDOW_MS;
}

// Espelha o que o servidor manda ao apagar (sem texto/anexos).
export function markDeleted(message, byModerator = false) {
  return {
    ...message,
    content: "",
    attachments: [],
    deleted_at: new Date().toISOString(),
    deleted_by_moderator: Boolean(byModerator),
  };
}

const iconBtn =
  "cursor-pointer rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200";
const secondaryBtn =
  "cursor-pointer rounded-xl border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800";
const dangerBtn =
  "cursor-pointer rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-red-700 disabled:opacity-60";

function DeleteModal({ onClose, onConfirm, busy, error }) {
  useEffect(() => {
    function handleKey(e) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [onClose]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Apagar mensagem"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/60 px-4 py-8"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-2xl bg-white p-6 shadow-xl ring-1 ring-slate-200 dark:bg-[#181a20] dark:ring-slate-800"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
            Apagar mensagem
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="cursor-pointer rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-300"
          >
            <X className="size-4" />
          </button>
        </div>
        <p className="mb-1 text-sm text-slate-600 dark:text-slate-300">
          Tem certeza que quer apagar esta mensagem?
        </p>
        <p className="mb-4 text-xs text-slate-500 dark:text-slate-400">
          Dica: segure Shift ao clicar na lixeira para apagar sem confirmar.
        </p>
        {error && (
          <p className="mb-3 text-xs text-red-500 dark:text-red-400">{error}</p>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className={`w-full ${secondaryBtn}`}
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            autoFocus
            className={`w-full ${dangerBtn}`}
          >
            {busy ? "Apagando..." : "Apagar"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function InlineEditor({ initial, allowEmpty, onSave, onCancel }) {
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const ref = useRef(null);

  useEffect(() => {
    const el = ref.current;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  async function save() {
    if (saving) return;
    const next = value.trim();
    if (next === initial.trim()) return onCancel();
    if (!next && !allowEmpty) {
      setError("A mensagem não pode ficar vazia.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await onSave(next);
      if (res?.error) throw new Error(res.error);
      onCancel();
    } catch (err) {
      setError(err.message || "Não foi possível editar a mensagem.");
      setSaving(false);
    }
  }

  function handleKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      save();
    }
  }

  return (
    <div className="mt-1">
      <textarea
        ref={ref}
        value={value}
        rows={Math.min(8, Math.max(1, value.split("\n").length))}
        disabled={saving}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        aria-label="Editar mensagem"
        className="w-full resize-none rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 dark:border-slate-700 dark:bg-[#0f1117] dark:text-white dark:placeholder:text-slate-500"
      />
      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        Enter para salvar · Shift+Enter quebra linha · Esc para cancelar
      </p>
      {error && (
        <p className="text-xs text-red-500 dark:text-red-400">{error}</p>
      )}
    </div>
  );
}

// Envolve o corpo de uma mensagem (ChatPanel/DmPanel): barra de ações no
// hover/foco da linha (o pai precisa de `group relative`), edição inline,
// modal de apagar e o placeholder de mensagem apagada. Quem pode editar/
// apagar vem decidido pelo pai (só UX - o servidor reconfere tudo).
// onEdit(content) e onDelete() devolvem o ack do socket ({ ok } | { error }).
export default function MessageActions({
  content,
  hasAttachments = false,
  deleted = false,
  deletedByModerator = false,
  editedAt = null,
  canEdit = false,
  canDelete = false,
  onEdit,
  onDelete,
  children,
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Shift+clique: apaga sem abrir o modal (só aparece se der erro).
  const [quick, setQuick] = useState(false);

  if (deleted) {
    return (
      <p className="text-sm italic text-slate-400 dark:text-slate-500">
        {deletedByModerator ? "Apagada por um moderador" : "Mensagem apagada"}
      </p>
    );
  }

  async function runDelete() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onDelete();
      if (res?.error) throw new Error(res.error);
      setConfirming(false);
    } catch (err) {
      setError(err.message || "Não foi possível apagar a mensagem.");
    } finally {
      setBusy(false);
    }
  }

  function handleDeleteClick(e) {
    // Shift+clique pula a confirmação; erro (raro) cai no modal.
    if (busy) return;
    setError(null);
    setQuick(e.shiftKey);
    setConfirming(true);
    if (e.shiftKey) runDelete();
  }

  return (
    <>
      {(canEdit || canDelete) && !editing && (
        <div className="absolute -top-3 right-0 flex items-center rounded-lg border border-slate-200 bg-white p-0.5 opacity-0 shadow-sm focus-within:opacity-100 group-hover:opacity-100 dark:border-slate-700 dark:bg-slate-800">
          {canEdit && (
            <button
              type="button"
              onClick={() => setEditing(true)}
              aria-label="Editar mensagem"
              title="Editar"
              className={iconBtn}
            >
              <Pencil className="size-4" />
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={handleDeleteClick}
              aria-label="Apagar mensagem"
              title="Apagar (Shift+clique apaga direto)"
              className={`${iconBtn} hover:text-red-600! dark:hover:text-red-400!`}
            >
              <Trash2 className="size-4" />
            </button>
          )}
        </div>
      )}
      {editing ? (
        <InlineEditor
          initial={content}
          allowEmpty={hasAttachments}
          onSave={onEdit}
          onCancel={() => setEditing(false)}
        />
      ) : (
        // Selo ao lado do texto (quebra de linha só se não couber).
        <div className="flex flex-wrap items-baseline gap-x-1.5">
          {children}
          {editedAt && (
            <span
              title={formatMessageFullDate(editedAt)}
              className="text-[11px] text-slate-400 dark:text-slate-500"
            >
              (editado)
            </span>
          )}
        </div>
      )}
      {confirming && (!quick || error) && (
        <DeleteModal
          onClose={() => setConfirming(false)}
          onConfirm={runDelete}
          busy={busy}
          error={error}
        />
      )}
    </>
  );
}
