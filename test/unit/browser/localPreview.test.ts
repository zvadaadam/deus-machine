import { beforeEach, describe, expect, it } from "vitest";
import type { LocalServer } from "@shared/types";
import {
  formatLocalPreviewAddress,
  partitionLocalServers,
  resolveLocalPreviewUrl,
  shouldConsumePendingLocalPreview,
  shouldSyncRemotePreviewTabMeta,
} from "@/features/browser/lib/localPreview";
import {
  localPreviewActions,
  useLocalPreviewStore,
} from "@/features/browser/local/localPreviewStore";

function makeServer(overrides: Partial<LocalServer> & { port: number }): LocalServer {
  return {
    url: `http://localhost:${overrides.port}`,
    host: "localhost",
    title: null,
    status: "running",
    previewImageDataUrl: null,
    source: "os-listener",
    ...overrides,
  };
}

describe("resolveLocalPreviewUrl", () => {
  const base = "https://5173-a1b2c3d4e5f60708-0123456789abcdef0123456789abcdef.deuspreview.dev";

  it("returns the preview origin for empty or root rest", () => {
    expect(resolveLocalPreviewUrl(base)).toBe(base);
    expect(resolveLocalPreviewUrl(`${base}/`, "/")).toBe(base);
  });

  it("appends path, query and fragment onto the preview origin", () => {
    expect(resolveLocalPreviewUrl(base, "/pricing?plan=pro#faq")).toBe(
      `${base}/pricing?plan=pro#faq`
    );
    expect(resolveLocalPreviewUrl(base, "dash?x=1")).toBe(`${base}/dash?x=1`);
  });

  it("blocks protocol-relative origin hijacking and unsafe schemes", () => {
    expect(resolveLocalPreviewUrl(base, "//evil.example/steal")).toBe(`${base}/evil.example/steal`);
    expect(resolveLocalPreviewUrl("javascript:alert(1)", "/")).toBeNull();
    expect(resolveLocalPreviewUrl(null, "/")).toBeNull();
  });
});

describe("partitionLocalServers", () => {
  it("groups workspace-owned servers first and sorts both groups by port", () => {
    const servers: LocalServer[] = [
      makeServer({ port: 8080, workspaceId: "ws-other" }),
      makeServer({ port: 5173, workspaceId: "ws-1" }),
      makeServer({ port: 3000 }),
      makeServer({ port: 3001, workspaceId: "ws-1" }),
    ];

    const result = partitionLocalServers(servers, "ws-1");
    expect(result.workspace.map((s) => s.port)).toEqual([3001, 5173]);
    expect(result.other.map((s) => s.port)).toEqual([3000, 8080]);
  });

  it("puts every server into other when workspaceId is absent", () => {
    const servers = [makeServer({ port: 5173 }), makeServer({ port: 3000 })];
    const result = partitionLocalServers(servers, null);
    expect(result.workspace).toEqual([]);
    expect(result.other.map((s) => s.port)).toEqual([3000, 5173]);
  });
});

describe("formatLocalPreviewAddress", () => {
  it("formats localhost:port cleanly with optional subpath", () => {
    expect(formatLocalPreviewAddress(5173)).toBe("localhost:5173");
    expect(formatLocalPreviewAddress(5173, "/")).toBe("localhost:5173");
    expect(formatLocalPreviewAddress(5173, "/pricing?a=1")).toBe("localhost:5173/pricing?a=1");
  });
});

describe("localPreviewStore", () => {
  beforeEach(() => {
    localPreviewActions.reset();
  });

  it("records focused chat clicks without setting unseen, isolates workspaces, and consumes by requestId", () => {
    localPreviewActions.show("ws-1", 5173, "/pricing", { focusTab: true });
    localPreviewActions.show("ws-2", 3000, "/other", { focusTab: false, title: "Other" });
    const state = useLocalPreviewStore.getState();
    expect(state.pendingByWorkspace["ws-1"]).toMatchObject({
      workspaceId: "ws-1",
      port: 5173,
      rest: "/pricing",
      focusTab: true,
    });
    expect(state.pendingByWorkspace["ws-2"]).toMatchObject({
      workspaceId: "ws-2",
      port: 3000,
      rest: "/other",
      focusTab: false,
      title: "Other",
    });
    expect(state.fromChat["ws-1"]).toEqual({ port: 5173, rest: "/pricing" });
    expect(state.fromChat["ws-2"]).toEqual({ port: 3000, rest: "/other", title: "Other" });
    expect(state.unseenByWorkspace["ws-1"]).toBeUndefined();
    expect(state.unseenByWorkspace["ws-2"]).toBe(true);

    localPreviewActions.taken("ws-1", "wrong-id");
    expect(useLocalPreviewStore.getState().pendingByWorkspace["ws-1"]).toBeDefined();

    localPreviewActions.taken("ws-1", state.pendingByWorkspace["ws-1"]!.requestId);
    expect(useLocalPreviewStore.getState().pendingByWorkspace["ws-1"]).toBeUndefined();
    expect(useLocalPreviewStore.getState().pendingByWorkspace["ws-2"]).toBeDefined();
  });

  it("marks background agent BrowserShow handoffs unseen until markSeen is called", () => {
    localPreviewActions.show("ws-1", 3000, "/demo", { focusTab: false, title: "Demo" });
    expect(useLocalPreviewStore.getState().unseenByWorkspace["ws-1"]).toBe(true);
    expect(useLocalPreviewStore.getState().pendingByWorkspace["ws-1"]?.focusTab).toBe(false);

    localPreviewActions.markSeen("ws-1");
    expect(useLocalPreviewStore.getState().unseenByWorkspace["ws-1"]).toBeUndefined();

    localPreviewActions.portChosen("ws-1");
    expect(useLocalPreviewStore.getState().fromChat["ws-1"]).toBeUndefined();
  });
});

describe("RemoteLocalPreviewPanel background BrowserShow guards", () => {
  it("defers consuming pending requests until the panel is visible", () => {
    expect(shouldConsumePendingLocalPreview(false, true)).toBe(false);
    expect(shouldConsumePendingLocalPreview(false, false)).toBe(false);
    expect(shouldConsumePendingLocalPreview(true, false)).toBe(false);
    expect(shouldConsumePendingLocalPreview(true, true)).toBe(true);
  });

  it("preserves background tab title while a pending request is waiting on a hidden panel", () => {
    expect(shouldSyncRemotePreviewTabMeta(null, true)).toBe(false);
    expect(shouldSyncRemotePreviewTabMeta(null, false)).toBe(true);
    expect(shouldSyncRemotePreviewTabMeta(5173, true)).toBe(true);
    expect(shouldSyncRemotePreviewTabMeta(5173, false)).toBe(true);
  });
});
