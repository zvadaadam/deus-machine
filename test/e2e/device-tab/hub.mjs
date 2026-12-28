/* global Bun */
// Stands in for expo-device-hub, which the backend starts with Bun. It has the same addresses and
// frames, and the picture comes from a page (phone.html) in place of a simulator.
import { execFile } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const simctl = async (...args) => (await exec("xcrun", ["simctl", ...args])).stdout;
const token = crypto.randomUUID();
const sim = "/vendor/serve-sim";
const encoder = new TextEncoder();
const frame = (tag, value) =>
  new Uint8Array([tag, ...(value ? encoder.encode(JSON.stringify(value)) : [])]);
const ok = Response.json;

/** What a simulator's page and its viewers have open here. */
const phones = new Map();
function phoneOf(udid) {
  if (!phones.has(udid))
    phones.set(udid, {
      page: null,
      started: false,
      viewers: new Set(),
      apps: new Set(),
      asked: [],
    });
  return phones.get(udid);
}
function ask(phone, question) {
  if (!phone.page) return null;
  phone.page.send(JSON.stringify({ ...question, id: phone.asked.length }));
  return new Promise((resolve) => phone.asked.push(resolve));
}

function retire(phone) {
  phone.started = false;
  phone.page?.close();
  for (const viewer of phone.viewers) viewer.close();
}

async function simulators() {
  const { devices } = JSON.parse(await simctl("list", "devices", "available", "-j"));
  return (
    Object.entries(devices)
      .flatMap(([runtime, rows]) => rows.map((row) => ({ ...row, runtime })))
      // The hub does not know a simulator that has never been on.
      .filter(({ boots }) => boots)
      .map(({ udid: id, name, runtime, state }) => ({
        id,
        name,
        version: runtime.replace(/.*iOS-/, "iOS ").replace("-", "."),
        platform: "ios",
        booted: state === "Booted",
        physical: false,
      }))
  );
}

function events(onOpen) {
  let close;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(":\n\n");
      close = onOpen((value) => controller.enqueue(`data: ${JSON.stringify(value)}\n\n`));
    },
    cancel: () => close(),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** The screen as it was when it was asked for. Like a real simulator’s, the answer takes a while. */
async function readTree(phone) {
  const tree = await ask(phone, { type: "tree" });
  await Bun.sleep(900);
  if (!tree) return ok({ error: "ax_unavailable" }, { status: 503 });
  const node = ({ label, role, frame }) => ({ AXLabel: label, role_description: role, frame });
  const app = { type: "Application", AXLabel: tree.app, frame: { x: 0, y: 0, ...tree.screen } };
  return ok([{ ...app, children: tree.elements.map(node) }]);
}

const routes = {
  "GET /api/devices": async () => {
    if (existsSync(path.join(process.env.DEVICE_TAB_SIMULATORS, "inventory-unavailable")))
      return new Response(null, { status: 503 });
    return ok({ simulators: await simulators(), emulators: [], errors: [] });
  },
  "POST /api/devices/boot": async ({ body }) => {
    await simctl("boot", body.id);
    return ok({ ok: true });
  },
  [`POST ${sim}/grid/api/shutdown`]: async ({ body }) => {
    await simctl("shutdown", body.udid);
    retire(phoneOf(body.udid));
    return ok({ ok: true });
  },
  [`POST ${sim}/grid/api/start`]: ({ body }) => {
    phoneOf(body.udid).started = true;
    return ok({ ok: true });
  },
  [`GET ${sim}/grid/api`]: () => ok({ devices: [] }),
  [`GET ${sim}/api`]: async ({ udid, phone, origin }) => {
    // serve-sim discovery reaps stopped sessions. Model a stale boot cache
    // until the viewer detaches, so video loss cannot cause the first detection.
    if (phone.started && phone.page && !phone.viewers.size) {
      const current = (await simulators()).find((d) => d.id === udid);
      if (current && !current.booted) retire(phone);
    }
    return ok(
      phone.started && phone.page
        ? {
            url: `${origin}${sim}/helper/${udid}`,
            device: udid,
            pid: process.pid,
            basePath: sim,
            proxyHelpers: true,
            inputAdmission: true,
            appStateEndpoint: `${sim}/appstate?device=${udid}`,
            axEndpoint: `${sim}/ax?device=${udid}`,
            gridApiEndpoint: `${sim}/grid/api`,
            streamSettings: { transport: "webrtc", codec: "vp8", iceServers: [] },
          }
        : null
    );
  },
  [`POST ${sim}/webrtc/offer`]: async ({ phone, body }) => {
    const answer = await ask(phone, { type: "offer", ...body });
    return ok(answer ?? { error: "There is no picture." }, { status: answer ? 200 : 503 });
  },
  [`POST ${sim}/webrtc/close`]: ({ phone, body }) => {
    phone.page?.send(JSON.stringify({ type: "hangUp", sessionId: body.sessionId }));
    return ok({ ok: true });
  },
  [`GET ${sim}/appstate`]: ({ phone }) =>
    events((say) => {
      if (phone.app) say(phone.app);
      phone.apps.add(say);
      return () => phone.apps.delete(say);
    }),
  [`GET ${sim}/ax`]: ({ phone }) => readTree(phone),
  [`POST ${sim}/api/screenshot`]: async ({ phone }) => {
    const picture = Buffer.from(await ask(phone, { type: "screenshot" }), "base64");
    return new Response(picture, { headers: { "content-type": "image/png" } });
  },
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request, server) {
    const url = new URL(request.url);
    const helper = /^\/vendor\/serve-sim\/helper\/([^/]+)(\/.+)$/.exec(url.pathname);
    const udid = helper?.[1] ?? url.searchParams.get("device");
    if (url.pathname === "/phone")
      return server.upgrade(request, { data: { udid, page: true } })
        ? undefined
        : new Response(Bun.file(path.join(import.meta.dir, "phone.html")));
    if (request.headers.get("authorization") !== `Bearer ${token}`)
      return new Response(null, { status: 401 });
    if (url.pathname === `${sim}/helper/ws`) {
      server.upgrade(request, { data: { udid } });
      return;
    }
    const route = routes[`${request.method} ${helper ? sim + helper[2] : url.pathname}`];
    if (!route) return ok({});
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    return route({ udid, phone: phoneOf(udid), body, origin: url.origin });
  },
  websocket: {
    open(socket) {
      const { udid, page } = socket.data;
      const phone = phoneOf(udid);
      if (page) {
        phone.page = socket;
        return;
      }
      phone.viewers.add(socket);
      if (phone.screen) socket.send(frame(0x82, phone.screen));
      socket.send(frame(0x83));
    },
    message(socket, data) {
      const { udid, page } = socket.data;
      const phone = phoneOf(udid);
      if (!page) {
        const input = JSON.parse(new TextDecoder().decode(data.subarray(1)));
        phone.page?.send(
          JSON.stringify({ ...input, tag: data[0], type: "input", kind: input.type })
        );
        return;
      }
      const { type, ...said } = JSON.parse(data);
      if (type === "answer") phone.asked[said.id](said.value);
      if (type === "app") {
        phone.app = said;
        for (const say of phone.apps) say(said);
      }
      if (type === "screen") {
        phone.screen = said;
        for (const viewer of phone.viewers) viewer.send(frame(0x82, said));
      }
      if (type === "overload")
        for (const viewer of phone.viewers) viewer.close(1013, "Simulator input queue full");
    },
    close(socket) {
      const phone = phoneOf(socket.data.udid);
      phone.viewers.delete(socket);
      if (phone.page !== socket) return;
      phone.page = null;
      for (const answer of phone.asked) answer(null);
    },
  },
});

const state = path.join(process.env.EXPO_DEVICE_HUB_STATE_DIR, `server-${server.port}.json`);
const { port } = server;
writeFileSync(
  `${state}.new`,
  JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}`, token }),
  { mode: 0o600 }
);
renameSync(`${state}.new`, state);
