import { expect, it } from "vitest";
import { personShell } from "@shared/lib/person-shell";

it.each([
  [{ SHELL: "/opt/homebrew/bin/fish" }, "darwin", "/opt/homebrew/bin/fish"],
  [{ SHELL: "/usr/bin/zsh" }, "linux", "/usr/bin/zsh"],
  [{}, "darwin", "/bin/zsh"],
  [{ SHELL: "" }, "linux", "/bin/bash"],
] as const)("%o on %s is %s", (env, platform, shell) => {
  expect(personShell(env, platform)).toBe(shell);
});
