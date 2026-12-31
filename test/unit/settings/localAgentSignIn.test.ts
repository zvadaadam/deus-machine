import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessAuth, HarnessCli } from "@shared/agent-auth";
import { api } from "@shared/api";
import { LOCAL_HARNESSES } from "@shared/harnesses";

const { call, page, openExternalPending, toast } = vi.hoisted(() => {
  const page = { open: vi.fn(async () => {}), cancel: vi.fn() };
  return {
    call: vi.fn(),
    page,
    openExternalPending: vi.fn(() => page),
    toast: { success: vi.fn(), error: vi.fn() },
  };
});
vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));
vi.mock("@/platform/ws", () => ({ call }));
vi.mock("@/platform/ws/device-auth", () => ({ needsRemoteAuth: vi.fn(() => false) }));
vi.mock("@/platform/native/window", () => ({ openExternalPending }));
vi.mock("sonner", () => ({ toast }));

import { LocalAgentRow } from "@/features/settings/ui/sections/LocalAgentRow";
import { needsRemoteAuth } from "@/platform/ws/device-auth";
import {
  installLocalAgent,
  localSignIn,
  readLocalAgent,
  signInLocalAgent,
} from "@/features/settings/lib/local-agent-login";

const browser = {
  id: "claudeai",
  kind: "browser",
  label: "Claude",
  credential: "subscription",
} as const;
const signedOut = {
  harness: "claude-code",
  state: "signed_out",
  methods: [browser],
} satisfies HarnessAuth;

// From agy's auth/status and clis/list. The account email and local install path are omitted.
const googleAccount: HarnessAuth = {
  harness: "gemini",
  state: "signed_in",
  credential: "subscription",
  source: "login",
  provider: "google",
  plan: "g1-pro-tier",
  label: "Google AI Pro",
  methods: [
    { id: "google", kind: "browser", label: "Google account", credential: "subscription" },
    {
      id: "terminal",
      kind: "terminal",
      label: "agy acp --login",
      command: ["agy", "acp", "--login"],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    },
  ],
};
const installed: HarnessCli = {
  harness: "gemini",
  state: "ready",
  version: "1.5.14",
  source: "cache",
};
const googleSignedOut = {
  harness: "gemini",
  state: "signed_out",
  methods: googleAccount.methods,
} satisfies HarnessAuth;

beforeEach(() => vi.clearAllMocks());

it.each(LOCAL_HARNESSES)("asks to install only %s when its row is pressed", async (harness) => {
  await installLocalAgent(harness);
  expect(call).toHaveBeenCalledExactlyOnceWith(api.agentPrepareClis, { harness });
});

describe("signInLocalAgent", () => {
  it("takes the tab during the click, and sends it to the sign-in page once the backend answers", async () => {
    let answer!: (result: unknown) => void;
    call.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const signingIn = signInLocalAgent("claude-code", signedOut);
    // Before any answer: a browser allows the tab only now.
    expect(openExternalPending).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledExactlyOnceWith(
      api.agentSignIn,
      { harness: "claude-code", method: "claudeai" },
      { timeoutMs: 60_000 }
    );
    answer({ login: { loginId: "l1", url: "https://claude.ai/oauth" } });
    await signingIn;
    expect(page.open).toHaveBeenCalledWith("https://claude.ai/oauth");
    expect(page.cancel).not.toHaveBeenCalled();
  });

  it.each([
    [
      "chatgpt",
      {
        ...signedOut,
        harness: "codex-app-server",
        methods: [{ ...browser, id: "chatgpt", label: "ChatGPT" }],
      },
    ],
    ["google", googleSignedOut],
  ] satisfies [string, HarnessAuth][])(
    "uses the subscription browser method %s",
    async (method, auth) => {
      call.mockResolvedValue({ login: { loginId: "login", url: "https://example.test/login" } });
      await signInLocalAgent(auth.harness, auth);
      expect(call).toHaveBeenCalledExactlyOnceWith(
        api.agentSignIn,
        { harness: auth.harness, method },
        { timeoutMs: 60_000 }
      );
    }
  );

  it("closes the tab when this computer is already signed in", async () => {
    call.mockResolvedValue({ already: { ...signedOut, state: "signed_in" } });
    await signInLocalAgent("claude-code", signedOut);
    expect(page.cancel).toHaveBeenCalledOnce();
    expect(page.open).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalled();
  });

  it("closes the tab and says why when the sign-in does not start", async () => {
    call.mockRejectedValue(new Error("Agent server is disconnected"));
    const cancel = vi.fn();
    await signInLocalAgent("claude-code", signedOut, { onError: cancel });
    expect(cancel).toHaveBeenCalledOnce();
    expect(page.cancel).toHaveBeenCalledOnce();
    expect(page.open).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Agent server is disconnected");
  });

  it("uses the offered device code when the chat can show it on a phone", async () => {
    const harness = "codex-app-server";
    const device = { ...browser, id: "chatgpt_device_code", kind: "device_code" };
    const auth = { ...signedOut, harness, methods: [{ ...browser, id: "chatgpt" }, device] };
    const url = "https://example.test/device";
    call.mockResolvedValue({ login: { url, userCode: "ABCD-1234" } });
    await signInLocalAgent(harness, auth, { preferDeviceCode: true });
    expect(call).toHaveBeenCalledExactlyOnceWith(
      api.agentSignIn,
      { harness, method: device.id },
      { timeoutMs: 60_000 }
    );
    expect(page.open).toHaveBeenCalledWith(url);
  });

  it("opens the manual page and offers the code form on another device", async () => {
    const harness = "claude-code";
    const login = {
      loginId: "manual",
      harness,
      method: browser.id,
      expiresAt: 1000,
      url: "https://example.test/automatic",
      codeUrl: "https://example.test/manual",
    };
    call.mockResolvedValue({ login });
    vi.mocked(needsRemoteAuth).mockReturnValue(true);
    try {
      await signInLocalAgent(harness, signedOut, { preferDeviceCode: true });
      expect(page.open).toHaveBeenCalledWith(login.codeUrl);
      const data = { auth: [signedOut], clis: [{ ...installed, harness }], logins: [login] };
      const state = readLocalAgent({ data, isFetching: false, isError: false }, harness);
      expect(localSignIn(state)).toEqual({ kind: "code", loginId: login.loginId });
      expect(login.url).toBe("https://example.test/automatic");
    } finally {
      vi.mocked(needsRemoteAuth).mockReturnValue(false);
    }
  });
});

describe("Gemini in Settings", () => {
  const overrideError =
    "agy CLI override points to a missing file: /gone/agy (from $ANTIGRAVITY_CLI_PATH)";
  it.each([
    [{ harness: "gemini", state: "missing" }, googleSignedOut, ["Not available on this computer"]],
    [
      { harness: "gemini", state: "missing", version: installed.version },
      googleSignedOut,
      ["Installs on first use", "Install"],
    ],
    [{ harness: "gemini", state: "failed", error: overrideError }, googleAccount, [overrideError]],
    [
      { harness: "gemini", state: "failed", version: installed.version, error: "Offline" },
      googleSignedOut,
      ["Install failed", "its install failed: Offline; the next turn tries again", "Try again"],
    ],
    [
      {
        harness: "gemini",
        state: "installing",
        version: installed.version,
        receivedBytes: 45,
        totalBytes: 100,
      },
      googleSignedOut,
      ["Installing 1.5.14 · 45%"],
    ],
    [installed, googleSignedOut, ["Not signed in", "Sign in"]],
    [installed, googleAccount, ["Signed in", "Google AI Pro"]],
  ] satisfies [HarnessCli, HarnessAuth, string[]][])(
    "shows the CLI and login the engine reports (%j)",
    (cli, auth, labels) => {
      const state = readLocalAgent(
        { data: { clis: [cli], auth: [auth], logins: [] }, isFetching: false, isError: false },
        "gemini"
      );
      const html = renderToStaticMarkup(createElement(LocalAgentRow, { harness: "gemini", state }));
      expect(html.includes('aria-label="Gemini options"')).toBe(
        state.status === "signed-in" && state.auth.source === "login"
      );
      for (const label of ["Gemini", ...labels]) expect(html).toContain(`>${label}<`);
      for (const action of ["Install", "Try again"]) {
        expect(html.includes(`>${action}</button>`)).toBe(labels.includes(action));
      }
    }
  );
});
