import { describe, expect, it } from "vitest";
import { PermissionModeSchema } from "@zvada/agent-server/protocol";
import { LOCAL_HARNESSES } from "@shared/harnesses";
import { buildTurnStartParams } from "../../../src/services/agent/run-config";

const workspace = { cwd: "/workspace", agentMessages: false };

it.each(LOCAL_HARNESSES)("briefs %s on reading chat links", (harness) => {
  const { config } = buildTurnStartParams("chat", "turn", harness, "Read this chat", workspace);
  expect(config.systemPromptAppend).toContain(
    "For this computer's workspaces, read a `deus://workspace?id=<workspace id>&session=<chat id>` link with `read_session`. Pass its `session` value as `session`.\nWithout `session`, pass the link's `id` value as `session` to read the workspace's current chat."
  );
});

describe.each(LOCAL_HARNESSES)("%s local permission policy", (harness) => {
  it.each([undefined, "native-session"])(
    "uses full access when the composer omits the mode (resume: %s)",
    (resume) => {
      const params = buildTurnStartParams("session", "turn", harness, "Update the app", {
        ...workspace,
        resume,
      });

      // Leaving this undefined starts Codex read-only with an approval broker
      // that the desktop does not render, so the first write parks the turn.
      expect(params.config.permissionMode).toBe("bypass_permissions");
      expect(params.config.resumeSessionId).toBe(resume);
    }
  );

  it.each(PermissionModeSchema.options)("preserves an explicit %s mode", (permissionMode) => {
    const params = buildTurnStartParams("session", "turn", harness, "Inspect the app", {
      ...workspace,
      permissionMode,
    });

    expect(params.config.permissionMode).toBe(permissionMode);
  });
});

describe.each(LOCAL_HARNESSES)("%s and bundled agent CLIs", (harness) => {
  it("briefs the agent on agent-device and agent-browser and locks their session env", () => {
    const params = buildTurnStartParams("chat-1", "turn", harness, "Open Settings", {
      ...workspace,
      agentDeviceSession: "workspace-1",
      env: {
        CODEX_HOME: "/homes/chat-1",
        // Caller env must not override locked browser isolation variables.
        AGENT_BROWSER_SESSION: "hijacked",
        DEUS_AGENT_BROWSER_SESSION: "hijacked",
      },
    });
    expect(params.config.systemPromptAppend).toContain(
      "`agent-device open <app or bundle id> --foreground`"
    );
    expect(params.config.systemPromptAppend).toContain("`agent-browser open <url>`");
    expect(params.config.systemPromptAppend).toContain(
      "`snapshot -i` leaves out the text around the controls: to read what a page says, run `agent-browser snapshot`."
    );
    expect(params.config.systemPromptAppend).toContain("`BrowserShow`");
    expect(params.config.systemPromptAppend).toContain(
      "`agent-browser skills get core` prints its guide, and `agent-browser <command> --help` explains one command."
    );
    // Every harness has the Deus tools, so every one is briefed on them.
    expect(params.config.systemPromptAppend).toContain("# Screen Recording");
    // Workspace shares agent-device; chat gets its own locked agent-browser session.
    expect(params.config.env).toMatchObject({
      AGENT_DEVICE_SESSION: "workspace-1",
      CODEX_HOME: "/homes/chat-1",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000",
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
      DEUS_AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000",
    });
    expect(params.config.env?.AGENT_BROWSER_SESSION).toMatch(
      /^deus-(?:[0-9a-f]{8}-)?[0-9a-f]{16}$/
    );
    expect(params.config.env?.DEUS_AGENT_BROWSER_SESSION).toBe(
      params.config.env?.AGENT_BROWSER_SESSION
    );
    expect(params.config.env?.AGENT_BROWSER_CONFIG).toBeTruthy();
    expect(params.config.env?.DEUS_AGENT_BROWSER_CONFIG).toBe(
      params.config.env?.AGENT_BROWSER_CONFIG
    );
  });
});

describe("Gemini background command and schedule wakeup guard", () => {
  it("appends synchronous background-wait and schedule guidance only for gemini", () => {
    const gemini = buildTurnStartParams("chat-1", "turn", "gemini", "Run tests", workspace);
    expect(gemini.config.systemPromptAppend).toContain("manage_task");
    expect(gemini.config.systemPromptAppend).toContain(
      "Do not end your turn while a background command is running"
    );
    expect(gemini.config.systemPromptAppend).toContain("built-in `schedule` timers");
    expect(gemini.config.systemPromptAppend).toContain("deus_chat_tools");
    expect(gemini.config.systemPromptAppend).toContain("automation_update");

    for (const harness of ["claude-code", "codex-app-server"] as const) {
      const other = buildTurnStartParams("chat-1", "turn", harness, "Run tests", workspace);
      expect(other.config.systemPromptAppend).not.toContain(
        "Do not end your turn while a background command is running"
      );
      expect(other.config.systemPromptAppend).not.toContain("built-in `schedule` timers");
    }
  });
});
