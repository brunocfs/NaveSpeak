import { formatDaySeparator } from "../utils/messageTime.js";

// Linha horizontal com a data no meio, entre mensagens de dias diferentes.
export default function DateSeparator({ date }) {
  return (
    <div role="separator" className="flex items-center gap-3">
      <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
      <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
        {formatDaySeparator(date)}
      </span>
      <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
    </div>
  );
}
