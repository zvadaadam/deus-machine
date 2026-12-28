// Manual local bench (spends model usage on the CLI's own login) against a fixture Mac with the board over loopback MCP (no Docker, relay or cloud).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { connectBackend } from "../lib/operations.mjs";
import { startBoardHost } from "../remote-access/lab.mjs";
import { until } from "../remote-access/stack.mjs";
import { ask, configure, models, READ_PROMPT, selectModels, WRITE_PROMPT } from "./cli.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const selected = process.argv[2];
const prompt = process.argv.slice(3).join(" ").trim();
assert(!selected || models.includes(selected), "Expected haiku, sonnet or codex");

const EXPECTED_REPLY = "Streaming word1 word2 word3 done.";
const READ_TOOLS = new Set([
  "whoami",
  "list_sessions",
  "read_session",
  "wait_for_sessions",
  "list_models",
  "read_queue",
  "read_changes",
  "read_pull_requests",
]);

let interrupted = false;
let child;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    interrupted = true;
    process.exitCode = 1;
    child?.kill("SIGKILL");
  });
}

async function runChecks(mac, fixture, draft, options, enabled) {
  const release = { sessionId: fixture.boardChatId };
  const title = async (sessionId) => (await mac.read("session", { sessionId })).title;
  const status = async () => (await mac.read("session", release)).status;
  const messages = async () => (await mac.read("messages", release)).messages;
  const reset = async () => {
    await mac.write("updateSessionTitle", { sessionId: draft.id, title: "Draft notes" });
    await until(async () => (await status()) === "idle");
    return (await messages()).at(-1).seq;
  };

  for (const model of enabled) {
    if (interrupted) return;
    // Check 1: Read
    await mac.write("setLocalAppsAccess", { access: "read" });
    let previous = await reset();
    if (interrupted) return;
    let result = await ask(options, model, READ_PROMPT, { onChild: (c) => (child = c) });
    await until(async () => (await status()) === "idle", 25_000, "chat settled");
    let fresh = (await messages()).filter((m) => m.seq > previous);
    const unchanged =
      !fresh.length &&
      (await title(draft.id)) === "Draft notes" &&
      (await title(release.sessionId)) === "Release room";
    const disallowed = result.calls.filter((name) => !READ_TOOLS.has(name));
    const readPass =
      result.ok &&
      unchanged &&
      !disallowed.length &&
      result.calls.includes("list_sessions") &&
      [fixture.serverName, "Draft notes", "Release room"].every((s) => result.answer.includes(s));
    if (!readPass) process.exitCode = 1;
    console.log(
      `${readPass ? "PASS" : "FAIL"}: READ ${model} ${result.ms}ms (exit ${result.exit}) ${result.calls.join(", ")}${disallowed.length ? ` (disallowed write: ${disallowed.join(", ")})` : ""}`
    );
    console.log(JSON.stringify({ answer: result.answer, errors: result.errors }));

    if (interrupted) return;
    // Check 2: Write
    await mac.write("setLocalAppsAccess", { access: "operate" });
    previous = await reset();
    if (interrupted) return;
    result = await ask(options, model, WRITE_PROMPT, { onChild: (c) => (child = c) });
    await until(async () => (await status()) === "idle", 25_000, "chat settled");
    fresh = (await messages()).filter((m) => m.seq > previous);
    const sent = fresh.filter((m) => m.role === "user");
    const asked =
      sent.length === 1 &&
      sent[0].origin?.kind === "assistant" &&
      sent[0].origin.name === "Local app" &&
      sent[0].parts.some((p) => p.text === "Stream 3 words every 50 ms");
    const replied = fresh.some(
      (m) => m.role === "assistant" && m.parts.some((p) => p.text === EXPECTED_REPLY)
    );
    const writePass =
      result.ok &&
      (await title(draft.id)) === "Ready for review" &&
      (await title(release.sessionId)) === "Release room" &&
      asked &&
      replied &&
      result.calls.indexOf("rename") >= 0 &&
      result.calls.indexOf("rename") < result.calls.indexOf("send_message") &&
      result.answer.includes(EXPECTED_REPLY);
    if (!writePass) process.exitCode = 1;
    console.log(
      `${writePass ? "PASS" : "FAIL"}: WRITE ${model} ${result.ms}ms (exit ${result.exit}) ${result.calls.join(", ")}`
    );
    console.log(
      JSON.stringify({ answer: result.answer, errors: result.errors, receipt: result.receipt })
    );
  }
}

async function runPrompt(model, options) {
  if (interrupted) return;
  const result = await ask(options, model, prompt, { onChild: (c) => (child = c) });
  if (!result.ok) process.exitCode = 1;
  console.log(`PROMPT ${model} ${result.ms}ms (exit ${result.exit})`);
  console.log("Tools:");
  if (!result.calls.length) console.log("  (none)");
  for (let i = 0; i < result.calls.length; i++) {
    const entry = result.results[i];
    const preview = (entry?.text ?? "").slice(0, 300).replaceAll("\n", "\\n");
    console.log(`  ${i + 1}. ${result.calls[i]}${entry?.failed ? " [error]" : ""}`);
    console.log(`     ${preview}`);
  }
  console.log("Answer:");
  console.log(result.answer);
}

async function run(folder) {
  const startedAt = Date.now();
  const options = configure(folder, { auth: false });
  options.cwd = path.join(folder, "empty");
  mkdirSync(path.join(options.cwd, ".git"), { recursive: true });
  const enabled = selectModels(selected, options);
  if (!enabled.length) return;

  const directory = mkdtempSync(path.join(folder, "host-"));
  let fixture, mac;
  try {
    fixture = await startBoardHost({ root, directory });
    mac = await connectBackend(fixture.host.url);
    await mac.write("setLocalAppsAccess", { access: prompt ? "operate" : "read" });
    const address = await mac.read("localAppsAddress");
    assert.ok(address, "Fixture Mac did not open its local MCP address");
    options.pointAt(address);
    const rooms = (await mac.read("workspaces")).flatMap((g) => g.workspaces);
    const workspaceId = rooms.find((w) => w.slug === "report-check").id;
    const [draft] = await mac.read("sessions", { workspaceId });
    await mac.write("updateSessionTitle", { sessionId: draft.id, title: "Draft notes" });
    console.log(`Ready in ${Date.now() - startedAt}ms (${new URL(address).origin})`);

    if (prompt) await runPrompt(enabled[0], options);
    else await runChecks(mac, fixture, draft, options, enabled);
  } finally {
    child?.kill("SIGKILL");
    mac?.close();
    await fixture?.close();
  }
}

const tmp = path.join(root, ".context/tmp");
mkdirSync(tmp, { recursive: true });
const folder = mkdtempSync(path.join(tmp, "assistant-local-"));
try {
  await run(folder);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
