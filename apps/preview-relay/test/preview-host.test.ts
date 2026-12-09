import { describe, expect, it } from "vitest";
import { buildPreviewOrigin, parsePreviewHost } from "../../../shared/types/preview-tunnel";
import { previewErrorResponse } from "../src/error-page";
import { constantTimeEqual, tokenFromProtocols } from "../src/tickets";

const MACHINE = "0123456789abcdef";
const KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

describe("parsePreviewHost & buildPreviewOrigin", () => {
  it("parses valid preview hosts with and without explicit port", () => {
    const prod = parsePreviewHost(`5173-${MACHINE}-${KEY}.deuspreview.dev`, "deuspreview.dev");
    expect(prod).toEqual({
      port: 5173,
      machineId: MACHINE,
      key: KEY,
      host: `5173-${MACHINE}-${KEY}.deuspreview.dev`,
    });

    const local = parsePreviewHost(`3000-${MACHINE}-${KEY}.localhost:8788`, "localhost");
    expect(local).toEqual({
      port: 3000,
      machineId: MACHINE,
      key: KEY,
      host: `3000-${MACHINE}-${KEY}.localhost:8788`,
    });
  });

  it("rejects malformed ports, leading zeros, nested subdomains, and wrong keys", () => {
    expect(parsePreviewHost(`0-${MACHINE}-${KEY}.deuspreview.dev`, "deuspreview.dev")).toBeNull();
    expect(
      parsePreviewHost(`65536-${MACHINE}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(
      parsePreviewHost(`03000-${MACHINE}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(
      parsePreviewHost(`a.3000-${MACHINE}-${KEY}.deuspreview.dev`, "deuspreview.dev")
    ).toBeNull();
    expect(parsePreviewHost(`3000-${MACHINE}-short.deuspreview.dev`, "deuspreview.dev")).toBeNull();
    expect(parsePreviewHost(`deuspreview.dev`, "deuspreview.dev")).toBeNull();
    expect(parsePreviewHost(`3000-${MACHINE}-${KEY}.other.dev`, "deuspreview.dev")).toBeNull();
  });

  it("builds origins that stay <= 63 chars per DNS label and omit default ports", () => {
    const httpsOrigin = buildPreviewOrigin({
      port: 65535,
      machineId: MACHINE,
      key: KEY,
      hostSuffix: "deuspreview.dev",
      scheme: "https",
      relayPort: 443,
    });
    expect(httpsOrigin).toBe(`https://65535-${MACHINE}-${KEY}.deuspreview.dev`);
    const label = new URL(httpsOrigin).hostname.split(".")[0]!;
    expect(label.length).toBeLessThanOrEqual(63);

    const localOrigin = buildPreviewOrigin({
      port: 5173,
      machineId: MACHINE,
      key: KEY,
      hostSuffix: "localhost",
      scheme: "http",
      relayPort: 8788,
    });
    expect(localOrigin).toBe(`http://5173-${MACHINE}-${KEY}.localhost:8788`);
  });
});

describe("tickets & error page helpers", () => {
  it("parses protocol tokens and compares secrets in constant time", () => {
    expect(tokenFromProtocols("deus.preview.v1, my-token")).toBe("my-token");
    expect(tokenFromProtocols("deus.relay.v2, my-token")).toBeNull();
    expect(tokenFromProtocols("deus.preview.v1")).toBeNull();
    expect(constantTimeEqual(KEY, KEY)).toBe(true);
    expect(constantTimeEqual(KEY, KEY.slice(0, -1) + "1")).toBe(false);
    expect(constantTimeEqual(KEY, "short")).toBe(false);
  });

  it("escapes HTML in browser error pages and returns JSON for API callers", async () => {
    const htmlRes = previewErrorResponse({
      request: new Request("https://x.test/", { headers: { accept: "text/html" } }),
      status: 503,
      title: "Bad <script>alert(1)</script>",
      detail: 'Port "3000" & offline',
    });
    expect(htmlRes.status).toBe(503);
    expect(htmlRes.headers.get("origin-agent-cluster")).toBe("?1");
    expect(htmlRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await htmlRes.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const jsonRes = previewErrorResponse({
      request: new Request("https://x.test/api", { headers: { accept: "application/json" } }),
      status: 404,
      title: "Expired",
      detail: "Closed",
    });
    expect(jsonRes.status).toBe(404);
    expect(await jsonRes.json()).toEqual({ error: "Expired", detail: "Closed" });
  });
});
