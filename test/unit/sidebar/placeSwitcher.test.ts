import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteMachineWithStatus } from "@/shared/hooks/useRemoteMachines";
import type { PlaceRow } from "@/features/sidebar/lib/location";

const mockState = vi.hoisted(() => ({
  isDesktop: false,
  relay: false,
  cloudDirect: false,
  servesRoot: true,
  serverId: null as string | null,
  computerName: "Mac Studio",
  machines: [] as RemoteMachineWithStatus[],
  organizations: undefined as
    | {
        available: boolean;
        accountId?: string | null;
        defaultOrganizationId: string | null;
        items: Array<{ id: string; name: string; role: string; ready: boolean }>;
      }
    | undefined,
  session: undefined as
    | {
        signedIn: boolean;
        accountEmail?: string | null;
        hasPlatformKey?: boolean;
        platformKeyError?: string | null;
        vaultLocked?: boolean;
      }
    | undefined,
  navigatedPaths: [] as string[],
  leftBoard: 0,
}));

const menuHarness = vi.hoisted(() => ({
  onOpenChange: null as ((open: boolean) => void) | null,
  items: [] as Array<{
    slot?: string;
    label?: string;
    ariaLabel?: string;
    ariaExpanded?: boolean;
    disabled?: boolean;
    onlineDot: string | null;
    onSelect?: (event: { preventDefault: () => void }) => void;
    text: string;
  }>,
  labels: [] as string[],
}));

function findOnlineDot(node: ReactNode): string | null {
  if (node == null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findOnlineDot(child);
      if (found !== null) return found;
    }
    return null;
  }
  if ("props" in node) {
    const props = (node as { props?: Record<string, unknown> }).props;
    if (props?.["data-slot"] === "machine-status-dot") {
      return String(props["data-online"] ?? "");
    }
    return findOnlineDot(props?.children as ReactNode);
  }
  return null;
}

function flattenText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join("");
  if (typeof node === "object" && "props" in node) {
    const el = node as { props?: { children?: ReactNode } };
    return flattenText(el.props?.children);
  }
  return "";
}

vi.mock("@/platform/capabilities", () => ({
  capabilities: {
    get isDesktop() {
      return mockState.isDesktop;
    },
    get deusCloudSignIn() {
      return mockState.isDesktop;
    },
  },
}));
vi.mock("@/shared/config/backend.config", () => ({
  isRelayMode: () => mockState.relay,
  getServerIdFromUrl: () => mockState.serverId,
}));
vi.mock("@/shared/config/webDirectMode", () => ({
  isCloudDirectWebMode: () => mockState.cloudDirect,
  servesCloudAtRoot: () => mockState.servesRoot,
}));
vi.mock("@/shared/hooks/useRemoteMachines", () => ({
  useRemoteMachines: () => ({ machines: mockState.machines }),
}));
vi.mock("@/shared/hooks/useCloudOrganizations", () => ({
  useCloudOrganizations: () => mockState.organizations,
}));
vi.mock("@/shared/hooks/useDeusCloudSession", () => ({
  useDeusCloudSession: () => ({ data: mockState.session }),
}));
vi.mock("@/shared/hooks/useDeusCloudSignIn", () => ({
  useDeusCloudSignIn: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));
vi.mock("@/features/settings/api/auth.queries", () => ({
  useComputerName: () => ({ data: mockState.computerName }),
}));
vi.mock("@/shared/lib/appHistory", () => ({
  navigateWebPath: (path: string) => {
    mockState.navigatedPaths.push(path);
  },
}));
vi.mock("@/features/board/address", () => ({
  leaveBoard: () => {
    mockState.leftBoard += 1;
  },
}));
vi.mock("@/platform/native/deus-cloud", () => ({
  retryProvision: vi.fn(),
}));
vi.mock("@/components/ui/sidebar", () => ({
  SidebarHeader: ({ children }: { children: ReactNode }) => children,
  useSidebar: () => ({ isMobile: false, setOpenMobile: vi.fn() }),
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({
    children,
    onOpenChange,
  }: {
    children: ReactNode;
    onOpenChange?: (open: boolean) => void;
  }) => {
    menuHarness.onOpenChange = onOpenChange ?? null;
    menuHarness.items = [];
    menuHarness.labels = [];
    return children;
  },
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => children,
  DropdownMenuSeparator: () => null,
  DropdownMenuShortcut: ({ children }: { children: ReactNode }) => children,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => {
    menuHarness.labels.push(flattenText(children).trim());
    return null;
  },
  DropdownMenuItem: (props: Record<string, unknown>) => {
    menuHarness.items.push({
      slot: props["data-slot"] as string | undefined,
      ariaLabel: props["aria-label"] as string | undefined,
      ariaExpanded: props["aria-expanded"] as boolean | undefined,
      disabled: props.disabled as boolean | undefined,
      onlineDot: findOnlineDot(props.children as ReactNode),
      onSelect: props.onSelect as ((event: { preventDefault: () => void }) => void) | undefined,
      text: flattenText(props.children as ReactNode).trim(),
    });
    return null;
  },
}));

const { SidebarHeader } = await import("@/features/sidebar/ui/SidebarHeader");
const { useWindowPlace } = await import("@/features/sidebar/hooks/useWindowPlace");
const { useSidebarStore } = await import("@/features/sidebar/store/sidebarStore");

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

const LOCAL_ROW: PlaceRow = {
  kind: "local",
  key: "local",
  place: { location: "local", organizationId: null },
  shortcut: "⌃1",
};
const ORG_PERSONAL: PlaceRow = {
  kind: "organization",
  key: "cloud:org_personal",
  place: { location: "cloud", organizationId: "org_personal" },
  name: "zvadaada's Organization",
  state: "ready",
  shortcut: "⌃2",
};
const ORG_QAPP: PlaceRow = {
  kind: "organization",
  key: "cloud:org_qapp",
  place: { location: "cloud", organizationId: "org_qapp" },
  name: "QApp Production",
  state: "ready",
  shortcut: "⌃3",
};

function setupRoot(): Root {
  const makeNode = (tag: string): Record<string, unknown> => {
    const attrs = new Map<string, string>();
    const node: Record<string, unknown> = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: [] as Record<string, unknown>[],
      children: [] as Record<string, unknown>[],
      style: {} as Record<string, string>,
      parentNode: null as Record<string, unknown> | null,
      ownerDocument: null as unknown,
      appendChild(child: Record<string, unknown>) {
        (this.childNodes as Record<string, unknown>[]).push(child);
        if (child.nodeType === 1) (this.children as Record<string, unknown>[]).push(child);
        child.parentNode = this;
        return child;
      },
      removeChild(child: Record<string, unknown>) {
        const list = this.childNodes as Record<string, unknown>[];
        const idx = list.indexOf(child);
        if (idx >= 0) list.splice(idx, 1);
        const elList = this.children as Record<string, unknown>[];
        const elIdx = elList.indexOf(child);
        if (elIdx >= 0) elList.splice(elIdx, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child: Record<string, unknown>) {
        return (this.appendChild as (c: Record<string, unknown>) => Record<string, unknown>)(child);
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

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: fakeDocument,
      HTMLIFrameElement: class {},
    })
  );
  return createRoot(container as unknown as Element);
}

let activeRoot: Root | null = null;

beforeEach(() => {
  mockState.isDesktop = false;
  mockState.relay = false;
  mockState.cloudDirect = false;
  mockState.servesRoot = true;
  mockState.serverId = null;
  mockState.computerName = "Mac Studio";
  mockState.machines = [];
  mockState.organizations = undefined;
  mockState.session = undefined;
  mockState.navigatedPaths = [];
  mockState.leftBoard = 0;
  useSidebarStore.setState({
    location: "local",
    cloudOrganizationId: null,
    lastSelectedByPlace: {},
    cloudPending: null,
    cloudSetupRetrying: false,
  });
});

afterEach(() => {
  if (activeRoot) {
    act(() => activeRoot!.unmount());
    activeRoot = null;
  }
  vi.unstubAllGlobals();
});

describe("Unified Place Switcher (SidebarHeader)", () => {
  it("renders Computers then Cloud in relay mode without a duplicate standalone Deus Cloud row", () => {
    mockState.relay = true;
    mockState.serverId = "mac-studio";
    mockState.machines = [
      makeMachine({ id: "mac-studio", name: "Mac Studio", online: true }),
      makeMachine({
        id: "mac-mini",
        name: "Mac Mini",
        online: true,
        last_seen_at: "2026-12-02T10:00:00Z",
      }),
      makeMachine({
        id: "old-air",
        name: "Old Air",
        online: false,
        last_seen_at: "2026-11-17T10:00:00Z",
      }),
    ];

    activeRoot = setupRoot();
    act(() => {
      activeRoot!.render(
        createElement(SidebarHeader, {
          places: {
            rows: [LOCAL_ROW, ORG_PERSONAL, ORG_QAPP],
            current: "local",
            activity: {},
            choose: vi.fn(),
          },
          onOpenSettings: vi.fn(),
          onToggleSidebar: vi.fn(),
          isExpanded: true,
        })
      );
    });

    // Always Computers then Cloud
    expect(menuHarness.labels).toEqual(["Computers", "Cloud"]);
    // Zero standalone "Deus Cloud" item
    expect(menuHarness.items.some((item) => item.text === "Deus Cloud")).toBe(false);
    // 1 offline computer renders directly inline (no disclosure wrapper)
    expect(menuHarness.items.some((item) => item.slot === "offline-computers-toggle")).toBe(false);
    // Order: connected computer, other online computer, lone offline computer, orgs, Settings
    expect(menuHarness.items.map((item) => item.ariaLabel ?? item.text)).toEqual([
      "Mac Studio, this computer",
      "Mac Mini, online",
      expect.stringMatching(/^Old Air, offline/),
      "zvadaada's Organization, cloud",
      "QApp Production, cloud",
      "Settings",
    ]);
    // Connected computer and online remote computer both show green online dot; offline shows muted dot
    expect(menuHarness.items[0]!.onlineDot).toBe("true");
    expect(menuHarness.items[1]!.onlineDot).toBe("true");
    expect(menuHarness.items[2]!.onlineDot).toBe("false");
  });

  it("renders Computers then Cloud on Desktop without a web online dot on this computer", () => {
    mockState.isDesktop = true;
    activeRoot = setupRoot();
    act(() => {
      activeRoot!.render(
        createElement(SidebarHeader, {
          places: {
            rows: [LOCAL_ROW, ORG_PERSONAL, ORG_QAPP],
            current: "local",
            activity: {},
            choose: vi.fn(),
          },
          onOpenSettings: vi.fn(),
          onToggleSidebar: vi.fn(),
          isExpanded: true,
        })
      );
    });

    expect(menuHarness.labels).toEqual(["Computers", "Cloud"]);
    expect(menuHarness.items.map((item) => item.ariaLabel ?? item.text)).toEqual([
      "Mac Studio, this computer",
      "zvadaada's Organization, cloud",
      "QApp Production, cloud",
      "Settings",
    ]);
    expect(menuHarness.items[0]!.onlineDot).toBeNull();
  });

  it("collapses 2+ offline computers inline without closing the menu and resets expansion on close", () => {
    mockState.relay = true;
    mockState.serverId = "mac-studio";
    mockState.machines = [
      makeMachine({ id: "mac-studio", name: "Mac Studio", online: true }),
      makeMachine({
        id: "old-mac",
        name: "Old Mac",
        online: false,
        last_seen_at: "2026-10-01T00:00:00Z",
      }),
      makeMachine({
        id: "recent-mbp",
        name: "Recent MBP",
        online: false,
        last_seen_at: "2026-11-28T00:00:00Z",
      }),
      makeMachine({
        id: "never-seen",
        name: "Dormant Box",
        online: false,
        created_at: "2026-09-01T00:00:00Z",
        last_seen_at: null,
      }),
    ];

    activeRoot = setupRoot();
    const element = createElement(SidebarHeader, {
      places: {
        rows: [LOCAL_ROW, ORG_PERSONAL],
        current: "local",
        activity: {},
        choose: vi.fn(),
      },
      onOpenSettings: vi.fn(),
      onToggleSidebar: vi.fn(),
      isExpanded: true,
    });

    act(() => activeRoot!.render(element));

    const toggle = menuHarness.items.find((i) => i.slot === "offline-computers-toggle");
    expect(toggle).toBeDefined();
    expect(toggle!.text).toBe("Offline computers3");
    expect(toggle!.ariaExpanded).toBe(false);
    expect(menuHarness.items.some((i) => i.ariaLabel?.startsWith("Recent MBP"))).toBe(false);
    expect(menuHarness.items.some((i) => i.slot === "manage-computers-item")).toBe(false);

    // Selecting the disclosure row calls preventDefault so the dropdown stays open
    const preventDefault = vi.fn();
    act(() => {
      toggle!.onSelect?.({ preventDefault });
    });
    expect(preventDefault).toHaveBeenCalledOnce();

    const expandedToggle = menuHarness.items.find((i) => i.slot === "offline-computers-toggle");
    expect(expandedToggle!.ariaExpanded).toBe(true);

    // Offline machines appear sorted most-recent-first + Manage computers…
    const offlineRows = menuHarness.items.filter((i) => i.ariaLabel?.includes("offline"));
    expect(offlineRows.map((r) => r.ariaLabel)).toEqual([
      expect.stringMatching(/^Recent MBP, offline/),
      expect.stringMatching(/^Old Mac, offline/),
      "Dormant Box, offline",
    ]);
    // Missing lastSeen falls back to "Offline"
    expect(offlineRows[2]!.text).toBe("Dormant BoxOffline");

    const manageItem = menuHarness.items.find((i) => i.slot === "manage-computers-item");
    expect(manageItem?.text).toBe("Manage computers…");
    act(() => {
      manageItem!.onSelect?.({ preventDefault: vi.fn() });
    });
    expect(mockState.navigatedPaths).toEqual(["/connect"]);

    // Closing the dropdown resets offlineExpanded back to false
    act(() => {
      menuHarness.onOpenChange?.(false);
    });
    expect(menuHarness.items.find((i) => i.slot === "offline-computers-toggle")?.ariaExpanded).toBe(
      false
    );
    expect(menuHarness.items.some((i) => i.slot === "manage-computers-item")).toBe(false);
  });

  it("shows Connect a computer on Hosted Web when 0 machines are registered and navigates to /connect", () => {
    mockState.cloudDirect = true;
    mockState.machines = [];

    activeRoot = setupRoot();
    act(() => {
      activeRoot!.render(
        createElement(SidebarHeader, {
          places: {
            rows: [
              { ...ORG_PERSONAL, shortcut: "⌃1" },
              { ...ORG_QAPP, shortcut: "⌃2" },
            ],
            current: ORG_PERSONAL.key,
            activity: {},
            choose: vi.fn(),
          },
          onOpenSettings: vi.fn(),
          onToggleSidebar: vi.fn(),
          isExpanded: true,
        })
      );
    });

    expect(menuHarness.labels).toEqual(["Computers", "Cloud"]);
    expect(menuHarness.items.map((item) => item.ariaLabel ?? item.text)).toEqual([
      "Connect a computer",
      "zvadaada's Organization, cloud",
      "QApp Production, cloud",
      "Settings",
    ]);

    act(() => {
      menuHarness.items[0]!.onSelect?.({ preventDefault: vi.fn() });
    });
    expect(mockState.navigatedPaths).toEqual(["/connect"]);
  });

  it("sets location to local before navigating to a remote computer from Hosted Web", () => {
    mockState.cloudDirect = true;
    useSidebarStore.setState({ location: "cloud", cloudOrganizationId: "org_qapp" });
    mockState.machines = [makeMachine({ id: "mac-studio", name: "Mac Studio", online: true })];

    activeRoot = setupRoot();
    act(() => {
      activeRoot!.render(
        createElement(SidebarHeader, {
          places: {
            rows: [{ ...ORG_QAPP, shortcut: "⌃1" }],
            current: ORG_QAPP.key,
            activity: {},
            choose: vi.fn(),
          },
          onOpenSettings: vi.fn(),
          onToggleSidebar: vi.fn(),
          isExpanded: true,
        })
      );
    });

    const macRow = menuHarness.items.find((i) => i.ariaLabel === "Mac Studio, online");
    expect(macRow).toBeDefined();
    act(() => {
      macRow!.onSelect?.({ preventDefault: vi.fn() });
    });
    expect(useSidebarStore.getState().location).toBe("local");
    // Remembered cloud org stays preserved for when the user returns to Cloud
    expect(useSidebarStore.getState().cloudOrganizationId).toBe("org_qapp");
    expect(mockState.navigatedPaths).toEqual(["/s/mac-studio"]);
  });
});

describe("useWindowPlace Web Relay -> Hosted Cloud SPA transition", () => {
  it("selects the chosen organization and navigates via SPA to / from hosted Web Relay", () => {
    mockState.relay = true;
    mockState.servesRoot = true;
    mockState.organizations = {
      available: true,
      defaultOrganizationId: "org_personal",
      items: [
        { id: "org_personal", name: "zvadaada's Organization", role: "owner", ready: true },
        // Even an org not set up locally on the Mac is ready via Hosted Cloud.
        { id: "org_qapp", name: "QApp Production", role: "member", ready: false },
      ],
    };

    let captured: ReturnType<typeof useWindowPlace> | null = null;
    function Harness() {
      captured = useWindowPlace({
        repoGroups: [],
        selectedWorkspaceId: null,
        selectedWorkspace: null,
        openWorkspace: vi.fn(),
        selectWorkspace: vi.fn(),
      });
      return null;
    }

    activeRoot = setupRoot();
    act(() => activeRoot!.render(createElement(Harness)));

    const qappRow = captured!.rows.find((row) => row.key === "cloud:org_qapp");
    expect(qappRow).toMatchObject({ kind: "organization", state: "ready" });

    act(() => {
      captured!.choose(qappRow!);
    });

    expect(useSidebarStore.getState().location).toBe("cloud");
    expect(useSidebarStore.getState().cloudOrganizationId).toBe("org_qapp");
    expect(mockState.leftBoard).toBe(1);
    expect(mockState.navigatedPaths).toEqual(["/"]);

    // Verify Hosted Cloud (web-direct) picks up QApp Production immediately on mount
    mockState.relay = false;
    mockState.cloudDirect = true;
    mockState.organizations = {
      available: true,
      defaultOrganizationId: "org_personal",
      items: [
        { id: "org_personal", name: "zvadaada's Organization", role: "owner", ready: true },
        { id: "org_qapp", name: "QApp Production", role: "member", ready: true },
      ],
    };
    act(() => activeRoot!.render(createElement(Harness)));
    expect(captured!.place).toEqual({ location: "cloud", organizationId: "org_qapp" });
    expect(captured!.current).toBe("cloud:org_qapp");
  });

  it("keeps Desktop org switching in-place without calling navigateWebPath", () => {
    mockState.isDesktop = true;
    mockState.relay = false;
    mockState.servesRoot = false;
    mockState.organizations = {
      available: true,
      defaultOrganizationId: "org_personal",
      items: [
        { id: "org_personal", name: "zvadaada's Organization", role: "owner", ready: true },
        { id: "org_qapp", name: "QApp Production", role: "member", ready: true },
      ],
    };

    let captured: ReturnType<typeof useWindowPlace> | null = null;
    const selectWorkspace = vi.fn();
    function Harness() {
      captured = useWindowPlace({
        repoGroups: [],
        selectedWorkspaceId: null,
        selectedWorkspace: null,
        openWorkspace: vi.fn(),
        selectWorkspace,
      });
      return null;
    }

    activeRoot = setupRoot();
    act(() => activeRoot!.render(createElement(Harness)));

    const qappRow = captured!.rows.find((row) => row.key === "cloud:org_qapp");
    act(() => {
      captured!.choose(qappRow!);
    });

    expect(useSidebarStore.getState().location).toBe("cloud");
    expect(useSidebarStore.getState().cloudOrganizationId).toBe("org_qapp");
    expect(mockState.navigatedPaths).toEqual([]);
    expect(selectWorkspace).toHaveBeenCalledWith(null);
  });
});
