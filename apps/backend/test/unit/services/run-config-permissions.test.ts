import { describe, expect, it } from "vitest";
import { PermissionModeSchema } from "@zvada/agent-server/protocol";
import { LOCAL_HARNESSES } from "@shared/harnesses";
import { buildTurnStartParams } from "../../../src/services/agent/run-config";

const workspace = { cwd: "/workspace", agentMessages: false };

it.each(LOCAL_HARNESSES)(
  "briefs %s on renaming its own chat and workspace and reading chat links",
  (harness) => {
    const { config } = buildTurnStartParams("chat", "turn", harness, "Read this chat", workspace);
    expect(config.systemPromptAppend).toContain(
      "Once the task is clear, use `rename` to give your chat and its workspace a short title (3–6 words) that names the outcome. Rename again only if the task changes."
    );
    expect(config.systemPromptAppend).toContain(
      "For this computer's workspaces, read a `deus://workspace?id=<workspace id>&session=<chat id>` link with `read_session`. Pass its `session` value as `session`.\nWithout `session`, pass the link's `id` value as `session` to read the workspace's current chat."
    );
  }
);

it("tells a chat in an already-named workspace to rename only the chat", () => {
  const { config } = buildTurnStartParams("chat-2", "turn", "claude-code", "Investigate logs", {
    ...workspace,
    workspaceHasTitle: true,
  });
  expect(config.systemPromptAppend).toContain(
    "Once the task is clear, use `rename` to give your chat a short title (3–6 words) that names the outcome, and rename it again only if the task changes. Leave the workspace title as it is unless asked."
  );
  expect(config.systemPromptAppend).not.toContain("give your chat and its workspace");
});

it("omits proactive rename guidance in Plan mode", () => {
  const { config } = buildTurnStartParams("chat", "turn", "claude-code", "Plan the rollout", {
    ...workspace,
    permissionMode: "plan",
  });
  expect(config.systemPromptAppend).not.toContain("use `rename`");
});

it.each([
  ["ios", "0123-4567", "--udid"],
  ["android", "emulator-5556", "--serial"],
] as const)("briefs the agent on the Device tab's %s selection", (platform, id, flag) => {
  const turn = buildTurnStartParams("chat", "turn", "codex-app-server", "Look at this", {
    ...workspace,
    device: { platform, id },
  });
  expect(turn.config.systemPromptAppend).toContain(
    `Device tab shows ${id}. Pass \`--platform ${platform} ${flag} ${id}\``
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

describe.each(LOCAL_HARNESSES)("%s and the Device tab", (harness) => {
  it("names the tab's device to the agent, and nothing without one", () => {
    const device = { platform: "ios" as const, id: "5E4E0C2F-7025-4AAE-86D4-75A9BCD7AF06" };
    const shown = buildTurnStartParams("session", "turn", harness, "Check it", {
      ...workspace,
      device,
    });
    expect(shown.config.systemPromptAppend).toContain(`--platform ios --udid ${device.id}`);
    const none = buildTurnStartParams("session", "turn", harness, "Check it", workspace);
    expect(none.config.systemPromptAppend).not.toContain("--udid");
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
    expect(params.config.systemPromptAppend).toContain("`BrowserShow`");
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
