// The private address, real HTTP listener and operator.
import { once } from "node:events";
import { rmSync } from "node:fs";
import { request, Server } from "node:http";
import { createServer } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { api } from "@shared/api";
import type { LocalAppsAccess } from "@shared/api/assistants";
import { registry } from "../../../src/api";
import { LOCAL_CALLER, type Caller } from "../../../src/api/registry";
import { closeDatabase, initDatabase } from "../../../src/lib/database";
import * as turns from "../../../src/services/agent/turns";
import { configureLocalApps, stopLocalApps } from "../../../src/services/assistants/local-apps";
import { READ_ONLY } from "../../../src/services/assistants/sentences";
import {
  _resetOperator,
  answerMcp,
  operatorHost,
  theOperator,
} from "../../../src/services/operator";
import * as feedback from "../../../src/services/operator/feedback";
import {
  handleFrame,
  invalidate,
  removeSubs,
  runAsThisComputer as run,
  serveOperations,
} from "../../../src/services/query-engine";
import { saveSetting } from "../../../src/services/settings.service";
import * as setup from "../../../src/services/workspace-init.service";
import { addConnection, removeConnection } from "../../../src/services/ws.service";
import { assistantCaller } from "../../helpers";

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "deus-local-apps-"));
  vi.stubEnv("DATABASE_PATH", join(dir, "deus.db"));
  return dir;
});

let db: ReturnType<typeof initDatabase>;
beforeAll(() => {
  serveOperations(registry);
  db = initDatabase();
  db.prepare("INSERT INTO repositories (id,name,root_path) VALUES ('r','Shop',?)").run(home);
  saveSetting("server_name", "Test Mac");
});
beforeEach(() => {
  vi.stubEnv("DEUS_LOCAL_APPS_PORT", "0");
  saveSetting("local_apps", null);
  db.exec(`INSERT INTO workspaces(id,repository_id,slug,state) VALUES ('w','r','shop','ready');
           INSERT INTO sessions(id,workspace_id,title) VALUES('s','w','Draft');`);
});
afterEach(async () => {
  await stopLocalApps();
  _resetOperator();
  db.exec("DELETE FROM workspaces");
  vi.unstubAllEnvs();
});
afterAll(() => {
  closeDatabase();
  rmSync(home, { recursive: true, force: true });
});

const set = (access: LocalAppsAccess) => run(api.setLocalAppsAccess, { access });
const address = () => run(api.localAppsAddress, {});
const state = () => run(api.localApps, {});
async function open(access: "read" | "operate" = "read") {
  await set(access);
  const url = await address();
  if (!url) throw new Error("Missing address");
  return url;
}

const ping = { jsonrpc: "2.0", method: "ping", id: 1 };
const tool = (name: string, args = {}, id = 1) => ({
  ...ping,
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const rename = tool("rename", { session: "shop:1", name: "Published" }, 2);
const title = () => db.prepare("SELECT title FROM sessions WHERE id='s'").pluck().get();
const post = (url: string, message: unknown = ping, signal?: AbortSignal) =>
  fetch(url, { method: "POST", body: JSON.stringify(message), signal });
const rpc = async (url: string, message: unknown) => {
  const response = await post(url, message);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  return response.json();
};

it("defaults to off on the two fixed ports and rejects other settings", async () => {
  vi.stubEnv("DEUS_LOCAL_APPS_PORT", undefined);
  await configureLocalApps();
  expect(await state()).toEqual({ access: "off", state: "off", port: 43871 });
  vi.stubEnv("NODE_ENV", "production");
  expect(await state()).toEqual({ access: "off", state: "off", port: 43870 });
  expect(await address()).toBeNull();
  await expect(set("pending" as never)).rejects.toMatchObject({ statusCode: 400 });
  await expect(run(api.saveSetting, { key: "local_apps", value: {} })).rejects.toMatchObject({
    statusCode: 400,
  });
});

it("uses the fixed port for an empty port override", async () => {
  vi.stubEnv("DEUS_LOCAL_APPS_PORT", "");
  expect((await state()).port).toBe(43871);
  vi.stubEnv("NODE_ENV", "production");
  expect((await state()).port).toBe(43870);
});

it("shows only the window the live state and keeps the key out of settings, snapshots and writes", async () => {
  function watch(caller: Caller) {
    const frames: unknown[] = [];
    const id = addConnection(
      { send: (frame) => frames.push(JSON.parse(String(frame))), close() {} },
      caller
    );
    onTestFinished(() => {
      removeSubs(id);
      removeConnection(id);
    });
    handleFrame(id, { type: "q:subscribe", id: "status", resource: "localApps" });
    return frames;
  }
  const snapshots = watch(LOCAL_CALLER);
  const device = watch({ kind: "relay-device", deviceId: "phone" });
  const opened = await set("read");
  const { port } = opened;
  expect((await address())?.startsWith(`http://127.0.0.1:${port}/mcp/`)).toBe(true);
  expect(port).toBeGreaterThan(0);
  expect(api.localAppsAddress.live).toBe(false);
  expect(await run(api.settings, {})).toEqual({ server_name: "Test Mac" });
  const off = { access: "off", state: "off", port: 0 };
  const read = { access: "read", state: "listening", port };
  const operate = { ...read, access: "operate" };
  expect(opened).toEqual(read);
  expect(await set("operate")).toEqual(operate);
  expect(await run(api.resetLocalAppsAddress, {})).toEqual(operate);
  expect(await set("off")).toEqual(off);
  expect(snapshots).toEqual(
    [off, read, operate, operate, off].map((data) => ({
      type: "q:snapshot",
      id: "status",
      data,
    }))
  );
  expect(device).toEqual([
    {
      type: "q:error",
      id: "status",
      code: "SUBSCRIBE_ERROR",
      message: "Manage local apps on this computer.",
    },
  ]);
});

const devices: Caller[] = [
  { kind: "local-device", deviceId: "one" },
  { kind: "relay-device", deviceId: "two" },
];
it.each(["localApps", "localAppsAddress", "setLocalAppsAccess", "resetLocalAppsAddress"] as const)(
  "keeps %s window-only",
  async (name) => {
    const url = await open();
    for (const caller of devices)
      await expect(
        registry.run(name, api[name].kind, { access: "operate" }, { caller })
      ).rejects.toMatchObject({
        statusCode: 403,
        message: "Manage local apps on this computer.",
      });
    expect(await address()).toBe(url);
    expect((await state()).access).toBe("read");
  }
);

it("refuses an assistant and a local app all four operations at the registry", async () => {
  const app: Caller = {
    kind: "local-app",
    admittedAs: "operate",
    revoked: new AbortController().signal,
  };
  for (const caller of [assistantCaller(), app])
    for (const op of [
      api.localApps,
      api.localAppsAddress,
      api.setLocalAppsAccess,
      api.resetLocalAppsAddress,
    ])
      await expect(registry.run(op.name, op.kind, {}, { caller })).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining("only the session tools"),
      });
});

it("refuses a wrong key of the right length and every other path alike", async () => {
  const url = await open();
  const wrong = url.slice(0, -1) + (url.endsWith("a") ? "b" : "a");
  expect((await fetch(wrong)).status).toBe(404);
  for (const target of [wrong, url + "/", new URL("/ws", url).href, new URL("/mcp", url).href]) {
    const response = await post(target);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  }
});

// fetch supplies its own Host. Send the actual HTTP headers here.
async function status(url: string, headers: Record<string, string>) {
  const req = request(url, { method: "POST", headers });
  const reply = once(req, "response");
  req.end(JSON.stringify(ping));
  const [res] = await reply;
  res.resume();
  return res.statusCode;
}

it("refuses a foreign Host and accepts just the three loopback names", async () => {
  const url = await open();
  expect(await status(url, { Host: "example.com" })).toBe(403);
  for (const host of ["127.0.0.1", "localhost:43870", "[::1]"])
    expect(await status(url, { Host: host })).toBe(200);
});

it("refuses any Origin, even an empty value or the app's own page", async () => {
  const url = await open();
  for (const origin of ["app://deus", "http://localhost:1420", "null", ""])
    expect(await status(url, { Origin: origin })).toBe(403);
});

it("answers only POST, with JSON-RPC parse errors, batches and empty notification replies", async () => {
  const url = await open();
  for (const method of ["GET", "DELETE", "OPTIONS"]) {
    const response = await fetch(url, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  }
  const bad = await fetch(url, { method: "POST", body: "{" });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32700, message: "Parse error" },
  });
  const note = { jsonrpc: "2.0", method: "notifications/initialized" };
  const accepted = await post(url, note);
  expect(accepted.status).toBe(202);
  expect(await accepted.text()).toBe("");
  const ok = { jsonrpc: "2.0", id: 1, result: {} };
  expect(await rpc(url, [ping, note, { ...ping, id: 2 }])).toEqual([ok, { ...ok, id: 2 }]);
});

it("counts body bytes even for a chunked request with no Content-Length", async () => {
  const url = await open();
  const body = JSON.stringify(ping).padEnd(1024 * 1024);
  expect((await fetch(url, { method: "POST", body })).status).toBe(200);
  const req = request(url, { method: "POST" });
  const reply = once(req, "response");
  req.write(body);
  req.end(" ");
  const [res] = await reply;
  res.resume();
  expect(res.statusCode).toBe(413);
});

it("refuses invalid UTF-8 even inside an otherwise valid JSON string", async () => {
  const body = Buffer.from(JSON.stringify({ ...ping, id: "X" }));
  body[body.indexOf("X")] = 0xff;
  const response = await fetch(await open(), { method: "POST", body });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ id: null, error: { code: -32700 } });
});

it("queues shutdown behind an in-flight bind and closes the port it opened", async () => {
  const listen = vi.spyOn(Server.prototype, "listen");
  const opening = configureLocalApps({ access: "read" });
  await Promise.resolve();
  expect(listen).toHaveBeenCalledOnce();
  const stopping = stopLocalApps();
  const { state, port } = await opening;
  expect(state).toBe("listening");
  await stopping;
  expect(await address()).toBeNull();
  await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
});

it("closes the port when turned off and keeps the address key through a restart", async () => {
  const url = await open();
  await set("off");
  await expect(post(url)).rejects.toThrow();
  expect(await address()).toBeNull();
  vi.stubEnv("DEUS_LOCAL_APPS_PORT", new URL(url).port);
  expect(await open("operate")).toBe(url);
  await stopLocalApps();
  await configureLocalApps();
  expect(await address()).toBe(url);
  expect((await post(url)).status).toBe(200);
});

it("returns no address if the listener is up but the stored key is missing", async () => {
  const url = await open();
  saveSetting("local_apps", { access: "read" });
  expect(await address()).toBeNull();
  expect((await post(url)).status).toBe(404);
});

it("retires the old key immediately after reset without changing access or port", async () => {
  const url = await open();
  await run(api.resetLocalAppsAddress, {});
  expect((await post(url)).status).toBe(404);
  const next = await address();
  expect(new URL(next!).origin).toBe(new URL(url).origin);
  expect((await post(next!)).status).toBe(200);
  expect((await state()).access).toBe("read");
});

it("reports a taken port on enable and startup and retries only on a change or restart", async () => {
  const blocker = createServer().listen(0, "127.0.0.1");
  onTestFinished(() => {
    blocker.close();
  });
  await once(blocker, "listening");
  const held = blocker.address();
  if (!held || typeof held === "string") throw new Error("Missing port");
  const { port } = held;
  vi.stubEnv("DEUS_LOCAL_APPS_PORT", String(port));
  const busy = { state: "unavailable", access: "read", port };
  expect(await set("read")).toEqual(busy);
  expect(await state()).toEqual(busy);
  await configureLocalApps();
  expect(await state()).toEqual(busy);
  blocker.close();
  await once(blocker, "close");
  expect(await address()).toBeNull();
  expect(await state()).toEqual(busy);
  await set("operate");
  expect(await state()).toEqual({ state: "listening", access: "operate", port });
});

it("keeps the setting and warns once per failed bind, even for errors other than a busy port", async () => {
  const error = Object.assign(new Error("Permission denied"), { code: "EACCES" });
  vi.spyOn(Server.prototype, "listen").mockImplementation(() => {
    throw error;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await set("operate");
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), error);
  warn.mockClear();
  await configureLocalApps();
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), error);
  expect(await state()).toEqual({ access: "operate", state: "unavailable", port: 0 });
  expect(await address()).toBeNull();
});

it("refuses a write in read, allows feedback, and speaks as Local app at both levels", async () => {
  const url = await open();
  expect(await rpc(url, rename)).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringMatching(/^refused \(access\)/) }] },
  });
  expect(title()).toBe("Draft");
  const who = async () => JSON.stringify(await rpc(url, tool("whoami")));
  expect(await who()).toContain("Local app");
  expect(await who()).toContain("access: read");
  const sent = vi.spyOn(feedback, "sendFeedback").mockResolvedValue({ threadId: "feedback" });
  await rpc(
    url,
    tool("send_feedback", { message: "This is a test of the feedback tool in read mode." })
  );
  expect(sent).toHaveBeenCalledOnce();
  await set("operate");
  expect(await who()).toContain("access: operate");
  await rpc(url, rename);
  expect(title()).toBe("Published");
});

it("attributes the start and its message to the same assistant", async () => {
  const url = await open("operate");
  const sent = vi.spyOn(turns, "sendMessage").mockResolvedValue({ turnId: "turn" });
  const origin = { kind: "assistant", id: "local-app", name: "Local app" };
  const args = { project: "Shop", workspace: "shop", message: "Review the change", wait: 0 };
  const reply = await rpc(url, tool("start_session", args));
  expect(reply).toMatchObject({
    result: { content: [{ text: expect.stringContaining("started ") }] },
  });
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ content: args.message }), origin);
  expect(db.prepare("SELECT started_by FROM sessions WHERE id!='s'").pluck().get()).toBe(
    JSON.stringify(origin)
  );
});

// Wait for the server to observe the disconnect before finishing setup or a wait.
async function abandonWhileWaiting(message: unknown) {
  const listen = vi.spyOn(Server.prototype, "listen");
  const url = await open("operate");
  const received = once(listen.mock.results[0].value, "request");
  const subscribed = vi.spyOn(operatorHost(), "onChange");
  const controller = new AbortController();
  const pending = post(url, message, controller.signal).catch(() => null);
  const [, response] = await received;
  await vi.waitFor(() => expect(subscribed).toHaveBeenCalled());
  const closed = once(response, "close");
  controller.abort();
  await closed;
  expect(await pending).toBeNull();
}

it.each([
  ["disconnect", null],
  ["read", READ_ONLY],
  ["off", "Access for apps on this computer is off."],
  ["reset", "This address was turned off or replaced."],
  ["off then on", "This address was turned off or replaced."],
] as const)("checks the address when a held first task is ready after %s", async (end, refusal) => {
  const sent = vi.spyOn(turns, "sendMessage").mockResolvedValue({ turnId: "turn" });
  vi.spyOn(setup, "createLocalWorkspace").mockImplementationOnce(async () => {
    db.exec(`INSERT INTO workspaces(id,repository_id,slug,first_session_id)
             VALUES ('new','r','next','first')`);
    return { workspaceId: "new", firstSessionId: "first" };
  });
  const args = {
    project: "Shop",
    message: "Review",
    title: "Changes",
    wait: end === "disconnect" ? 90 : 0,
  };
  const start = tool("start_session", args);
  if (end === "disconnect") {
    await abandonWhileWaiting(start);
  } else {
    const url = await open("operate");
    expect(JSON.stringify(await rpc(url, start))).toContain("setting up");
    if (end === "reset") await run(api.resetLocalAppsAddress, {});
    else if (end === "off then on") {
      vi.stubEnv("DEUS_LOCAL_APPS_PORT", new URL(url).port);
      await set("off");
      expect(await open("operate")).toBe(url);
    } else await set(end);
  }
  db.exec(`INSERT INTO sessions(id,workspace_id) VALUES ('first','new');
           UPDATE workspaces SET state='ready',current_session_id='first' WHERE id='new'`);
  invalidate(["workspaces"]);
  if (!refusal) {
    expect(sent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "first", content: "Review" }),
      expect.objectContaining({ name: "Local app" })
    );
    return;
  }
  expect(sent).not.toHaveBeenCalled();
  expect(
    db.prepare("SELECT title,status,error_message FROM sessions WHERE id='first'").get()
  ).toEqual({
    title: null,
    status: "error",
    error_message: expect.stringContaining(refusal),
  });
});

it("a batch cannot gain access between its read and its write", async () => {
  const url = await open();
  const host = operatorHost();
  vi.spyOn(host, "describe").mockImplementationOnce(async () => {
    await set("operate");
    return "read";
  });
  const replies = await rpc(url, [tool("whoami"), rename]);
  expect(replies).toMatchObject([{}, { result: { isError: true } }]);
  expect((await state()).access).toBe("operate");
  expect(title()).toBe("Draft");
});

it("checks again at the write when access drops during a tool call", async () => {
  const url = await open("operate");
  const operator = theOperator();
  const find = operator.find;
  vi.spyOn(operator, "find").mockImplementationOnce(async (...args) => {
    const entry = await find(...args);
    await set("read");
    return entry;
  });
  expect(await rpc(url, rename)).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining("refused (access)") }] },
  });
  expect(title()).toBe("Draft");
});

it("keeps the full 90-second wait cap", async () => {
  await open();
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const wait = answerMcp(tool("wait_for_sessions", { wait: 180 }), {
    caller: { kind: "local-app", admittedAs: "read", revoked: new AbortController().signal },
  });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(JSON.stringify(await wait)).toContain("waited 90s, the per-call wait limit");
});

it("keeps waiting after disconnect and makes the batch's later write", async () => {
  const calls = vi.spyOn(theOperator(), "call");
  await abandonWhileWaiting([tool("wait_for_sessions", { wait: 90 }), rename]);
  expect(calls).toHaveBeenCalledOnce();
  db.exec("UPDATE sessions SET status='error', error_message='Failed' WHERE id='s'");
  invalidate(["sessions"], { sessionIds: ["s"] });
  await vi.waitFor(() => expect(title()).toBe("Published"));
});

it.each(["off", "reset"])("wakes a wait on %s and skips the batch's write", async (end) => {
  const url = await open("operate");
  const subscribed = vi.spyOn(operatorHost(), "onChange");
  const calls = vi.spyOn(theOperator(), "call");
  const pending = post(url, [tool("wait_for_sessions", { wait: 90 }), rename]).catch(() => null);
  await vi.waitFor(() => expect(subscribed).toHaveBeenCalledOnce());
  const caller = calls.mock.calls[0][2];
  expect(caller).toMatchObject({ kind: "external", speaksAs: "assistant", name: "Local app" });
  expect(caller).not.toHaveProperty("endsAt");
  if (end === "off") await set("off");
  else await run(api.resetLocalAppsAddress, {});
  await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
  expect(caller.signal?.aborted).toBe(true);
  expect(await calls.mock.results[0].value).toContain("caller gave up the wait");
  await expect(calls.mock.results[1].value).rejects.toThrow("The call ended");
  if (end === "off") expect(await pending).toBeNull();
  else await pending;
  expect(title()).toBe("Draft");
});

it("counts all local apps as one client across batches, access changes and resets", async () => {
  const url = await open();
  const batch = Array.from({ length: 20 }, (_, i) => tool("whoami", {}, i));
  for (let i = 0; i < 6; i++)
    expect(JSON.stringify(await rpc(url, batch))).not.toContain("isError");
  await set("operate");
  await run(api.resetLocalAppsAddress, {});
  expect(await rpc((await address())!, rename)).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining("refused (limit_rate)") }] },
  });
  expect(title()).toBe("Draft");
});
