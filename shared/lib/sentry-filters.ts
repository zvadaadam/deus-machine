/** What Sentry may record and send, for the window and the backend. */
import type { Breadcrumb, ErrorEvent } from "@sentry/node";
import { stripUrlFragments } from "./url-fragments";

export function beforeBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  const { category, data } = breadcrumb;
  if (category === "console" || category?.startsWith("ui.")) return null;
  // Stored breadcrumbs also leave in the SDK's reports on itself, which skip `beforeSend`.
  if (category === "navigation" && data) stripUrlFragments(data);
  if (data && (category === "fetch" || category === "xhr" || category === "http")) {
    return {
      ...breadcrumb,
      data: {
        method: data.method ?? data["http.method"],
        status_code: data.status_code,
        url: schemeAndHost(String(data.url)),
      },
    };
  }
  return breadcrumb;
}

export function beforeSend(event: ErrorEvent): ErrorEvent | null {
  try {
    stripUrlFragments(event);
    return event;
  } catch {
    // Dropped: a hook that throws makes the SDK send its own unfiltered report.
    return null;
  }
}

/** Node names a transaction after the request path even when request data excludes the URL. */
export function beforeSendBackend(event: ErrorEvent): ErrorEvent {
  return {
    ...event,
    transaction: undefined,
    request: event.request && { method: event.request.method },
  };
}

/** The rest of an address can name a person's file, hold a key, or be a whole picture (`data:`). */
function schemeAndHost(address: string): string {
  try {
    const { protocol, host } = new URL(address);
    // The parser reads `https:/file` and `https:///file` as a host too, and skips tabs and newlines.
    return /^https?:\/\/[^/\\\s]/i.test(address) ? `${protocol}//${host}` : protocol;
  } catch {
    return "";
  }
}
