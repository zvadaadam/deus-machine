/**
 * The relay tunnel's `ws` WebSocket client behaves consistently on both engines
 * the backend runs on: Node (`bun run dev`, `test:backend`) and Bun (`deus-runtime`,
 * `test:bun`). Runs under both runners alongside sqlite-parity, pty-parity, and
 * fs-watcher-parity.
 */
import net from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";

const engine = process.versions.bun ? "Bun" : "Node";

function closeServer(server: net.Server | WebSocketServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe(`ws client parity (${engine})`, () => {
  it("answers RFC 6455 ping with pong and emits close promptly on terminate()", async () => {
    const wss = new WebSocketServer({
      port: 0,
      handleProtocols: (protocols) => [...protocols][0] ?? false,
    });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    try {
      const { port } = wss.address() as net.AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, ["deus.relay.v2", "ticket-parity"]);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });

      const pong = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("pong timed out")), 2000);
        ws.once("pong", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      ws.ping();
      await pong;

      const closed = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("close timed out")), 2000);
        ws.once("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      ws.terminate();
      await expect(closed).resolves.toBeTypeOf("number");
    } finally {
      await closeServer(wss);
    }
  });

  it("emits error and close on a refused non-101 handshake without unexpected-response", async () => {
    const server = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as net.AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, ["deus.relay.v2", "expired"]);
      const events = await new Promise<string[]>((resolve, reject) => {
        const seen: string[] = [];
        const timer = setTimeout(() => reject(new Error("refused handshake timed out")), 3000);
        ws.on("error", (err) => seen.push(`error:${err.message}`));
        ws.on("close", (code) => {
          clearTimeout(timer);
          seen.push(`close:${code}`);
          resolve(seen);
        });
      });
      const errorEvent = events.find((e) => e.startsWith("error:"));
      expect(errorEvent).toBeDefined();
      expect(errorEvent).toMatch(/Unexpected server response:\s*401|Expected 101 status code/i);
      expect(events.some((e) => e.startsWith("close:"))).toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  it("aborts a stalled TCP handshake cleanly when terminated by our own deadline timer", async () => {
    const sockets = new Set<net.Socket>();
    let resolveServerClose!: () => void;
    const serverSawClose = new Promise<void>((resolve) => {
      resolveServerClose = resolve;
    });
    const server = net.createServer((socket) => {
      // Accept TCP, drain the upgrade request so Node delivers EOF, and never send HTTP 101.
      sockets.add(socket);
      socket.resume();
      socket.on("close", () => {
        sockets.delete(socket);
        resolveServerClose();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as net.AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, ["deus.relay.v2", "stalled"]);
      ws.on("error", () => {});

      // Bun tears down the TCP socket on terminate() while CONNECTING without firing
      // the client's `close` event, so relay.service.ts schedules reconnect directly.
      const aborted = new Promise<void>((resolve, reject) => {
        const failTimer = setTimeout(
          () => reject(new Error("stalled handshake TCP socket did not close")),
          2000
        );
        void serverSawClose.then(() => {
          clearTimeout(failTimer);
          resolve();
        });
      });

      const deadline = setTimeout(() => ws.terminate(), 100);
      try {
        await aborted;
        expect(ws.readyState).not.toBe(WebSocket.CONNECTING);
      } finally {
        clearTimeout(deadline);
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    }
  });
});
