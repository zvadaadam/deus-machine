import { afterEach, beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  runOnboarding: vi.fn(async () => {}),
  hint: vi.fn(),
  stop: new Error("stop after onboarding"),
}));

vi.mock("../../../apps/cli/src/onboarding.js", () => ({ runOnboarding: m.runOnboarding }));
vi.mock("../../../apps/cli/src/config.js", () => ({
  hasCompletedOnboarding: () => false,
  // start() reads the config right after onboarding: stop there.
  loadConfig: () => {
    throw m.stop;
  },
  writeServerInfo: vi.fn(),
  clearServerInfo: vi.fn(),
}));
vi.mock("../../../apps/cli/src/ui.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hint: m.hint,
  blank: vi.fn(),
}));

import { start } from "../../../apps/cli/src/start";

const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
});

function setTTY(isTTY: boolean | undefined) {
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
}

it("with no terminal, a first start skips setup, says when it runs, and goes on", async () => {
  setTTY(undefined);
  await expect(start({})).rejects.toBe(m.stop);
  expect(m.runOnboarding).not.toHaveBeenCalled();
  expect(m.hint).toHaveBeenCalledWith(expect.stringContaining("Setup runs the first time"));
});

it("in a terminal, a first start runs setup", async () => {
  setTTY(true);
  await expect(start({})).rejects.toBe(m.stop);
  expect(m.runOnboarding).toHaveBeenCalledOnce();
  expect(m.hint).not.toHaveBeenCalled();
});
