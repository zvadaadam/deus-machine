// The chat's tool answers from the computer's own accounts. It can neither
// take a step nor let a tool argument choose the words of a completion.
import { expect, it, onTestFinished, vi } from "vitest";
import type { AgentAuthAnswer } from "@shared/agent-auth";
import type { IntegrationsState } from "@shared/integrations/types";
import { getAllSettings } from "../../../src/services/settings.service";
import { waitForStep } from "../../../src/services/agent/step-waits";
import { invalidate } from "../../../src/services/query-engine";
import { personStep } from "../../../src/services/agent/person-step";
import { ghSignInStatus } from "../../../src/services/gh-identity.service";
import { getState } from "../../../src/services/integrations";
import { checkApp } from "../../../src/services/integrations/checks";

vi.mock("../../../src/services/gh-identity.service", () => ({
  ghSignInStatus: vi.fn(),
  publishGhAuthChange: vi.fn(),
}));
vi.mock("../../../src/services/settings.service", () => ({
  getAllSettings: vi.fn(() => ({ experimental_customize: true })),
}));
vi.mock("../../../src/services/integrations/checks", () => ({ checkApp: vi.fn() }));
vi.mock("../../../src/services/integrations", () => ({ getState: vi.fn() }));

const agents = { status: vi.fn<() => Promise<AgentAuthAnswer>>() };
const harness = "codex-app-server";

it("checks the local CLI without passing account details into the follow-up", async () => {
  const step = { step: "github" } as const;
  vi.mocked(ghSignInStatus)
    .mockResolvedValueOnce({ isInstalled: false, isAuthenticated: false })
    .mockResolvedValueOnce({ isInstalled: true, isAuthenticated: false })
    .mockResolvedValueOnce({ isInstalled: true, isAuthenticated: true, login: "river" });
  expect((await personStep(step, agents)).text).toMatch(/cannot connect/);
  expect((await personStep(step, agents)).text).toMatch(/button.*End your turn/);
  expect(await personStep(step, agents)).toMatchObject({
    text: expect.stringMatching(/already signed in.*Go on/),
    reply: "I signed in to GitHub. Carry on.",
  });
  vi.mocked(ghSignInStatus).mockResolvedValueOnce({
    isInstalled: true,
    isAuthenticated: false,
    checkFailed: true,
  });
  expect(await personStep(step, agents)).toEqual({
    text: expect.stringContaining("could not check GitHub"),
  });
});

it("distinguishes installation, a missing login and an installed agent ready to run", async () => {
  const step = { step: "agent", agent: harness } as const;
  const clis = [{ harness, state: "ready" as const }];
  agents.status
    .mockResolvedValueOnce({
      clis: [{ harness, state: "missing", version: "1.0" }],
      auth: [],
      logins: [],
    })
    .mockResolvedValueOnce({
      clis,
      auth: [{ harness, state: "signed_out", methods: [] }],
      logins: [],
    })
    .mockResolvedValueOnce({
      clis,
      auth: [{ harness, state: "signed_in", methods: [], email: "private@example.org" }],
      logins: [],
    });
  expect((await personStep(step, agents)).text).toContain("install Codex");
  expect((await personStep(step, agents)).text).toContain("sign in to Codex");
  expect(await personStep(step, agents)).toEqual({
    text: "Codex is already signed in. Go on.",
    reply: "Codex is ready. Carry on.",
  });
  agents.status.mockResolvedValueOnce({
    clis: [{ harness, state: "installing" }],
    auth: [],
    logins: [],
  });
  const progress = await personStep(step, agents);
  expect(progress.text).toContain("installing Codex");
  expect(progress.text).not.toMatch(/button|message arrives/);
  expect(progress.reply).toBeUndefined();
});

it("offers only catalog apps and follows availability even before an install", async () => {
  const state: IntegrationsState = {
    catalogVersion: "test",
    apps: [],
    skills: [],
    plugins: [],
    unavailable: {},
    brokered: {},
    cloudTurns: false,
  };
  vi.mocked(getState).mockReturnValue(state);
  const step = { step: "app", app: "linear" } as const;
  expect((await personStep(step, agents)).text).toContain("connect Linear");
  vi.mocked(getAllSettings).mockReturnValueOnce({});
  expect((await personStep(step, agents)).text).toContain("cannot connect Linear");
  state.unavailable.linear = "soon";
  expect((await personStep(step, agents)).text).toContain("cannot connect Linear");
  const unknown = { step: "app", app: "my-custom-server" } as const;
  expect(await personStep(unknown, agents)).toMatchObject({
    isError: true,
    text: expect.stringMatching(/Nothing was shown.*linear/),
  });
});

it("a saved or rejected key sends nothing, a checked correction sends once without a window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const step = { step: "app", app: "render" } as const;
  const app: IntegrationsState["apps"][number] = {
    id: step.app,
    enabled: true,
    connection: null,
    checkedAt: null,
    checkError: null,
    toolCount: null,
  };
  vi.mocked(getState).mockReturnValue({
    catalogVersion: "test",
    apps: [app],
    skills: [],
    plugins: [],
    unavailable: {},
    brokered: {},
    cloudTurns: false,
  });
  const send = vi.fn(async (_message: string) => {});
  const confirm = (since?: string) => personStep(step, agents, since);
  expect(await waitForStep({ sessionId: "s", partId: "p", step }, confirm, send)).toEqual({
    armed: true,
    done: false,
  });
  const changed = async () => {
    invalidate(["integrations"]);
    await Promise.resolve();
  };
  app.connection = { kind: "secret", status: "active", label: null, lastError: null };
  await changed();
  expect((await confirm()).text).toContain("checking Render");
  app.checkedAt = new Date().toISOString();
  app.checkError = "bad key";
  vi.mocked(checkApp).mockClear();
  vi.advanceTimersByTime(1000);
  await changed();
  await changed();
  expect(checkApp).not.toHaveBeenCalled();
  app.connection.status = "needs_reauth";
  await changed();
  app.connection.status = "active";
  app.checkedAt = null;
  app.checkError = null;
  await changed();
  expect(send).not.toHaveBeenCalled();
  app.checkedAt = new Date().toISOString();
  vi.advanceTimersByTime(1000);
  vi.mocked(getAllSettings).mockReturnValueOnce({ experimental_customize: false });
  await changed();
  expect(send).not.toHaveBeenCalled();
  vi.mocked(checkApp).mockClear();
  invalidate(["settings"]);
  await Promise.resolve();
  expect(checkApp).toHaveBeenCalledExactlyOnceWith("render");
  expect(send).not.toHaveBeenCalled();
  app.checkedAt = new Date().toISOString();
  await changed();
  expect(send).toHaveBeenCalledOnce();
  await changed();
  expect(send).toHaveBeenCalledExactlyOnceWith("I connected Render. Carry on.");
});
