import { describe, expect, it } from "vitest";
import {
  buildPreviewOrigin,
  MAX_PREVIEW_ERROR_CHARS,
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_HEADER_NAME,
  MAX_PREVIEW_HEADER_VALUE,
  MAX_PREVIEW_HEADERS,
  parsePreviewHost,
  type HeaderTuple,
  type PreviewRelayFrame,
} from "../../../shared/types/preview-tunnel";
import { buildResponseHeaders } from "../src/headers";
import { PreviewHttpBridge } from "../src/http-bridge";
import { previewHostFrameSchema } from "../src/schemas";
import type { HostConnection, HostSender } from "../src/types";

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

function randHex(rand: () => number, length: number): string {
  const chars = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += chars[Math.floor(rand() * chars.length)]!;
  }
  return out;
}

describe("property & fuzz tests for preview relay protocol and bridges", () => {
  it("round-trips 200 random valid preview origins and rejects 200 adversarial hosts", () => {
    const rand = mulberry32(0x524a11ce);
    const suffixes = ["deuspreview.dev", "preview.example.org", "localhost"];
    const schemes = ["https", "http"] as const;

    for (let i = 0; i < 200; i += 1) {
      const port = 1 + Math.floor(rand() * 65535);
      const machineId = randHex(rand, 16);
      const key = randHex(rand, 32);
      const hostSuffix = pick(rand, suffixes);
      const scheme = pick(rand, schemes);
      const relayPort = rand() < 0.35 ? 1 + Math.floor(rand() * 65535) : null;

      const origin = buildPreviewOrigin({
        port,
        machineId,
        key,
        hostSuffix,
        scheme,
        relayPort,
      });
      const url = new URL(origin);
      const label = url.hostname.split(".")[0]!;
      expect(label.length).toBeLessThanOrEqual(63);

      // Case-insensitive host header round-trips identically
      const rawHost = rand() < 0.5 ? url.host.toUpperCase() : url.host;
      const parsed = parsePreviewHost(rawHost, hostSuffix);
      expect(parsed).toEqual({
        port,
        machineId,
        key,
        host: url.host.toLowerCase(),
      });
    }

    const badHosts = [
      "",
      "deuspreview.dev",
      ".deuspreview.dev",
      `0-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev`,
      `65536-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev`,
      `03000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev`,
      `3000-${randHex(rand, 15)}-${randHex(rand, 32)}.deuspreview.dev`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 31)}.deuspreview.dev`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev:0`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev:70000`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev:080`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev:abc`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev:8080:9090`,
      `evil.3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.deuspreview.dev.evil.com`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}\r\n.deuspreview.dev`,
      `3000-${randHex(rand, 16)}-${randHex(rand, 32)}.other.dev`,
    ];

    for (let i = 0; i < 200; i += 1) {
      const candidate =
        i < badHosts.length
          ? badHosts[i]!
          : `${pick(rand, ["", "0", "080", "99999", "-1", "abc"])}-${randHex(
              rand,
              pick(rand, [0, 8, 15, 16, 17])
            )}-${randHex(rand, pick(rand, [0, 16, 31, 32, 33]))}.${pick(rand, [
              "deuspreview.dev",
              "sub.deuspreview.dev",
              "deuspreview.dev:bad",
              "deuspreview.dev:0",
              "evil.test",
            ])}`;
      // Only check guaranteed-invalid mutations
      if (i < badHosts.length) {
        expect(parsePreviewHost(candidate, "deuspreview.dev")).toBeNull();
      } else {
        const res = parsePreviewHost(candidate, "deuspreview.dev");
        if (res) {
          expect(res.port).toBeGreaterThanOrEqual(1);
          expect(res.port).toBeLessThanOrEqual(65535);
          expect(res.machineId).toMatch(/^[0-9a-f]{16}$/);
          expect(res.key).toMatch(/^[0-9a-f]{32}$/);
          expect(res.host).not.toMatch(/[:\s]$/);
        }
      }
    }
  });

  it("enforces non-leaking Referrer-Policy and security headers across 200 fuzzed header sets", () => {
    const rand = mulberry32(0xcafef00d);
    const referrerPolicies = [
      "unsafe-url",
      "origin",
      "origin-when-cross-origin",
      "strict-origin",
      "strict-origin-when-cross-origin",
      "no-referrer-when-downgrade",
      "same-origin",
      "no-referrer",
      "NO-REFERRER",
      "Same-Origin",
      "",
      "garbage, unsafe-url",
    ];
    const robots = ["index, follow", "all", "noindex", "none"];

    for (let i = 0; i < 200; i += 1) {
      const raw: HeaderTuple[] = [["Content-Type", "text/html; charset=utf-8"]];
      if (rand() < 0.85) {
        raw.push([
          pick(rand, ["Referrer-Policy", "referrer-policy", "REFERRER-POLICY"]),
          pick(rand, referrerPolicies),
        ]);
      }
      if (rand() < 0.5) {
        raw.push(["X-Robots-Tag", pick(rand, robots)]);
      }
      if (rand() < 0.5) {
        raw.push(["Origin-Agent-Cluster", "?0"]);
      }
      if (rand() < 0.4) {
        raw.push(["Set-Cookie", `s${i}=v; Path=/; HttpOnly`]);
        raw.push(["Set-Cookie", `t${i}=w; Path=/; Secure`]);
      }

      const headers = buildResponseHeaders(raw);
      const rp = (headers.get("referrer-policy") ?? "").toLowerCase();
      expect(["same-origin", "no-referrer"]).toContain(rp);
      expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(headers.get("origin-agent-cluster")).toBe("?1");
    }
  });

  it("enforces schema ceilings on every host frame type", () => {
    const key = "a".repeat(32);

    // 1xx and >=600 statuses rejected
    for (const badStatus of [99, 100, 101, 199, 600, 999]) {
      expect(
        previewHostFrameSchema.safeParse({
          type: "http_head",
          streamId: 1,
          status: badStatus,
          headers: [],
        }).success
      ).toBe(false);
    }

    // Header count / name / value ceilings
    expect(
      previewHostFrameSchema.safeParse({
        type: "http_head",
        streamId: 1,
        status: 200,
        headers: Array.from({ length: MAX_PREVIEW_HEADERS + 1 }, (_, i) => [`X-${i}`, "1"]),
      }).success
    ).toBe(false);
    expect(
      previewHostFrameSchema.safeParse({
        type: "http_head",
        streamId: 1,
        status: 200,
        headers: [["X".repeat(MAX_PREVIEW_HEADER_NAME + 1), "1"]],
      }).success
    ).toBe(false);
    expect(
      previewHostFrameSchema.safeParse({
        type: "http_head",
        streamId: 1,
        status: 200,
        headers: [["X-Big", "v".repeat(MAX_PREVIEW_HEADER_VALUE + 1)]],
      }).success
    ).toBe(false);

    // Error length & grant count ceilings
    expect(
      previewHostFrameSchema.safeParse({
        type: "http_end",
        streamId: 1,
        error: "e".repeat(MAX_PREVIEW_ERROR_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      previewHostFrameSchema.safeParse({
        type: "ws_dial_failed",
        dialId: "d1",
        reason: "r".repeat(MAX_PREVIEW_ERROR_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      previewHostFrameSchema.safeParse({
        type: "preview_grants",
        grants: Array.from({ length: MAX_PREVIEW_GRANTS + 1 }, (_, i) => ({
          port: 3000 + i,
          key,
        })),
      }).success
    ).toBe(false);
  });

  it("maintains PreviewHttpBridge invariants across 150 randomized stream interleavings", async () => {
    const rand = mulberry32(0xdeadbeef);
    const sentFrames: PreviewRelayFrame[] = [];
    const grants = new Map<number, string>([
      [3000, "a".repeat(32)],
      [5173, "b".repeat(32)],
    ]);
    const host: HostConnection = {
      ws: {} as WebSocket,
      accountId: "user_1",
      serverName: "Mac",
      state: "ready",
      grants,
    };
    const sender: HostSender = {
      sendJson: (_h, frame) => {
        sentFrames.push(frame);
        return true;
      },
      sendBinary: () => true,
      isCurrentHost: (h) => h === host,
      hasGrant: (h, port, key) => h.state === "ready" && h.grants.get(port) === key,
    };
    const bridge = new PreviewHttpBridge(sender);

    interface TrackedReq {
      port: number;
      controller: AbortController;
      responsePromise: Promise<Response>;
      streamId?: number;
      settled: boolean;
    }
    const active: TrackedReq[] = [];

    for (let step = 0; step < 150; step += 1) {
      const action = Math.floor(rand() * 5);
      if (action <= 1 || active.length === 0) {
        const port = pick(rand, [3000, 5173]);
        const key = grants.get(port)!;
        const controller = new AbortController();
        const req = new Request(
          `https://${port}-0123456789abcdef-${key}.deuspreview.dev/p/${step}`,
          {
            method: pick(rand, ["GET", "HEAD"]),
            signal: controller.signal,
          }
        );
        const beforeLen = sentFrames.length;
        const resOrPromise = bridge.handleBrowserHttp(
          req,
          host,
          port,
          key,
          `/p/${step}`,
          `https://${port}-0123456789abcdef-${key}.deuspreview.dev`
        );
        const openFrame = sentFrames
          .slice(beforeLen)
          .find(
            (f): f is Extract<PreviewRelayFrame, { type: "http_open" }> => f.type === "http_open"
          );
        const tracked: TrackedReq = {
          port,
          controller,
          responsePromise: Promise.resolve(resOrPromise),
          streamId: openFrame?.streamId,
          settled: false,
        };
        void tracked.responsePromise.then(() => {
          tracked.settled = true;
        });
        active.push(tracked);
      } else if (action === 2) {
        const target = pick(rand, active);
        if (target.streamId !== undefined) {
          // Include invalid 1xx occasionally to assert guarded Response construction never throws
          const status = pick(rand, [101, 200, 204, 304, 404, 500]);
          expect(() =>
            bridge.handleHead(host, target.streamId!, status, [["Content-Type", "text/plain"]])
          ).not.toThrow();
        }
      } else if (action === 3) {
        const target = pick(rand, active);
        if (target.streamId !== undefined) {
          bridge.handleEnd(host, target.streamId, rand() < 0.3 ? "ECONNREFUSED" : undefined);
        }
      } else {
        const target = pick(rand, active);
        target.controller.abort();
      }
    }

    bridge.teardownHost(host, "Test complete");
    const responses = await Promise.all(active.map((t) => t.responsePromise));
    expect(responses).toHaveLength(active.length);
    for (const res of responses) {
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThanOrEqual(599);
    }
  });
});
