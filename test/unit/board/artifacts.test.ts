import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import type { BoardAttachmentText } from "@shared/boards";
import { BoardArtifacts } from "@/features/board/BoardArtifacts";
import { BoardArtifactModal } from "@/features/board/BoardArtifactModal";
import { humanizeArtifactName, usePostFiles, type BoardArtifact } from "@/features/board/postFiles";

const mocks = vi.hoisted(() => ({
  runtimeCall: vi.fn(),
  isMobile: false,
}));

vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: mocks.runtimeCall }),
}));

vi.mock("@/shared/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.isMobile,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  DialogContent: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) =>
    createElement("div", { "data-mock-dialog": "true", className: props.className }, children),
  DialogTitle: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) =>
    createElement("h2", props, children),
}));

vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  SheetContent: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) =>
    createElement("div", { "data-mock-sheet": "true", className: props.className }, children),
  SheetTitle: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) =>
    createElement("h2", props, children),
}));

vi.mock("@/features/artifacts", () => ({
  ArtifactFrame: (props: Record<string, unknown>) =>
    createElement("iframe", {
      "data-mock-sandbox": "true",
      "data-thumbnail": props.thumbnail ? "true" : "false",
      "data-scaled": props.scaled ? "true" : "false",
      sandbox: "allow-scripts",
      title: props.title,
    }),
  useArtifactTheme: () => ({ colorScheme: "dark", variables: [] }),
  downloadBakedArtifactHtml: vi.fn(),
}));

const sampleArtifact: BoardArtifact = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "verification-matrix.html",
  mimeType: "text/html",
};

const samplePayload: BoardAttachmentText = {
  id: sampleArtifact.id,
  name: sampleArtifact.name,
  title: "Formal Verification Matrix",
  content:
    "<!DOCTYPE html><html><head><title>Formal Verification Matrix</title></head><body><h1>OK</h1></body></html>",
  sizeBytes: 42_500,
};

type FakeNode = Record<string, unknown>;

function createFakeDom() {
  const makeNode = (tag: string): FakeNode => {
    const attrs = new Map<string, string>();
    let inner = "";
    const node: FakeNode = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: [] as FakeNode[],
      children: [] as FakeNode[],
      style: {} as Record<string, string>,
      parentNode: null as FakeNode | null,
      ownerDocument: null as unknown,
      clientWidth: 440,
      clientHeight: 210,
      appendChild(child: FakeNode) {
        (this.childNodes as FakeNode[]).push(child);
        if (child.nodeType === 1) (this.children as FakeNode[]).push(child);
        child.parentNode = this;
        return child;
      },
      removeChild(child: FakeNode) {
        const list = this.childNodes as FakeNode[];
        const idx = list.indexOf(child);
        if (idx >= 0) list.splice(idx, 1);
        const elList = this.children as FakeNode[];
        const elIdx = elList.indexOf(child);
        if (elIdx >= 0) elList.splice(elIdx, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child: FakeNode) {
        return (this.appendChild as (c: FakeNode) => FakeNode)(child);
      },
      setAttribute(name: string, value: string) {
        attrs.set(name, String(value));
      },
      removeAttribute(name: string) {
        attrs.delete(name);
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
    });
    Object.defineProperties(node, {
      innerHTML: {
        get: () => inner,
        set: (v: string) => {
          inner = v;
        },
      },
      className: {
        get: () => attrs.get("class") ?? "",
        set: (v: string) => {
          attrs.set("class", v);
        },
      },
    });
    return node;
  };

  const fakeDocument = Object.assign(new EventTarget(), {
    nodeType: 9,
    createElement: (tag: string) => {
      const el = makeNode(tag);
      el.ownerDocument = fakeDocument;
      return el;
    },
    createElementNS: (_ns: string, tag: string) => {
      const el = makeNode(tag);
      el.ownerDocument = fakeDocument;
      return el;
    },
    createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text }),
    createComment: (text: string) => ({ nodeType: 8, nodeValue: text }),
    activeElement: null,
  });

  const container = makeNode("div");
  container.ownerDocument = fakeDocument;

  const walk = (node: FakeNode, pred: (n: FakeNode) => boolean, out: FakeNode[] = []) => {
    if (pred(node)) out.push(node);
    for (const child of (node.childNodes as FakeNode[]) ?? []) {
      if (child.nodeType === 1) walk(child, pred, out);
    }
    return out;
  };

  const textOf = (node: FakeNode): string => {
    if (node.nodeType === 3) return String(node.nodeValue ?? "");
    if (typeof node.textContent === "string" && node.textContent) return node.textContent;
    if (typeof node.innerHTML === "string" && node.innerHTML) return node.innerHTML;
    return ((node.childNodes as FakeNode[]) ?? []).map(textOf).join("");
  };

  const click = (button: FakeNode) => {
    const propsKey = Object.keys(button).find((k) => k.startsWith("__reactProps$"));
    const onClick = propsKey
      ? (button[propsKey] as { onClick?: () => void } | undefined)?.onClick
      : undefined;
    onClick?.();
  };

  return { fakeDocument, container, walk, textOf, click };
}

describe("usePostFiles attachment partitioning", () => {
  it("separates HTML artifacts from image and video media attachments", () => {
    let result: ReturnType<typeof usePostFiles> | undefined;
    function Probe() {
      result = usePostFiles(
        {
          body: "Audit attached.",
          attachments: [
            { id: "a1", name: "shot.png", mimeType: "image/png" },
            { id: "a2", name: "matrix.html", mimeType: "text/html" },
            { id: "a3", name: "demo.mp4", mimeType: "video/mp4" },
          ],
        },
        "worker-1"
      );
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(result?.media.map((m) => [m.name, m.kind])).toEqual([
      ["shot.png", "image"],
      ["demo.mp4", "video"],
    ]);
    expect(result?.artifacts).toEqual([{ id: "a2", name: "matrix.html", mimeType: "text/html" }]);
    expect(humanizeArtifactName("verification-matrix.html")).toBe("Verification Matrix");
    expect(humanizeArtifactName("q4_audit_report.htm")).toBe("Q4 Audit Report");
  });
});

describe("BoardArtifacts & BoardArtifactModal", () => {
  let client: QueryClient;
  let root: Root | undefined;

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mocks.runtimeCall.mockReset().mockResolvedValue(samplePayload);
    mocks.isMobile = false;
    root = undefined;
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders a visual miniature preview card with clean title and zero developer jargon", () => {
    client.setQueryData(
      [api.boardAttachmentText.name, "board-1", sampleArtifact.id],
      samplePayload
    );

    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(BoardArtifacts, {
          boardId: "board-1",
          artifacts: [sampleArtifact],
          active: null,
          select: vi.fn(),
        })
      )
    );

    expect(html).toContain('data-no-thread-open="true"');
    expect(html).toContain('data-mock-sandbox="true"');
    expect(html).toContain('data-thumbnail="true"');
    expect(html).toContain("Formal Verification Matrix");
    expect(html).not.toContain("verification-matrix.html");
    expect(html).not.toContain("Interactive HTML");
    expect(html).not.toContain("Sandboxed");
    expect(html).not.toContain("42 KB");
    // Valid HTML5: <iframe> is a sibling of <button>, never nested inside <button>.
    expect(html).not.toMatch(/<button\b[^>]*>[\s\S]*<iframe\b/);
  });

  it("unmounts offscreen thumbnail iframes while keeping cached data via IntersectionObserver", async () => {
    const dom = createFakeDom();
    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
    }

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("document", dom.fakeDocument);
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);

    root = createRoot(dom.container as unknown as Element);
    await act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BoardArtifacts, {
            boardId: "board-1",
            artifacts: [sampleArtifact],
            active: null,
            select: vi.fn(),
          })
        )
      );
    });
    // Before entering viewport: no fetch, no iframe
    expect(mocks.runtimeCall).not.toHaveBeenCalled();
    expect(dom.walk(dom.container, (n) => n.tagName === "IFRAME")).toHaveLength(0);

    // Enters viewport -> fetches once and mounts thumbnail iframe
    await act(async () => {
      observerCallback?.([{ isIntersecting: true }]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.runtimeCall).toHaveBeenCalledTimes(1);
    expect(dom.walk(dom.container, (n) => n.tagName === "IFRAME")).toHaveLength(1);

    // Scrolls offscreen -> unmounts live iframe, keeps data cached
    await act(async () => {
      observerCallback?.([{ isIntersecting: false }]);
    });
    expect(dom.walk(dom.container, (n) => n.tagName === "IFRAME")).toHaveLength(0);
    expect(dom.textOf(dom.container)).toContain("Formal Verification Matrix");

    // Scrolls back into view -> remounts iframe without refetching
    await act(async () => {
      observerCallback?.([{ isIntersecting: true }]);
    });
    expect(dom.walk(dom.container, (n) => n.tagName === "IFRAME")).toHaveLength(1);
    expect(mocks.runtimeCall).toHaveBeenCalledTimes(1);
  });

  it("renders clean preview-only mobile Sheet without Source tab or desktop Fullscreen button", () => {
    mocks.isMobile = true;
    client.setQueryData(
      [api.boardAttachmentText.name, "board-1", sampleArtifact.id],
      samplePayload
    );

    const mobileMarkup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(BoardArtifactModal, {
          boardId: "board-1",
          artifact: sampleArtifact,
          close: vi.fn(),
        })
      )
    );

    expect(mobileMarkup).toContain('data-mock-sheet="true"');
    expect(mobileMarkup).toContain("Formal Verification Matrix");
    expect(mobileMarkup).toContain('data-mock-sandbox="true"');
    expect(mobileMarkup).toContain('aria-label="Download"');
    expect(mobileMarkup).not.toContain('aria-label="Fullscreen"');
    expect(mobileMarkup).not.toContain("Source");
    expect(mobileMarkup).not.toContain("Sandboxed");
    expect(mobileMarkup).not.toContain("verification-matrix.html");
  });

  it("fetches artifact via WS RPC and toggles Fullscreen on desktop preview-only modal", async () => {
    const dom = createFakeDom();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("document", dom.fakeDocument);

    root = createRoot(dom.container as unknown as Element);
    await act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BoardArtifactModal, {
            boardId: "board-1",
            artifact: sampleArtifact,
            close: vi.fn(),
          })
        )
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.runtimeCall).toHaveBeenCalledWith(api.boardAttachmentText, {
      boardId: "board-1",
      attachmentId: sampleArtifact.id,
    });

    const dialog = () =>
      dom.walk(
        dom.container,
        (n) => (n.getAttribute as (k: string) => string | null)("data-mock-dialog") === "true"
      )[0]!;
    const buttons = () => dom.walk(dom.container, (n) => n.tagName === "BUTTON");
    const buttonByLabel = (label: string) =>
      buttons().find(
        (b) =>
          (b.getAttribute as (k: string) => string | null)("aria-label") === label ||
          dom.textOf(b).trim() === label
      )!;

    // Centered modal with sandboxed preview iframe and no Source / Copy HTML buttons
    expect(String(dialog().className)).toContain("h-[min(88dvh,58rem)] w-[min(92vw,72rem)]");
    expect(dom.walk(dom.container, (n) => n.tagName === "IFRAME")).toHaveLength(1);
    expect(buttonByLabel("Source")).toBeUndefined();
    expect(buttonByLabel("Copy HTML")).toBeUndefined();

    // Toggle Fullscreen -> dialog expands to 96dvh x 98vw, then restores
    await act(async () => {
      dom.click(buttonByLabel("Fullscreen"));
    });
    expect(String(dialog().className)).toContain("h-[96dvh] w-[98vw]");

    // Closing while fullscreen resets fullscreen state when reopened
    const onClose = vi.fn();
    await act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BoardArtifactModal, {
            boardId: "board-1",
            artifact: null,
            close: onClose,
          })
        )
      );
    });
    await act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BoardArtifactModal, {
            boardId: "board-1",
            artifact: sampleArtifact,
            close: onClose,
          })
        )
      );
    });
    expect(String(dialog().className)).toContain("h-[min(88dvh,58rem)] w-[min(92vw,72rem)]");
  });
});
