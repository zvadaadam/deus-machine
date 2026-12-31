// The chat's tool answers from the computer's own accounts. It can neither
// take a step nor let a tool argument choose the words of a completion.
import { expect, it, vi } from "vitest";
import type { AgentAuthAnswer } from "@shared/agent-auth";
import type { IntegrationsState } from "@shared/integrations/types";
import { personStep, stepMessage } from "../../../src/services/agent/person-step";
import { ghSignInStatus } from "../../../src/services/gh-identity.service";
import { getState } from "../../../src/services/integrations";

vi.mock("../../../src/services/gh-identity.service", () => ({ ghSignInStatus: vi.fn() }));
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
  expect((await personStep(step, agents)).text).toMatch(/already signed in.*Go on/);
  expect(stepMessage(step)).toBe("I signed in to GitHub. Carry on.");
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
  expect((await personStep(step, agents)).text).toBe("Codex is already signed in. Go on.");
  expect(stepMessage(step)).toBe("Codex is ready. Carry on.");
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
  expect(stepMessage(step)).toBe("I connected Linear. Carry on.");
  state.unavailable.linear = "soon";
  expect((await personStep(step, agents)).text).toContain("cannot connect Linear");
  const unknown = { step: "app", app: "my-custom-server" } as const;
  expect(await personStep(unknown, agents)).toMatchObject({
    isError: true,
    text: expect.stringMatching(/Nothing was shown.*linear/),
  });
  expect(() => stepMessage(unknown)).toThrow(/catalog/);
});
