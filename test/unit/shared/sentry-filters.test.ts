import { expect, it } from "vitest";
import { beforeBreadcrumb, beforeSend, beforeSendBackend } from "@shared/lib/sentry-filters";

it("drops console and UI breadcrumbs and keeps the others", () => {
  expect(beforeBreadcrumb({ category: "console" })).toBeNull();
  expect(beforeBreadcrumb({ category: "ui.click" })).toBeNull();
  expect(beforeBreadcrumb({ category: "ui.input" })).toBeNull();
  const navigation = { category: "navigation", data: { from: "/login", to: "/connect?keep=1" } };
  expect(beforeBreadcrumb(structuredClone(navigation))).toEqual(navigation);
  const uncategorized = { message: "Started" };
  expect(beforeBreadcrumb(structuredClone(uncategorized))).toEqual(uncategorized);
});

it("stores a navigation without its fragments", () => {
  const data = { from: "/s/abc#pair=FAKE+CODE", to: "/login?keep=1#token=FAKE" };
  expect(beforeBreadcrumb({ category: "navigation", data })?.data).toEqual({
    from: "/s/abc",
    to: "/login?keep=1",
  });
});

it.each([
  ["fetch", "data:image/png;base64,PRIVATE", "data:"],
  ["fetch", "https://relay.test/f/PRIVATE-KEY/PRIVATE-HANDLE", "https://relay.test"],
  ["fetch", "https://cdn.test\\PRIVATE\\asset.js", "https://cdn.test"],
  ["fetch", "https:/PRIVATE/asset.js", "https:"],
  ["fetch", "https:///PRIVATE/asset.js", "https:"],
  ["fetch", "https://\t/PRIVATE/asset.js", "https:"],
  ["fetch", "https://\n/PRIVATE/asset.js", "https:"],
  ["fetch", "data://PRIVATE,IMAGE", "data:"],
  ["xhr", "/api/files/stream?path=/Users/PRIVATE/a.png", ""],
  ["fetch", "http://PRIVATE:PRIVATE@localhost:3000?q=PRIVATE", "http://localhost:3000"],
])("keeps only method, status, scheme and host of a %s to %s", (category, url, kept) => {
  const request = { method: "GET", url, status_code: 200, body: "PRIVATE" };
  const breadcrumb = beforeBreadcrumb({ category, type: "http", level: "info", data: request });
  expect(JSON.stringify(breadcrumb)).not.toMatch(/private/i);
  expect(breadcrumb).toEqual({
    category,
    type: "http",
    level: "info",
    data: { method: "GET", status_code: 200, url: kept },
  });
});

it("keeps only method, status, scheme and host of a backend request", () => {
  const breadcrumb = beforeBreadcrumb({
    category: "http",
    data: {
      status_code: 404,
      url: "https://api.test/repos/PRIVATE",
      "http.method": "POST",
      "http.query": "?path=PRIVATE",
      "http.fragment": "#PRIVATE",
    },
  });
  expect(JSON.stringify(breadcrumb)).not.toMatch(/private/i);
  expect(breadcrumb?.data).toEqual({ method: "POST", status_code: 404, url: "https://api.test" });
});

it.each([
  ["POST", "/mcp/PRIVATE-KEY"],
  ["GET", "/api/files/PRIVATE-FILE"],
])("removes the request path from a backend error during %s %s", (method, path) => {
  const sent = beforeSendBackend({
    type: undefined,
    transaction: `${method} ${path}`,
    request: { method, url: `http://127.0.0.1${path}` },
    tags: { process: "backend" },
  });
  expect(JSON.stringify(sent)).not.toContain("PRIVATE");
  expect(sent).toMatchObject({ request: { method }, tags: { process: "backend" } });
});

const event = (fragment: string) => {
  const address = `https://deus.test/s/abc${fragment}`;
  const frame = { filename: address, abs_path: address, function: "?", lineno: 12, colno: 34 };
  return {
    type: undefined,
    request: { url: address },
    extra: { filename: address, lineno: 12, colno: 34 },
    exception: {
      values: [
        { type: "Error", value: `Failed at ${address} on issue #42` },
        { type: "Error", value: "Script error", stacktrace: { frames: [frame] } },
      ],
    },
    breadcrumbs: [
      { category: "sentry.event", message: `Error: Failed at ${address}` },
      { category: "navigation", data: { from: `/s/abc${fragment}`, to: `/s/abc${fragment}` } },
    ],
  };
};

it.each(["#pair=FAKE+CODE", "#token=FAKE"])("sends an event without %s", (fragment) => {
  const sent = beforeSend(event(fragment));
  expect(JSON.stringify(sent)).not.toContain("FAKE");
  expect(sent).toEqual(event(""));
});

it("cuts an address that is only a fragment", () => {
  const sent = beforeSend({ type: undefined, request: { url: "#token=FAKE" } });
  expect(sent?.request?.url).toBe("");
});

it("finishes on an event that contains itself", () => {
  const message: Record<string, unknown> = { address: "https://deus.test/s/abc#pair=FAKE" };
  message.self = message;
  beforeSend({ type: undefined, extra: { message } });
  expect(message.address).toBe("https://deus.test/s/abc");
});

it("drops an event it cannot clean", () => {
  const message = Object.freeze({ address: "https://deus.test/s/abc#pair=FAKE" });
  expect(beforeSend({ type: undefined, extra: { message } })).toBeNull();
});
