// Run Claude Code and Codex against an MCP URL with nothing personal loaded.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sandbox } from "./scripted-model.mjs";

const toolName = (name) => name.replace(/^mcp__.+?__/, "");

const { PATH, HOME, TMPDIR, USER, SHELL } = process.env;
const cliEnv = {
  PATH,
  HOME,
  TMPDIR,
  USER,
  SHELL,
  LANG: "en_US.UTF-8",
  NO_COLOR: "1",
  TERM: "dumb",
};
export const models = ["haiku", "sonnet", "codex"];
export const READ_PROMPT =
  "Which Deus computer are you connected to? Name all the chats you can see there.";
export const WRITE_PROMPT =
  "In Deus, rename the chat “Draft notes” to “Ready for review”. Then ask Release room exactly “Stream 3 words every 50 ms” and quote its reply word for word.";

function available(cli, cwd, environment = cliEnv) {
  const args = cli === "claude" ? ["auth", "status"] : ["login", "status"];
  const result = spawnSync(cli, args, { cwd, env: environment, stdio: "ignore", timeout: 15_000 });
  if (result.status === 0) return true;
  if (result.error && result.error.code !== "ENOENT") throw result.error;
  console.log(`SKIP: ${cli} ${result.error ? "not installed" : "not signed in"}`);
  return false;
}

export function selectModels(selected, options) {
  const enabled = [];
  if (selected !== "codex" && available("claude", options.cwd, cliEnv)) {
    enabled.push(...(selected ? [selected] : ["haiku", "sonnet"]));
  }
  if ((!selected || selected === "codex") && available("codex", options.cwd, options.codex)) {
    enabled.push("codex");
  }
  return enabled;
}

// No personal servers, project instructions or shell tools. Only manual runs get a login.
export function configure(
  folder,
  { scripted = false, modelUrl, auth = true, cwd = path.join(folder, "empty") } = {}
) {
  const codex = path.join(folder, "codex");
  const config = path.join(folder, "mcp.json");
  mkdirSync(codex);
  const claude = path.join(folder, "claude");
  const gitCeiling = path.dirname(cwd);
  const settings = ["project_doc_max_bytes=0"];
  if (scripted) {
    assert.equal(new URL(modelUrl).hostname, "127.0.0.1");
    mkdirSync(claude);
    settings.push(
      'cli_auth_credentials_store="file"',
      'mcp_oauth_credentials_store="file"',
      'model_provider="fixture"',
      'model="gpt-6.3-astra"',
      "[model_providers.fixture]",
      'name="Fixture"',
      `base_url="${modelUrl}/v1"`,
      'wire_api="responses"',
      "requires_openai_auth=false"
    );
  } else {
    const login = path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "auth.json");
    symlinkSync(login, path.join(codex, "auth.json"));
  }
  function pointAt(url) {
    const mcpLines = [
      "[mcp_servers.deus]",
      `url="${url}"`,
      ...(auth ? ['bearer_token_env_var="DEUS_FIXTURE"'] : []),
      "required=true",
    ];
    writeFileSync(path.join(codex, "config.toml"), [...settings, ...mcpLines].join("\n"));
    const deus = {
      type: "http",
      url,
      ...(auth ? { headers: { Authorization: "Bearer ${DEUS_FIXTURE}" } } : {}),
    };
    writeFileSync(config, JSON.stringify({ mcpServers: { deus } }));
  }
  return {
    pointAt,
    config,
    codex: { ...cliEnv, HOME: codex, CODEX_HOME: codex, GIT_CEILING_DIRECTORIES: gitCeiling },
    claude: {
      ...cliEnv,
      GIT_CEILING_DIRECTORIES: gitCeiling,
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      ...(scripted && {
        HOME: claude,
        CLAUDE_CONFIG_DIR: claude,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ANTHROPIC_API_KEY: "fixture",
        ANTHROPIC_BASE_URL: modelUrl,
      }),
    },
  };
}

export async function ask(
  { cwd, config, codex, claude },
  model,
  prompt,
  { token, scripted = false, onChild } = {}
) {
  const isCodex = model === "codex";
  // prettier-ignore
  const args = isCodex ? [
    "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
    "--effort", "low", "-c", 'approval_policy="never"',
    "--web-search", "disabled", "--no-read-memories", "--no-subagents",
    "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--disable", "shell_tool",
  ] : [
    "-p", "--model", model, "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--mcp-config", config, "--restricted", "--tools", "",
    "--allowedTools", "mcp__deus", "--permission-mode", "dontAsk", "--disable-slash-commands",
    "--no-session-persistence", "--settings", '{"autoMemoryEnabled":false,"disableAllHooks":true,"claudeMdExcludes":["**/*"]}', "--",
  ];
  const started = Date.now();
  const cli = isCodex ? "codex" : "claude";
  const [file, ...prefix] = scripted ? sandbox(cli) : [cli];
  const proc = spawn(file, [...prefix, ...args, prompt], {
    cwd,
    env: { ...(isCodex ? codex : claude), ...(token ? { DEUS_FIXTURE: token } : {}) },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 95_000,
    killSignal: "SIGKILL",
  });
  onChild?.(proc);
  let stdout = "";
  proc.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  const [code, signal] = await once(proc, "close");
  onChild?.(undefined);
  const calls = [];
  const errors = [];
  const results = [];
  const byId = new Map();
  let answer = "";
  let complete = false;
  let sendId, receipt;
  const output = token ? stdout.replaceAll(token, "[redacted]") : stdout;
  for (const line of output.trim().split("\n").filter(Boolean)) {
    const { type, item, result, message, is_error } = JSON.parse(line);
    if (type === "result") {
      answer = result || "";
      complete = !is_error;
    }
    if (type === "turn.completed") complete = true;
    if (type === "item.completed" && item.type === "agent_message" && item.phase !== "commentary") {
      answer = item.text;
    }
    if (type === "item.completed" && item.type === "mcp_tool_call") {
      const name = toolName(item.tool);
      calls.push(name);
      const text = item.result?.content?.[0]?.text ?? item.error?.message;
      results.push({ text, failed: item.status === "failed" });
      if (item.status === "failed") errors.push(text);
      if (name === "send_message") receipt = text;
    }
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool_use") {
        const index = calls.push(toolName(part.name)) - 1;
        results.push(undefined);
        byId.set(part.id, index);
        if (calls[index] === "send_message") sendId = part.id;
      }
      if (part.type === "tool_result") {
        const text = typeof part.content === "string" ? part.content : part.content?.[0]?.text;
        const entry = { text, failed: !!part.is_error };
        const index = byId.get(part.tool_use_id);
        if (index !== undefined) results[index] = entry;
        else results.push(entry);
        if (part.tool_use_id === sendId) receipt = text;
        if (part.is_error) errors.push(text);
      }
    }
  }
  const ok = code === 0 && complete;
  const ms = Date.now() - started;
  return {
    calls,
    results,
    errors: errors.join("\n"),
    answer,
    receipt,
    ok,
    exit: signal ?? code,
    ms,
  };
}
