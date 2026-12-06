import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteMachineWithStatus } from "@/shared/hooks/useRemoteMachines";

const navigatedPaths = vi.hoisted(() => [] as string[]);

vi.mock("@/shared/lib/appHistory", () => ({
  navigateWebPath: (path: string) => {
    navigatedPaths.push(path);
  },
}));

const { HomeComputersSection } = await import("@/features/repository/ui/HomeView");
const { useSidebarStore } = await import("@/features/sidebar/store/sidebarStore");

type FakeNode = Record<string, unknown>;

function createFakeDom() {
  const makeNode = (tag: string): FakeNode => {
    const attrs = new Map<string, string>();
    const node: FakeNode = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: [] as FakeNode[],
      children: [] as FakeNode[],
      style: {} as Record<string, string>,
      parentNode: null as FakeNode | null,
      ownerDocument: null as unknown,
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
      insertBefore(child: FakeNode, ref?: FakeNode | null) {
        const list = this.childNodes as FakeNode[];
        const refIdx = ref ? list.indexOf(ref) : -1;
        if (refIdx >= 0) list.splice(refIdx, 0, child);
        else list.push(child);
        if (child.nodeType === 1) {
          const elList = this.children as FakeNode[];
          const elRefIdx = ref ? elList.indexOf(ref) : -1;
          if (elRefIdx >= 0) elList.splice(elRefIdx, 0, child);
          else elList.push(child);
        }
        child.parentNode = this;
        return child;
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
    Object.defineProperty(node, "className", {
      get: () => attrs.get("class") ?? "",
      set: (v: string) => {
        attrs.set("class", v);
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

function makeMachine(
  overrides: Partial<RemoteMachineWithStatus> & { id: string; name: string }
): RemoteMachineWithStatus {
  return {
    created_at: "2026-10-01T00:00:00Z",
    last_seen_at: null,
    online: null,
    status: null,
    ...overrides,
  };
}

let activeRoot: Root | null = null;

beforeEach(() => {
  navigatedPaths.length = 0;
  useSidebarStore.setState({ location: "cloud", cloudOrganizationId: "org_qapp" });
});

afterEach(() => {
  if (activeRoot) {
    act(() => activeRoot!.unmount());
    activeRoot = null;
  }
  vi.unstubAllGlobals();
});

function mount(machines: RemoteMachineWithStatus[]) {
  const dom = createFakeDom();
  vi.stubGlobal("document", dom.fakeDocument);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: dom.fakeDocument,
      HTMLIFrameElement: class {},
    })
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  activeRoot = createRoot(dom.container as unknown as Element);
  act(() => {
    activeRoot!.render(createElement(HomeComputersSection, { machines }));
  });
  return dom;
}

describe("HomeComputersSection", () => {
  it("renders online computers first and shows a lone offline computer directly below without disclosure", () => {
    const dom = mount([
      makeMachine({
        id: "off-1",
        name: "Travel Air",
        online: false,
        last_seen_at: "2026-11-20T00:00:00Z",
      }),
      makeMachine({
        id: "on-1",
        name: "Mac Studio",
        online: true,
        last_seen_at: "2026-12-01T12:00:00Z",
      }),
    ]);

    const buttons = dom.walk(dom.container, (n) => n.tagName === "BUTTON");
    expect(buttons.map((b) => dom.textOf(b))).toEqual([
      expect.stringContaining("Connect to Mac Studio"),
      expect.stringContaining("Connect to Travel Air"),
    ]);
    expect(
      dom.walk(
        dom.container,
        (n) =>
          (n.getAttribute as (k: string) => string | null)("data-slot") ===
          "home-offline-computers-toggle"
      )
    ).toEqual([]);

    // Clicking a computer card switches stored place to local and navigates to /s/<id>
    act(() => dom.click(buttons[0]!));
    expect(useSidebarStore.getState().location).toBe("local");
    expect(useSidebarStore.getState().cloudOrganizationId).toBe("org_qapp");
    expect(navigatedPaths).toEqual(["/s/on-1"]);
  });

  it("collapses 2+ offline computers behind a disclosure row and expands them most-recent-first with Manage computers", () => {
    const dom = mount([
      makeMachine({
        id: "off-old",
        name: "Old Intel",
        online: false,
        last_seen_at: "2026-10-05T00:00:00Z",
      }),
      makeMachine({
        id: "on-studio",
        name: "Mac Studio",
        online: true,
        last_seen_at: "2026-12-01T12:00:00Z",
      }),
      makeMachine({
        id: "off-recent",
        name: "MacBook Pro",
        online: false,
        last_seen_at: "2026-11-29T12:00:00Z",
      }),
      makeMachine({
        id: "off-never",
        name: "Dormant Mini",
        online: false,
        created_at: "2026-09-01T00:00:00Z",
        last_seen_at: null,
      }),
    ]);

    // Initially only online card + disclosure toggle are rendered
    const initialButtons = dom.walk(dom.container, (n) => n.tagName === "BUTTON");
    expect(initialButtons.map((b) => dom.textOf(b))).toEqual([
      expect.stringContaining("Connect to Mac Studio"),
      "Offline computers (3)Show",
    ]);
    const toggle = initialButtons[1]!;
    expect((toggle.getAttribute as (k: string) => string | null)("aria-expanded")).toBe("false");

    // Expand inline
    act(() => dom.click(toggle));

    const expandedButtons = dom.walk(dom.container, (n) => n.tagName === "BUTTON");
    expect(expandedButtons.map((b) => dom.textOf(b))).toEqual([
      expect.stringContaining("Connect to Mac Studio"),
      "Offline computers (3)Hide",
      expect.stringContaining("Connect to MacBook Pro"),
      expect.stringContaining("Connect to Old Intel"),
      expect.stringContaining("Connect to Dormant Mini"),
      "Manage computers",
    ]);
    expect(
      (expandedButtons[1]!.getAttribute as (k: string) => string | null)("aria-expanded")
    ).toBe("true");
    // Missing lastSeen renders clean "Offline"
    expect(dom.textOf(expandedButtons[4]!)).toBe("Connect to Dormant MiniOffline");

    // Clicking Manage computers navigates to /connect
    act(() => dom.click(expandedButtons[5]!));
    expect(navigatedPaths).toEqual(["/connect"]);

    // Clicking toggle again collapses cleanly
    act(() => dom.click(expandedButtons[1]!));
    expect(dom.walk(dom.container, (n) => n.tagName === "BUTTON").length).toBe(2);
  });

  it("renders only the disclosure row when 0 online and 2+ offline computers exist", () => {
    const dom = mount([
      makeMachine({
        id: "off-a",
        name: "Mac A",
        online: false,
        last_seen_at: "2026-11-01T00:00:00Z",
      }),
      makeMachine({
        id: "off-b",
        name: "Mac B",
        online: false,
        last_seen_at: "2026-11-25T00:00:00Z",
      }),
    ]);

    const buttons = dom.walk(dom.container, (n) => n.tagName === "BUTTON");
    expect(buttons.map((b) => dom.textOf(b))).toEqual(["Offline computers (2)Show"]);
  });
});
