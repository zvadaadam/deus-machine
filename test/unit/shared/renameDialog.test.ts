import { expect, it, vi } from "vitest";
import { api } from "@shared/api";
import { TITLE_MAX_LENGTH } from "@shared/title";
import { checkRename, saveRename } from "@/shared/lib/rename";

it.each([
  ["", "Give it a name"],
  ["   ", "Give it a name"],
  ["one\ntwo", "Use one line"],
  ["bad\0char", "Remove control characters and lone surrogates"],
  ["a".repeat(TITLE_MAX_LENGTH + 1), `Use at most ${TITLE_MAX_LENGTH} characters`],
])("says what is wrong with %j", (words, error) => {
  expect(checkRename(words, "Existing")).toEqual({ status: "invalid", error });
});

it("takes a new name without the spaces around it, and the shown label while there is no name", () => {
  const longest = "🌱".repeat(TITLE_MAX_LENGTH);
  expect(checkRename(`  ${longest}  `, "Old")).toEqual({ status: "valid", title: longest });
  expect(checkRename("  Orbit  ", "Orbit")).toEqual({ status: "unchanged" });
  expect(checkRename("deneb", null)).toEqual({ status: "valid", title: "deneb" });
});

it("saves a workspace's, a chat's and a board's name by its own write", async () => {
  const call = vi.fn();
  for (const kind of ["workspace", "chat", "board"] as const) {
    await saveRename({ call }, { kind, id: "it" }, "Release desk");
  }
  expect(call.mock.calls).toEqual([
    [api.updateWorkspaceTitle, { workspaceId: "it", title: "Release desk" }],
    [api.updateSessionTitle, { sessionId: "it", title: "Release desk" }],
    [api.renameBoard, { boardId: "it", name: "Release desk" }],
  ]);
});
