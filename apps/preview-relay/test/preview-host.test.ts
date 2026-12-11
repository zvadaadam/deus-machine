import { describe, expect, it } from "vitest";
import {
  buildPreviewOrigin,
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_SERVER_NAME_CHARS,
  parsePreviewHost,
} from "../../../shared/types/preview-tunnel";
import { admitHostTunnel } from "../src/admission";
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
    expect(
      parsePreviewHost(`3000-${MACHINE_ID}-${KEY}.localhost:notaport`, "localhost")
    ).toBeNull();
    expect(parsePreviewHost(`3000-${MACHINE_ID}-${KEY}.localhost:0`, "localhost")).toBeNull();
    expect(parsePreviewHost(`3000-${MACHINE_ID}-${KEY}.localhost:70000`, "localhost")).toBeNull();
    expect(parsePreviewHost(`3000-${MACHINE_ID}-${KEY}.localhost:08080`, "localhost")).toBeNull();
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

  it("strips Domain= from Set-Cookie at the Worker edge to prevent cross-tenant cookie tossing", () => {
    const headers = buildResponseHeaders([
      ["Set-Cookie", "sid=abc; Domain=.deuspreview.dev; Path=/; HttpOnly; Secure"],
      ["Set-Cookie", "theme=dark; Path=/; domain = deuspreview.dev; SameSite=Lax"],
    ]);
    const cookies = headers.getSetCookie();
    expect(cookies).toEqual([
      "sid=abc; Path=/; HttpOnly; Secure",
      "theme=dark; Path=/; SameSite=Lax",
    ]);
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

    const headHtmlRes = previewErrorResponse({
      request: new Request("https://example.test/", {
        method: "HEAD",
        headers: { Accept: "text/html" },
      }),
      status: 503,
      title: "Offline",
      detail: "Not listening",
    });
    expect(headHtmlRes.headers.get("content-type")).toContain("text/html");
    expect(await headHtmlRes.text()).toBe("");
  });

  it("rejects 1xx status codes in http_head frames", () => {
    expect(
      previewHostFrameSchema.safeParse({
        type: "http_head",
        streamId: 1,
        status: 101,
        headers: [],
      }).success
    ).toBe(false);
    expect(
      previewHostFrameSchema.safeParse({
        type: "http_head",
        streamId: 1,
        status: 200,
        headers: [],
      }).success
    ).toBe(true);
  });

  it("chunks expired ticket cleanup in batches of <=128 keys for Cloudflare DO storage", async () => {
    const store = new Map<string, unknown>();
    const expiredAt = Date.now() - 1_000;
    for (let i = 0; i < 200; i++) {
      store.set(`ticket:expired-${i}`, expiredAt);
    }
    const deleteBatchSizes: number[] = [];
    const fakeCtx = {
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
      storage: {
        list: async <T>({ prefix }: { prefix: string }) => {
          const out = new Map<string, T>();
          for (const [k, v] of store) {
            if (k.startsWith(prefix)) out.set(k, v as T);
          }
          return out;
        },
        get: async <T>(key: string) => store.get(key) as T | undefined,
        put: async (key: string, value: unknown) => {
          store.set(key, value);
        },
        delete: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          if (list.length > 128) {
            throw new Error("Durable Object storage.delete supports at most 128 keys");
          }
          deleteBatchSizes.push(list.length);
          for (const k of list) store.delete(k);
          return list.length;
        },
      },
    } as unknown as DurableObjectState;

    const admission = JSON.stringify({
      machineId: MACHINE_ID,
      accountId: "user_1",
      role: "host",
      ticketId: "fresh-ticket-1",
      expiresAt: Date.now() + 60_000,
    });
    const res = await admitHostTunnel(fakeCtx, admission);
    expect(res.ok).toBe(true);
    expect(deleteBatchSizes).toEqual([128, 72]);
    expect(store.get("owner")).toBe("user_1");
    expect(store.has("ticket:fresh-ticket-1")).toBe(true);

    // Expired tickets must be rejected inside the serialized DO section too.
    const expiredAdmission = JSON.stringify({
      machineId: MACHINE_ID,
      accountId: "user_1",
      role: "host",
      ticketId: "already-expired-ticket",
      expiresAt: Date.now() - 500,
    });
    const expiredRes = await admitHostTunnel(fakeCtx, expiredAdmission);
    expect(expiredRes).toEqual({ ok: false, status: 401, message: "Ticket expired" });
  });
});
