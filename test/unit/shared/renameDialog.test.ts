import { describe, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import { TITLE_MAX_LENGTH } from "@shared/title";
import { applyRename, type RenameTarget } from "@/shared/lib/rename";

describe("applyRename", () => {
  it.each([
    ["", "Give the chat or workspace a name"],
    ["   ", "Give the chat or workspace a name"],
    ["one\ntwo", "Use one line"],
    ["bad\0char", "Remove control characters and lone surrogates"],
    ["a".repeat(TITLE_MAX_LENGTH + 1), `Use at most ${TITLE_MAX_LENGTH} characters`],
  ])(
    "returns shared/title validation error for %j without calling host",
    async (input, message) => {
      const call = vi.fn();
      const target: RenameTarget = { kind: "workspace", id: "ws-1" };
      await expect(applyRename({ call }, target, input, "Existing")).resolves.toEqual({
        status: "invalid",
        error: message,
      });
      expect(call).not.toHaveBeenCalled();
    }
  );

  it("skips the RPC when the trimmed title matches the stored explicit title", async () => {
    const call = vi.fn();
    await expect(
      applyRename({ call }, { kind: "workspace", id: "ws-1" }, "  Orbit  ", "Orbit")
    ).resolves.toEqual({ status: "unchanged" });
    expect(call).not.toHaveBeenCalled();
  });

  it("persists a fallback label when the entity has no explicit title yet", async () => {
    const call = vi.fn().mockResolvedValue({ previousTitle: null });
    await expect(
      applyRename({ call }, { kind: "workspace", id: "ws-1" }, "deneb", null)
    ).resolves.toEqual({ status: "renamed", title: "deneb" });
    expect(call).toHaveBeenCalledExactlyOnceWith(api.updateWorkspaceTitle, {
      workspaceId: "ws-1",
      title: "deneb",
    });
  });

  it("trims and dispatches workspace and chat updates including 120-codepoint unicode titles", async () => {
    const call = vi.fn().mockResolvedValue({ previousTitle: "Old" });
    const emojiTitle = "🌱".repeat(TITLE_MAX_LENGTH);

    await expect(
      applyRename({ call }, { kind: "workspace", id: "ws-1" }, `  ${emojiTitle}  `, "Old")
    ).resolves.toEqual({ status: "renamed", title: emojiTitle });
    expect(call).toHaveBeenLastCalledWith(api.updateWorkspaceTitle, {
      workspaceId: "ws-1",
      title: emojiTitle,
    });

    await expect(
      applyRename({ call }, { kind: "chat", id: "s-1" }, "  Refactor auth  ", "Old")
    ).resolves.toEqual({ status: "renamed", title: "Refactor auth" });
    expect(call).toHaveBeenLastCalledWith(api.updateSessionTitle, {
      sessionId: "s-1",
      title: "Refactor auth",
    });

    await expect(
      applyRename({ call }, { kind: "board", id: "b-1" }, "  Release desk  ", "Old")
    ).resolves.toEqual({ status: "renamed", title: "Release desk" });
    expect(call).toHaveBeenLastCalledWith(api.renameBoard, {
      boardId: "b-1",
      name: "Release desk",
    });
  });

  it("propagates backend refusals such as archived targets", async () => {
    const call = vi.fn().mockRejectedValue(new Error("This workspace is archived."));
    await expect(
      applyRename({ call }, { kind: "workspace", id: "ws-1" }, "New name", "Old")
    ).rejects.toThrow("This workspace is archived.");
  });
});
