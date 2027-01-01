// The visible action for each account state, including setup in Customize
// and a code the person can paste into the chat.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PersonStep } from "@shared/person-step";
import { Step } from "@/features/session/ui/Step";
import { composeSnapshot } from "@shared/integrations/compose";
import { CATALOG } from "@shared/integrations/catalog";
import {
  PersonStepCard,
  type PersonStepState,
  type PersonStepCardProps,
} from "@/features/session/ui/PersonStepCard";

vi.mock("@/assets/agents", () => ({ getAgentLogo: () => "i" }));

const data = vi.hoisted(() => ({
  customize: true,
  state: vi.fn(),
  auth: vi.fn(),
  gh: vi.fn(),
  call: vi.fn(),
  button: vi.fn(),
  connect: vi.fn(),
}));
vi.mock("@/platform/ws", async (original) => ({
  ...(await original<typeof import("@/platform/ws")>()),
  call: data.call,
}));
vi.mock("@/platform/native/window", async (original) => ({
  ...(await original<typeof import("@/platform/native/window")>()),
  openExternalPending: () => ({ cancel: vi.fn() }),
}));
vi.mock("@/features/customize/lib/useConnectFlow", () => ({
  signInNeedsThisComputer: () => false,
  useConnectFlow: () => ({ start: data.connect, pending: false }),
}));
vi.mock("@/features/session/ui/PersonStepCard", async (original) => {
  const { PersonStepCard } =
    await original<typeof import("@/features/session/ui/PersonStepCard")>();
  return {
    PersonStepCard: (props: PersonStepCardProps) => {
      data.button(props.onAction);
      return createElement(PersonStepCard, props);
    },
  };
});
vi.mock("@/features/session/context", () => ({ useSession: () => ({ sessionId: "chat" }) }));
vi.mock("@/shared/hooks/useExperimentalFeature", () => ({
  useExperimentalFeature: () => data.customize,
}));
vi.mock("@/features/customize/api/integrations.queries", () => ({ useIntegrations: data.state }));
vi.mock("@/features/settings/api/settings.queries", () => ({ useAgentAuth: data.auth }));
vi.mock("@/features/workspace/api", () => ({ useGhSignIn: data.gh }));

const github: PersonStep = { step: "github" };
const codex: PersonStep = { step: "agent", agent: "codex-app-server" };
const linear: PersonStep = { step: "app", app: "linear" };

const card = (step: PersonStep, state: PersonStepState) =>
  renderToStaticMarkup(
    createElement(PersonStepCard, { step, name: "Its name", state, onAction: vi.fn() })
  );
const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(([, inner]) =>
    inner!.replace(/<[^>]*>/g, "")
  );

describe("the step card", () => {
  it.each<[string, PersonStep, PersonStepState, string]>([
    ["a sign-in", github, { status: "todo" }, "Sign in"],
    ["an app", linear, { status: "todo" }, "Connect"],
    ["an app signed out", linear, { status: "todo", way: "again" }, "Sign in again"],
    ["an app with a key", linear, { status: "todo", way: "setup" }, "Open Customize"],
    ["a disabled app", linear, { status: "todo", way: "off" }, "Open Customize"],
    ["a failed account check", linear, { status: "todo", way: "check" }, "Open Customize"],
    ["an agent not installed", codex, { status: "todo", way: "install" }, "Install"],
    ["an agent set up elsewhere", codex, { status: "todo", way: "setup" }, "Open AI Providers"],
    ["a sign-in page closed too early", codex, { status: "doing" }, "Open again"],
    ["a status not read", codex, { status: "unknown" }, "Check again"],
  ])("offers one way on for %s", (_, step, state, label) => {
    expect(buttons(card(step, state))).toEqual([label]);
  });

  it.each<[string, PersonStepState]>([
    ["checking", { status: "checking" }],
    ["done", { status: "done", as: "ada@example.com" }],
    ["installing", { status: "doing", install: { percent: 42 } }],
    ["not possible here", { status: "unavailable", why: "other-computer" }],
  ])("has no button while there is nothing to press: %s", (_, state) => {
    expect(buttons(card(codex, state))).toEqual([]);
  });

  it("keeps the pressed button focusable, so the keyboard is not sent back to the page", () => {
    const html = card(github, { status: "todo", busy: true });
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toMatch(/\sdisabled(=|>|\s)/);
  });

  it("offers GitHub's code to copy beside the page that asks for it", () => {
    const html = card(github, { status: "doing", code: "WDJB-MJHT" });
    expect(html).toContain('aria-label="Copy code WDJB-MJHT"');
    expect(buttons(html)).toEqual(["WDJB-MJHT", "Open GitHub"]);
  });
});

const renderStep = (step: PersonStep) =>
  renderToStaticMarkup(createElement(Step, { step, partId: "p" }));

it("offers a fresh read when the GitHub check failed", () => {
  data.call.mockClear();
  const refetch = vi.fn();
  data.gh.mockReturnValue({
    ghStatus: { refetch, data: { isInstalled: true, isAuthenticated: false, checkFailed: true } },
  });
  const html = renderStep(github);
  expect(html).toContain("Couldn’t check");
  expect(buttons(html)).toEqual(["Check again"]);
  data.button.mock.lastCall![0]();
  expect(refetch).toHaveBeenCalledOnce();
  expect(data.call).not.toHaveBeenCalled();
});

it("shows the app read in progress without arming a wait", () => {
  const refetch = vi.fn();
  const error = new Error("Disconnected");
  data.call.mockClear();
  data.state.mockReturnValueOnce({ error, refetch });
  expect(buttons(renderStep(linear))).toEqual(["Check again"]);
  data.button.mock.lastCall![0]();
  expect(refetch).toHaveBeenCalledOnce();
  expect(data.call).not.toHaveBeenCalled();
  data.state.mockReturnValueOnce({ error, refetch, isFetching: true });
  expect(renderStep(linear)).toContain("Checking…");
});

it("starts sign-in even if the chat moved on and rereads after a failed send", async () => {
  const refetch = vi.fn();
  const mutate = vi.fn();
  data.gh.mockReturnValue({
    ghStatus: { data: { isInstalled: true, isAuthenticated: false }, refetch },
    mutate,
  });
  renderStep(github);
  data.call.mockResolvedValueOnce({ armed: false, done: false });
  data.button.mock.lastCall![0]();
  await Promise.resolve();
  expect(mutate).toHaveBeenCalledOnce();
  data.call.mockRejectedValueOnce(new Error("Queue full"));
  data.button.mock.lastCall![0]();
  await Promise.resolve();
  expect(refetch).toHaveBeenCalledOnce();
  expect(mutate).toHaveBeenCalledOnce();
});

it("each click on an unconnected app starts a fresh attempt", async () => {
  const snapshot = composeSnapshot(CATALOG, {
    catalogVersion: CATALOG.version,
    apps: [],
    skills: [],
    plugins: [],
    brokered: {},
    unavailable: {},
    cloudTurns: false,
  });
  data.state.mockReturnValue({ data: snapshot });
  data.call.mockResolvedValue({ armed: true, done: false });
  for (let count = 1; count <= 2; count++) {
    expect(buttons(renderStep(linear))).toEqual(["Connect"]);
    data.button.mock.lastCall![0]();
    await Promise.resolve();
    expect(data.connect).toHaveBeenCalledTimes(count);
  }
});

it("offers no app action when Customize is off and routes local commands and keys to Customize", () => {
  const snapshot = composeSnapshot(CATALOG, {
    catalogVersion: CATALOG.version,
    apps: [
      {
        id: "linear",
        enabled: true,
        connection: { kind: "oauth", status: "active", label: null, lastError: null },
        checkedAt: null,
        checkError: null,
        toolCount: null,
      },
    ],
    skills: [],
    plugins: [],
    brokered: {},
    unavailable: {},
    cloudTurns: false,
  });
  data.state.mockReturnValue({ data: snapshot });
  data.customize = false;
  const blocked = renderStep(linear);
  expect(blocked).toContain("Customize is off");
  expect(buttons(blocked)).toEqual([]);
  data.customize = true;
  expect(buttons(renderStep(linear))).toEqual(["Open Customize"]);
  expect(renderStep(linear)).toContain("Not checked");
  for (const app of ["playwright", "render"])
    expect(buttons(renderStep({ step: "app", app }))).toEqual(["Open Customize"]);
});

it("a manual sign-in stays in chat with its code form and the original page", () => {
  const harness = "gemini";
  data.auth.mockReturnValue({
    data: {
      clis: [{ harness, state: "ready" }],
      auth: [{ harness, state: "signed_out", methods: [] }],
      logins: [{ harness, loginId: "test", codeUrl: "https://example.org/login" }],
    },
  });
  const html = renderStep({ step: "agent", agent: harness });
  expect(html).toContain("Paste the code the sign-in page shows");
  expect(buttons(html)).toEqual(["Open again", "Continue"]);
});
