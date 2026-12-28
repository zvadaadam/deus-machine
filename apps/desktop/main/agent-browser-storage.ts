// The Browser session holds the person's sign-ins across all projects.
// Limit protocol reads, writes and deletion to the page the CLI is driving.

import type { AgentPage } from "./agent-browser-bridge";

interface CookieIdentity {
  name: string;
  domain: string;
  path: string;
  partitionKey?: object;
  partitionKeyOpaque?: boolean;
}

type Params = Record<string, unknown>;

function isRecord(value: unknown): value is Params {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

function site(page: AgentPage): URL {
  const url = new URL(page.getURL());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Open a website before changing its stored data.");
  }
  return url;
}

/** State imports use domain and path. A single CLI cookie normally comes with a URL. */
function cookieForPage(url: URL, cookie: unknown): Params {
  if (
    !isRecord(cookie) ||
    (cookie.url !== undefined &&
      (typeof cookie.url !== "string" || URL.parse(cookie.url)?.origin !== url.origin)) ||
    (cookie.domain !== undefined &&
      (typeof cookie.domain !== "string" ||
        cookie.domain.toLowerCase().replace(/^\./, "") !== url.hostname)) ||
    cookie.partitionKey !== undefined
  ) {
    throw new Error("Deus can set cookies only for the current page's site.");
  }
  return { ...cookie, url: url.href };
}

// DOMStorage accepts an origin or a serialized storage key.
// The first-party key is the origin followed by a slash. A partitioned key
// can name another site's data even when it starts with this page's origin.
function checkStorage(page: AgentPage, identifier: unknown): void {
  const { origin } = site(page);
  const { securityOrigin, storageKey } = isRecord(identifier) ? identifier : {};
  if (securityOrigin === undefined && storageKey === undefined) {
    throw new Error("Missing storage identifier.");
  }
  if (
    (securityOrigin !== undefined && securityOrigin !== origin) ||
    (storageKey !== undefined && storageKey !== origin + "/")
  ) {
    throw new Error("Deus can access stored data only for the current page's site.");
  }
}

/** A read and a clear see exactly the same cookies, even from a frame session. */
export async function pageCookies(
  page: AgentPage,
  clear: boolean,
  frame?: string
): Promise<object> {
  const url = page.getURL();
  const link = page.debugger;
  const cookies: CookieIdentity[] = /^https?:\/\//i.test(url)
    ? (await link.sendCommand("Network.getCookies", { urls: [url] }, frame)).cookies
    : [];
  if (!clear) return { cookies };
  for (const { name, domain, path, partitionKey, partitionKeyOpaque } of cookies) {
    // Never widen an unaddressable partition to a deletion by name alone.
    if (partitionKeyOpaque) continue;
    await link.sendCommand(
      "Network.deleteCookies",
      { name, domain, path, ...(partitionKey && { partitionKey }) },
      frame
    );
  }
  return {};
}

export function storageParams(page: AgentPage, method: string, params: Params): Params {
  if (method === "Network.setCookies") {
    if (!Array.isArray(params.cookies)) throw new Error("Expected a list of cookies.");
    const url = site(page);
    // Validate the entire batch before changing any cookies.
    return { cookies: params.cookies.map((cookie) => cookieForPage(url, cookie)) };
  }
  if (method === "DOMStorage.setDOMStorageItem") checkStorage(page, params.storageId);
  return params;
}
