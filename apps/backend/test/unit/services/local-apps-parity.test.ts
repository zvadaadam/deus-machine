// The same listener on Node (test:backend) and Bun (test:bun). Keep preferences in memory.
import { once } from "node:events";
import { createServer } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import assistants from "../../../src/api/assistants";
import { Registry } from "../../../src/api/registry";
import {
  configureLocalApps,
  localAppsAddress,
  stopLocalApps,
} from "../../../src/services/assistants/local-apps";
import { serveOperations } from "../../../src/services/query-engine";
import * as settings from "../../../src/services/settings.service";

const registry = new Registry(assistants);
const original = process.env.DEUS_LOCAL_APPS_PORT;
const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
const post = (url: string) =>
  fetch(url, {
    method: "POST",
    headers: { Connection: "keep-alive" },
    body: JSON.stringify(ping),
  }).then(
    (res) => res.status,
    () => 0
  );

beforeEach(() => {
  let saved: unknown;
  vi.spyOn(settings, "getSetting").mockImplementation((key) =>
    key === "local_apps" ? saved : "Test Mac"
  );
  vi.spyOn(settings, "saveSetting").mockImplementation((_, value) => {
    saved = value;
  });
  process.env.DEUS_LOCAL_APPS_PORT = "0";
  serveOperations(registry);
});
afterEach(async () => {
  await stopLocalApps();
  vi.restoreAllMocks();
  if (original === undefined) delete process.env.DEUS_LOCAL_APPS_PORT;
  else process.env.DEUS_LOCAL_APPS_PORT = original;
});

it("reports an unavailable port and reopens it immediately after closing an active keep-alive request", async () => {
  const taken = createServer().listen(0, "127.0.0.1");
  await once(taken, "listening");
  try {
    const address = taken.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    process.env.DEUS_LOCAL_APPS_PORT = String(address.port);
    expect((await configureLocalApps({ access: "read" })).state).toBe("unavailable");
    expect(localAppsAddress()).toBeNull();
  } finally {
    taken.close();
  }
  const opened = await configureLocalApps({ access: "read" });
  expect(opened.state).toBe("listening");
  const url = localAppsAddress()!;
  expect(await post(new URL("/mcp/", url).href)).toBe(404);
  expect(await post(url)).toBe(200);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<null>();
  vi.spyOn(registry, "run").mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  const held = post(url);
  await entered.promise;
  await configureLocalApps({ access: "off" });
  release.resolve(null);
  expect(await held).toBe(0);
  expect(await post(url)).toBe(0);
  expect(await configureLocalApps({ access: "read" })).toEqual(opened);
  expect(await post(url)).toBe(200);
});
