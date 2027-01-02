import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveWorkspace,
  unarchiveWorkspace,
} from "../../../src/services/workspace-archive.service";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  pause: vi.fn(),
  wake: vi.fn(),
  run: vi.fn(),
  closeBrowser: vi.fn(),
  closeTerminals: vi.fn(),
}));
vi.mock("../../../src/db", async (original) => ({
  ...(await original<typeof import("../../../src/db")>()),
  getWorkspaceRaw: mocks.workspace,
}));
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => ({
    prepare: () => ({
      run: mocks.run,
      get: () => ({ chat: "chat" }),
      all: () => [{ id: "chat-1", is_hidden: 0, agent_messages: 1 }],
    }),
  }),
}));
vi.mock("../../../src/services/agent", () => ({
  closeBrowserSession: mocks.closeBrowser,
}));
vi.mock("../../../src/services/cloud-workspace-init.service", () => ({
  pauseCloudWorkspace: mocks.pause,
  wakeCloudWorkspaceWithFeedback: mocks.wake,
}));
vi.mock("../../../src/services/query-engine", () => ({ invalidate: vi.fn() }));
vi.mock("../../../src/services/terminals.service", () => ({
  closeWorkspaceTerminals: mocks.closeTerminals,
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.run.mockReturnValue({ changes: 1 });
  mocks.workspace.mockReturnValue({
    id: "workspace",
    kind: "cloud",
    provider_workspace_id: "cloud-vm",
  });
  mocks.pause.mockResolvedValue(undefined);
  mocks.wake.mockResolvedValue({ ok: true, status: "resuming" });
  mocks.closeBrowser.mockResolvedValue(undefined);
});

describe("workspace archive", () => {
  it("waits for cloud suspension before marking the workspace archived", async () => {
    let resume!: () => void;
    mocks.pause.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resume = resolve;
      })
    );
    const archiving = archiveWorkspace("workspace");
    await vi.waitFor(() =>
      expect(mocks.pause).toHaveBeenCalledWith(
        expect.objectContaining({ provider_workspace_id: "cloud-vm" })
      )
    );
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.closeTerminals).not.toHaveBeenCalled();
    resume();
    await archiving;
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(null, "workspace");
    expect(mocks.closeTerminals).toHaveBeenCalledExactlyOnceWith("workspace");
  });

  it("leaves archive incomplete and surfaces a failed cloud pause", async () => {
    mocks.pause.mockRejectedValue(new Error("provider unavailable"));
    await expect(archiveWorkspace("workspace")).rejects.toThrow("provider unavailable");
    for (const effect of [mocks.run, mocks.closeTerminals]) expect(effect).not.toHaveBeenCalled();
  });

  it("pauses no computer for an archive that is refused, and archives none refused since the pause", async () => {
    const check = vi.fn(() => {
      throw new Error("A chat is active");
    });
    await expect(archiveWorkspace("workspace", check)).rejects.toThrow("A chat is active");
    expect(mocks.pause).not.toHaveBeenCalled();
    check.mockImplementationOnce(() => undefined as never);
    await expect(archiveWorkspace("workspace", check)).rejects.toThrow("A chat is active");
    expect(mocks.pause).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("skips the pause and local effects for an already archived computer", async () => {
    mocks.workspace.mockReturnValue({
      id: "workspace",
      kind: "cloud",
      provider_workspace_id: "vm",
      state: "archived",
    });
    await archiveWorkspace("workspace");
    for (const effect of [mocks.pause, mocks.run, mocks.closeTerminals])
      expect(effect).not.toHaveBeenCalled();
  });

  it("archives local workspaces without touching cloud infrastructure", async () => {
    mocks.workspace.mockReturnValue({ id: "workspace", kind: "worktree" });
    await archiveWorkspace("workspace");
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.closeBrowser).toHaveBeenCalledWith("chat-1");
    expect(mocks.closeTerminals).toHaveBeenCalledExactlyOnceWith("workspace");
  });
});

describe("workspace unarchive", () => {
  it("serializes unarchive behind an in-flight cloud pause", async () => {
    let release!: () => void;
    mocks.pause.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const archiving = archiveWorkspace("workspace");
    const opening = unarchiveWorkspace("workspace");
    await vi.waitFor(() => expect(mocks.pause).toHaveBeenCalledOnce());
    expect(mocks.wake).not.toHaveBeenCalled();
    mocks.workspace.mockReturnValue({
      id: "workspace",
      state: "archived",
      kind: "cloud",
      provider_workspace_id: "cloud-vm",
    });
    release();
    await Promise.all([archiving, opening]);
    expect(mocks.wake).toHaveBeenCalledWith(
      expect.objectContaining({ provider_workspace_id: "cloud-vm" })
    );
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it("rolls back a failed wake and restores on retry when the computer is still serving", async () => {
    mocks.workspace.mockReturnValue({
      id: "workspace",
      state: "archived",
      kind: "cloud",
      provider_workspace_id: "cloud-vm",
    });
    mocks.wake.mockResolvedValueOnce({ ok: false, status: "paused" });
    await expect(unarchiveWorkspace("workspace")).rejects.toThrow("Could not wake");
    expect(mocks.run).toHaveBeenCalledTimes(2);
    // One opened while it was being woken would run on in an archived workspace.
    expect(mocks.closeTerminals).toHaveBeenCalledExactlyOnceWith("workspace");
    mocks.wake.mockResolvedValueOnce({ ok: false, status: "running" });
    await unarchiveWorkspace("workspace");
    expect(mocks.run).toHaveBeenCalledTimes(3);
    expect(mocks.closeTerminals).toHaveBeenCalledOnce();
  });
});
