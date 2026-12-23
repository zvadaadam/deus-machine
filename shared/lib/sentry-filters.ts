/** What Sentry may record and send, for the window and the backend. */
import type { Breadcrumb, ErrorEvent } from "@sentry/node";
import { stripUrlFragments } from "./url-fragments";

export function beforeBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  const { category, data } = breadcrumb;
  if (category === "console" || category?.startsWith("ui.")) return null;
  if (category === "navigation" && data) stripUrlFragments(data);
  return breadcrumb;
}

export function beforeSend(event: ErrorEvent): ErrorEvent {
  if (event.request) stripUrlFragments(event.request);
  return event;
}
