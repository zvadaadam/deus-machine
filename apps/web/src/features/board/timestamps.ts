const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const monthDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});

export function localDate(stamp: string) {
  return new Date(stamp.includes("T") ? stamp : stamp.replace(" ", "T") + "Z");
}

export function formatClock(date: Date) {
  return clock.format(date);
}

function sameCalendarDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function dayLabel(date: Date, now: Date = new Date()) {
  if (sameCalendarDay(date, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return sameCalendarDay(date, yesterday)
    ? "Yesterday"
    : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

export function lastReplyLabel(date: Date, now: Date = new Date()): string | null {
  if (Number.isNaN(date.getTime())) return null;
  if (sameCalendarDay(date, now)) return `Last reply ${clock.format(date)}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameCalendarDay(date, yesterday)) return `Last reply yesterday at ${clock.format(date)}`;
  const formatted =
    date.getFullYear() === now.getFullYear() ? monthDay.format(date) : monthDayYear.format(date);
  return `Last reply ${formatted}`;
}
