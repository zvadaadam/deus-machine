import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@shared/types/workspace";

const harness = vi.hoisted(() => ({
  snapshots: new Map<string, { messages: Array<{ parts: unknown[] }> }>(),
  listeners: new Map<string, (update: unknown) => void>(),
  renderedTexts: [] as string[],
}));

vi.mock("@/platform/ws", () => ({
  call: (_op: unknown, params: { sessionId: string }) =>
    Promise.resolve(harness.snapshots.get(params.sessionId) ?? { messages: [] }),
  follow: (_stream: unknown, filter: { sessionId: string }, cb: (update: unknown) => void) => {
    harness.listeners.set(filter.sessionId, cb);
    return () => {
      if (harness.listeners.get(filter.sessionId) === cb) {
        harness.listeners.delete(filter.sessionId);
      }
    };
  },
}));
vi.mock("@/features/automations", () => ({ useAutomationForWorkspace: () => undefined }));
vi.mock("@/shared/hooks/useExperimentalFeature", () => ({
  useExperimentalFeature: () => false,
}));
vi.mock("@/features/sidebar/ui/WorkspaceGitIcon", () => ({
  WorkspaceGitIcon: () => null,
  derivePrLifecycle: () => "none",
  gitLifecycleLabel: () => null,
}));
vi.mock("@/components/ui/hover-card", () => ({
  HoverCard: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
  HoverCardTrigger: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
  HoverCardContent: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
}));

import { WorkspaceHoverCard } from "@/features/sidebar/ui/WorkspaceHoverCard";

function makeWorkspace(): Workspace {
  return {
    id: "ws-live",
    repository_id: "repo-1",
    slug: "ws-live",
    title: "Live Workspace",
    git_branch: "main",
    git_target_branch: "main",
    kind: "worktree",
    provider_workspace_id: null,
    organization_id: null,
    state: "ready",
    status: "in-progress",
    current_session_id: "s1",
    chats: [],
    session_status: "working",
    latest_message_sent_at: null,
    updated_at: "2026-12-10T00:00:00Z",
    repo_name: "deus",
    root_path: "/tmp/repo",
    workspace_path: "/tmp/repo",
    setup_status: "completed",
    error_message: null,
  };
}

interface MockNode {
  nodeType: number;
  textContent?: string;
  nodeValue?: string;
  parentNode?: MockNode | null;
  children?: MockNode[];
}

function collectText(node: MockNode): string[] {
  const own = node.textContent ?? node.nodeValue;
  return [...(own ? [own] : []), ...(node.children ?? []).flatMap(collectText)];
}

function makeMockElement(tag: string) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    style: {},
    parentNode: null as MockNode | null,
    children: [] as MockNode[],
    appendChild(child: MockNode) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child: MockNode, before?: MockNode | null) {
      child.parentNode = this;
      const idx = before ? this.children.indexOf(before) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    },
    removeChild(child: MockNode) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}

function toolPart(
  id: string,
  toolName: string,
  title: string,
  status: "in_progress" | "completed"
) {
  return {
    id,
    type: "tool",
    toolName,
    title,
    state: status === "in_progress" ? { status, title } : { status },
  };
}

describe("WorkspaceHoverCard live tool reconciliation", () => {
  let root: Root;
  let container: ReturnType<typeof makeMockElement>;
  let client: QueryClient;

  beforeEach(() => {
    harness.snapshots.clear();
    harness.listeners.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const doc = Object.assign(new EventTarget(), {
      nodeType: 9,
      createElement: (tag: string) => makeMockElement(tag),
      createElementNS: (_ns: string, tag: string) => makeMockElement(tag),
      createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
      createComment: (text: string) => ({ nodeType: 8, textContent: text }),
    });
    container = Object.assign(makeMockElement("div"), { ownerDocument: doc });
    vi.stubGlobal("document", doc);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, document: doc })
    );
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(container as unknown as Element);
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  });

  it("keeps the remaining parallel snapshot tool visible when one finishes, and resets across s1 -> s2 -> s1", async () => {
    const ws = makeWorkspace();
    harness.snapshots.set("s1", {
      messages: [
        {
          parts: [
            toolPart("p-a", "Read", "schema.ts", "in_progress"),
            toolPart("p-b", "Bash", "bun test", "in_progress"),
          ],
        },
      ],
    });
    harness.snapshots.set("s2", { messages: [] });

    const renderSession = (workingChatId: string) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          WorkspaceHoverCard,
          {
            hidePreview: false,
            workspace: ws,
            displayStatus: "working",
            workingChatId,
          },
          createElement(Fragment, null)
        )
      );

    act(() => {
      root.render(renderSession("s1"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(collectText(container).join(" | ")).toContain("Bash · bun test");

    // Tool p-b completes via live event: p-a (from snapshot) must remain visible!
    act(() => {
      harness.listeners.get("s1")?.({
        type: "event",
        envelope: {
          sessionId: "s1",
          seq: 1,
          event: {
            type: "message.part",
            part: toolPart("p-b", "Bash", "bun test", "completed"),
          },
        },
      });
    });
    expect(collectText(container).join(" | ")).toContain("Read · schema.ts");
    expect(collectText(container).join(" | ")).not.toContain("Bash · bun test");

    // Live tool p-live starts on s1.
    act(() => {
      harness.listeners.get("s1")?.({
        type: "event",
        envelope: {
          sessionId: "s1",
          seq: 2,
          event: {
            type: "message.part",
            part: toolPart("p-live", "Edit", "live.ts", "in_progress"),
          },
        },
      });
    });
    expect(collectText(container).join(" | ")).toContain("Edit · live.ts");

    // Switch s1 -> s2 -> s1 (with s1 snapshot now empty): stale s1 live label must NOT resurrect.
    harness.snapshots.set("s1", { messages: [] });
    client.setQueryData(["sidebar", "live-activity", "s1"], { messages: [] });

    await act(async () => {
      root.render(renderSession("s2"));
      await Promise.resolve();
    });
    expect(collectText(container).join(" | ")).not.toContain("Edit · live.ts");

    await act(async () => {
      root.render(renderSession("s1"));
      await Promise.resolve();
    });
    expect(collectText(container).join(" | ")).not.toContain("Edit · live.ts");
  });
});
