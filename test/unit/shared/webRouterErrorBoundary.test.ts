import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const reportedErrors = vi.hoisted(() => [] as Error[]);

// Inspect the production router configuration without mounting the application or its sockets.
vi.mock("@/app/routes/connect", () => ({ ConnectPage: () => null }));
vi.mock("@/app/shells/ServerLayout", () => ({ ServerLayout: () => null }));
vi.mock("@/app/routes/workspace", () => ({ WorkspaceRoute: () => null }));
vi.mock("@/app/routes/settings", () => ({ SettingsRoute: () => null }));
vi.mock("@/shared/config/backend.config", () => ({ getDeploymentMode: () => "relay" }));
vi.mock("@/shared/components", () => ({
  ErrorFallback: ({ error }: { error: Error }) =>
    createElement("div", { "data-fallback": "true" }, `fallback:${error.message}`),
}));
vi.mock("@/shared/utils/errorReporting", () => ({
  createBoundaryErrorHandler: () => (error: Error) => {
    reportedErrors.push(error);
  },
}));

import { webRouter } from "@/app/router";
import { RootLayout } from "@/app/routes/root";

function createFakeDom() {
  type FakeNode = EventTarget & {
    nodeType: number;
    tagName?: string;
    nodeValue?: string;
    childNodes: FakeNode[];
    parentNode: FakeNode | null;
    ownerDocument: unknown;
    appendChild: (child: FakeNode) => FakeNode;
    removeChild: (child: FakeNode) => FakeNode;
    insertBefore: (child: FakeNode, ref: FakeNode | null) => FakeNode;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    getAttribute: (k: string) => string | null;
    textContent: string;
  };
  const makeNode = (tag?: string): FakeNode => {
    const attrs = new Map<string, string>();
    const node = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: tag?.toUpperCase(),
      childNodes: [] as FakeNode[],
      parentNode: null as FakeNode | null,
      ownerDocument: null as unknown,
      appendChild(child: FakeNode) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        return child;
      },
      removeChild(child: FakeNode) {
        const index = node.childNodes.indexOf(child);
        if (index >= 0) node.childNodes.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child: FakeNode, ref: FakeNode | null) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        const index = ref ? node.childNodes.indexOf(ref) : -1;
        if (index >= 0) node.childNodes.splice(index, 0, child);
        else node.childNodes.push(child);
        return child;
      },
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      removeAttribute: (k: string) => {
        attrs.delete(k);
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
    }) as FakeNode;
    Object.defineProperty(node, "textContent", {
      get(): string {
        return node.childNodes
          .map((c) => (c.nodeType === 3 ? (c.nodeValue ?? "") : c.textContent))
          .join("");
      },
      set(value: string) {
        node.childNodes.length = 0;
        if (value) {
          const t = Object.assign(new EventTarget(), {
            nodeType: 3,
            nodeValue: value,
            childNodes: [] as FakeNode[],
            parentNode: node,
            ownerDocument: node.ownerDocument,
          }) as unknown as FakeNode;
          node.childNodes.push(t);
        }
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
    createTextNode: (text: string) =>
      ({
        nodeType: 3,
        nodeValue: text,
        childNodes: [],
        parentNode: null,
        ownerDocument: fakeDocument,
      }) as unknown as FakeNode,
    createComment: (text: string) =>
      ({
        nodeType: 8,
        nodeValue: text,
        childNodes: [],
        parentNode: null,
        ownerDocument: fakeDocument,
      }) as unknown as FakeNode,
    activeElement: null,
  });
  const container = makeNode("div");
  container.ownerDocument = fakeDocument;
  const fakeWindow = Object.assign(new EventTarget(), {
    document: fakeDocument,
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("self", fakeWindow);
  return { container, root: createRoot(container as unknown as Element) };
}

let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot) {
    act(() => activeRoot!.unmount());
    activeRoot = null;
  }
  reportedErrors.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("webRouter error boundary delegation", () => {
  it("disables TanStack's global CatchBoundary so uncaught route errors reach RootLayout's ErrorBoundary", () => {
    expect(webRouter.options.disableGlobalCatchBoundary).toBe(true);
    expect(webRouter.options.defaultErrorComponent).toBeUndefined();
  });

  it("catches a permanently throwing route in RootLayout and recovers cleanly on Browser Back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { container, root } = createFakeDom();
    activeRoot = root;

    const rootRoute = createRootRoute({ component: RootLayout });
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => createElement("div", null, "healthy-home"),
    });
    const brokenRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/broken",
      component: () => {
        throw new Error("permanent-render-crash");
      },
    });
    const history = createMemoryHistory({ initialEntries: ["/"] });
    const router = createRouter({
      routeTree: rootRoute.addChildren([homeRoute, brokenRoute]),
      history,
      disableGlobalCatchBoundary: true,
    });
    const queryClient = new QueryClient();

    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(RouterProvider, { router })
        )
      );
      await router.load();
    });
    expect(container.textContent).toBe("healthy-home");

    await act(async () => {
      await router.navigate({ to: "/broken" });
    });
    expect(container.textContent).toBe("fallback:permanent-render-crash");
    expect(reportedErrors.map((e) => e.message)).toEqual(["permanent-render-crash"]);

    // Browser Back must load `/` via Transitioner alone (no manual router.load()) and reset RootLayout's ErrorBoundary.
    await act(async () => {
      history.back();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toBe("healthy-home");
  });
});
