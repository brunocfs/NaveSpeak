// Datas de mensagens do chat (ChatPanel e DmPanel) - estilo Discord.

const TIME_OPTIONS = { hour: "2-digit", minute: "2-digit" };

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

// Dias de calendário entre `date` e agora (0 = hoje, 1 = ontem). Usa
// meia-noite local, não 24h corridas.
function daysAgo(date) {
  return Math.round((dayStart(new Date()) - dayStart(date)) / 86400000);
}

// null/undefined/inválido => null (new Date(null) seria 1970).
function parse(value) {
  if (value == null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Data inválida conta como "mesmo dia" para não gerar separador vazio.
export function isSameDay(a, b) {
  const da = parse(a);
  const db = parse(b);
  if (!da || !db) return true;
  return dayStart(da).getTime() === dayStart(db).getTime();
}

// "Hoje às 14:32" / "Ontem às 09:10" / "21/12/2026 14:32"
export function formatMessageTimestamp(value) {
  const date = parse(value);
  if (!date) return "";
  const time = date.toLocaleTimeString("pt-BR", TIME_OPTIONS);
  const diff = daysAgo(date);
  if (diff === 0) return `Hoje às ${time}`;
  if (diff === 1) return `Ontem às ${time}`;
  return `${date.toLocaleDateString("pt-BR")} ${time}`;
}

// Tooltip: "segunda-feira, 21 de dezembro de 2026 às 14:32"
export function formatMessageFullDate(value) {
  const date = parse(value);
  if (!date) return "";
  return date.toLocaleString("pt-BR", {
    dateStyle: "full",
    timeStyle: "short",
  });
}

// Texto do separador entre dias: "21 de dezembro de 2026"
export function formatDaySeparator(value) {
  const date = parse(value);
  if (!date) return "";
  return date.toLocaleDateString("pt-BR", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}
