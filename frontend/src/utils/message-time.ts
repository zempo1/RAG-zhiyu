export type MessageTimeValue = string | number | Date | null | undefined;

function toDate(value: MessageTimeValue): Date | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Same day: HH:mm; same year: MM-DD HH:mm; otherwise YYYY-MM-DD HH:mm (local time). */
export function formatMessageTime(value: MessageTimeValue, now = new Date()): string {
  const date = toDate(value);
  if (!date) return "";
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getFullYear() !== now.getFullYear())
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
  if (date.getMonth() !== now.getMonth() || date.getDate() !== now.getDate())
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
  return time;
}

export function formatMessageDateTime(value: MessageTimeValue): string {
  const date = toDate(value);
  if (!date) return "";
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}
