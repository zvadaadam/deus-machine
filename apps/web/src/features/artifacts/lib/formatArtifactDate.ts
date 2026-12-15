const shortDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const fullDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatArtifactDate(ms: number) {
  return new Date(ms).getFullYear() === new Date().getFullYear()
    ? shortDate.format(ms)
    : fullDate.format(ms);
}
