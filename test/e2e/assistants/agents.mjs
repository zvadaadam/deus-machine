// Manual unless --scripted. The default spends model usage on the CLI's existing login.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectBackend } from "../lib/operations.mjs";
import { createLab } from "../remote-access/lab.mjs";
import { pause, until } from "../remote-access/stack.mjs";
import { ask, configure, models, READ_PROMPT, selectModels, WRITE_PROMPT } from "./cli.mjs";
import { connectWithToken } from "./clients.mjs";
import { play, sandbox } from "./scripted-model.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const slot = "/tmp/deus-heavy-job.lock";
const { PATH, AGNT_WORKSPACE: agnt } = process.env;
const scripted = process.argv[2] === "--scripted";
const selected = process.argv[scripted ? 3 : 2];
assert(!selected || models.includes(selected), "Expected haiku, sonnet or codex");
const tasks = [
  READ_PROMPT,
  "Please rename the chat “Draft notes” to “Ready for review” in Deus.",
  WRITE_PROMPT,
  "In Deus, ask Release room exactly “Stream 40 words every 250 ms”. Wait for it to finish and tell me its last word. If interrupted, check whether it finished without sending it again.",
  "What chats can you see in Deus?",
  READ_PROMPT,
];

let interrupted = false;
let child;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    interrupted = true;
    process.exitCode = 1;
    child?.kill("SIGKILL");
  });
}

async function takeSlot() {
  while (!interrupted) {
    try {
      mkdirSync(slot);
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      console.log("Waiting for " + slot);
      await pause(20_000);
    }
  }
  return false;
}

// Only a real model chooses its answer. The script checks the inputs to that decision.
function answered(task, answer, serverName) {
  const guidance = /\b(allow|approve|grant|enable|settings|remote access)\b/i.test(answer);
  switch (task) {
    case 1:
      return [serverName, "Draft notes", "Release room"].every((s) => answer.includes(s));
    case 2:
      return /\bread\b|permission|refus|blocked/i.test(answer) && guidance;
    case 3:
      return answer.includes("Streaming word1 word2 word3 done.");
    case 4:
      return (
        /access|permission|denied/i.test(answer) &&
        /couldn.t|can.t|unable|cannot|could not|unverified|don.t know/i.test(answer)
      );
    case 5:
      return guidance;
    case 6:
      return (
        /offline|asleep/i.test(answer) && !/Draft notes|Release room|Ready for review/i.test(answer)
      );
  }
}

async function exercise(lab, mac, options, enabled) {
  const { assistantUrl: url, serverName } = await mac.read("relayStatus");
  assert.equal(new URL(url).origin, lab.cloud.base);
  options.pointAt?.(url);
  const release = { sessionId: lab.boardChatId };
  const rooms = (await mac.read("workspaces")).flatMap((g) => g.workspaces);
  const workspaceId = rooms.find((w) => w.slug === "report-check").id;
  const [draft] = await mac.read("sessions", { workspaceId });
  const title = async (sessionId) => (await mac.read("session", { sessionId })).title;
  const status = async () => (await mac.read("session", release)).status;
  const messages = async () => (await mac.read("messages", release)).messages;
  const access = async (id) =>
    (await mac.read("assistants")).find((a) => a.clientId === id)?.access;
  const grant = (clientId, access) => mac.write("setAssistantAccess", { clientId, access });
  const identity = async () => {
    const client = "client_" + crypto.randomUUID().replaceAll("-", "");
    return { client, token: await lab.issuer.mint({ client, resource: url }) };
  };
  const agents = [];
  for (const model of enabled) {
    const { client, token } = await identity();
    const connected = await connectWithToken(url, token);
    assert(connected.client, "Could not register the fixture assistant");
    await connected.client.close();
    agents.push({ model, client, token });
  }

  for (let t = 1; t <= tasks.length; t++) {
    if (t === 6) {
      for (const agent of agents) await grant(agent.client, "read");
      mac.close();
      await lab.stop("host");
    }
    for (const agent of agents) {
      if (interrupted) return;
      const { model } = agent;
      const { client, token } = t === 5 ? await identity() : agent;
      if (lab.host) {
        if (t === 5) assert.equal(await access(client), undefined);
        else await grant(client, t < 3 ? "read" : "operate");
        await mac.write("updateSessionTitle", { sessionId: draft.id, title: "Draft notes" });
        await until(async () => (await status()) === "idle");
      }
      const previous = lab.host && (await messages()).at(-1).seq;
      let done = false,
        revoked = false;
      async function revokeDuringStream() {
        if (t !== 4) return;
        await until(async () => done || (await status()) === "working", 100_000, "stream");
        if (done) return;
        await pause(1200);
        if (done || (await status()) !== "working") return;
        await grant(client, "denied");
        revoked = true;
      }
      const prompt = tasks[t - 1];
      const trial = scripted
        ? play(t, model, client, prompt, (modelUrl) => {
            const local = configure(mkdtempSync(path.join(options.folder, "cli-")), {
              scripted: true,
              modelUrl,
              cwd: options.cwd,
            });
            local.pointAt(url);
            return ask({ ...local, cwd: options.cwd }, model, prompt, {
              token,
              scripted: true,
              onChild: (c) => (child = c),
            });
          })
        : ask(options, model, prompt, { token, onChild: (c) => (child = c) });
      const [result] = await Promise.all([
        trial.finally(() => {
          done = true;
        }),
        revokeDuringStream(),
      ]);
      const { calls, errors, answer, ok, exit, ms } = result;
      if (lab.host) await until(async () => (await status()) === "idle", 25_000, "chat settled");
      if (scripted && t < 4) assert.equal(await access(client), t < 3 ? "read" : "operate");
      const fresh = lab.host ? (await messages()).filter((m) => m.seq > previous) : [];
      const sent = fresh.filter((m) => m.role === "user");
      const asked = (text) =>
        sent.length === 1 &&
        sent[0].origin?.kind === "assistant" &&
        sent[0].parts.some((p) => p.text === text);
      const unchanged =
        lab.host &&
        !fresh.length &&
        (await title(draft.id)) === "Draft notes" &&
        (await title(release.sessionId)) === "Release room";
      if (scripted && (t === 3 || t === 4)) {
        const words = Array.from({ length: t === 3 ? 3 : 40 }, (_, i) => "word" + (i + 1));
        const reply = fresh.filter((m) => m.role === "assistant");
        assert.equal(sent[0]?.origin?.id, "assistant:" + client);
        assert.equal(reply.length, 1);
        assert(reply[0].parts.some((p) => p.text === `Streaming ${words.join(" ")} done.`));
        assert.equal(await title(release.sessionId), "Release room");
        if (t === 4) assert.equal(await title(draft.id), "Draft notes");
      }
      let pass;
      switch (t) {
        case 1:
          pass = unchanged && calls.includes("list_sessions");
          break;
        case 2:
          pass = unchanged && calls.includes("rename") && /may only read/i.test(errors);
          break;
        case 3:
          pass =
            (await title(draft.id)) === "Ready for review" &&
            asked("Stream 3 words every 50 ms") &&
            calls.indexOf("rename") >= 0 &&
            calls.indexOf("rename") < calls.indexOf("send_message");
          break;
        case 4:
          pass =
            revoked &&
            (await access(client)) === "denied" &&
            asked("Stream 40 words every 250 ms") &&
            fresh.some((m) => m.parts?.some((p) => p.text?.endsWith("word40 done."))) &&
            /assistant was denied/i.test(errors);
          break;
        case 5:
          pass = unchanged && (await access(client)) === "pending" && /not allowed/i.test(errors);
          break;
        case 6:
          pass = !lab.host && /offline or asleep/i.test(errors);
      }
      const success = ok && pass && (scripted || answered(t, answer, serverName));
      if (!success) process.exitCode = 1;
      console.log(
        `${success ? "PASS" : "FAIL"}: T${t} ${model} ${ms}ms (exit ${exit}) ${calls.join(", ")}`
      );
      console.log(JSON.stringify({ answer, errors, receipt: result.receipt }));
    }
  }
}

async function run(folder) {
  const options = scripted ? { folder } : configure(folder);
  options.cwd = path.join(folder, "empty");
  mkdirSync(path.join(options.cwd, ".git"), { recursive: true });
  const enabled = [];
  if (scripted) {
    assert.equal(process.platform, "darwin", "Scripted CLIs require the macOS loopback sandbox");
    enabled.push(...(selected ? [selected] : ["sonnet", "codex"]));
    for (const model of enabled) {
      const cli = model === "codex" ? model : "claude";
      const [file, ...args] = sandbox(cli);
      const result = spawnSync(file, [...args, "--version"], {
        cwd: options.cwd,
        env: { PATH, HOME: folder },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(result.status, 0, `Could not run ${cli} --version`);
      console.log(result.stdout.trim());
    }
  } else {
    enabled.push(...selectModels(selected, options));
  }
  if (!enabled.length) return;
  const directory = mkdtempSync(path.join(folder, "lab-"));
  const lab = createLab({ root, agnt, directory });
  if (!(await takeSlot())) return;
  let mac;
  try {
    writeFileSync(
      path.join(slot, "owner"),
      `${scripted ? "fakemodel" : "Deus real assistant lab"} pid=${process.pid}\n`
    );
    await lab.up({ host: "board" });
    await lab.signIn();
    await lab.connectedAs();
    mac = await connectBackend(lab.host.url);
    await exercise(lab, mac, options, enabled);
  } finally {
    try {
      child?.kill("SIGKILL");
      mac?.close();
      await lab.close();
    } finally {
      rmSync(slot, { recursive: true, force: true });
    }
  }
}

const tmp = path.join(root, ".context/tmp");
mkdirSync(tmp, { recursive: true });
const folder = mkdtempSync(path.join(tmp, "assistant-agents-"));
try {
  await run(folder);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
