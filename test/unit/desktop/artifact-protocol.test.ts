import { describe, expect, it, vi } from "vitest";

const mockOnBeforeRequest = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  session: { defaultSession: { webRequest: { onBeforeRequest: mockOnBeforeRequest } } },
}));

import {
  ArtifactPages,
  checkArtifactRequest,
  guardArtifactFrames,
  guardArtifactRequests,
  isArtifactFrameNavigationAllowed,
  isArtifactRequestAllowed,
  parseArtifactUrl,
  type ArtifactFrameLike,
} from "../../../apps/desktop/main/artifact-protocol";

describe("desktop artifact-protocol process isolation", () => {
  it("parses stub and /page deus-artifact:// URLs strictly", () => {
    expect(parseArtifactUrl("deus-artifact://demo-1/3")).toEqual({
      pageId: "demo-1",
      version: "3",
      isPage: false,
      key: "demo-1/3",
      stubUrl: "deus-artifact://demo-1/3",
      pageUrl: "deus-artifact://demo-1/3/page",
    });
    expect(parseArtifactUrl("deus-artifact://demo-1/3/page")).toMatchObject({
      pageId: "demo-1",
      version: "3",
      isPage: true,
    });
    expect(parseArtifactUrl("deus-artifact://demo-1/3/other")).toBeNull();
    expect(parseArtifactUrl("https://demo-1/3/page")).toBeNull();
  });

  it("serves a minimal redirect stub first, then the sandboxed page with strict headers", async () => {
    const pages = new ArtifactPages();
    const url = pages.set(
      "my-card",
      2,
      "<!doctype html><html><head></head><body>Hello</body></html>"
    );
    expect(url).toBe("deus-artifact://my-card/2");

    const stubRes = pages.respond(url);
    expect(stubRes.status).toBe(200);
    expect(await stubRes.text()).toContain('location.replace(location.href + "/page")');
    expect(stubRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");

    const pageRes = pages.respond(`${url}/page`);
    expect(pageRes.status).toBe(200);
    const body = await pageRes.text();
    expect(body).toContain("Hello");
    expect(body).toContain('"deus":"data:text/javascript;charset=utf-8,');
    expect(pageRes.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");
    expect(pageRes.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
    expect(pageRes.headers.get("Permissions-Policy")).toContain("camera=()");
    // Regression guard: Origin-Agent-Cluster on custom schemes triggers a fatal Chromium CHECK (SIGTRAP).
    expect(pageRes.headers.get("Origin-Agent-Cluster")).toBeNull();

    pages.release("my-card", 2);
    expect(pages.respond(`${url}/page`).status).toBe(404);
  });

  it("enforces subframe origin, stub-to-page transition, and separate OS renderer process", () => {
    const appOrigin = "app://deus";
    const mainFrame: ArtifactFrameLike = { url: "app://deus/", processId: 10, parent: null };
    const isolatedStubFrame: ArtifactFrameLike = {
      url: "deus-artifact://card/1",
      processId: 42,
      parent: mainFrame,
    };
    const sameProcessFrame: ArtifactFrameLike = {
      url: "deus-artifact://card/1",
      processId: 10,
      parent: mainFrame,
    };
    const evilParent: ArtifactFrameLike = {
      url: "https://evil.example/",
      processId: 99,
      parent: null,
    };

    // Initial stub load from main app window: allowed
    expect(
      isArtifactRequestAllowed({
        url: "deus-artifact://card/1",
        resourceType: "subFrame",
        frame: { url: "about:blank", processId: 10, parent: mainFrame },
        appOrigin,
      })
    ).toBe(true);

    // Stub -> /page in a DIFFERENT renderer process: allowed
    expect(
      isArtifactRequestAllowed({
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: isolatedStubFrame,
        appOrigin,
      })
    ).toBe(true);

    // Same-process /page attempt: DENIED (enforces OS process isolation!)
    expect(
      isArtifactRequestAllowed({
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: sameProcessFrame,
        appOrigin,
      })
    ).toBe(false);

    // Direct /page skip from about:blank without stub: DENIED
    expect(
      isArtifactRequestAllowed({
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: { url: "about:blank", processId: 42, parent: mainFrame },
        appOrigin,
      })
    ).toBe(false);

    // Non-subFrame resource type (e.g. mainFrame / xhr): DENIED
    expect(
      isArtifactRequestAllowed({
        url: "deus-artifact://card/1",
        resourceType: "mainFrame",
        frame: isolatedStubFrame,
        appOrigin,
      })
    ).toBe(false);

    // Parent is not the app origin: DENIED
    expect(
      isArtifactRequestAllowed({
        url: "deus-artifact://card/1",
        resourceType: "subFrame",
        frame: { url: "about:blank", processId: 42, parent: evilParent },
        appOrigin,
      })
    ).toBe(false);

    // Structured checkArtifactRequest returns exact rejection reasons for diagnostics
    expect(
      checkArtifactRequest({
        url: "https://example.com/",
        resourceType: "subFrame",
        frame: isolatedStubFrame,
        appOrigin,
      })
    ).toEqual({ allowed: false, reason: "invalid-url" });
    expect(
      checkArtifactRequest({
        url: "deus-artifact://card/1",
        resourceType: "mainFrame",
        frame: isolatedStubFrame,
        appOrigin,
      })
    ).toEqual({ allowed: false, reason: "resource-type" });
    expect(
      checkArtifactRequest({
        url: "deus-artifact://card/1",
        resourceType: "subFrame",
        frame: mainFrame,
        appOrigin,
      })
    ).toEqual({ allowed: false, reason: "missing-frame" });
    expect(
      checkArtifactRequest({
        url: "deus-artifact://card/1",
        resourceType: "subFrame",
        frame: { url: "about:blank", processId: 42, parent: evilParent },
        appOrigin,
      })
    ).toEqual({ allowed: false, reason: "parent-origin" });
    expect(
      checkArtifactRequest({
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: { url: "about:blank", processId: 42, parent: mainFrame },
        appOrigin,
      })
    ).toEqual({ allowed: false, reason: "stub-url" });
    expect(
      checkArtifactRequest({
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: sameProcessFrame,
        appOrigin,
      })
    ).toEqual({ allowed: false, reason: "same-process" });
    expect(
      checkArtifactRequest({
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: isolatedStubFrame,
        appOrigin,
      })
    ).toEqual({ allowed: true });
  });

  it("blocks all navigations inside an artifact frame except stub -> own /page", () => {
    expect(
      isArtifactFrameNavigationAllowed({
        frameUrl: "deus-artifact://card/1",
        targetUrl: "deus-artifact://card/1/page",
      })
    ).toBe(true);
    expect(
      isArtifactFrameNavigationAllowed({
        frameUrl: "deus-artifact://card/1/page",
        targetUrl: "https://example.com/",
      })
    ).toBe(false);
    expect(
      isArtifactFrameNavigationAllowed({
        frameUrl: "deus-artifact://card/1",
        targetUrl: "deus-artifact://other/1/page",
      })
    ).toBe(false);
    // Unrelated app frames are unaffected
    expect(
      isArtifactFrameNavigationAllowed({
        frameUrl: "app://deus/",
        targetUrl: "https://example.com/",
      })
    ).toBe(true);
  });

  it("fails closed when a disposed WebFrameMain throws during request or navigation guards", () => {
    mockOnBeforeRequest.mockClear();
    const onReject = vi.fn();
    guardArtifactRequests("app://deus", onReject);
    const onBeforeRequest = mockOnBeforeRequest.mock.calls[0]?.[1] as (
      details: Record<string, unknown>,
      callback: (response: { cancel: boolean }) => void
    ) => void;
    expect(onBeforeRequest).toBeTypeOf("function");

    const disposedFrame = {
      get parent() {
        throw new Error("Render frame was disposed before WebFrameMain could be accessed");
      },
      get url() {
        throw new Error("Render frame was disposed before WebFrameMain could be accessed");
      },
      get processId() {
        throw new Error("Render frame was disposed before WebFrameMain could be accessed");
      },
    };
    const callback = vi.fn();
    onBeforeRequest(
      {
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: disposedFrame,
      },
      callback
    );
    expect(callback).toHaveBeenCalledWith({ cancel: true });
    expect(onReject).toHaveBeenCalledWith({
      url: "deus-artifact://card/1/page",
      reason: "disposed-frame",
    });

    const sameProcCallback = vi.fn();
    const mainFrame: ArtifactFrameLike = { url: "app://deus/", processId: 10, parent: null };
    onBeforeRequest(
      {
        url: "deus-artifact://card/1/page",
        resourceType: "subFrame",
        frame: { url: "deus-artifact://card/1", processId: 10, parent: mainFrame },
      },
      sameProcCallback
    );
    expect(sameProcCallback).toHaveBeenCalledWith({ cancel: true });
    expect(onReject).toHaveBeenCalledWith({
      url: "deus-artifact://card/1/page",
      reason: "same-process",
    });

    let willFrameNavigate: ((details: Record<string, unknown>) => void) | undefined;
    guardArtifactFrames({
      on: (_event: string, listener: (details: Record<string, unknown>) => void) => {
        willFrameNavigate = listener;
      },
    } as never);
    expect(willFrameNavigate).toBeTypeOf("function");

    const preventArtifact = vi.fn();
    willFrameNavigate!({
      url: "deus-artifact://card/1/page",
      frame: disposedFrame,
      preventDefault: preventArtifact,
    });
    expect(preventArtifact).toHaveBeenCalledTimes(1);

    const preventExternal = vi.fn();
    willFrameNavigate!({
      url: "https://example.com/",
      frame: disposedFrame,
      preventDefault: preventExternal,
    });
    expect(preventExternal).not.toHaveBeenCalled();
  });
});
