import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve } from "@hono/node-server";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseWebOrigins } from "@shared/web-origins";
import { createLoopbackOriginGate } from "../../../src/middleware/loopback-origin-gate";
import { deviceHubRoutes } from "../../../src/services/device-hub/proxy";

describe("Device Hub proxy", () => {
  const token = "fixture-private-bearer";
  let vendor: Server;
  let server: ReturnType<typeof serve>;
  let sockets: WebSocketServer;
  let base: string;
  let hits: number;
  let auth: string | undefined;
  let seenOrigin: string | undefined;
  let vendorOrigin: string;
  let app: Hono;
  beforeEach(async () => {
    hits = 0;
    auth = undefined;
    vendor = createServer((req, res) => {
      hits++;
      auth = req.headers.authorization;
      seenOrigin = req.headers.origin;
      if (req.url === "/vendor/serve-sim/helper/abc/ax") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('[{"type":"Application","children":[]}]');
        return;
      }
      if (req.url === "/vendor/serve-emu/api/accessibility?device=emulator-5556") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, nodes: [], token }));
        return;
      }
      if (req.url?.includes("/webrtc/offer")) {
        res.writeHead(200, { "content-type": "application/json" });
        req.pipe(res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "set-cookie": token });
      res.end(JSON.stringify({ device: "a", token, execToken: token, shareUrl: "unused" }));
    });
    sockets = new WebSocketServer({ server: vendor });
    sockets.on("connection", (ws, req) => {
      hits++;
      auth = req.headers.authorization;
      ws.on("message", (data, binary) => ws.send(data, { binary }));
    });
    vendor.listen(0, "127.0.0.1");
    await once(vendor, "listening");
    vendorOrigin = `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`;
    app = new Hono();
    const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
    app.use("*", createLoopbackOriginGate(parseWebOrigins("app://deus").origins));
    app.route(
      "/",
      deviceHubRoutes(() => ({ origin: vendorOrigin, token }), upgradeWebSocket)
    );
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    injectWebSocket(server);
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/device-hub`;
  });
  afterEach(async () => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    await Promise.all(
      [server, vendor].map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
    );
  });
  it("authenticates upstream and removes private discovery fields and cookies", async () => {
    const res = await fetch(base + "/vendor/serve-sim/api", { headers: { Origin: "app://deus" } });
    expect(auth).toBe("Bearer " + token);
    expect(seenOrigin).toBe(vendorOrigin);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ device: "a" });
  });
  it("passes on one reading of an iPhone’s screen and of an Android’s", async () => {
    const ios = await fetch(base + "/vendor/serve-sim/helper/abc/ax?token=ignored");
    expect(await ios.json()).toEqual([{ type: "Application", children: [] }]);
    const android = await fetch(base + "/vendor/serve-emu/api/accessibility?device=emulator-5556");
    expect(await android.json()).toEqual({ ok: true, nodes: [] });
    expect(auth).toBe("Bearer " + token);
  });
  it("allows only reads at the two exact accessibility paths and keeps shutdown off the proxy", async () => {
    for (const path of ["/vendor/serve-sim/helper/abc/ax", "/vendor/serve-emu/api/accessibility"]) {
      expect((await fetch(base + path, { method: "POST" })).status).toBe(404);
      expect((await fetch(base + path + "/extra")).status).toBe(404);
      expect(
        (await fetch(base + path, { headers: { Origin: "https://example.test" } })).status
      ).toBe(403);
    }
    expect((await fetch(base + "/vendor/serve-sim/ax?device=abc")).status).toBe(404);
    expect(hits).toBe(0);
    expect((await fetch(base + "/api/devices/shutdown", { method: "POST" })).status).toBe(404);
    expect(auth).toBeUndefined();
  });
  it("forwards WebRTC offers and preserves text and binary input frames", async () => {
    const res = await fetch(base + "/vendor/serve-sim/helper/abc/webrtc/offer", {
      method: "POST",
      body: JSON.stringify({ sdp: "description" }),
      headers: { "content-type": "application/json" },
    });
    expect(await res.json()).toEqual({ sdp: "description" });
    const ws = new WebSocket(base.replace("http:", "ws:") + "/vendor/serve-sim/helper/ws");
    await once(ws, "open");
    for (const [message, binary] of [
      ["hello", false],
      [Buffer.from([3, 0, 255]), true],
    ] as const) {
      ws.send(message);
      const [echo, isBinary] = await once(ws, "message");
      expect(isBinary).toBe(binary);
      expect(echo).toEqual(Buffer.from(message));
    }
    expect(auth).toBe("Bearer " + token);
    ws.close();
    await once(ws, "close");
  });
  it("tells the viewer why the device service closed its socket", async () => {
    const open = async () => {
      const connected = once(sockets, "connection");
      const ws = new WebSocket(
        base.replace("http:", "ws:") + "/vendor/serve-sim/helper/ws?device=a"
      );
      const closed = once(ws, "close").then(([code, reason]) => [code, String(reason)]);
      const [upstream] = (await connected) as [WebSocket];
      return { upstream, closed };
    };
    const refused = await open();
    // Expo distinguishes this exact refusal from a full input queue.
    const reason = "Simulator input unavailable; retry after other clients disconnect";
    refused.upstream.close(1013, reason);
    expect(await refused.closed).toEqual([1013, reason]);
    const cutOff = await open();
    cutOff.upstream.terminate();
    expect(await cutOff.closed).toEqual([1005, ""]);
  });
  it("withholds a response that contains the bearer in an unexpected field", async () => {
    const response = await fetch(base + "/vendor/serve-sim/helper/abc/webrtc/offer", {
      method: "POST",
      body: JSON.stringify({ nested: { detail: "credential " + token } }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(token);
  });
  it("refuses foreign origins, nonlocal connections and unrelated hub routes before forwarding", async () => {
    const path = "/vendor/serve-sim/api";
    const foreign = await fetch(base + path, { headers: { Origin: "https://example.test" } });
    expect(foreign.status).toBe(403);
    const remote = await app.request(
      base + path,
      {},
      { incoming: { socket: { remoteAddress: "192.0.2.1" } } }
    );
    expect(remote.status).toBe(403);
    for (const path of ["/exec-ws", "/helper/abc/stream.avcc", "/helper/abc/stream.mjpeg"])
      expect((await fetch(base + "/vendor/serve-sim" + path)).status).toBe(404);
    const ws = new WebSocket(base.replace("http:", "ws:") + "/vendor/serve-sim/helper/ws", {
      origin: "https://example.test",
    });
    const [error] = await once(ws, "error");
    expect(error.message).toContain("403");
    expect(auth).toBeUndefined();
  });
});
