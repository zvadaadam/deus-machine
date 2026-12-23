/**
 * Removes the `#…` part of every address in a record, in place. A fragment can
 * hold a sign-in token or a pairing code, and must not leave in a report.
 * `visited` ends the walk when a record contains itself.
 */
export function stripUrlFragments(record: object, visited = new WeakSet<object>()): void {
  if (visited.has(record)) return;
  visited.add(record);
  const fields = record as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string" && value.includes("#")) {
      fields[key] = /(?:url|href|referrer)$/i.test(key)
        ? value.slice(0, value.indexOf("#"))
        : value.replace(/((?:\b[a-z][\w+.-]*:|\/)[^\s#]*)#[^\s]*/gi, "$1");
    } else if (value && typeof value === "object") {
      stripUrlFragments(value, visited);
    }
  }
}
