import { describe, expect, it } from "vitest";
import {
  buildPreviewOrigin,
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_SERVER_NAME_CHARS,
  parsePreviewHost,
} from "../../../shared/types/preview-tunnel";
import { previewErrorResponse } from "../src/error-page";
import { buildResponseHeaders } from "../src/headers";
import { previewHostFrameSchema } from "../src/schemas";
import { constantTimeEqual, tokenFromProtocols } from "../src/tickets";

const MACHINE_ID = "0123456789abcdef";
const KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

describe("parsePreviewHost & buildPreviewOrigin", () => {
  it("parses valid preview hosts with and without explicit port", () => {
    const prod = parsePreviewHost(
      `${5173}-${MACHINE_ID}-${KEY}.deuspreview.dev`,
      "deuspreview.dev"
    );
    expect(prod).toEqual({
      port: 5173,
      machineId: MACHINE_ID,
      key: KEY,
      host: `5173-${MACHINE_ID}-${KEY}.deuspreview.dev`,
    });

    const local = parsePreviewHost(`3000-${MACHINE_ID}-${KEY}.localhost:8788`, "localhost");
    expect(local).toEqual({
      port: 3000,
      machineId: MACHINE_ID,
      key: KEY,
      host: `3000-${MACHINE_ID}-${KEY}.localhost:8788`,
    });
  });

  it("rejects malformed ports, leading zeros, nested subdomains, and wrong keys", () => {
    expect(
      parsePreviewHost(`03000-${MACHINE_ID}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(
      parsePreviewHost(`0-${MACHINE_ID}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(
      parsePreviewHost(`65536-${MACHINE_ID}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(
      parsePreviewHost(`sub.3000-${MACHINE_ID}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(
      parsePreviewHost(`3000-${MACHINE_ID}-short.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(parsePreviewHost(`deuspreview.dev`, "deuspreview.dev")).toBeNull();
  });

  it("builds origins that stay <= 63 chars per DNS label and omit default ports", () => {
    const origin = buildPreviewOrigin({
      port: 65535,
      machineId: MACHINE_ID,
      key: KEY,
      hostSuffix: "deuspreview.dev",
      scheme: "https",
      relayPort: 443,
    });
    expect(origin).toBe(`https://65535-${MACHINE_ID}-${KEY}.deuspreview.dev`);
    const label = new URL(origin).hostname.split(".")[0]!;
    expect(label.length).toBeLessThanOrEqual(63);

    const localOrigin = buildPreviewOrigin({
      port: 5173,
      machineId: MACHINE_ID,
      key: KEY,
      hostSuffix: "localhost",
      scheme: "http",
      relayPort: 8788,
    });
    expect(localOrigin).toBe(`http://5173-${MACHINE_ID}-${KEY}.localhost:8788`);
  });
});

describe("headers, schemas, tickets & error page helpers", () => {
  it("parses protocol tokens and compares secrets in constant time", () => {
    expect(tokenFromProtocols("deus.preview.v1, secret-token")).toBe("secret-token");
    expect(tokenFromProtocols("wrong.proto, secret-token")).toBeNull();
    expect(constantTimeEqual("abc123", "abc123")).toBe(true);
    expect(constantTimeEqual("abc123", "abc124")).toBe(false);
    expect(constantTimeEqual("abc123", "abc1234")).toBe(false);
  });

  it("enforces non-leaking Referrer-Policy on successful preview responses", () => {
    const defaultHeaders = buildResponseHeaders([["Content-Type", "text/html"]]);
    expect(defaultHeaders.get("referrer-policy")).toBe("same-origin");
    expect(defaultHeaders.get("origin-agent-cluster")).toBe("?1");
    expect(defaultHeaders.get("x-robots-tag")).toBe("noindex, nofollow");

    const unsafeOverridden = buildResponseHeaders([
      ["Referrer-Policy", "strict-origin-when-cross-origin"],
    ]);
    expect(unsafeOverridden.get("referrer-policy")).toBe("same-origin");

    const noReferrerKept = buildResponseHeaders([["Referrer-Policy", "no-referrer"]]);
    expect(noReferrerKept.get("referrer-policy")).toBe("no-referrer");
  });

  it("truncates long computer names cleanly instead of rejecting preview_register", () => {
    const longName = "A".repeat(200);
    const parsed = previewHostFrameSchema.safeParse({
      type: "preview_register",
      grants: [{ port: 3000, key: KEY }],
      serverName: longName,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === "preview_register") {
      expect(parsed.data.serverName?.length).toBe(MAX_PREVIEW_SERVER_NAME_CHARS);
    }

    const tooMany = previewHostFrameSchema.safeParse({
      type: "preview_grants",
      grants: Array.from({ length: MAX_PREVIEW_GRANTS + 1 }, (_, i) => ({
        port: 3000 + i,
        key: KEY,
      })),
    });
    expect(tooMany.success).toBe(false);
  });

  it("escapes HTML in browser error pages and returns JSON for API callers", async () => {
    const htmlRes = previewErrorResponse({
      request: new Request("https://example.test/", { headers: { Accept: "text/html" } }),
      status: 503,
      title: "Port <script>alert(1)</script>",
      detail: "Start your server",
    });
    expect(htmlRes.status).toBe(503);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await htmlRes.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");

    const jsonRes = previewErrorResponse({
      request: new Request("https://example.test/api", { headers: { Accept: "application/json" } }),
      status: 503,
      title: "Offline",
      detail: "Not listening",
    });
    expect(jsonRes.headers.get("content-type")).toContain("application/json");
    expect(await jsonRes.json()).toEqual({ error: "Offline", detail: "Not listening" });
  });
});
