import { expect, it } from "vitest";
import {
  assistantTurnContent,
  staysAtEnd,
  turnFold,
} from "@/features/session/lib/assistantTurnContent";
import { requestedStep, failedServer, failedApp } from "@/features/session/lib/personStep";
import { CATALOG } from "@shared/integrations/catalog";
import { composeSnapshot } from "@shared/integrations/compose";
import { TELL_USER } from "@shared/agent-message";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { getTurnFooterData } from "@/features/session/ui/utils/getTurnFooterData";
import { extractChatResources } from "@/features/session/lib/chatResources";
import { buildChatTimeline } from "@/features/session/lib/chatTimeline";
import type { Message } from "@/shared/types";
import type { Part, ToolPart } from "@shared/protocol-types";

const message = { sessionId: "session", messageId: "reply" };
const time = { start: 1, end: 2 };
const done = { status: "completed", input: {}, output: "", time } as const;
const text = (id: string): Part => ({ ...message, type: "text", id, text: id, state: "done" });
const tool = (id: string, overrides: Partial<ToolPart> = {}): ToolPart => ({
  ...message,
  type: "tool",
  id,
  toolCallId: id,
  toolName: "Bash",
  kind: "execute",
  state: done,
  ...overrides,
});
const reasoning: Part = {
  ...message,
  id: "think",
  type: "reasoning",
  text: "Tracing the call",
  state: "done",
};
const shape = (blocks: ReturnType<typeof assistantTurnContent>) =>
  blocks.map((block) =>
    block.type === "activity"
      ? block.parts.map((part) => part.id)
      : block.type === "typing"
        ? "Typing…"
        : block.id
  );

const send = (id: string, words = id) =>
  tool(id, {
    kind: "other",
    toolName: `mcp__${DEUS_TOOLS_SERVER}__${TELL_USER}`,
    mcp: { server: DEUS_TOOLS_SERVER, tool: TELL_USER },
    state: { ...done, input: { message: words }, output: "Message sent." },
  });
const n = text("note"),
  a = text("answer"),
  w = tool("work"),
  b = tool("B"),
  s = send("send");
const question = tool("asking", {
  toolName: "AskUserQuestion",
  state: { status: "in_progress", input: {}, time },
});
const waitingPlan = tool("waiting-plan", {
  toolName: "plan",
  kind: undefined,
  state: { status: "pending", partialInput: "" },
});
const failedCommand = tool("failed-command", {
  state: { status: "failed", input: {}, time, error: "Command failed" },
});
const answered = tool("answered", { toolName: "AskUserQuestion" });
const plan = tool("plan", {
  toolName: "plan",
  kind: "switch_mode",
  state: { ...done, input: { plan: "Publish the notes" }, output: "" },
});
const failed = tool("dismissed", {
  toolName: "ExitPlanMode",
  state: {
    status: "failed",
    input: { plan: "Publish the notes" },
    time,
    error: "The user doesn't want to proceed with this plan.",
  },
});
const picture = tool("picture", {
  state: { ...done, content: [{ type: "image", data: "sample", mimeType: "image/png" }] },
});
const recording = tool("recording", { toolName: "deus_chat_tools.recording_stop" });
it("keeps the final video from recording_status and folds prior progress", () => {
  const stop = tool("stop", {
    toolName: "deus_chat_tools.recording_stop",
    state: { ...done, output: JSON.stringify({ status: "rendering" }) },
  });
  const status = "deus_chat_tools.recording_status";
  const waiting = tool("wait", {
    toolName: status,
    state: {
      ...done,
      output: JSON.stringify({ status: "complete", video: { status: "rendering" } }),
    },
  });
  const result = tool("result", {
    toolName: status,
    state: {
      ...done,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "complete",
            video: { status: "done", outputPath: "/tmp/video.mp4" },
          }),
        },
      ],
    },
  });
  expect([...staysAtEnd([stop, waiting, result, a])]).toEqual(["answer", "result"]);
});

type RowShape = (string | string[])[];
it.each<[string, Part[], RowShape, RowShape, string[]]>([
  ["text only", [a], ["answer"], [], ["answer"]],
  ["tools then text", [w, a], [["work"], "answer"], [["work", "answer"]], ["answer"]],
  [
    "words between tools",
    [w, n, b, a],
    [["work"], "note", ["B"], "answer"],
    [["work", "note", "B", "answer"]],
    ["answer"],
  ],
  [
    "send mid-run",
    [n, s, w, a],
    ["note", "send", ["work"], "answer"],
    ["send", ["work", "answer"]],
    ["answer"],
  ],
  ["a closing send", [w, s], [["work"], "send"], [["work"], "send"], ["send"]],
  ["closing send resets prior prose", [n, s], ["note", "send"], ["send"], ["send"]],
  [
    "consecutive closing sends keep only the latest send",
    [w, send("first-send", "First"), send("second-send", "Second")],
    [["work"], "first-send", "second-send"],
    [["work"], "first-send", "second-send"],
    ["second-send"],
  ],
  [
    "closing send and different final text",
    [w, s, a],
    [["work"], "send", "answer"],
    [["work"], "send"],
    ["answer"],
  ],
  [
    "closing send echoed by two native paragraphs keeps only the send",
    [w, send("echo-send", "note\n\nanswer"), n, reasoning, a],
    [["work"], "echo-send", "note", ["think"], "answer"],
    [["work"], "echo-send", ["note", "think", "answer"]],
    ["echo-send"],
  ],
  [
    "closing send echoed by final text keeps only the send",
    [
      w,
      send("echo-send", "All done."),
      { ...message, type: "text", id: "echo-text", text: "  All done.\n", state: "done" },
    ],
    [["work"], "echo-send", "echo-text"],
    [["work"], "echo-send"],
    ["echo-send"],
  ],
  [
    "text split by reasoning keeps both passages at turn end",
    [w, n, reasoning, a],
    [["work"], "note", ["think"], "answer"],
    [["work", "note", "think", "answer"]],
    ["note", "answer"],
  ],
  [
    "a send before parallel calls",
    [s, w, b],
    ["send", ["work", "B"]],
    ["send", ["work", "B"]],
    ["send"],
  ],
  [
    "a send between parallel calls",
    [w, s, b],
    [["work"], "send", ["B"]],
    [["work"], "send", ["B"]],
    ["send"],
  ],
  [
    "a send after parallel calls",
    [w, b, s],
    [["work", "B"], "send"],
    [["work", "B"], "send"],
    ["send"],
  ],
  [
    "work last with a send",
    [s, n, w],
    ["send", "note", ["work"]],
    ["send", ["note", "work"]],
    ["send"],
  ],
  [
    "work last without a send",
    [n, w, a, b],
    ["note", ["work"], "answer", ["B"]],
    [["note", "work", "answer", "B"]],
    ["answer"],
  ],
  [
    "a waiting card",
    [w, n, question],
    [["work"], "note", "asking"],
    [["work", "note"], "asking"],
    ["note", "asking"],
  ],
  [
    "words following a card",
    [n, question, a],
    ["note", "asking", "answer"],
    ["asking"],
    ["answer", "asking"],
  ],
  [
    "a pending plan without its protocol kind",
    [waitingPlan, a],
    ["waiting-plan", "answer"],
    ["waiting-plan"],
    ["answer", "waiting-plan"],
  ],
  [
    "a failed tool stays inside activity without splitting work",
    [w, failedCommand, b, a],
    [["work", "failed-command", "B"], "answer"],
    [["work", "failed-command", "B", "answer"]],
    ["answer"],
  ],
  ["an answered card", [answered, a], ["answered", "answer"], ["answered"], ["answer"]],
  ["a dismissed plan, with text", [n, failed], ["note", "dismissed"], ["dismissed"], ["note"]],
  [
    "a picture and a recording",
    [n, picture, w, recording],
    ["note", "picture", ["work"], "recording"],
    ["picture", ["work"], "recording"],
    ["note", "picture", "recording"],
  ],
  [
    "stored Codex plan without words",
    [reasoning, plan],
    [["think"], "plan"],
    [["think"], "plan"],
    ["plan"],
  ],
  [
    "dismissed Claude plan without words",
    [answered, failed, w],
    ["answered", "dismissed", ["work"]],
    ["answered", "dismissed", ["work"]],
    ["dismissed"],
  ],
  ["work only", [reasoning, w], [["think", "work"]], [["think", "work"]], []],
])("%s", (_name, parts, plain, condensed, stays) => {
  expect(shape(assistantTurnContent(parts))).toEqual(plain);
  expect(shape(assistantTurnContent(parts, { condensed: true }))).toEqual(condensed);
  expect(staysAtEnd(parts)).toEqual(new Set(stays));
});

it("retains a recorded prose boundary between calls and names an empty live text part as typing", () => {
  const blank = {
    ...message,
    type: "text" as const,
    id: "empty",
    text: "",
    state: "done" as const,
  };
  expect(shape(assistantTurnContent([w, blank, b]))).toEqual([["work"], ["B"]]);
  expect(
    shape(assistantTurnContent([{ ...blank, state: "streaming" }], { condensed: true }))
  ).toEqual(["Typing…"]);
  expect(staysAtEnd([blank])).toEqual(new Set());
  expect(assistantTurnContent([s])[0]).toMatchObject({ type: "text", id: "send", text: "send" });
});

it("anchors condensed work to its first non-word so its disclosure survives settlement", () => {
  const writing = { ...n, type: "text", text: "note", state: "streaming" } as const;
  expect(assistantTurnContent([writing], { condensed: true })).toEqual([
    { type: "typing", id: "note" },
  ]);
  expect(assistantTurnContent([writing, a], { condensed: true })).toEqual([
    { type: "typing", id: "note" },
  ]);
  expect(
    assistantTurnContent([writing, { ...writing, id: "second" }, a], { condensed: true })
  ).toEqual([{ type: "typing", id: "second" }]);
  expect(assistantTurnContent([n], { condensed: true })).toEqual([]);
  const parts = [n, w, a, b, s];
  expect(assistantTurnContent(parts, { condensed: true })[0].id).toBe("work");
  expect(assistantTurnContent(parts)[1].id).toBe("work");
  expect(assistantTurnContent([n, reasoning, w], { condensed: true })[0].id).toBe("think");
});

it.each([question, waitingPlan, recording])("keeps a cancelled $id as a card boundary", (part) => {
  const cancelled = { ...part, state: { status: "cancelled" as const, input: {}, time } };
  expect(shape(assistantTurnContent([w, cancelled, b]))).toEqual([["work"], part.id, ["B"]]);
  expect(staysAtEnd([n, cancelled])).toEqual(new Set(["note"]));
  expect(staysAtEnd([cancelled])).toEqual(new Set([part.id]));
});

it("recognizes media in stored chats and keeps a dismissed plan as a card boundary", () => {
  for (const part of [
    tool("old", {
      toolName: "mcp__deus__recording_stop",
      mcp: { server: "deus", tool: "recording_stop" },
    }),
    tool("screen", { toolName: "BrowserScreenshot" }),
    { ...message, type: "image" as const, id: "image", mimeType: "image/png" },
  ]) {
    expect(staysAtEnd([part, a])).toEqual(new Set([part.id, a.id]));
  }
  expect(assistantTurnContent([w, failed, b]).map((row) => row.id)).toEqual([
    "work",
    "dismissed",
    "B",
  ]);
});

it("ends every steer-split group together and copies the kept words of each through one footer", () => {
  const row = (id: string, role: Message["role"], parts: Part[], seq: number): Message => ({
    id,
    role,
    parts,
    seq,
    session_id: "s",
    turn_id: "turn",
    sent_at: null,
  });
  const first = row("before", "assistant", [n, w, s], 1),
    last = row("after", "assistant", [b, a], 3);
  const messages = [first, row("steer", "user", [text("Adjust the tag")], 2), last];
  for (const ended of [false, true]) {
    const groups = buildChatTimeline(
      messages,
      [],
      !ended,
      [],
      [{ turnId: "turn", startedAt: 1, ...(ended ? { stopReason: "cancelled", endedAt: 90 } : {}) }]
    ).items.filter((item) => item.type === "assistant");
    expect(groups.map((g) => g.ended)).toEqual([ended, ended]);
    expect(groups.map((g) => g.isStreaming)).toEqual([false, !ended]);
    const stretches = groups.map((g) => g.messages.flatMap((message) => message.parts ?? []));
    expect(
      stretches.map((parts) => shape(assistantTurnContent(parts, { condensed: !ended })))
    ).toEqual(
      ended
        ? [
            ["note", ["work"], "send"],
            [["B"], "answer"],
          ]
        : [[["note", "work"], "send"], [["B", "answer"]]]
    );
    expect(stretches.map((group) => staysAtEnd(group))).toEqual([
      new Set(["send"]),
      new Set(["answer"]),
    ]);

    expect(groups[0].footerGroups).toBeUndefined();
    expect(groups[1].footerGroups).toEqual(ended ? [[first], [last]] : undefined);
    if (ended)
      expect(getTurnFooterData(groups[1].footerGroups!, undefined, groups[1].record).copyText).toBe(
        "send\n\nanswer"
      );
  }
});

it("copies the last user-facing message and makes cards from links even in a folded send", () => {
  const link = send("resources", "See [the notes](notes.md) and http://localhost:5173.");
  const parts = [link, w, send("update"), a];
  const row: Message = {
    id: "reply",
    seq: 1,
    session_id: "session",
    role: "assistant",
    sent_at: null,
    parts,
  };
  expect(getTurnFooterData([[row]]).copyText).toBe("answer");
  expect(getTurnFooterData([[{ ...row, parts: [link, w] }]]).copyText).toContain("[the notes]");
  expect(getTurnFooterData([[{ ...row, parts: [w, n, reasoning, a] }]]).copyText).toBe(
    "note\n\nanswer"
  );
  expect(
    getTurnFooterData([
      [
        {
          ...row,
          parts: [
            w,
            send("echo-send", "Ready."),
            reasoning,
            { ...message, type: "text", id: "echo-text", text: " Ready. ", state: "done" },
          ],
        },
      ],
    ]).copyText
  ).toBe("Ready.");
  expect(
    getTurnFooterData([[{ ...row, parts: [send("echo", "note\n\nanswer"), n, reasoning, a] }]])
      .copyText
  ).toBe("note\n\nanswer");
  expect(extractChatResources({ parts, isComplete: true }).map(({ id }) => id)).toEqual([
    "file:notes.md",
    "website:http://localhost:5173/",
  ]);
});

it("shows each run of bot asks as one row from its first call, and only in bubbles", () => {
  const ask = (id: string, status: "pending" | "completed" | "failed" = "completed") =>
    tool(id, {
      kind: "other",
      toolName: `mcp__${DEUS_TOOLS_SERVER}__ask_bot`,
      mcp: { server: DEUS_TOOLS_SERVER, tool: "ask_bot" },
      state:
        status === "completed"
          ? { ...done, input: { bot: id, message: "Look." } }
          : status === "pending"
            ? { status: "in_progress", input: { bot: id, message: "Look." }, time }
            : { status, input: {}, error: "ask_bot takes bot and message.", time },
    });
  const bubbles = (parts: Part[]) => assistantTurnContent(parts, { asks: true });
  // A pending call is in its row from the start, so nothing moves when it completes.
  expect(shape(bubbles([w, ask("reviewer"), ask("tester", "pending")]))).toEqual([
    ["work"],
    "reviewer",
  ]);
  expect(bubbles([w, ask("reviewer"), ask("tester", "pending")])[1]).toMatchObject({
    type: "asks",
    parts: [{ id: "reviewer" }, { id: "tester" }],
  });
  // A failed call stays a card in the work, and anything between two calls starts a new row.
  expect(shape(bubbles([ask("reviewer"), ask("refused", "failed"), ask("tester")]))).toEqual([
    "reviewer",
    ["refused"],
    "tester",
  ]);
  expect(shape(assistantTurnContent([w, ask("reviewer")]))).toEqual([["work", "reviewer"]]);
  const stays = staysAtEnd([ask("reviewer"), ask("refused", "failed")]);
  expect(stays.has("reviewer") && !stays.has("refused")).toBe(true);
});

it("folds a turn that only asked under its Asked line, but never real words", () => {
  const ask = (id: string) =>
    tool(id, {
      kind: "other",
      toolName: `mcp__${DEUS_TOOLS_SERVER}__ask_bot`,
      mcp: { server: DEUS_TOOLS_SERVER, tool: "ask_bot" },
      state: { ...done, input: { bot: id, message: "Look." } },
    });
  const loading = tool("load", { toolName: "ToolSearch", kind: "other" });
  const fold = (parts: Part[]) =>
    turnFold(parts, assistantTurnContent(parts, { asks: true }), staysAtEnd(parts));
  const line = text("I asked them.");
  // One short line, or none: the Asked line is the turn's fold, its words inside.
  expect(fold([loading, ask("docs"), ask("tester"), line])).toBe("asked");
  // Its line is drawn from the asks row, so no row stays: nothing shows until the fold opens.
  expect([...staysAtEnd([ask("docs"), line])]).toEqual([]);
  expect([...staysAtEnd([loading, ask("docs"), ask("tester"), line])]).toEqual([]);
  expect(fold([ask("docs")])).toBe("asked");
  // Real words show: more than one line, or a long one.
  const long: Part = { ...line, id: "long", text: "x".repeat(161) };
  const twoLines: Part = { ...line, id: "two", text: "First.\nSecond." };
  for (const words of [long, twoLines]) {
    // Nothing left to fold: the Asked row and the words both show.
    expect(fold([ask("docs"), words])).toBeUndefined();
    expect(staysAtEnd([ask("docs"), words]).has(words.id)).toBe(true);
  }
  // A mixed turn keeps its Worked fold, its Asked row and its words.
  const mixed = [w, ask("docs"), line];
  expect(fold(mixed)).toBe("worked");
  expect(staysAtEnd(mixed).has(line.id) && staysAtEnd(mixed).has("docs")).toBe(true);
  // Still running: no fold decided yet.
  expect(turnFold(mixed, assistantTurnContent(mixed, { asks: true }), null)).toBeUndefined();
});

it("keeps text parts containing an embedded artifact visible outside Worked at turn end", () => {
  const withArtifact: Part = {
    ...message,
    type: "text",
    id: "artifact-embed",
    text: 'Here is the interactive view:\n\n<artifact id="11111111-1111-4111-8111-111111111111" version="1"></artifact>',
    state: "done",
  };
  const stayed = staysAtEnd([w, withArtifact, b, a]);
  expect(stayed.has(withArtifact.id)).toBe(true);
  expect(stayed.has(a.id)).toBe(true);
});

it("keeps each harness's step outside Worked even without result text", () => {
  const mcp = { server: DEUS_TOOLS_SERVER, tool: "PersonStep" };
  const target = { step: "app", app: "linear" };
  for (const [toolName, input] of [
    [`mcp__${mcp.server}__PersonStep`, target],
    [`${mcp.server}.PersonStep`, { arguments: target }],
    ["call_mcp_tool", { ServerName: mcp.server, ToolName: mcp.tool, Arguments: target }],
  ] as const) {
    const part = tool("step", { toolName, mcp, state: { ...done, input } });
    expect(requestedStep(part)).toEqual(target);
    expect(shape(assistantTurnContent([w, part, a], { asks: true }))).toEqual([
      ["work"],
      "step",
      "answer",
    ]);
    expect(staysAtEnd([w, part, a])).toContain("step");
    expect(requestedStep({ ...part, mcp: { ...mcp, server: "external" } })).toBeUndefined();
    expect(
      requestedStep({ ...part, state: { status: "failed", time, input, error: "Signed in" } })
    ).toBeUndefined();
  }
  const invalid = tool("invalid", {
    mcp,
    state: { ...done, input: { ...target, url: "https://example.org" }, output: "Shown" },
  });
  expect(requestedStep(invalid)).toBeUndefined();
});

it("keeps a failed catalog call only when its own account needs attention", () => {
  const failure = tool("failed", {
    mcp: { server: "deus_linear", tool: "list_issues" },
    state: { status: "failed", input: {}, time, error: "Request failed" },
  });
  const { apps } = composeSnapshot(CATALOG, {
    catalogVersion: CATALOG.version,
    skills: [],
    plugins: [],
    unavailable: {},
    brokered: {},
    cloudTurns: false,
    apps: [
      {
        id: "linear",
        enabled: true,
        connection: null,
        toolCount: null,
        checkedAt: null,
        checkError: null,
      },
    ],
  });
  const server = failedServer(failure)!;
  const app = failedApp(apps, server, "codex-app-server")!;
  expect(app.app.id).toBe("linear");
  expect(failedApp(apps, server, "gemini")).toBeUndefined();
  expect(failedApp([{ ...app, source: "custom" }], server)).toBeUndefined();
  expect(failedApp([{ ...app, readiness: "ready" }], server)).toBeUndefined();
  expect(
    failedApp([{ ...app, readiness: "ready" }], server, "codex-app-server", true)?.app.id
  ).toBe("linear");
  expect(failedApp([{ ...app, readiness: "needs_reauth" }], "linear", "claude-code")).toBeDefined();
  expect(failedServer({ ...failure, state: { ...done, output: "Sign in again" } })).toBeUndefined();
  expect(failedServer(failedCommand)).toBeUndefined();
  const parts = [w, failure, a];
  expect(shape(assistantTurnContent(parts))).toEqual([["work", "failed"], "answer"]);
  expect(staysAtEnd(parts)).not.toContain(failure.id);
  const appSteps = new Map([[failure.id, app.app.id]]);
  expect(assistantTurnContent(parts, { appSteps })[1]).toMatchObject({
    type: "app-failure",
    app: "linear",
    part: failure,
  });
  expect(staysAtEnd(parts, appSteps)).toContain(failure.id);
  const repeated = tool("again", {
    mcp: { server: DEUS_TOOLS_SERVER, tool: "PersonStep" },
    state: { ...done, input: { step: "app", app: "linear" } },
  });
  expect(shape(assistantTurnContent([failure, repeated, a], { appSteps }))).toEqual([
    "failed",
    "answer",
  ]);
});
