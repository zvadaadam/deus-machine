import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PersonStep } from "@shared/person-step";
import { PersonStepCard, type PersonStepState } from "@/features/session/ui/PersonStepCard";

vi.mock("@/assets/agents", () => ({ getAgentLogo: () => "i" }));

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
    ["an app with a key", linear, { status: "todo", way: "setup" }, "Set up"],
    ["an app with no account", linear, { status: "todo", way: "install" }, "Add"],
    ["an agent not installed", codex, { status: "todo", way: "install" }, "Install"],
    ["an agent set up elsewhere", codex, { status: "todo", way: "setup" }, "Open AI Providers"],
    ["a sign-in page closed too early", linear, { status: "doing" }, "Open again"],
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
