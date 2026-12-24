import { createRequire } from "node:module";
import { DEFAULT_PINS, toolForHarness } from "@zvada/agent-server/core";
import { expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { assertFirstUseClis } = require("../../../scripts/runtime/smoke/engine-ready.cjs");
const { assertCodexInstall } = require("../../../scripts/runtime/smoke/lib/smoke-helpers.cjs");

const clis = (["claude-code", "codex-app-server", "gemini"] as const).map((harness) => ({
  harness,
  state: "missing",
  version: DEFAULT_PINS[toolForHarness(harness)!],
}));

it("requires the engine's first-use version for each packaged harness", async () => {
  await assertFirstUseClis(clis);
  for (const row of clis) {
    const rest = clis.filter((cli) => cli !== row);
    await expect(assertFirstUseClis(rest)).rejects.toThrow(row.harness);
    await expect(assertFirstUseClis([...rest, { ...row, state: "ready" }])).rejects.toThrow(
      row.harness
    );
    await expect(assertFirstUseClis([...rest, { ...row, version: "stale" }])).rejects.toThrow(
      row.harness
    );
  }
});

it.each([
  { state: "failed", version: DEFAULT_PINS.codex },
  { state: "ready", version: DEFAULT_PINS.codex, source: "host" },
  { state: "ready", version: "stale", source: "cache" },
])("rejects a release install reporting $state $version $source", async (cli) => {
  const harness = "codex-app-server";
  const backend = {
    write: vi.fn(),
    read: vi.fn(async () => ({ clis: [{ harness, ...cli }] })),
  };
  await expect(assertCodexInstall(backend)).rejects.toThrow("Expected Codex");
  expect(backend.write).toHaveBeenCalledExactlyOnceWith("agentPrepareClis", { harness });
  expect(backend.read).toHaveBeenCalledExactlyOnceWith("agentAuth");
});
