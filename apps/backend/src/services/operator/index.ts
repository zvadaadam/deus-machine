// backend/src/services/operator/index.ts
// The operator tools this computer offers (`@zvada/agent-server/operator`,
// LLP 0019): the package's session tools over this computer's chats
// (./host.ts), and Deus's changes, pull requests, queues, project cloning and feedback.
//
// Two kinds of caller reach them. Outside callers (an assistant, a paired
// device, this computer's window or a local app) through MCP (`answerMcp`):
// the list is the same for everyone, and the host's `authorize`
// reads an assistant's access per call. Every chat on this computer, as its
// own tools (`sessionTools`): the engine delivers them with the Deus
// tools in one source, and the session's agent is the caller.
//
// Text from a repository (file names, diffs) and names are untrusted: a name
// is one quoted line (`quoted`), a diff a block of quoted lines (`quote`), so
// neither can read as one of the tool's own lines.

import { z } from "zod";
import * as Sentry from "@sentry/node";
import path from "node:path";
import {
  OperatorError,
  callHint,
  createMcpHandler,
  createOperator,
  json,
  operatorSessionTools,
  quote,
  quoted,
  refuse,
  tool,
  type ExternalCaller,
  type McpHandler,
  type Operator,
  type SessionCaller,
} from "@zvada/agent-server/operator";
import type { HostToolSource } from "@zvada/agent-server/core";
import type { DeusTool } from "@shared/host-tool";
import { updateSessionTitle } from "@shared/api/sessions";
import * as workspaces from "@shared/api/workspaces";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { TitleSchema } from "@shared/title";
import type { Caller, Ctx } from "../../api/registry";
import { sameOrigin } from "../../db";
import { NotFoundError } from "../../lib/errors";
import { removeQueuedMessage, resumeQueuedMessages, steerQueuedMessage } from "../agent/queue";
import { holdingTurn } from "../agent/chat-turn";
import { getServerName } from "../server-name";
import { storedAssistant } from "../assistants";
import { addProjectTool } from "./add-project";
import { FEEDBACK_CATEGORIES, FeedbackNotSent, sendFeedback } from "./feedback";
import {
  createDeusHost,
  formatFileChange,
  mayReachBotChat,
  mayTouch,
  queueView,
  refusing,
  renameOwnChat,
  whereSentence,
  type DeusHost,
  type Who,
} from "./host";
import { workspacePullRequests } from "./pull-request";

export { clip } from "../../lib/message-text";
export { closingWords, closingWordsOf } from "./closing-words";
export { limitNote } from "./host";

/** One answer shows this much of a file's diff, in whole lines, and names the call that reads on. */
const DIFF_LIMIT = 20_000;
/** Files listed by `read_changes` before it says how many more there are. */
const FILES_LIMIT = 100;
/** Tool calls per assistant client in the minute from its first call. */
const ASSISTANT_CALLS_PER_MINUTE = 120;
/** The version of the tools this server offers, not of the app. */
const SERVER_VERSION = "2.0.0";

/** A path as git lists it, so `./a.ts`, `a.ts` and `b/../a.ts` are one file. */
const normal = (file: string) =>
  path.posix.normalize(file.replace(/\\/g, "/")).replace(/^\.\//, "");

const words = z.string().trim().min(1, "must not be empty or only spaces");
export const workspaceArg = words
  .optional()
  .describe("A workspace, by the name list_sessions prints after `workspace`");
const sessionArg = words.describe("The session, as list_sessions prints it");

function deusTools(host: DeusHost, operator: () => Operator<Caller>) {
  const renameInput = {
    session: words.optional().describe("A chat, as list_sessions prints it (workspace:N)"),
    workspace: workspaceArg,
    name: TitleSchema.describe("The new name: one line, at most 120 characters"),
  };
  const rename = tool<typeof renameInput, Caller>({
    name: "rename",
    title: "Rename",
    description:
      "Rename a chat or a workspace. This is the name the person sees in Deus. Give exactly one of session or workspace. A chat may give neither: with only name it renames itself, and names its workspace while that has no name. You may rename yourself and your own workspace, for example to show where your work stands. Rename another chat or workspace only if you started it or were asked to. A reference does not change: workspace:N stays the same after a rename.",
    input: renameInput,
    effect: "write",
    run: ({ session, workspace, name }, caller) =>
      refusing(async () => {
        const ref = session ?? workspace;
        const answer = (target: string, previousTitle: string | null) =>
          previousTitle
            ? `Renamed ${target}: ${quoted(previousTitle)} → ${quoted(name)}.`
            : `Named ${target}: ${quoted(name)}.`;
        if (!ref && caller.kind === "session") {
          const { previousTitle, namedWorkspace } = renameOwnChat(caller, name);
          const chat = answer("this chat", previousTitle);
          return namedWorkspace ? `${chat} Its workspace is now named ${quoted(name)} too.` : chat;
        }
        if (!ref || (session && workspace))
          throw refuse.invalidInput(
            "rename",
            "session",
            "give exactly one of session or workspace"
          );
        const entry = await operator().find(caller, ref);
        if (session) mayReachBotChat(caller, entry.id);
        const write = workspace
          ? host.act(caller, workspaces.updateWorkspaceTitle, {
              workspaceId: entry.workspace.id,
              title: name,
            })
          : host.act(caller, updateSessionTitle, { sessionId: entry.id, title: name });
        const { previousTitle } = await write.catch((error: unknown) => {
          if (session && entry.status === "setting_up" && error instanceof NotFoundError)
            throw new OperatorError(
              "busy",
              `${json(ref)} is being set up, so nothing was renamed.`,
              { next: callHint("wait_for_sessions", { sessions: [ref] }) }
            );
          throw error;
        });
        const target = workspace ? `workspace ${quoted(entry.workspace.name)}` : quoted(ref);
        return answer(target, previousTitle);
      }),
  });
  // Only here would stripping a misspelled target turn the call into a write to the caller.
  rename.input = rename.input.strict();

  async function otherQueue(caller: Who, session: string) {
    const { id } = await operator().find(caller, session);
    if (caller.kind === "session" && id === caller.sessionId) throw refuse.self("session");
    return id;
  }
  const readQueueTool = tool<{ session: typeof sessionArg }, Caller>({
    name: "read_queue",
    title: "Read queue",
    description: "List another chat's queue in order, with ids, senders, states and any hold.",
    input: { session: sessionArg },
    effect: "read",
    run: async ({ session }, caller) => {
      const { items, senderName, hold } = queueView(caller, await otherQueue(caller, session));
      const rows = items.map(({ id, text, images, state, origin, held, ownTurn, reason }, i) => {
        const first = [...text.match(/^[^\n\r\v\f\u0085\u2028\u2029]{0,161}/u)![0]];
        if (first.length > 160) first.splice(159, 2, "…");
        const preview =
          first.length || !images
            ? quoted(first.join(""))
            : `${images} image${images === 1 ? "" : "s"}`;
        const meta = [
          held && "held",
          state === "waiting" && ownTurn && "own turn",
          reason && reason,
        ].filter(Boolean);
        const suffix = meta.length ? ` · ${meta.join(" · ")}` : "";
        return `${i + 1}. ${state} · from ${senderName(origin)} · ${preview} · message ${json(id)}${suffix}`;
      });
      return [
        rows.length ? rows.join("\n") : "The queue is empty.",
        hold ?? "The queue is open.",
      ].join("\n");
    },
  });
  const manageInput = {
    session: sessionArg,
    action: z.enum(["send_now", "remove", "resume"]),
    message: z
      .string()
      .min(1)
      .optional()
      .describe("For send_now or remove, copy the message id from read_queue."),
  };
  const manageQueueTool = tool<typeof manageInput, Caller>({
    name: "manage_queue",
    title: "Manage queue",
    description: "Ask to send your waiting message now, remove it, or resume a held queue.",
    input: manageInput,
    effect: "write",
    run: ({ session, action, message }, caller) =>
      refusing(async () => {
        const sessionId = await otherQueue(caller, session);
        mayTouch(caller, sessionId);
        const { items, by, hold } = queueView(caller, sessionId);
        if (action === "resume") {
          const result = await resumeQueuedMessages(sessionId, by);
          const empty = items.length ? "" : " Nothing waits.";
          switch (result.outcome) {
            case "open":
              return "There is nothing to resume.";
            case "person_only":
            case "before_reset":
              throw new OperatorError(
                result.outcome === "person_only" ? "person_only" : "busy",
                `Nothing was resumed. The queue is ${hold}.${empty}`
              );
            case "resumed":
              return `Resumed. ${result.turnId ? `Started turn ${json(result.turnId)}.` : "No new turn started."} ${queueView(caller, sessionId).note ?? "Nothing waits"}.`;
          }
        }
        if (message === undefined)
          throw refuse.invalidInput(
            "manage_queue",
            "message",
            "copy the message id from read_queue"
          );
        const row = items.find((item) => item.id === message);
        if (!row) return "That message is no longer waiting.";
        if (by.kind !== "person" && !sameOrigin(row.origin, by))
          throw new OperatorError("not_yours", "Only its sender or the person can change it.");
        if (row.state !== "waiting") return "That message is no longer waiting.";
        if (action === "remove") {
          removeQueuedMessage(sessionId, message);
          return `Removed. ${queueView(caller, sessionId).note ?? "Nothing waits"}.`;
        }
        const turnId = holdingTurn(sessionId)?.turnId;
        const outcome = await steerQueuedMessage(sessionId, message, turnId, "in_place", by);
        if (outcome === "own_turn") {
          const latestHold = queueView(caller, sessionId).hold;
          return `It waits for its own turn in its place.${latestHold ? ` The queue is ${latestHold}.` : ""}`;
        }
        if (outcome === "read" && turnId) return `Read in turn ${json(turnId)}.`;
        if (outcome === "unconfirmed")
          return "Delivery unconfirmed. It keeps its place in the queue.";
        if (outcome === "acknowledged" && turnId)
          return `Sent into turn ${json(turnId)}, not yet read. If the turn ends first, it keeps its place in the queue.`;
        if (outcome === "sent") return "Started as its own turn.";
        const now = queueView(caller, sessionId);
        const index = now.items.findIndex((item) => item.id === message);
        if (index < 0) return "That message is no longer waiting.";
        if (now.items[index]?.state === "sending") return "Starting as its own turn.";
        if (now.hold) return `The queue is ${now.hold}.`;
        if (outcome === "refused")
          return `The turn did not take it. Waiting at position ${index + 1}.`;
        if (outcome === "question" || outcome === "plan")
          return `Waiting behind the chat's ${outcome}.`;
        return `Waiting at position ${index + 1}.`;
      }),
  });
  const pullRequestInput = {
    sessions: z
      .array(words)
      .min(1)
      .max(20)
      .describe("1 to 20 sessions, as list_sessions prints them"),
  };
  const readPullRequests = tool<typeof pullRequestInput, Caller>({
    name: "read_pull_requests",
    title: "Read pull requests",
    description:
      "Check GitHub now for the pull request link and state (open, merged or closed). Open pull requests also show draft status, review, conflicts and checks. For an overview, pass one session per workspace together in one call. Each workspace appears once, in request order.",
    input: pullRequestInput,
    effect: "read",
    openWorld: true,
    run: ({ sessions }, caller, call) =>
      workspacePullRequests(sessions, (ref) => operator().find(caller, ref), call),
  });
  const readChanges = tool<
    {
      session: typeof sessionArg;
      file: z.ZodOptional<z.ZodString>;
      from: z.ZodOptional<z.ZodNumber>;
    },
    Caller
  >({
    name: "read_changes",
    title: "Read changes",
    description:
      "See what a session's coding agent changed in its workspace: the files with lines added and removed, or one file's diff.",
    input: {
      session: sessionArg,
      file: z
        .string()
        .min(1)
        .optional()
        .describe("A file as read_changes lists it, to see its diff"),
      from: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("With file: the diff line to read on from, as a long diff's answer names it"),
    },
    effect: "read",
    run: ({ session, file, from = 1 }, caller) =>
      refusing(async () => {
        if (!file && from > 1) throw refuse.invalidInput("read_changes", "from", "use with file");
        const entry = await operator().find(caller, session);
        const workspaceId = entry.workspace.id;
        const name = quoted(entry.workspace.name);
        const { files, total_count } = await host.act(caller, workspaces.diffFiles, {
          workspaceId,
        });
        if (file) {
          const literal = path.posix.normalize(file);
          const listed =
            files.find((f) => f.file === literal) ??
            files.find((f) => normal(f.file) === normal(file));
          if (!listed) {
            throw new OperatorError(
              "not_found",
              `${quoted(file)} is not one of ${name}'s changed files. Nothing was shown.`,
              { next: callHint("read_changes", { session }) }
            );
          }
          const { diff } = await host.act(caller, workspaces.diffFile, {
            workspaceId,
            file: listed.file,
          });
          if (!diff.trim()) {
            if (listed.previous_path && !listed.additions && !listed.deletions) {
              return `${quoted(listed.file)} was renamed from ${quoted(listed.previous_path)}. Its content is unchanged.`;
            }
            return `${quoted(listed.file)} has no content patch.`;
          }
          const lines = diff.replace(/\n$/, "").split("\n");
          const total = lines.length;
          if (from > total)
            throw refuse.invalidInput("read_changes", "from", `the diff has ${total} lines now`);
          let end = from - 1;
          for (let size = 0; end < total; end++) {
            size += lines[end]!.length;
            if (size > DIFF_LIMIT) break;
            size++;
          }
          // A line longer than an answer is cut, so the next one can still be read.
          const long = end < from;
          if (long) end = from;
          const shown = lines.slice(from - 1, end).join("\n");
          const next = { session, file: listed.file, from: end + 1 };
          return [
            `diff of ${quoted(listed.file)} (+${listed.additions} -${listed.deletions}):`,
            quote(shown.slice(0, DIFF_LIMIT)),
            ...(long ? [`(line ${from} cut at ${DIFF_LIMIT} of ${shown.length} characters)`] : []),
            ...(from > 1 || end < total ? [`(lines ${from} to ${end} of ${total})`] : []),
            ...(end < total ? [`  ${callHint("read_changes", next)}`] : []),
          ].join("\n");
        }
        if (files.length === 0) return `${name}: no changes`;
        const total = total_count ?? files.length;
        const shown = files.slice(0, FILES_LIMIT);
        return [
          `${name}: ${total} file(s) changed`,
          ...shown.map((change) => `  ${formatFileChange(change)}`),
          ...(total > shown.length ? [`  (and ${total - shown.length} more)`] : []),
          `  ${callHint("read_changes", { session, file: shown[0]!.file })}`,
        ].join("\n");
      }),
  });

  const sendFeedbackTool = tool<
    {
      category: z.ZodOptional<z.ZodEnum<{ [K in (typeof FEEDBACK_CATEGORIES)[number]]: K }>>;
      subject: z.ZodOptional<z.ZodString>;
      message: z.ZodString;
    },
    Caller
  >({
    name: "send_feedback",
    title: "Send feedback",
    description:
      "Tell the Deus team about Deus itself: one of these tools broken, confusing or missing something, an answer that misled you, or something that worked notably well. Never about the person's task: leave out their code, files, names and data.",
    input: {
      category: z
        .enum(FEEDBACK_CATEGORIES)
        .optional()
        .describe(
          "tool: one of these tools (default); mcp: connecting or signing in; ux: what the person sees in Deus; docs; model: a coding agent's model; other"
        ),
      subject: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("The exact item, such as a tool's name"),
      message: z
        .string()
        .trim()
        .min(40)
        .max(5000)
        .describe("What happened and what you expected, specific enough to act on"),
    },
    // It posts outside, so it is a write; the host lets an assistant allowed to read send it.
    effect: "write",
    openWorld: true,
    async run({ category = "tool", subject, message }) {
      try {
        const receipt = await sendFeedback({
          category,
          message,
          ...(subject ? { subject } : {}),
          client: { name: "deus-assistant-tools", version: SERVER_VERSION },
        });
        // The board's words are another party's: quoted, as an agent's are.
        return [
          `Sent to the Deus team (thread ${json(receipt.threadId)}). Thank you.`,
          ...(receipt.knownIssue ? ["known issue:", quote(receipt.knownIssue)] : []),
          ...(receipt.guidance ? ["the Deus team:", quote(receipt.guidance)] : []),
        ].join("\n");
      } catch (error) {
        if (error instanceof FeedbackNotSent) {
          throw new OperatorError(
            "unsupported",
            `${error.message} Nothing was sent; try again later.`
          );
        }
        throw error;
      }
    },
  });

  return [
    readChanges,
    readPullRequests,
    readQueueTool,
    manageQueueTool,
    rename,
    addProjectTool(host),
    sendFeedbackTool,
  ];
}

let operator: Operator<Caller> | null = null;
let deusHost: DeusHost | null = null;

/** Made on first use: the host reads the app's operations, which are served by then. */
export function theOperator(): Operator<Caller> {
  if (!operator) {
    const host = (deusHost = createDeusHost());
    const made: Operator<Caller> = createOperator<Caller>(host, {
      extra: deusTools(host, () => made),
      // What failed is reported here; the caller is told only the package's sentence.
      onError: (error, tool) => {
        Sentry.captureException(error, { tags: { operatorTool: tool } });
        console.error(`[Operator] ${tool} failed:`, error);
      },
    });
    operator = made;
  }
  return operator;
}

/** The host the session tools read through: for Deus's own reads that must say what a tool would. */
export function operatorHost(): DeusHost {
  theOperator();
  return deusHost!;
}

function assistantId(caller: Extract<Caller, { admittedAs: string }>) {
  return caller.kind === "local-app" ? "local-app" : `assistant:${caller.clientId}`;
}

/** An outside caller as the package knows it: an assistant speaks as itself, a device or the window as the person. */
function external({ caller, signal }: Ctx): ExternalCaller<Caller> {
  if ("admittedAs" in caller) {
    const local = caller.kind === "local-app";
    return {
      kind: "external",
      id: assistantId(caller),
      speaksAs: "assistant",
      name: local ? "Local app" : (storedAssistant(caller)?.name ?? caller.clientId),
      ...(!local && { endsAt: caller.endsAt }),
      signal,
      auth: caller,
    };
  }
  return {
    kind: "external",
    id: caller.kind === "window" ? "window" : `device:${caller.deviceId}`,
    speaksAs: "person",
    signal,
    auth: caller,
  };
}

const assistantCalls = new Map<string, { resetsAt: number; count: number }>();

/** Count each tools/call in a batch before looking up the assistant or running the tool. */
function countAssistantCall(clientId: string) {
  const now = performance.now();
  const calls = assistantCalls.get(clientId);
  if (!calls || now >= calls.resetsAt) {
    for (const [id, entry] of assistantCalls) if (now >= entry.resetsAt) assistantCalls.delete(id);
    assistantCalls.set(clientId, { resetsAt: now + 60_000, count: 1 });
    return;
  }
  if (calls.count >= ASSISTANT_CALLS_PER_MINUTE) {
    const retryAfter = Math.ceil((calls.resetsAt - now) / 1000);
    throw new OperatorError(
      "limit_rate",
      `You made ${ASSISTANT_CALLS_PER_MINUTE} calls in the last minute (the limit). Nothing was done. Try again in ${retryAfter}s.`,
      { retryAfter }
    );
  }
  calls.count++;
}

let handler: McpHandler<Ctx> | null = null;

/**
 * Answer one MCP message (or a batch) for `ctx.caller`: the JSON-RPC response, an
 * array for a batch, or null when there is nothing to answer. A refusal is an
 * `isError` tool result in words the model can act on; any other failure is
 * one generic sentence (the package's `refused (failed)`), reported by the host.
 */
export function answerMcp(message: unknown, ctx: Ctx): Promise<unknown> {
  handler ??= createMcpHandler<Ctx>(
    {
      tools: () => theOperator().tools(),
      call: (name, args, from) => {
        if ("admittedAs" in from.caller) countAssistantCall(assistantId(from.caller));
        return theOperator().call(name, args, external(from));
      },
    },
    {
      name: "deus",
      version: SERVER_VERSION,
      title: `Deus on ${getServerName()}`,
      instructions: `${whereSentence()} Start with list_sessions to see them; what you may do here is decided by the person on this computer.`,
    }
  );
  return handler(message, ctx);
}

/**
 * A chat's own tools: the operator's beside `additional`. A bot's chat only reads (`mayWrite`
 * refuses its writes), so it gets the tools that read, and send_feedback, which changes nothing
 * here, and none of the guidance on operating chats.
 */
export function operatorTools(additional?: HostToolSource, botChat = false): HostToolSource {
  const source = operatorSessionTools(theOperator(), {
    name: DEUS_TOOLS_SERVER,
    with: additional,
    ...(botChat && { instructions: "" }),
  });
  if (!botChat) return source;
  const tools = source.tools.filter((t) => t.annotations?.readOnly || t.name === "send_feedback");
  return { ...source, tools };
}

/** Tests only: build the tools and the MCP handler again (over a new host). */
export function _resetOperator(): void {
  operator = null;
  deusHost = null;
  handler = null;
  assistantCalls.clear();
}

/**
 * One call of a host source's own tool (boards, bots): an unknown name is refused, and
 * arguments the tool's schema rejects become the given sentence.
 */
export function runTool(
  tools: readonly DeusTool<[SessionCaller]>[],
  name: string,
  args: Record<string, unknown>,
  from: SessionCaller,
  wrongArguments: (error: z.ZodError) => string
) {
  const selected = tools.find((each) => each.name === name);
  if (!selected) throw refuse.unsupported("Unknown tool.");
  return selected.run(args, from).catch((error: unknown) => {
    if (error instanceof z.ZodError)
      throw new OperatorError("invalid_input", wrongArguments(error));
    throw error;
  });
}
