/**
 * Utility functions for formatting data
 * Pure functions for display formatting
 */

/** Shorten the user directory in a local project path. */
export function abbreviatePath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

/**
 * Format timestamp as relative time (e.g., "2h ago", "5d ago")
 * @param dateString - ISO date string from database
 * @returns Human-readable relative time string
 */
export function formatTimeAgo(dateString: string): string {
  const now = new Date();
  // SQLite stores dates as UTC strings without 'Z', so append 'Z' to parse as UTC
  const date = new Date(dateString.includes("Z") ? dateString : dateString + "Z");
  const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);

  if (seconds < 0) return "just now"; // Handle future dates due to timezone issues
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 2592000) return `${Math.floor(seconds / 86400)}d ago`;
  return `${Math.floor(seconds / 2592000)}mo ago`;
}

/** "Adam Zvada" -> "AZ"; falls back to the email's first letters. */
export function initialsFrom(name?: string | null, email?: string | null): string | null {
  const source =
    name?.trim() ||
    email
      ?.split("@")[0]
      ?.replace(/[._-]+/g, " ")
      .trim();
  if (!source) return null;
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

/** A reset time as a person reads it: the hour today, else the day and the hour. */
export function limitTime(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toLocaleString(undefined, {
    ...(date.toDateString() !== new Date().toDateString() && { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}
