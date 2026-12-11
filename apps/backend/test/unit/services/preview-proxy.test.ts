import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  MAX_PREVIEW_ERROR_CHARS,
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_HEADER_VALUE,
  MAX_PREVIEW_HEADERS,
  type PreviewHostFrame,
} from "@shared/types/preview-tunnel";
import { PreviewHttpProxy } from "../../../src/services/preview/http-proxy";
import {
  _resetPreviewKeysForTest,
  _setPreviewTunnelTransportForTest,
  closeAllLocalPreviews,
  closeLocalPreview,
  DEUS_FRAME_ANCESTORS,
  derivePreviewKey,
  getPreviewDiagnostics,
  openLocalPreview,
  rewriteCspFrameAncestors,
  rewriteRequestHeaders,
  rewriteResponseHeaders,
  rotatePreviewKey,
  setLocalPreviewChangeListener,
  setPreviewBlockedBackendPort,
} from "../../../src/services/preview";

afterEach(() => {
  setLocalPreviewChangeListener(null);
  closeAllLocalPreviews();
  setPreviewBlockedBackendPort(null);
  _setPreviewTunnelTransportForTest(null);
  _resetPreviewKeysForTest(undefined);
});

describe("preview header rewriting", () => {
  it("rewrites Host, same-origin Origin/Referer, and strips hop-by-hop headers", () => {
    const previewOrigin =
      "https://5173-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const rewritten = rewriteRequestHeaders(
      [
        ["Host", "evil.example"],
        ["Origin", previewOrigin],
        ["Referer", `${previewOrigin}/settings?tab=1`],
        ["Connection", "keep-alive"],
        ["Cookie", "sid=abc"],
        ["X-App-Token", "secret"],
      ],
      5173,
      previewOrigin
    );

    expect(rewritten.host).toBe("localhost:5173");
    expect(rewritten.origin).toBe("http://localhost:5173");
    expect(rewritten.referer).toBe("http://localhost:5173/settings?tab=1");
    expect(rewritten.connection).toBeUndefined();
    expect(rewritten.cookie).toBe("sid=abc");
    expect(rewritten["x-app-token"]).toBe("secret");
  });

  it("preserves foreign Origin/Referer untouched", () => {
    const previewOrigin =
      "https://3000-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const rewritten = rewriteRequestHeaders(
      [
        ["Origin", "https://external.example.com"],
        ["Referer", "https://external.example.com/page"],
      ],
      3000,
      previewOrigin
    );

    expect(rewritten.origin).toBe("https://external.example.com");
    expect(rewritten.referer).toBe("https://external.example.com/page");
  });

  it("rewrites multiple Set-Cookie headers, loopback Location redirects, and X-Frame-Options", () => {
    const previewOrigin =
      "https://3000-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const out = rewriteResponseHeaders(
      [
        "Set-Cookie",
        "a=1; Domain=localhost; Path=/; HttpOnly",
        "Set-Cookie",
        "b=2; Path=/; SameSite=Lax; Secure",
        "Location",
        "http://127.0.0.1:3000/login?next=/dashboard",
        "X-Frame-Options",
        "DENY",
        "Connection",
        "keep-alive, X-Hop",
        "X-Hop",
        "drop-me",
        "X-Keep",
        "keep-me",
        "Transfer-Encoding",
        "chunked",
        "Content-Encoding",
        "gzip",
      ],
      3000,
      previewOrigin
    );

    expect(out).toEqual([
      ["Set-Cookie", "a=1; Path=/; HttpOnly; Secure"],
      ["Set-Cookie", "b=2; Path=/; SameSite=Lax; Secure"],
      ["Location", `${previewOrigin}/login?next=/dashboard`],
      ["X-Keep", "keep-me"],
      ["Content-Encoding", "gzip"],
      ["Content-Security-Policy", `frame-ancestors ${DEUS_FRAME_ANCESTORS}`],
    ]);

    // Without Connection nomination, ordinary end-to-end X-Hop stays intact.
    expect(rewriteResponseHeaders(["X-Hop", "keep-me"], 3000, previewOrigin)).toEqual([
      ["X-Hop", "keep-me"],
    ]);
  });

  it("rewrites only CSP frame-ancestors while preserving other directives verbatim", () => {
    const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
    expect(rewriteCspFrameAncestors(csp)).toBe(
      `default-src 'self'; script-src 'self' 'unsafe-inline'; frame-ancestors ${DEUS_FRAME_ANCESTORS}`
    );

    const multiPolicy = "default-src 'self', frame-ancestors 'none'; img-src *";
    expect(rewriteCspFrameAncestors(multiPolicy)).toBe(
      `default-src 'self', frame-ancestors ${DEUS_FRAME_ANCESTORS}; img-src *`
    );

    const noFrameCsp = "default-src 'self'; img-src * data:";
    expect(rewriteCspFrameAncestors(noFrameCsp)).toBe(noFrameCsp);
  });

  it("caps response headers and skips oversize values to satisfy PreviewDO wire schema", () => {
    const raw: string[] = [];
    for (let i = 0; i < MAX_PREVIEW_HEADERS + 20; i++) {
      raw.push(`X-Custom-${i}`, `val-${i}`);
    }
    raw.push("X-Huge", "A".repeat(MAX_PREVIEW_HEADER_VALUE + 10));
    raw.push("X-Frame-Options", "DENY");
    const out = rewriteResponseHeaders(raw, 3000, "https://preview.test");
    expect(out.length).toBeLessThanOrEqual(MAX_PREVIEW_HEADERS);
    expect(out.some(([k]) => k === "X-Huge")).toBe(false);
    expect(
      out.some(([k, v]) => k === "Content-Security-Policy" && v.includes(DEUS_FRAME_ANCESTORS))
    ).toBe(true);
  });

  it("handles invalid http.request parameters without throwing synchronously", () => {
    const sent: PreviewHostFrame[] = [];
    const errors: Array<{ port: number; reason: string }> = [];
    const proxy = new PreviewHttpProxy({
      sendJson: (frame) => sent.push(frame),
      sendBinary: async () => {},
      isPortAllowed: () => true,
      onActivity: () => {},
      onError: (port, reason) => errors.push({ port, reason }),
    });
    expect(() =>
      proxy.open({
        type: "http_open",
        streamId: 42,
        port: 3000,
        method: "BAD METHOD\r\n",
        path: "/",
        previewOrigin: "https://preview.test",
        headers: [],
        hasBody: false,
        credit: 1024 * 1024,
      })
    ).not.toThrow();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "http_end", streamId: 42 });
    if (sent[0]?.type === "http_end") {
      expect(sent[0].error?.length).toBeGreaterThan(0);
      expect(sent[0].error!.length).toBeLessThanOrEqual(MAX_PREVIEW_ERROR_CHARS);
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]?.port).toBe(3000);
    expect(getPreviewDiagnostics()).toEqual({
      phase: "off",
      activePorts: [],
      pendingAckCount: 0,
      activeHttpStreams: 0,
      activeWsSplices: 0,
    });
    proxy.dispose();
  });
});

describe("stable preview keys", () => {
  it("derives stable isolated 128-bit hex keys and rotates cleanly on demand", () => {
    _resetPreviewKeysForTest(null);
    const k3000a = derivePreviewKey("user_a", 3000);
    const k3000aAgain = derivePreviewKey("user_a", 3000);
    const k5173a = derivePreviewKey("user_a", 5173);
    const k3000b = derivePreviewKey("user_b", 3000);

    expect(k3000a).toMatch(/^[0-9a-f]{32}$/);
    expect(k3000a).toBe(k3000aAgain);
    expect(k3000a).not.toBe(k5173a);
    expect(k3000a).not.toBe(k3000b);

    const rotated = rotatePreviewKey("user_a", 3000);
    expect(rotated).toMatch(/^[0-9a-f]{32}$/);
    expect(rotated).not.toBe(k3000a);
    expect(derivePreviewKey("user_a", 3000)).toBe(rotated);
    // Rotating port 3000 leaves port 5173 untouched.
    expect(derivePreviewKey("user_a", 5173)).toBe(k5173a);
  });

  it("throws and preserves cached generation if rotation cannot persist to disk", () => {
    // Pointing the file path to a directory causes fs.renameSync to fail reliably.
    _resetPreviewKeysForTest("/dev/null/impossible-dir/preview-keys.json");
    const before = derivePreviewKey("user_a", 3000);
    expect(() => rotatePreviewKey("user_a", 3000)).toThrow();
    expect(derivePreviewKey("user_a", 3000)).toBe(before);
  });
});

describe("preview port SSRF guards & lifecycle edge cases", () => {
  it("refuses Deus backend's own port, SSH port 22, and out-of-range ports", async () => {
    setPreviewBlockedBackendPort(14201);
    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => true,
      getRemotePreviewEnabled: () => true,
      currentAccountSession: () => ({
        accountId: "user_a",
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
    });

    await expect(openLocalPreview(14201)).rejects.toThrow(/Cannot forward Deus's own backend port/);
    await expect(openLocalPreview(22)).rejects.toThrow(/cannot be forwarded/);
    await expect(openLocalPreview(0)).rejects.toThrow(/between 1 and 65535/);
    await expect(openLocalPreview(70000)).rejects.toThrow(/between 1 and 65535/);
  });

  it("refuses when remote access is disabled, experimental remote preview is off, or signed out", async () => {
    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => false,
      getRemotePreviewEnabled: () => true,
      currentAccountSession: () => ({
        accountId: "user_a",
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
    });
    await expect(openLocalPreview(3000)).rejects.toThrow(/Turn on Remote access/);

    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => true,
      getRemotePreviewEnabled: () => false,
      currentAccountSession: () => ({
        accountId: "user_a",
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
    });
    await expect(openLocalPreview(3000)).rejects.toThrow(/Experimental → Remote localhost preview/);

    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => true,
      getRemotePreviewEnabled: () => true,
      currentAccountSession: () => null,
    });
    await expect(openLocalPreview(3000)).rejects.toThrow(/Sign in to Deus Cloud/);
  });

  it("rejects readiness cleanly when relay config throws instead of hanging", async () => {
    _resetPreviewKeysForTest(null);
    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => true,
      getRemotePreviewEnabled: () => true,
      currentAccountSession: () => ({
        accountId: "user_a",
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
      getConfig: () => {
        throw new Error("Invalid preview relay URL");
      },
    });

    await expect(openLocalPreview(3000)).rejects.toThrow(/Invalid preview relay URL/);
  });

  it("enforces MAX_PREVIEW_GRANTS while allowing reuse at the limit and safe close while connecting", async () => {
    _resetPreviewKeysForTest(null);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const wsPort = typeof addr === "object" && addr ? addr.port : 0;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; seq?: number };
        if (msg.type === "preview_register") {
          ws.send(JSON.stringify({ type: "preview_registered" }));
        } else if (msg.type === "preview_grants" && msg.seq !== undefined) {
          ws.send(JSON.stringify({ type: "preview_grants_ack", seq: msg.seq }));
        }
      });
    });

    try {
      _setPreviewTunnelTransportForTest({
        getRemoteAccessEnabled: () => true,
        getRemotePreviewEnabled: () => true,
        currentAccountSession: () => ({
          accountId: "user_a",
          cloudUrl: "https://cloud.test",
          sessionToken: "tok",
        }),
        getServerName: () => "X".repeat(200),
        obtainHostTicket: async () => ({
          machineId: "0123456789abcdef",
          ticket: "dummy.ticket.sig",
        }),
        getConfig: () => ({
          relayWsUrl: `ws://127.0.0.1:${wsPort}`,
          hostSuffix: "localhost",
          scheme: "http",
          relayPort: wsPort,
        }),
      });

      for (let i = 0; i < MAX_PREVIEW_GRANTS; i++) {
        await openLocalPreview(4000 + i);
      }
      // Reusing an existing port at the limit succeeds.
      const reused = await openLocalPreview(4000);
      expect(reused.port).toBe(4000);

      // Opening a 33rd distinct port fails before mutating grants.
      await expect(openLocalPreview(4000 + MAX_PREVIEW_GRANTS)).rejects.toThrow(
        /Too many active local previews/
      );

      // Closing all previews tears down cleanly without throwing.
      closeAllLocalPreviews();

      // Closing a port while the socket is still connecting must never emit an uncaught error.
      const slowOpen = openLocalPreview(5001).catch(() => null);
      closeLocalPreview(5001);
      await slowOpen;
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("notifies live preview change listeners on open, rotate, close and closeAllLocalPreviews", async () => {
    _resetPreviewKeysForTest(null);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const wsPort = typeof addr === "object" && addr ? addr.port : 0;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; seq?: number };
        if (msg.type === "preview_register") {
          ws.send(JSON.stringify({ type: "preview_registered" }));
        } else if (msg.type === "preview_grants" && msg.seq !== undefined) {
          ws.send(JSON.stringify({ type: "preview_grants_ack", seq: msg.seq }));
        }
      });
    });

    let changes = 0;
    setLocalPreviewChangeListener(() => {
      changes += 1;
    });

    try {
      _setPreviewTunnelTransportForTest({
        getRemoteAccessEnabled: () => true,
        getRemotePreviewEnabled: () => true,
        currentAccountSession: () => ({
          accountId: "user_a",
          cloudUrl: "https://cloud.test",
          sessionToken: "tok",
        }),
        getServerName: () => "Test Mac",
        obtainHostTicket: async () => ({
          machineId: "0123456789abcdef",
          ticket: "dummy.ticket.sig",
        }),
        getConfig: () => ({
          relayWsUrl: `ws://127.0.0.1:${wsPort}`,
          hostSuffix: "localhost",
          scheme: "http",
          relayPort: wsPort,
        }),
      });

      const first = await openLocalPreview(5173);
      expect(changes).toBe(1);

      const rotated = await openLocalPreview(5173, { rotate: true });
      expect(rotated.url).not.toBe(first.url);
      expect(changes).toBe(2);

      await openLocalPreview(3000);
      expect(changes).toBe(3);

      expect(closeLocalPreview(3000)).toEqual({ closed: true });
      expect(changes).toBe(4);

      closeAllLocalPreviews();
      expect(changes).toBe(5);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("ignores malformed or out-of-range relay frames without throwing uncaught exceptions", async () => {
    _resetPreviewKeysForTest(null);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const wsPort = typeof addr === "object" && addr ? addr.port : 0;

    let relaySocket: import("ws").WebSocket | null = null;
    wss.on("connection", (ws) => {
      relaySocket = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; seq?: number };
        if (msg.type === "preview_register") {
          ws.send(JSON.stringify({ type: "preview_registered" }));
        } else if (msg.type === "preview_grants" && msg.seq !== undefined) {
          ws.send(JSON.stringify({ type: "preview_grants_ack", seq: msg.seq }));
        }
      });
    });

    try {
      _setPreviewTunnelTransportForTest({
        getRemoteAccessEnabled: () => true,
        getRemotePreviewEnabled: () => true,
        currentAccountSession: () => ({
          accountId: "user_a",
          cloudUrl: "https://cloud.test",
          sessionToken: "tok",
        }),
        getServerName: () => "Test Mac",
        obtainHostTicket: async () => ({
          machineId: "0123456789abcdef",
          ticket: "dummy.ticket.sig",
        }),
        getConfig: () => ({
          relayWsUrl: `ws://127.0.0.1:${wsPort}`,
          hostSuffix: "localhost",
          scheme: "http",
          relayPort: wsPort,
        }),
      });

      await openLocalPreview(5173);
      expect(relaySocket).not.toBeNull();

      // Send malformed frames that previously would throw RangeError in createSenderWindow or TypeError.
      relaySocket!.send(
        JSON.stringify({
          type: "http_open",
          streamId: 1,
          port: 5173,
          method: "GET",
          path: "/",
          previewOrigin: "http://5173-0123456789abcdef-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.localhost",
          headers: [],
          hasBody: false,
          credit: -1,
        })
      );
      relaySocket!.send(JSON.stringify({ type: "http_open", streamId: 2, credit: "bad" }));
      relaySocket!.send(JSON.stringify({ type: "http_credit", streamId: 1, bytes: 0 }));
      relaySocket!.send("not-json");

      // Tunnel remains healthy and responds to subsequent grant syncs.
      const second = await openLocalPreview(3000);
      expect(second.port).toBe(3000);
      expect(getPreviewDiagnostics().phase).toBe("ready");
      expect(getPreviewDiagnostics().activeHttpStreams).toBe(0);
    } finally {
      closeAllLocalPreviews();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("preserves Deus CSP frame-ancestors even when 128 headers precede X-Frame-Options and CSP", () => {
    const previewOrigin =
      "https://3000-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const raw: string[] = [];
    for (let i = 0; i < MAX_PREVIEW_HEADERS; i++) {
      raw.push(`X-Extra-${i}`, `v${i}`);
    }
    raw.push("X-Frame-Options", "DENY");
    raw.push("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'");

    const out = rewriteResponseHeaders(raw, 3000, previewOrigin);
    expect(out.length).toBeLessThanOrEqual(MAX_PREVIEW_HEADERS);
    const csp = out.find(([k]) => k.toLowerCase() === "content-security-policy");
    expect(csp?.[1]).toBe(`default-src 'self'; frame-ancestors ${DEUS_FRAME_ANCESTORS}`);
  });

  it("preserves non-framing CSP headers at the 128-header limit and rewrites scheme-relative Location redirects", () => {
    const previewOrigin =
      "https://3000-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const raw: string[] = [];
    for (let i = 0; i < MAX_PREVIEW_HEADERS; i++) {
      raw.push(`X-Extra-${i}`, `v${i}`);
    }
    raw.push("Content-Security-Policy", "script-src 'self'");
    raw.push("X-Frame-Options", "DENY");

    const out = rewriteResponseHeaders(raw, 3000, previewOrigin);
    expect(out.length).toBeLessThanOrEqual(MAX_PREVIEW_HEADERS);
    const csps = out
      .filter(([k]) => k.toLowerCase() === "content-security-policy")
      .map(([, v]) => v);
    expect(csps).toContain("script-src 'self'");
    expect(csps).toContain(`frame-ancestors ${DEUS_FRAME_ANCESTORS}`);

    const redirectOut = rewriteResponseHeaders(
      ["Location", "//localhost:3000/login?next=/app", "X-External", "1"],
      3000,
      previewOrigin
    );
    expect(redirectOut.find(([k]) => k === "Location")?.[1]).toBe(
      `${previewOrigin}/login?next=/app`
    );

    const externalOut = rewriteResponseHeaders(
      ["Location", "//example.com:3000/login"],
      3000,
      previewOrigin
    );
    expect(externalOut.find(([k]) => k === "Location")?.[1]).toBe("//example.com:3000/login");
  });

  it("rejects a key store with corrupt port generations instead of resetting generation to zero", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-preview-corrupt-gen-"));
    const file = path.join(dir, "preview-keys.json");
    try {
      fs.writeFileSync(
        file,
        JSON.stringify({
          secret: "a".repeat(64),
          generations: { "user_a:3000": "corrupt" },
        })
      );
      _resetPreviewKeysForTest(file);
      expect(() => derivePreviewKey("user_a", 3000)).toThrow(/Corrupt preview key store/i);
    } finally {
      _resetPreviewKeysForTest(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
