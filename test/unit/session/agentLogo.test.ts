import { describe, expect, it, vi } from "vitest";

const logos = vi.hoisted(() => ({
  claude: () => null,
  codex: () => null,
  gemini: () => null,
}));

vi.mock("@/assets/agents/claude-code.svg?react", () => ({ default: logos.claude }));
vi.mock("@/assets/agents/codex.svg?react", () => ({ default: logos.codex }));
vi.mock("@/assets/agents/gemini.svg?react", () => ({ default: logos.gemini }));

const { getAgentLogo } = await import("@/assets/agents");

describe("getAgentLogo", () => {
  it("matches known harness names case-insensitively", () => {
    expect(getAgentLogo("claude-code")).toBe(logos.claude);
    expect(getAgentLogo("Claude-Code")).toBe(logos.claude);
    expect(getAgentLogo("CODEX-APP-SERVER")).toBe(logos.codex);
    expect(getAgentLogo("Gemini")).toBe(logos.gemini);
  });

  it("returns undefined without throwing for missing, empty, or unknown harness values", () => {
    expect(getAgentLogo(undefined)).toBeUndefined();
    expect(getAgentLogo(null)).toBeUndefined();
    expect(getAgentLogo("")).toBeUndefined();
    expect(getAgentLogo("unknown-harness")).toBeUndefined();
  });
});
