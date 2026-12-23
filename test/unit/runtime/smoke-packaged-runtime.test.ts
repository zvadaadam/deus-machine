import { createRequire } from "node:module";
import { DEFAULT_PINS, toolForHarness } from "@zvada/agent-server/core";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { assertFirstUseClis } = require("../../../scripts/runtime/smoke/engine-ready.cjs");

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
