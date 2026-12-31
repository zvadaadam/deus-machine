import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import type { LocalApps, LocalAppsAccess } from "@shared/api/assistants";

const { call, toast, remote, choose, press, refuse, live } = vi.hoisted(() => ({
  call: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  remote: { value: false },
  choose: { current: (_value: string) => {} },
  press: {} as Record<string, () => void>,
  /** What a disabled button does. */
  refuse: () => {},
  live: {} as Record<string, readonly unknown[]>,
}));
vi.mock("@/platform/ws", () => ({ call }));
vi.mock("@/platform/ws/device-auth", () => ({ needsRemoteAuth: () => remote.value }));
vi.mock("@/shared/hooks/useQuerySubscription", () => ({
  useQuerySubscription: (op: { name: string }, { queryKey }: { queryKey: readonly unknown[] }) => {
    live[op.name] = queryKey;
  },
}));
vi.mock("sonner", () => ({ toast }));
// Menus and open dialogs render in place, and controls hand their handlers to the test.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement } = await import("react");
  const part = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement("div", null, children) : null,
    DialogContent: part,
    DialogDescription: part,
    DialogFooter: part,
    DialogHeader: part,
    DialogTitle: part,
  };
});
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement } = await import("react");
  const part = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    DropdownMenu: part,
    DropdownMenuTrigger: part,
    DropdownMenuContent: part,
    DropdownMenuRadioItem: part,
    DropdownMenuRadioGroup: (props: {
      children?: ReactNode;
      onValueChange: (value: string) => void;
    }) => {
      choose.current = props.onValueChange;
      return part(props);
    },
  };
});
vi.mock("@/components/ui/button", async () => {
  const { Children, createElement } = await import("react");
  return {
    Button: (props: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      "aria-label"?: string;
    }) => {
      const text = Children.toArray(props.children).filter((child) => typeof child === "string");
      if (props.onClick)
        press[props["aria-label"] ?? text.join("")] = props.disabled ? refuse : props.onClick;
      return createElement("div", null, props.children);
    },
  };
});
vi.mock("@/components/ui/input", async () => {
  const { createElement } = await import("react");
  return { Input: ({ value }: { value: string }) => createElement("div", null, value) };
});

import { localAppPrompt } from "@/features/settings/lib/assistant-prompt";
import { AssistantsSection } from "@/features/settings/ui/sections/AssistantsSection";

const address = (key: string) => `http://127.0.0.1:43870/mcp/${key}`;

/** As much of a DOM node as React needs to keep a tree whose words can be read. */
class FakeNode extends EventTarget {
  nodeType = 1;
  tagName = "DIV";
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  nodeValue = "";
  childNodes: FakeNode[] = [];
  constructor(readonly ownerDocument: unknown) {
    super();
  }
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  setAttribute() {}
  removeAttribute() {}
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((node) => node !== child);
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, before?: FakeNode) {
    this.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
  }
}

let root: Root;
let page: FakeNode;
let client: QueryClient;
let host: { apps: LocalApps; key: string };

const shown = () => page.textContent;
// TanStack tells its readers on a timer of its own, outside any act the test opened.
notifyManager.setNotifyFunction((notify) => act(notify));
/** The host changes and pushes how it now stands, whoever changed it. */
const push = (apps: Partial<LocalApps>) => {
  host.apps = { ...host.apps, ...apps };
  client.setQueryData(live.localApps!, { ...host.apps });
};
const click = (label: string) => act(async () => press[label]!());
const pick = (access: LocalAppsAccess) => act(async () => choose.current(access));
async function open(apps: Partial<LocalApps>) {
  host.apps = { ...host.apps, ...apps };
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(AssistantsSection, {
          remoteAccessOn: true,
          onTurnOnRemoteAccess: () => {},
          signIn: () => {},
          signingIn: false,
          signedOut: false,
          address: undefined,
          onRetryAddress: () => {},
        })
      )
    )
  );
  await vi.waitFor(() => {
    expect(shown()).toContain("No assistants yet.");
    if (!remote.value) expect(shown()).toContain("Apps on this computer");
    if (!remote.value && host.apps.state === "listening")
      expect(shown()).toContain(address(host.key));
  });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      HTMLIFrameElement: class {},
      setTimeout,
      clearTimeout,
    })
  );
  toast.success.mockReset();
  toast.error.mockReset();
  remote.value = false;
  host = { apps: { access: "off", state: "off", port: 43870 }, key: "first" };
  call.mockReset().mockImplementation(async (op: unknown, input?: { access: LocalAppsAccess }) => {
    if (op === api.assistants) return [];
    if (op === api.localAppsAddress)
      return host.apps.state === "listening" ? address(host.key) : null;
    if (op === api.resetLocalAppsAddress) {
      host.key = "second";
      push({});
    }
    if (op === api.setLocalAppsAccess) {
      const { access } = input!;
      const state = access === "off" ? "off" : "listening";
      push(host.apps.state === "unavailable" ? { access } : { access, state });
    }
    return { ...host.apps };
  });
  client = new QueryClient();
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    createElement: () => new FakeNode(document),
    createElementNS: () => new FakeNode(document),
    createTextNode: (text: string) =>
      Object.assign(new FakeNode(document), { nodeType: 3, nodeValue: text }),
  });
  page = new FakeNode(document);
  root = createRoot(page as unknown as Element);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  vi.unstubAllGlobals();
});

describe("Apps on this computer", () => {
  const QUESTION = "The current address stops working at once.";

  it("is not shown outside this computer's own window", async () => {
    remote.value = true;
    await open({ access: "read", state: "listening" });
    expect(shown()).not.toContain("Apps on this computer");
    expect(call).not.toHaveBeenCalledWith(api.localAppsAddress);
  });

  it("offers Off, Read only and Operate, and no address while off", async () => {
    await open({});
    for (const label of ["Experimental", "Off", "Read only", "Operate"])
      expect(shown()).toContain(label);
    expect(shown()).not.toContain("New address");
  });

  it("copies the address, and the prompt that carries it", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await open({ access: "read", state: "listening" });
    await click("Copy address");
    expect(writeText).toHaveBeenLastCalledWith(address("first"));
    expect(toast.success).toHaveBeenLastCalledWith("Address copied");
    await click("Copy prompt");
    expect(writeText).toHaveBeenLastCalledWith(localAppPrompt(address("first")));
    expect(toast.success).toHaveBeenLastCalledWith("Prompt copied");
  });

  it("hands out no address, and asks nothing, while a change is pending", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await open({ access: "read", state: "listening" });
    call.mockImplementationOnce(() => new Promise(() => {}));
    await pick("operate");
    await vi.waitFor(() => expect(press["Copy address"]).toBe(refuse));
    for (const label of ["Copy address", "Copy prompt", "New address"]) await click(label);
    expect(writeText).not.toHaveBeenCalled();
    expect(shown()).not.toContain(QUESTION);
  });

  it("names the port it couldn't open, and choosing the same access tries again", async () => {
    await open({ access: "read", state: "unavailable" });
    expect(shown()).toContain(
      "Deus couldn't open port 43870, so the address is off. Another program may be using it. Choose the access again to retry."
    );
    expect(shown()).not.toContain("New address");
    await pick("read");
    expect(call).toHaveBeenCalledWith(api.setLocalAppsAccess, { access: "read" });
    expect(toast.error).toHaveBeenCalledWith("Couldn't open port 43870");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("writes a changed access, not the one it has, and shows the address it opens", async () => {
    await open({});
    await pick("off");
    expect(call).not.toHaveBeenCalledWith(api.setLocalAppsAccess, expect.anything());
    await pick("operate");
    await vi.waitFor(() => expect(shown()).toContain(address("first")));
    expect(call).toHaveBeenCalledWith(api.setLocalAppsAccess, { access: "operate" });
    expect(toast.success).toHaveBeenCalledWith("Allowed apps on this computer to operate");
  });

  it("asks before replacing the address, then shows the new one", async () => {
    await open({ access: "read", state: "listening" });
    expect(shown()).not.toContain(QUESTION);
    await click("New address");
    expect(shown()).toContain(QUESTION);
    expect(call).not.toHaveBeenCalledWith(api.resetLocalAppsAddress);
    call.mockClear();
    await click("Replace");
    await vi.waitFor(() => expect(shown()).toContain(address("second")));
    expect(shown()).not.toContain(QUESTION);
    // The write's answer is enough: the status is not asked again, the address once.
    expect(call.mock.calls.map(([op]) => op)).toEqual([
      api.resetLocalAppsAddress,
      api.localAppsAddress,
    ]);
    expect(toast.success.mock.calls).toEqual([["New address ready"]]);
  });

  it("closes the question when access is turned off elsewhere, and keeps it closed", async () => {
    await open({ access: "read", state: "listening" });
    await click("New address");
    expect(shown()).toContain(QUESTION);
    await act(async () => push({ access: "off", state: "off" }));
    await vi.waitFor(() => expect(shown()).not.toContain(QUESTION));
    await act(async () => push({ access: "read", state: "listening" }));
    await vi.waitFor(() => expect(shown()).toContain(address("first")));
    expect(shown()).not.toContain(QUESTION);
    expect(call).not.toHaveBeenCalledWith(api.resetLocalAppsAddress);
  });
});

it("gives an agent the address once, the server's name and where to start", () => {
  const prompt = localAppPrompt(address("first"));
  expect(prompt.split(address("first"))).toHaveLength(2);
  expect(prompt).toContain('Name it "deus"');
  expect(prompt).toContain("Streamable HTTP, no sign-in");
  expect(prompt).toContain("Deus on this computer");
  expect(prompt).toContain("start with whoami and list_sessions");
});
