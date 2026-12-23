/** What a cloud session's socket tells its owner when the connection comes and goes. */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { connectSessionSocket } from "../../../src/services/agent/cloud/session-socket";

let platform: WebSocketServer;
beforeEach(async () => {
  platform = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(platform, "listening");
});
afterEach(() => void platform.close());

it("says that a connection dropped even when the retry succeeds, and not when it is closed", async () => {
  const told: string[] = [];
  const socket = connectSessionSocket({
    baseUrl: `http://127.0.0.1:${(platform.address() as AddressInfo).port}`,
    providerSessionId: "s1",
    token: "t",
    onFrame: () => {},
    onOpen: () => told.push("open"),
    onDrop: () => told.push("drop"),
    onDown: () => told.push("down"),
  });
  await vi.waitFor(() => expect(told).toEqual(["open"]));
  for (const client of platform.clients) client.terminate();
  await vi.waitFor(() => expect(told).toEqual(["open", "drop", "open"]), 5_000);
  expect(socket.isOpen()).toBe(true);

  const [client] = platform.clients;
  socket.close();
  await once(client, "close");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(told).toEqual(["open", "drop", "open"]);
});
