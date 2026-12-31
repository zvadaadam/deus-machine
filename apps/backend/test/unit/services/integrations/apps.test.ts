import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { memoryDatabase, scratchDir, testCatalog } from "./fixtures";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  dir: "",
  invalidations: 0,
  ghToken: "gho_cli_token" as string | null | Promise<string | null>,
  ghCalls: 0,
  failFetch: null as string | null,
}));

vi.mock("../../../../src/lib/database", () => ({
  getDatabase: () => state.db,
  get DB_PATH() {
    return `${state.dir}/deus.db`;
  },
}));
vi.mock("../../../../src/services/settings.service", async (original) => ({
  ...(await original<typeof import("../../../../src/services/settings.service")>()),
  getAllSettings: () => ({ experimental_customize: true }),
}));
vi.mock("../../../../src/services/gh.service", () => ({
  runGh: async () => {
    state.ghCalls += 1;
    const token = await state.ghToken;
    return token
      ? { success: true, stdout: token }
      : { success: false, error: "gh_not_authenticated", message: "not signed in" };
  },
}));
vi.mock("@shared/integrations/catalog", async () => {
  const { testCatalog: catalog } = await import("./fixtures");
  return { CATALOG: catalog() };
});
// Probing would reach the network: answer for the server instead.
vi.mock("../../../../src/services/integrations/probe", () => ({
  probeServer: vi.fn(async () => ({
    ok: true,
    tools: [{ name: "list_issues", description: "List issues", readOnly: true }],
    unauthorized: false,
    error: null,
  })),
}));
// Skill downloads are covered in skills.test.ts.
vi.mock("../../../../src/services/integrations/skill-files", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../../src/services/integrations/skill-files")>();
  return {
    ...actual,
    fetchSkill: async () => {
      if (state.failFetch) throw new Error(state.failFetch);
      const fs = await import("fs");
      const path = await import("path");
      const work = fs.mkdtempSync(path.join(state.dir, "fetch-"));
      const staged = path.join(work, "skill");
      fs.mkdirSync(staged);
      fs.writeFileSync(path.join(staged, "SKILL.md"), "---\nname: plan\ndescription: Plans\n---\n");
      return {
        dir: staged,
        workDir: work,
        sha: "b".repeat(40),
        name: "plan",
        description: "Plans",
        files: 1,
      };
    },
  };
});

import { onInvalidate } from "../../../../src/services/query-engine";
import { personStep } from "../../../../src/services/agent/person-step";
import { forgetStepWaits, waitForStep } from "../../../../src/services/agent/step-waits";
import { composeSnapshot } from "@shared/integrations/compose";
import { appStepAction } from "@shared/person-step";
import {
  getState,
  proxyMcp,
  resolveCloudTurnExtensions,
  resolveTurnApps,
  startIntegrations,
} from "../../../../src/services/integrations";
import {
  connectApp,
  disconnectApp,
  installApp,
  setAppEnabled,
  uninstallApp,
} from "../../../../src/services/integrations/apps";
import {
  __appProxyKeyForTests,
  APP_PROXY_PATH,
} from "../../../../src/services/integrations/app-proxy";
import { installPlugin, uninstallPlugin } from "../../../../src/services/integrations/plugins";
import {
  installSkill,
  reinstallSkill,
  resumeSkillInstalls,
  setSkillEnabled,
  settleSkillJobs,
  uninstallSkill,
} from "../../../../src/services/integrations/skills";
import { credentialsFor } from "../../../../src/services/integrations/credentials";
import { probeServer, type ProbeResult } from "../../../../src/services/integrations/probe";
import { attachConnection } from "../../../../src/services/integrations/accounts";
import { checkApp, settleChecks } from "../../../../src/services/integrations/checks";
import { markNeedsReauth } from "../../../../src/services/integrations/events";
import {
  getConnection,
  getInstallation,
  readAppTools,
  recordAppCheck,
  upsertInstallation,
} from "../../../../src/services/integrations/store";
import * as vault from "../../../../src/services/integrations/vault";
import { __resetCredentialCacheForTests } from "../../../../src/services/integrations/credentials";

const PORT = 4100;

beforeEach(() => {
  state.db = memoryDatabase();
  state.dir = scratchDir("deus-integrations-");
  state.invalidations = 0;
  state.ghToken = "gho_cli_token";
  state.ghCalls = 0;
  state.failFetch = null;
  process.env.DEUS_VAULT_KEY = "11".repeat(32);
  process.env.DEUS_SKILLS_HOME = state.dir;
  delete process.env.DEUS_CLOUD_EXTENSIONS;
  vault.__resetVaultKeyForTests();
  __resetCredentialCacheForTests();
  startIntegrations(PORT);
  return onInvalidate(() => {
    state.invalidations++;
  });
});

afterEach(async () => {
  forgetStepWaits();
  await settleChecks();
  await settleSkillJobs();
  state.db?.close();
  delete process.env.DEUS_SKILLS_HOME;
});

const snapshot = () => composeSnapshot(testCatalog(), getState());
const app = (id: string) => snapshot().apps.find((v) => v.app.id === id)!;
const skill = (id: string) => snapshot().skills.find((v) => v.skill.id === id)!;
const appProxy = (id: string) => ({
  type: "http",
  url: `http://127.0.0.1:${PORT}${APP_PROXY_PATH}/${id}`,
  headers: { Authorization: `Bearer ${__appProxyKeyForTests()}` },
  required: false,
});

async function clickFor(app: string) {
  const step = { step: "app", app } as const;
  const send = vi.fn(async (_message: string) => {});
  await waitForStep(
    { step, partId: "card", sessionId: "chat" },
    (since) => personStep(step, { status: vi.fn() }, since),
    send
  );
  return send;
}

describe("apps", () => {
  it("switching an app back on needs a successful check started after the click", async () => {
    await connectApp({ appId: "sentry", values: { token: "first" } });
    await settleChecks();
    const held = Promise.withResolvers<ProbeResult>();
    const current = Promise.withResolvers<ProbeResult>();
    const probe = vi
      .mocked(probeServer)
      .mockClear()
      .mockReturnValueOnce(held.promise)
      .mockReturnValueOnce(current.promise);
    const old = checkApp("sentry");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    setAppEnabled("sentry", false);
    const send = await clickFor("sentry");
    setAppEnabled("sentry", true);
    await Promise.resolve();
    held.resolve({ ok: true, tools: [], error: null, unauthorized: false });
    await old;
    await Promise.resolve();
    const before = send.mock.calls.length;
    current.resolve({ ok: true, tools: [], error: null, unauthorized: false });
    await settleChecks();
    expect(before).toBe(0);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledExactlyOnceWith("I connected Sentry. Carry on.");
  });

  function acceptOnlyFirstLogin() {
    const probe = vi.mocked(probeServer).mockClear();
    const acceptFirstLogin: typeof probeServer = async (server) => {
      const ok =
        server.type !== "stdio" && server.headers?.Authorization === "Bearer gho_cli_token";
      return { ok, tools: [], unauthorized: !ok, error: ok ? null : "Refused" };
    };
    probe.mockImplementationOnce(acceptFirstLogin).mockImplementationOnce(acceptFirstLogin);
    return probe;
  }

  it("checks a new CLI login even while the previous login is cached", async () => {
    const connect = () => connectApp({ appId: "github", values: { fromCli: "gh" } });
    await connect();
    await settleChecks();
    disconnectApp("github");
    const send = await clickFor("github");
    state.ghToken = "second";
    const probe = acceptOnlyFirstLogin();
    await connect();
    await settleChecks();
    expect(send).not.toHaveBeenCalled();
    expect(app("github").readiness).toBe("needs_reauth");
    expect(state.ghCalls).toBe(5); // Each connect and its check, then one retry after refusal.
    expect(probe).toHaveBeenCalledTimes(2);
    for (const [server] of probe.mock.calls)
      expect(server).toMatchObject({ headers: { Authorization: "Bearer second" } });
  });

  it.each([null, "second"])(
    "switching GitHub back on checks the CLI login now (%s)",
    async (login) => {
      await connectApp({ appId: "github", values: { fromCli: "gh" } });
      await settleChecks();
      setAppEnabled("github", false);
      recordAppCheck("github", { error: null, at: new Date(Date.now() - 1000).toISOString() });
      state.ghToken = login;
      const send = await clickFor("github");
      const probe = login ? acceptOnlyFirstLogin() : vi.mocked(probeServer).mockClear();
      setAppEnabled("github", true);
      await Promise.resolve(); // The switch notifies the wait in a microtask.
      await settleChecks();
      expect(send).not.toHaveBeenCalled();
      expect(app("github").readiness).toBe("needs_reauth");
      expect(probe).toHaveBeenCalledTimes(login ? 2 : 0);
    }
  );

  it.each(["first", null])(
    "a retired check's late CLI result (%s) cannot change the proxy login",
    async (login) => {
      const connect = () => connectApp({ appId: "github", values: { fromCli: "gh" } });
      await connect();
      await settleChecks();
      const older = Promise.withResolvers<string | null>();
      state.ghToken = older.promise;
      const oldCheck = checkApp("github");
      disconnectApp("github");
      state.ghToken = "second";
      await connect();
      await settleChecks();
      older.resolve(login);
      await oldCheck;

      const reads = state.ghCalls;
      const current = getConnection(getInstallation("app", "github")!.connectionId!);
      expect(await credentialsFor(app("github").app, current)).toMatchObject({
        headers: { Authorization: "Bearer second" },
      });
      expect(state.ghCalls).toBe(reads);
    }
  );

  it("a CLI login recovered without a waiting chat has to pass its own check", async () => {
    await connectApp({ appId: "github", values: { fromCli: "gh" } });
    await settleChecks();
    const ask = () => personStep({ step: "app", app: "github" }, { status: vi.fn() });
    expect((await ask()).reply).toBeDefined();
    markNeedsReauth(getInstallation("app", "github")!.connectionId!, "Sign in again");
    state.ghToken = "second";
    const probe = acceptOnlyFirstLogin();
    await resolveTurnApps();
    const answer = await ask();
    await settleChecks();
    expect(answer.reply).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(app("github").readiness).toBe("needs_reauth");
    expect((await ask()).text).toContain("button");
    expect(appStepAction(app("github"))).toBe("setup");
  });

  it("a server response for the previous CLI login cannot confirm a recovered login", async () => {
    await connectApp({ appId: "github", values: { fromCli: "gh" } });
    await settleChecks();
    const held = Promise.withResolvers<ProbeResult>();
    const probe = vi.mocked(probeServer).mockClear().mockReturnValueOnce(held.promise);
    const oldCheck = checkApp("github");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    markNeedsReauth(getInstallation("app", "github")!.connectionId!, "Sign in again");
    state.ghToken = "second";
    await resolveTurnApps();
    held.resolve({ ok: true, tools: [], error: null, unauthorized: false });
    await oldCheck;
    expect(appStepAction(app("github"))).toBe("checking");
  });

  it("CLI recovery cannot reattach an account disconnected while reading the login", async () => {
    await connectApp({ appId: "github", values: { fromCli: "gh" } });
    await settleChecks();
    markNeedsReauth(getInstallation("app", "github")!.connectionId!, "Sign in again");
    const login = Promise.withResolvers<string>();
    state.ghToken = login.promise;
    const turn = resolveTurnApps();
    disconnectApp("github");
    login.resolve("first");
    expect((await turn).servers.github).toBeUndefined();
    expect(getInstallation("app", "github")!.connectionId).toBeNull();
  });

  it("a present CLI token that the server refuses never completes the step", async () => {
    await connectApp({ appId: "github", values: { fromCli: "gh" } });
    await settleChecks();
    markNeedsReauth(getInstallation("app", "github")!.connectionId!, "Sign in again");
    const refused = { ok: false, unauthorized: true, tools: [], error: "Rejected" };
    vi.mocked(probeServer).mockResolvedValueOnce(refused).mockResolvedValueOnce(refused);
    recordAppCheck("github", { error: null, at: "2000-01-01T00:00:00.000Z" });
    const send = await clickFor("github");
    await resolveTurnApps();
    await settleChecks();
    expect(app("github").readiness).toBe("needs_reauth");
    expect(send).not.toHaveBeenCalled();
  });

  it("the tool starts a missing check and a second call shares it", async () => {
    upsertInstallation({ kind: "app", itemId: "context7", explicit: true });
    const probe = vi.mocked(probeServer).mockClear();
    const ask = () => personStep({ step: "app", app: "context7" }, { status: vi.fn() });
    expect((await ask()).text).toContain("Deus is checking");
    await ask();
    await settleChecks();
    expect(probe).toHaveBeenCalledOnce();
    expect((await ask()).reply).toBeDefined();
  });

  it("a replacement account waits for its own check", async () => {
    await connectApp({ appId: "sentry", values: { token: "first" } });
    await settleChecks();
    expect(app("sentry").toolCount).toBe(1);
    const check = Promise.withResolvers<ProbeResult>();
    vi.mocked(probeServer).mockReturnValueOnce(check.promise);
    await connectApp({ appId: "sentry", values: { token: "replacement" } });
    const before = app("sentry");
    check.resolve({ ok: true, tools: [], unauthorized: false, error: null });
    await settleChecks();
    expect(before).toMatchObject({ toolCount: null, checkedAt: null, checkError: null });
    expect(app("sentry").toolCount).toBe(0);
  });

  it("checks a replacement immediately and ignores the old account's late result", async () => {
    const old = Promise.withResolvers<ProbeResult>();
    const probe = vi.mocked(probeServer).mockClear().mockReturnValueOnce(old.promise);
    await connectApp({ appId: "sentry", values: { token: "first" } });
    const earlier = checkApp("sentry");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    await connectApp({ appId: "sentry", values: { token: "replacement" } });
    const current = checkApp("sentry");
    try {
      expect(current).not.toBe(earlier);
      await current;
      expect(app("sentry").toolCount).toBe(1);
    } finally {
      old.resolve({ ok: false, tools: [], unauthorized: false, error: "old failure" });
      await earlier;
    }
    expect(app("sentry")).toMatchObject({ toolCount: 1, checkError: null });
  });

  it("a retired retry cannot mark the reused account for sign-in", async () => {
    const held = Promise.withResolvers<ProbeResult>();
    const refused = { ok: false, unauthorized: true, error: "Rejected", tools: [] };
    const probe = vi
      .mocked(probeServer)
      .mockClear()
      .mockResolvedValueOnce(refused)
      .mockReturnValueOnce(held.promise);
    await connectApp({ appId: "sentry", values: { token: "first" } });
    const old = checkApp("sentry");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    attachConnection("sentry", getInstallation("app", "sentry")!.connectionId!);
    held.resolve(refused);
    await old;
    await settleChecks();
    expect(app("sentry")).toMatchObject({ readiness: "ready", toolCount: 1, checkError: null });
  });

  it("checks a pasted credential another backend saved after this backend started empty", async () => {
    vi.resetModules();
    const writer = await import("../../../../src/services/integrations/apps");
    const writerChecks = await import("../../../../src/services/integrations/checks");
    await writer.connectApp({ appId: "sentry", values: { token: "fixture" } });
    await writerChecks.settleChecks();
    await checkApp("sentry");
    expect(app("sentry")).toMatchObject({ readiness: "ready", checkError: null });
    expect(getConnection(getInstallation("app", "sentry")!.connectionId!)?.status).toBe("active");
  });

  it("pushes state only: nothing installed is a few bytes, however large the catalog", () => {
    const pushed = getState();
    expect(pushed).toMatchObject({ apps: [], skills: [], plugins: [] });
    expect(JSON.stringify(pushed).length).toBeLessThan(300);
    expect(app("linear").readiness).toBe("not_installed");
  });

  it("an app that needs no account is ready once installed, and is named directly", async () => {
    installApp("context7");
    expect(app("context7").readiness).toBe("ready");
    const { servers } = await resolveTurnApps();
    expect(servers.context7).toEqual({
      type: "http",
      url: "https://mcp.context7.test/mcp",
      required: false,
    });
  });

  it("a Codex turn names an app's server deus_<id>, where its user's own config has none", async () => {
    installApp("context7");
    await connectApp({ appId: "sentry", values: { token: "t1" } });
    const { servers } = await resolveTurnApps("codex-app-server");
    expect(Object.keys(servers).sort()).toEqual(["deus_context7", "deus_sentry"]);
    expect(servers.deus_sentry).toEqual(appProxy("sentry"));
    expect(Object.keys((await resolveTurnApps("claude-code")).servers).sort()).toEqual([
      "context7",
      "sentry",
    ]);
  });

  it("installing is not authorizing: an OAuth app waits for its account and stays out of turns", async () => {
    installApp("linear");
    expect(app("linear").readiness).toBe("needs_connection");
    const { servers, skipped } = await resolveTurnApps();
    expect(servers.linear).toBeUndefined();
    expect(skipped).toContainEqual({ appId: "linear", reason: "Not connected" });
  });

  it("a pasted token is sealed at rest, and a turn names the app proxy, never the token", async () => {
    expect(await connectApp({ appId: "sentry", values: { token: "sntrys_secret" } })).toEqual({
      status: "connected",
    });
    expect(app("sentry")).toMatchObject({ installed: true, readiness: "ready" });

    const raw = state.db!.prepare("SELECT credential FROM integration_connections").get() as {
      credential: string;
    };
    expect(raw.credential).not.toContain("sntrys_secret");

    const turn = await resolveTurnApps();
    expect(turn.servers.sentry).toEqual(appProxy("sentry"));
    expect(JSON.stringify(turn)).not.toContain("sntrys_secret");

    // The app proxy is what holds it, per request.
    const row = getInstallation("app", "sentry")!;
    const credentials = await credentialsFor(app("sentry").app, getConnection(row.connectionId!));
    expect(credentials).toMatchObject({
      ok: true,
      headers: { Authorization: "Bearer sntrys_secret" },
    });
  });

  it("nothing a client reads carries a credential", async () => {
    await connectApp({ appId: "sentry", values: { token: "sntrys_secret" } });
    await settleChecks();
    expect(JSON.stringify(getState())).not.toContain("sntrys_secret");
    expect(JSON.stringify(readAppTools("sentry"))).not.toContain("sntrys_secret");
  });

  it("a local server gets its variables in its environment", async () => {
    await connectApp({ appId: "exa", values: { EXA_API_KEY: "exa-key" } });
    const { servers } = await resolveTurnApps();
    expect(servers.exa).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "exa-mcp-server"],
      env: { EXA_API_KEY: "exa-key" },
      required: false,
    });
  });

  it("rejects blank pasted credentials before asking the vault to seal them", async () => {
    const init = vi.spyOn(vault, "initVault");
    try {
      await expect(connectApp({ appId: "exa", values: {} })).rejects.toThrow("API key is required");
      await expect(connectApp({ appId: "sentry", values: { token: "  " } })).rejects.toThrow(
        /Paste your/
      );
      expect(init).not.toHaveBeenCalledWith("seal");
    } finally {
      init.mockRestore();
    }
  });

  it("a switched-off app stays installed but leaves turns", async () => {
    installApp("context7");
    setAppEnabled("context7", false);
    expect(app("context7").readiness).toBe("disabled");
    expect((await resolveTurnApps()).servers.context7).toBeUndefined();
  });

  it("signing out keeps the app; removing the app forgets its account", async () => {
    await connectApp({ appId: "sentry", values: { token: "t1" } });
    await disconnectApp("sentry");
    expect(app("sentry")).toMatchObject({ installed: true, readiness: "needs_connection" });

    await connectApp({ appId: "sentry", values: { token: "t2" } });
    uninstallApp("sentry");
    expect(app("sentry").installed).toBe(false);
    // No credential stays where no view shows it.
    expect(state.db!.prepare("SELECT COUNT(*) AS n FROM integration_connections").get()).toEqual({
      n: 0,
    });
    installApp("sentry");
    expect(app("sentry").readiness).toBe("needs_connection");
  });

  it("a new key replaces the old account", async () => {
    await connectApp({ appId: "sentry", values: { token: "t1" } });
    await connectApp({ appId: "sentry", values: { token: "t2" } });
    expect(state.db!.prepare("SELECT COUNT(*) AS n FROM integration_connections").get()).toEqual({
      n: 1,
    });
    const row = getInstallation("app", "sentry")!;
    expect(await credentialsFor(app("sentry").app, getConnection(row.connectionId!))).toMatchObject(
      { headers: { Authorization: "Bearer t2" } }
    );
  });

  it("the check records the tools on the app; its page reads them on demand", async () => {
    installApp("context7");
    await settleChecks();
    expect(app("context7")).toMatchObject({ toolCount: 1, checkError: null });
    expect(readAppTools("context7")).toEqual([
      { name: "list_issues", description: "List issues", readOnly: true },
    ]);
    // The pushed state carries the count, not the list.
    expect(JSON.stringify(getState())).not.toContain("List issues");
  });

  it("GitHub CLI login: the token is read from the CLI, never stored, and reused briefly", async () => {
    await connectApp({ appId: "github", values: { fromCli: "gh" } });
    expect(app("github")).toMatchObject({ readiness: "ready" });
    expect(app("github").connection?.label).toBe("GitHub CLI login");
    expect(app("github").connection?.kind).toBe("cli");
    // Nothing is stored for it at all.
    expect(state.db!.prepare("SELECT kind, credential FROM integration_connections").get()).toEqual(
      { kind: "cli", credential: null }
    );
    expect((await resolveTurnApps()).servers.github).toEqual(appProxy("github"));

    const connection = () => getConnection(getInstallation("app", "github")!.connectionId!);
    const github = app("github").app;
    const calls = state.ghCalls;
    expect(await credentialsFor(github, connection())).toMatchObject({
      headers: { Authorization: "Bearer gho_cli_token" },
    });
    expect(await credentialsFor(github, connection())).toMatchObject({ ok: true });
    expect(state.ghCalls - calls).toBeLessThanOrEqual(1);

    // A server that refused the token asks the CLI again.
    state.ghToken = "gho_rotated";
    expect(await credentialsFor(github, connection(), { fresh: true })).toMatchObject({
      headers: { Authorization: "Bearer gho_rotated" },
    });
    state.ghToken = null;
    expect(await credentialsFor(github, connection(), { fresh: true })).toMatchObject({
      ok: false,
      reauth: true,
    });
  });

  it("an account that needs the user says so to every open client, and a CLI login comes back by itself", async () => {
    await connectApp({ appId: "github", values: { fromCli: "gh" } });
    await settleChecks();
    await Promise.resolve();
    const connection = () => getConnection(getInstallation("app", "github")!.connectionId!);
    const before = state.invalidations;

    state.ghToken = null; // gh auth logout
    markNeedsReauth(connection()!.id, "The GitHub CLI is not signed in");
    await Promise.resolve();
    expect(state.invalidations).toBe(before + 1);
    expect(app("github").readiness).toBe("needs_reauth");
    expect((await resolveTurnApps()).servers.github).toBeUndefined();

    state.ghToken = "gho_back"; // gh auth login, outside Deus
    // The next turn has the app again, with no visit to Customize.
    expect((await resolveTurnApps()).servers.github).toBeDefined();
    expect(app("github").readiness).toBe("ready");
    expect(await credentialsFor(app("github").app, connection())).toMatchObject({
      ok: true,
      headers: { Authorization: "Bearer gho_back" },
    });
  });

  it("only GitHub can borrow a CLI login", async () => {
    await expect(connectApp({ appId: "sentry", values: { fromCli: "gh" } })).rejects.toThrow(
      /Paste your auth token/
    );
  });

  it("a server that accepts only vendor-approved clients waits for Deus's client", async () => {
    // No client of Deus's own, and no broker serves it: nothing can sign it in yet.
    expect(app("voicebox")).toMatchObject({ available: false, unavailable: "soon" });
    await expect(connectApp({ appId: "voicebox" })).rejects.toThrow(/coming soon/);
    expect(app("voicebox").installed).toBe(false);
    installApp("voicebox");
    expect(app("voicebox").readiness).toBe("unavailable");
    // One a broker serves waits for the person's Deus account instead.
    expect(app("slack")).toMatchObject({ available: false, unavailable: "account" });
  });

  it("an app that connects through the Deus account waits for one (see cloud-accounts.test.ts)", async () => {
    installApp("instagram");
    expect(app("instagram")).toMatchObject({
      readiness: "unavailable",
      unavailable: "account",
      via: null,
    });
    await expect(connectApp({ appId: "instagram" })).rejects.toThrow(
      /Sign in to your Deus account/
    );
    expect((await resolveTurnApps()).servers.instagram).toBeUndefined();
  });
});

describe("plugins", () => {
  it("installs its parts by reference and removes only what nothing else needs", async () => {
    installApp("context7"); // the user's own install
    installPlugin("ship");
    await settleSkillJobs();

    const plugin = snapshot().plugins.find((p) => p.plugin.id === "ship")!;
    expect(plugin.installed).toBe(true);
    expect(plugin.appsNeedingConnection).toEqual(["linear"]);
    // A part the plugin brought in is the plugin's; one the user installed stays theirs.
    expect(app("linear").installed).toBe(true);
    expect(getInstallation("app", "linear")?.explicit).toBe(false);
    expect(getInstallation("app", "context7")?.explicit).toBe(true);
    expect(skill("acme/plan").readiness).toBe("ready");

    uninstallPlugin("ship");
    expect(app("linear").installed).toBe(false);
    expect(app("context7").installed).toBe(true);
    expect(skill("acme/plan").installed).toBe(false);
  });

  it("an item two plugins share stays until the last one goes", async () => {
    installPlugin("ship");
    installPlugin("triage");
    await settleSkillJobs();
    uninstallPlugin("ship");
    expect(app("linear").installed).toBe(true);
    expect(app("context7").installed).toBe(false);
    uninstallPlugin("triage");
    expect(app("linear").installed).toBe(false);
  });

  it("an app the user connected is theirs: removing the plugin keeps it", async () => {
    installPlugin("triage");
    await connectApp({ appId: "sentry", values: { token: "t" } });
    uninstallPlugin("triage");
    expect(app("sentry")).toMatchObject({ installed: true, readiness: "ready" });
    expect(app("linear").installed).toBe(false);
  });
});

describe("skills", () => {
  it("installs in the background and records the commit on disk", async () => {
    installSkill("acme/plan");
    expect(skill("acme/plan").readiness).toBe("installing");
    await settleSkillJobs();
    expect(skill("acme/plan")).toMatchObject({
      readiness: "ready",
      installedRef: "b".repeat(40),
      // The catalog pins another commit than the one on disk.
      updateAvailable: true,
    });
  });

  it("a failed update keeps the working version, says why, and can still be switched off", async () => {
    const fs = await import("fs");
    installSkill("acme/plan");
    await settleSkillJobs();
    state.failFetch = "offline";
    reinstallSkill("acme/plan");
    await settleSkillJobs();
    expect(skill("acme/plan")).toMatchObject({ readiness: "ready", installedRef: "b".repeat(40) });
    expect(skill("acme/plan").error).toMatch(/Update failed: offline/);

    setSkillEnabled("acme/plan", false);
    expect(skill("acme/plan").readiness).toBe("disabled");
    expect(fs.existsSync(`${state.dir}/.agents/skills/plan`)).toBe(false);
    expect(fs.existsSync(`${state.dir}/.claude/skills/plan`)).toBe(false);
  });

  it("an update Deus quit in the middle of, resumed and failing, keeps the working version", async () => {
    installSkill("acme/plan");
    await settleSkillJobs();
    // What a quit mid-update leaves: the row says installing, the old files are in place.
    upsertInstallation({ kind: "skill", itemId: "acme/plan", status: "installing" });
    state.failFetch = "offline";
    resumeSkillInstalls();
    await settleSkillJobs();
    expect(skill("acme/plan")).toMatchObject({ readiness: "ready", installedRef: "b".repeat(40) });
    expect(skill("acme/plan").error).toMatch(/Update failed: offline/);
  });

  it("an update that fails over files that are gone says so, not that the skill is ready", async () => {
    const fs = await import("fs");
    installSkill("acme/plan");
    await settleSkillJobs();
    // Its folder is gone (a swap cut short, or removed by hand).
    fs.rmSync(`${state.dir}/.agents/skills/plan`, { recursive: true, force: true });
    state.failFetch = "offline";
    reinstallSkill("acme/plan");
    await settleSkillJobs();
    expect(skill("acme/plan").readiness).toBe("error");
    expect(skill("acme/plan").error).toBe("offline");
  });

  it("removing a skill while it downloads leaves nothing behind", async () => {
    const fs = await import("fs");
    installSkill("acme/plan");
    uninstallSkill("acme/plan");
    await settleSkillJobs();
    expect(skill("acme/plan").installed).toBe(false);
    expect(fs.existsSync(`${state.dir}/.agents/skills/plan`)).toBe(false);
    expect(fs.readdirSync(state.dir).filter((name) => name.startsWith("fetch-"))).toEqual([]);
  });

  it("cloud turns carry the complete skill set, [] included, only once the platform takes it", async () => {
    expect(await resolveCloudTurnExtensions()).toEqual({});
    process.env.DEUS_CLOUD_EXTENSIONS = "1";
    expect(await resolveCloudTurnExtensions()).toEqual({ skills: [] });
    installSkill("acme/plan");
    await settleSkillJobs();
    expect(await resolveCloudTurnExtensions()).toEqual({
      skills: [{ name: "plan", repo: "acme/skills", ref: "b".repeat(40), path: "skills/plan" }],
    });
  });

  it("a cloud turn carries public servers, and nothing whose account or process is on this computer", async () => {
    process.env.DEUS_CLOUD_EXTENSIONS = "1";
    installApp("context7"); // a public remote server
    installApp("playwright"); // runs on this computer
    await connectApp({ appId: "sentry", values: { token: "secret-token" } }); // a key held here
    const turn = await resolveCloudTurnExtensions();
    expect(turn.mcpServers).toEqual({
      context7: { type: "http", url: "https://mcp.context7.test/mcp", required: false },
    });
    expect(JSON.stringify(turn)).not.toContain("secret-token");
    expect(app("context7").cloud).toBe(true);
    expect(app("sentry").cloud).toBe(false);
    expect(app("playwright").cloud).toBe(false);
    // Switched off, it leaves cloud turns too.
    setAppEnabled("context7", false);
    expect((await resolveCloudTurnExtensions()).mcpServers).toBeUndefined();
    expect(app("context7").cloud).toBe(false);
  });
});

describe("pushes", () => {
  it("a burst of changes is one push", async () => {
    installPlugin("ship");
    expect(state.invalidations).toBe(0);
    await Promise.resolve();
    expect(state.invalidations).toBe(1);
  });

  it("a pasted key its server refuses tells every open client, like any other account", async () => {
    await connectApp({ appId: "sentry", values: { token: "revoked-key" } });
    await settleChecks();
    await Promise.resolve();
    const before = state.invalidations;
    // The key was revoked at Sentry: its server answers 401, twice.
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(null, { status: 401 })
    );
    const answer = await proxyMcp(
      "sentry",
      new Request("http://127.0.0.1/api/integrations/mcp/sentry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
      })
    );
    expect(await answer.json()).toMatchObject({ id: 1, error: { message: /not connected/ } });
    await Promise.resolve();
    expect(app("sentry").readiness).toBe("needs_reauth");
    expect(state.invalidations).toBe(before + 1);
  });
});
