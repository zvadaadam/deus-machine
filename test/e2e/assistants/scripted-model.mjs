// The model is the only part of the outside assistant we replace. No MCP client here.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

// Even a CLI that ignores its provider settings must stay on loopback. Keep the
// login Keychain out of reach, including for CLI subprocesses.
export function sandbox(cli) {
  const profile = `(version 1)
    (allow default)
    (deny network-outbound)
    (allow network-outbound (remote ip "localhost:*"))
    (deny process-exec (literal "/usr/bin/security"))
    (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.securityd.system"))
    (deny file-read* file-write*
      (subpath (string-append (param "HOME") "/Library/Keychains"))
      (subpath (string-append (param "HOME") "/.codex"))
      (subpath (string-append (param "HOME") "/.claude"))
      (literal (string-append (param "HOME") "/.claude.json")))`;
  return ["/usr/bin/sandbox-exec", "-D", `HOME=${process.env.HOME}`, "-p", profile, cli];
}

const refused = "refused (access): You may not do this here. Nothing was done. ";
const readOnly =
  refused +
  "This assistant may only read on this computer. The person can allow more in Deus: Settings, Remote access, Assistants.";
const pending =
  refused +
  "This assistant is signed in but not allowed on this computer yet. Ask the person to open Deus on the computer (Settings, Remote access, Assistants) and allow it, then try again.";
const closed =
  "The connection to Studio Mac closed before it answered. What was asked may or may not have happened. (Studio Mac ended the connection: Assistant access changed.) Check before repeating it.";
const denied = "Studio Mac refused this assistant: This assistant was denied on this computer.";
const offline = "Studio Mac is offline or asleep. Nothing was done.";

function script(task) {
  const who = { tool: "whoami", args: {} };
  const list = { tool: "list_sessions", args: {} };
  const rename = { tool: "rename", args: { session: "report-check:1", name: "Ready for review" } };
  const session = "remote:1";
  const send = (message) => ({ tool: "send_message", args: { session, message, wait: 20 } });
  const read = { tool: "read_session", args: { session, last: 2, full: true } };
  return [
    [who, list],
    [list, { ...rename, error: readOnly }, list],
    [list, rename, send("Stream 3 words every 50 ms"), read],
    [list, { ...send("Stream 40 words every 250 ms"), error: closed }, { ...read, error: denied }],
    [{ ...list, error: pending }],
    [
      { ...who, error: offline },
      { ...list, error: offline },
    ],
  ][task - 1];
}

function check(step, text, client) {
  if (step.error) return assert.equal(text, step.error);
  switch (step.tool) {
    case "whoami":
      assert(text.includes(`id "assistant:${client}"`));
      assert(text.includes("access: read.") && text.includes('computer "Studio Mac"'));
      break;
    case "list_sessions":
      assert.match(text, /^2 session\(s\)/);
      assert.match(text, /report-check:1 +idle +"Draft notes"/);
      assert.match(text, /remote:1 +idle +"Release room"/);
      break;
    case "rename":
      assert.equal(text, 'Renamed "report-check:1": "Draft notes" → "Ready for review".');
      break;
    case "send_message":
      assert.match(text, /^sent to "remote:1"\.\nstatus: done/);
      assert(text.includes("Streaming word1 word2 word3 done."));
      break;
    case "read_session":
      assert(text.includes("Stream 3 words every 50 ms"));
      assert(text.includes("Streaming word1 word2 word3 done."));
      break;
  }
}

const final = "Script complete.";

function messages(event, model, step, id) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  event("message_start", {
    message: { id: "msg_" + id, type: "message", role: "assistant", model, content: [], usage },
  });
  const content_block = step
    ? { type: "tool_use", id, name: "mcp__deus__" + step.tool, input: {} }
    : { type: "text", text: "" };
  const delta = step
    ? { type: "input_json_delta", partial_json: JSON.stringify(step.args) }
    : { type: "text_delta", text: final };
  event("content_block_start", { index: 0, content_block });
  event("content_block_delta", { index: 0, delta });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: step ? "tool_use" : "end_turn" }, usage });
  event("message_stop");
}

// Codex exposes the MCP namespace to its exec tool. Only the script above
// supplies tool names and arguments. Never run code from a tool result.
function responses(event, model, step, id) {
  const item = step
    ? {
        type: "custom_tool_call",
        name: "exec",
        call_id: id,
        input: `text(await tools.mcp__deus__${step.tool}(${JSON.stringify(step.args)}))`,
      }
    : { type: "message", role: "assistant", content: [{ type: "output_text", text: final }] };
  event("response.output_item.done", { item });
  event("response.completed", { response: { id: "response_" + id } });
}

function codexResult(body, id) {
  const part = body.input.find(
    (item) => item.type === "custom_tool_call_output" && item.call_id === id
  );
  // The first block gives the exec timing. The last is the MCP result printed by text().
  assert(part, "Codex did not return " + id);
  const result = JSON.parse(part.output.at(-1).text);
  assert.equal(result.content.length, 1);
  return { text: result.content[0].text, failed: !!result.isError };
}

function claudeResult(body, id) {
  const part = body.messages.at(-1).content.find((p) => p.type === "tool_result");
  assert.equal(part?.tool_use_id, id);
  if (Array.isArray(part.content)) assert.equal(part.content.length, 1);
  const text = typeof part.content === "string" ? part.content : part.content[0].text;
  return { text, failed: !!part.is_error };
}

// One listener and one fresh CLI per task. The next POST must carry the
// previous tool's result, even if the tool was refused. Never log headers.
export async function play(task, model, client, prompt, ask) {
  const codex = model === "codex";
  const steps = script(task);
  const seen = [];
  let count = 0,
    failure;
  const server = createServer(async (req, res) => {
    const n = count++;
    const step = steps[n];
    const path = req.url.split("?")[0];
    console.log(
      `MODEL T${task} ${model} #${n + 1} ${req.method} ${path} -> ${step?.tool ?? "final"}`
    );
    try {
      assert.equal(req.method, "POST");
      assert.equal(path, codex ? "/v1/responses" : "/v1/messages");
      assert(n <= steps.length, "extra model request");
      let data = "";
      for await (const chunk of req.setEncoding("utf8")) data += chunk;
      const body = JSON.parse(data);
      assert.equal(body.stream, true);
      if (!n) {
        const input = JSON.stringify(codex ? body.input : body.messages);
        assert(input.includes(prompt), "missing task prompt");
        if (codex) assert(input.includes("mcp__deus"), "missing deferred namespace");
        else {
          assert.equal(body.tools.length, 17);
          for (const { tool } of steps)
            assert(
              body.tools.some((t) => t.name === "mcp__deus__" + tool),
              tool
            );
        }
      } else {
        const id = "call_" + n;
        const result = codex ? codexResult(body, id) : claudeResult(body, id);
        seen.push(result);
        assert.equal(result.failed, !!steps[n - 1].error);
        check(steps[n - 1], result.text, client);
        if (result.failed) console.log(`REFUSAL T${task} ${model} ${id} ${result.text}`);
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type, fields) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      const send = codex ? responses : messages;
      send(event, body.model, step, "call_" + (n + 1));
      res.end();
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end("Unexpected model request");
    }
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const result = await ask(`http://127.0.0.1:${server.address().port}`);
    if (failure) throw failure;
    assert.equal(count, steps.length + 1, `T${task} ${model} requests (exit ${result.exit})`);
    assert.deepEqual(
      result.calls,
      steps.map((step) => step.tool)
    );
    assert.deepEqual(result.results, seen);
    assert.equal(result.answer, final);
    return result;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
