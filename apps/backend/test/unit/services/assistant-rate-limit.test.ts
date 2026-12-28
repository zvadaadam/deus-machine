// The call limit belongs to an assistant across MCP requests, including batches.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Caller } from "../../../src/api/registry";
import { closeDatabase, initDatabase } from "../../../src/lib/database";
import * as accountSession from "../../../src/services/account-session";
import { _resetOperator, answerMcp, theOperator } from "../../../src/services/operator";
import * as machines from "../../../src/services/remote-machine.service";
import { ASSISTANT_HOST, assistantCaller } from "../../helpers";

vi.hoisted(() => {
  vi.stubEnv("DATABASE_PATH", " "); // SQLite in memory.
});

const alpha = assistantCaller("operate", "alpha");
const toolCall = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "whoami", arguments: {} },
});
type Reply = { result: { content: { text: string }[]; isError?: boolean } };
const call = (caller: Caller, id: number) => answerMcp(toolCall(id), { caller }) as Promise<Reply>;

async function accept(caller: Caller, count: number) {
  for (let id = 1; id <= count; id++) {
    expect((await call(caller, id)).result.isError).toBeFalsy();
  }
}

beforeAll(() => {
  const db = initDatabase();
  for (const id of ["alpha", "beta"]) {
    db.prepare(
      `INSERT INTO assistants (client_id, account_id, machine_id, name, access, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, 'operate', 1, 1)`
    ).run(id, ASSISTANT_HOST.accountId, ASSISTANT_HOST.machineId, id);
  }
});

beforeEach(() => {
  // Control the rate limit's clock and let MCP yield between calls with setImmediate.
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(accountSession, "currentAccountSession").mockReturnValue({
    accountId: ASSISTANT_HOST.accountId,
    cloudUrl: "https://cloud.test",
    sessionToken: "test",
  });
  vi.spyOn(machines, "getMachineId").mockReturnValue(ASSISTANT_HOST.machineId);
});

afterEach(() => {
  _resetOperator();
  vi.useRealTimers();
});

afterAll(() => {
  closeDatabase();
  vi.unstubAllEnvs();
});

it("refuses call 121 before running it and counts down to one minute from the first call", async () => {
  const run = vi.spyOn(theOperator(), "call");
  await accept(alpha, 120);
  vi.advanceTimersByTime(15_000);
  vi.mocked(accountSession.currentAccountSession).mockClear();
  const refused = await call(alpha, 121);
  expect(accountSession.currentAccountSession).not.toHaveBeenCalled();
  expect(refused.result.isError).toBe(true);
  expect(refused.result.content[0].text).toBe(
    "refused (limit_rate): You made 120 calls in the last minute (the limit). Nothing was done. Try again in 45s."
  );
  vi.advanceTimersByTime(44_500);
  expect((await call(alpha, 122)).result.content[0].text).toContain("Try again in 1s.");
  expect(run).toHaveBeenCalledTimes(120);
  vi.advanceTimersByTime(500);
  expect((await call(alpha, 123)).result.isError).toBeFalsy();
  expect(run).toHaveBeenCalledTimes(121);
});

it("counts a refused first call and starts the minute there even as more calls arrive", async () => {
  const first = await call(assistantCaller("pending", "alpha"), 1);
  expect(first.result.content[0].text).toContain("refused (access)");
  vi.advanceTimersByTime(20_000);
  await accept(alpha, 59);
  vi.advanceTimersByTime(20_000);
  await accept(alpha, 60);
  vi.advanceTimersByTime(19_000);
  expect((await call(alpha, 121)).result.content[0].text).toContain(
    "Nothing was done. Try again in 1s."
  );
  vi.advanceTimersByTime(2_000);
  expect((await call(alpha, 122)).result.isError).toBeFalsy();
});

it("counts by client, across connections and changes of access", async () => {
  await accept(alpha, 120);
  expect((await call(assistantCaller("read", "alpha"), 1)).result.isError).toBe(true);
  await accept(assistantCaller("operate", "beta"), 1);
});

it("counts each call in a batch and runs only the five left in this minute", async () => {
  const run = vi.spyOn(theOperator(), "call");
  await accept(alpha, 115);
  const batch = Array.from({ length: 20 }, (_, i) => toolCall(116 + i));
  const replies = (await answerMcp(batch, { caller: alpha })) as Reply[];
  expect(replies).toHaveLength(20);
  expect(replies.slice(0, 5).every((r) => !r.result.isError)).toBe(true);
  for (const { result } of replies.slice(5)) {
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^refused \(limit_rate\).*Try again in 60s\.$/);
  }
  expect(run).toHaveBeenCalledTimes(120);
});

it("leaves the window, paired devices and MCP discovery outside the limit", async () => {
  await accept({ kind: "window" }, 121);
  await accept({ kind: "relay-device", deviceId: "dev-1" }, 121);
  await accept({ kind: "local-device", deviceId: "dev-2" }, 121);
  for (const method of ["initialize", "tools/list", "ping"]) {
    await answerMcp({ jsonrpc: "2.0", id: 1, method }, { caller: alpha });
  }
  await accept(alpha, 120);
  expect((await call(alpha, 121)).result.isError).toBe(true);
});
