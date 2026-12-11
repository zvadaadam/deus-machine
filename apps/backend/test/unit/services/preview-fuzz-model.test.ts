import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
  MAX_PREVIEW_HEADERS,
  type HeaderTuple,
  type PreviewPortGrant,
} from "@shared/types/preview-tunnel";
import { previewHostFrameSchema } from "../../../../preview-relay/src/schemas";
import {
  _dropPreviewTunnelForTest,
  _inspectPreviewTunnelForTest,
  _resetPreviewKeysForTest,
  _setPreviewTunnelTransportForTest,
  closeAllLocalPreviews,
  closeLocalPreview,
  DEUS_FRAME_ANCESTORS,
  listLocalPreviews,
  openLocalPreview,
  rewriteCspFrameAncestors,
  rewriteRequestHeaders,
  rewriteResponseHeaders,
  setPreviewBlockedBackendPort,
} from "../../../src/services/preview";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

afterEach(() => {
  closeAllLocalPreviews();
  setPreviewBlockedBackendPort(null);
  _setPreviewTunnelTransportForTest(null);
  _resetPreviewKeysForTest(undefined);
});

describe("property & contract fuzz tests for preview headers (Mac ↔ PreviewDO)", () => {
  it("fuzzes 250 adversarial request & response header payloads against PreviewDO's wire schema", () => {
    const rand = mulberry32(0x20260524);
    const ports = [3000, 4321, 5173, 8000, 8080, 45678];
    const csps = [
      "default-src 'self'; frame-ancestors 'none'",
      "default-src 'self'; frame-ancestors 'self'",
      "default-src 'self', frame-ancestors 'none'; img-src *",
      "script-src 'self', default-src 'self'; FRAME-ANCESTORS https://evil.example",
      "default-src 'self'; script-src 'unsafe-inline'",
    ];

    for (let i = 0; i < 250; i += 1) {
      const port = pick(rand, ports);
      const isHttps = rand() < 0.7;
      const scheme = isHttps ? "https" : "http";
      const previewOrigin = `${scheme}://${port}-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev`;
      const isForeignOrigin = rand() < 0.5;
      const originHeader = isForeignOrigin ? "https://attacker.example" : previewOrigin;
      const refererHeader = isForeignOrigin
        ? "https://attacker.example/phish"
        : `${previewOrigin}/app/page?x=${i}`;

      const reqInput: HeaderTuple[] = [
        ["Host", "spoofed.example"],
        ["Origin", originHeader],
        ["Referer", refererHeader],
        ["Connection", "keep-alive, X-Req-Hop"],
        ["X-Req-Hop", "must-strip"],
        ["X-App-Header", `ok-${i}`],
      ];
      const reqOut = rewriteRequestHeaders(reqInput, port, previewOrigin);
      expect(reqOut.host).toBe(`localhost:${port}`);
      expect(reqOut.connection).toBeUndefined();
      expect(reqOut["x-req-hop"]).toBeUndefined();
      expect(reqOut["x-app-header"]).toBe(`ok-${i}`);
      if (isForeignOrigin) {
        // CSRF defense: foreign Origin/Referer MUST NEVER be rewritten to localhost
        expect(reqOut.origin).toBe("https://attacker.example");
        expect(reqOut.referer).toBe("https://attacker.example/phish");
      } else {
        expect(reqOut.origin).toBe(`http://localhost:${port}`);
        expect(reqOut.referer).toBe(`http://localhost:${port}/app/page?x=${i}`);
      }

      // Build adversarial localhost response rawHeaders
      const raw: string[] = [];
      if (rand() < 0.6) raw.push("X-Frame-Options", pick(rand, ["DENY", "SAMEORIGIN"]));
      if (rand() < 0.6) raw.push("Content-Security-Policy", pick(rand, csps));
      if (rand() < 0.5) {
        raw.push("Connection", "keep-alive, X-Secret-Hop");
        raw.push("X-Secret-Hop", "hop-value");
      }
      if (rand() < 0.5) {
        raw.push(
          "Location",
          pick(rand, [
            `http://localhost:${port}/dash?ok=1`,
            `http://127.0.0.1:${port}/login`,
            `http://[::1]:${port}/home#top`,
            "https://external.example/oauth",
          ])
        );
      }
      if (rand() < 0.5) {
        raw.push("Set-Cookie", "sid=1; Domain=localhost; Path=/; HttpOnly");
        raw.push("Set-Cookie", "prefs=dark; Path=/");
      }
      if (rand() < 0.15) {
        // Exceed header count & header value limits on purpose
        raw.push("X-Oversize", "Z".repeat(20_000));
        for (let h = 0; h < MAX_PREVIEW_HEADERS + 15; h += 1) {
          raw.push(`X-Pad-${h}`, `v-${h}`);
        }
      }

      const resHeaders = rewriteResponseHeaders(raw, port, previewOrigin);

      // Contract invariant: Mac output MUST ALWAYS pass PreviewDO's Zod http_head schema!
      const parsed = previewHostFrameSchema.safeParse({
        type: "http_head",
        streamId: i,
        status: 200,
        headers: resHeaders,
      });
      expect(parsed.success).toBe(true);

      // Security invariants
      expect(resHeaders.some(([k]) => k.toLowerCase() === "x-frame-options")).toBe(false);
      expect(resHeaders.some(([k]) => k.toLowerCase() === "x-secret-hop")).toBe(false);
      for (const [k, v] of resHeaders) {
        const lower = k.toLowerCase();
        if (lower === "content-security-policy" && /frame-ancestors/i.test(v)) {
          expect(v).toContain(`frame-ancestors ${DEUS_FRAME_ANCESTORS}`);
        }
        if (lower === "set-cookie") {
          expect(v.toLowerCase()).not.toContain("domain=");
          if (isHttps) expect(v).toMatch(/;\s*Secure\b/i);
        }
        if (lower === "location" && !v.startsWith("https://external.example")) {
          expect(v.startsWith(previewOrigin)).toBe(true);
        }
      }
    }
  });

  it("is idempotent on rewriteCspFrameAncestors", () => {
    const samples = [
      "default-src 'self'; frame-ancestors 'none'",
      "default-src 'self', frame-ancestors 'self'; script-src 'self'",
      "default-src 'self'; img-src data:",
    ];
    for (const sample of samples) {
      const once = rewriteCspFrameAncestors(sample);
      expect(rewriteCspFrameAncestors(once)).toBe(once);
    }
  });
});

describe("deterministic model-based state-machine simulation for preview tunnel", () => {
  it("preserves TunnelPhase, grant, and relay-sync invariants across 60 randomized operations", async () => {
    _resetPreviewKeysForTest(null);
    setPreviewBlockedBackendPort(14201);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const wsPort = typeof addr === "object" && addr ? addr.port : 0;

    let lastRelayGrants = new Map<number, string>();
    const activeServerSockets = new Set<WsSocket>();

    wss.on("connection", (ws) => {
      activeServerSockets.add(ws);
      ws.on("close", () => activeServerSockets.delete(ws));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          grants?: PreviewPortGrant[];
          seq?: number;
        };
        if (msg.type === "preview_register") {
          lastRelayGrants = new Map((msg.grants ?? []).map((g) => [g.port, g.key]));
          ws.send(JSON.stringify({ type: "preview_registered" }));
        } else if (msg.type === "preview_grants") {
          lastRelayGrants = new Map((msg.grants ?? []).map((g) => [g.port, g.key]));
          if (msg.seq !== undefined) {
            ws.send(JSON.stringify({ type: "preview_grants_ack", seq: msg.seq }));
          }
        }
      });
    });

    let currentAccount = "user_alpha";
    let remoteEnabled = true;

    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => remoteEnabled,
      getRemotePreviewEnabled: () => true,
      currentAccountSession: () => ({
        accountId: currentAccount,
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
      getServerName: () => "SimMac",
      obtainHostTicket: async (session) => ({
        machineId: session.accountId === "user_alpha" ? "0123456789abcdef" : "fedcba9876543210",
        ticket: "sim.ticket.sig",
      }),
      getConfig: () => ({
        relayWsUrl: `ws://127.0.0.1:${wsPort}`,
        hostSuffix: "localhost",
        scheme: "http",
        relayPort: wsPort,
      }),
    });

    const rand = mulberry32(0x7099e151);
    const ports = [3000, 5173, 8080, 45678];
    // Shadow reference model of expected open ports -> key
    const model = new Map<number, string>();

    const assertInvariants = () => {
      const snap = _inspectPreviewTunnelForTest();
      expect(snap.grantCount).toBe(model.size);
      expect(snap.pendingAckCount).toBe(0);
      if (model.size === 0) {
        expect(snap.phase).toBe("off");
        expect(snap.hasReconnectTimer).toBe(false);
        expect(snap.hasWsSplicer).toBe(false);
        expect(snap.hasIdleSweep).toBe(false);
        expect(listLocalPreviews()).toEqual([]);
      } else {
        expect(snap.hasIdleSweep).toBe(true);
        const listed = listLocalPreviews();
        expect(listed.map((g) => g.port).sort((a, b) => a - b)).toEqual(
          [...model.keys()].sort((a, b) => a - b)
        );
        if (snap.phase === "ready") {
          expect(snap.accountId).toBe(currentAccount);
          // Every grant in our model matches the relay's latest confirmed snapshot
          for (const [p, key] of model) {
            expect(lastRelayGrants.get(p)).toBe(key);
          }
        }
      }
    };

    try {
      for (let step = 0; step < 60; step += 1) {
        const roll = rand();
        const port = pick(rand, ports);

        if (roll < 0.35) {
          // Open port
          if (remoteEnabled) {
            const info = await openLocalPreview(port);
            const key = info.url.match(/-([0-9a-f]{32})\./)?.[1];
            expect(key).toMatch(/^[0-9a-f]{32}$/);
            model.set(port, key!);
          } else {
            await expect(openLocalPreview(port)).rejects.toThrow(/Turn on Remote access/);
          }
        } else if (roll < 0.55) {
          // Rotate port
          if (remoteEnabled) {
            const prevKey = model.get(port);
            const info = await openLocalPreview(port, { rotate: true });
            const nextKey = info.url.match(/-([0-9a-f]{32})\./)?.[1];
            expect(nextKey).toMatch(/^[0-9a-f]{32}$/);
            if (prevKey) expect(nextKey).not.toBe(prevKey);
            model.set(port, nextKey!);
          }
        } else if (roll < 0.72) {
          // Close single port
          const res = closeLocalPreview(port);
          expect(res.closed).toBe(model.has(port));
          model.delete(port);
          // Wait one tick for async ws close/grant frame delivery
          await new Promise((r) => setTimeout(r, 10));
        } else if (roll < 0.82) {
          // Transient drop of control tunnel — grants survive and next open recovers cleanly
          _dropPreviewTunnelForTest();
          await new Promise((r) => setTimeout(r, 20));
          if (model.size > 0 && remoteEnabled) {
            const recoverPort = [...model.keys()][0]!;
            const info = await openLocalPreview(recoverPort);
            const key = info.url.match(/-([0-9a-f]{32})\./)?.[1];
            expect(key).toBe(model.get(recoverPort));
          }
        } else if (roll < 0.9) {
          // Switch account: next open tears down previous account's grants
          currentAccount = currentAccount === "user_alpha" ? "user_beta" : "user_alpha";
          if (remoteEnabled) {
            model.clear();
            const info = await openLocalPreview(port);
            const key = info.url.match(/-([0-9a-f]{32})\./)?.[1];
            model.set(port, key!);
          }
        } else if (roll < 0.95) {
          // Toggle remote access off & back on
          remoteEnabled = false;
          closeAllLocalPreviews();
          model.clear();
          await expect(openLocalPreview(port)).rejects.toThrow(/Turn on Remote access/);
          remoteEnabled = true;
        } else {
          // Close all previews
          closeAllLocalPreviews();
          model.clear();
        }

        assertInvariants();
      }

      // Final quiescent teardown check: zero sockets, zero timers, zero grants
      closeAllLocalPreviews();
      model.clear();
      await new Promise((r) => setTimeout(r, 30));
      assertInvariants();
      expect(activeServerSockets.size).toBe(0);
    } finally {
      closeAllLocalPreviews();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
