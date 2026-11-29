// This host uses the real relay, queue and board tools. Only its model is scripted.
import { existsSync } from "node:fs";
import path from "node:path";
import { DEUS_TOOLS_SERVER } from "../../../shared/mcp-servers.ts";
import { reportReply } from "../lib/chat-file-link.mjs";
import { installScriptedChat } from "../lib/scripted-chat.mjs";
import { until } from "./stack.mjs";

const call = (tool, args) => ({ call: { server: DEUS_TOOLS_SERVER, tool, arguments: args } });
// A message ending “Stream 40 words every 250 ms”, typed in the chat or posted on the board, gets a reply
// streamed a word at a time (the engine's `{ stream, every }` step), so a client can open the chat mid-reply.
const STREAM = /Stream (\d{1,4}) words every (\d{1,5}) ms$/u;
await installScriptedChat(async function* ({ input }) {
  const stream = typeof input === "string" && input.match(STREAM);
  if (stream) {
    const words = Array.from({ length: Number(stream[1]) }, (_, i) => `word${i + 1}`);
    yield { stream: `Streaming ${words.join(" ")} done.`, every: Number(stream[2]) };
  } else if (input === "Open the remote release board") {
    yield call("create_board", { name: "Remote release" });
    yield call("post_to_board", { body: "The release candidate is ready for review." });
    yield call("post_to_board", { body: "The smoke checks passed on the fixture Mac." });
    yield call("post_to_board", {
      thread: 1,
      workspace: "report-check",
      body: "The release notes are ready to check.\n\n[report.md](.context/report.md)",
    });
    yield { say: reportReply };
  } else if (input === "Wait for the paired phone") {
    const marker = path.join(path.dirname(process.env.DATABASE_PATH), "release-coordinator");
    await until(() => existsSync(marker), 90_000, "the paired phone's queued reply");
  } else if (typeof input === "string" && input.endsWith("Which check comes next?")) {
    yield call("read_board", { thread: 1 });
    yield call("post_to_board", { body: "Please check the release notes on the phone." });
  }
  yield { end: true };
});
process.env.AGENT_ALLOW_AGENTLESS = "0";
await import("../../../apps/backend/src/server.ts");
