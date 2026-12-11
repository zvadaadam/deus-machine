import { act, createContext, createElement, Fragment, useContext, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceHoverCard } from "@/features/sidebar/ui/WorkspaceHoverCard";
import type { Workspace } from "@shared/types/workspace";

interface CardHandle {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  onPointerEnter?: () => void;
  onPointerDownCapture?: () => void;
  onClickCapture?: () => void;
  onPointerLeave?: () => void;
}

const handles = vi.hoisted(() => new Map<string, CardHandle>());
const cardIdContext = createContext<string>("");

vi.mock("@/features/automations", () => ({ useAutomationForWorkspace: () => undefined }));
vi.mock("@/shared/hooks/useExperimentalFeature", () => ({
  useExperimentalFeature: () => false,
}));
vi.mock("@/components/ui/hover-card", () => ({
  HoverCard: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
  }) => {
    const id = useContext(cardIdContext);
    const prev = handles.get(id);
    handles.set(id, { ...prev, open: Boolean(open), onOpenChange });
    return createElement(Fragment, null, children);
  },
  HoverCardTrigger: ({
    onPointerEnter,
    onPointerDownCapture,
    onClickCapture,
    onPointerLeave,
    children,
  }: {
    onPointerEnter?: () => void;
    onPointerDownCapture?: () => void;
    onClickCapture?: () => void;
    onPointerLeave?: () => void;
    children: ReactNode;
  }) => {
    const id = useContext(cardIdContext);
    const prev = handles.get(id) ?? { open: false };
    handles.set(id, {
      ...prev,
      onPointerEnter,
      onPointerDownCapture,
      onClickCapture,
      onPointerLeave,
    });
    return createElement(Fragment, null, children);
  },
  HoverCardContent: () => null,
}));

function makeWorkspace(id: string, title: string): Workspace {
  return {
    id,
    repository_id: "repo-1",
    slug: id,
    title,
    git_branch: `workspace/${id}`,
    git_target_branch: "main",
    kind: "worktree",
    provider_workspace_id: null,
    organization_id: null,
    state: "ready",
    status: "in-progress",
    current_session_id: `session-${id}`,
    chats: [],
    session_status: "idle",
    latest_message_sent_at: null,
    updated_at: "2026-11-01T13:00:00Z",
    repo_name: "deus-machine",
    root_path: "/tmp/repo",
    workspace_path: `/tmp/repo/.deus/${id}`,
    setup_status: "completed",
    error_message: null,
  };
}

function CardSlot({
  id,
  workspace,
  isActive = false,
  hidePreview = false,
}: {
  id: string;
  workspace: Workspace;
  isActive?: boolean;
  hidePreview?: boolean;
}) {
  return createElement(
    cardIdContext.Provider,
    { value: id },
    createElement(
      WorkspaceHoverCard,
      {
        hidePreview,
        isActive,
        workspace,
        displayStatus: "idle",
      },
      createElement(Fragment, null)
    )
  );
}

afterEach(() => {
  handles.clear();
  vi.unstubAllGlobals();
});

function setupDomRoot() {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
}

describe("WorkspaceHoverCard single-open guard", () => {
  it("closes the first hover card immediately when a second hover card opens", () => {
    const client = new QueryClient();
    const root = setupDomRoot();
    const wsA = makeWorkspace("alpha", "Alpha Workspace");
    const wsB = makeWorkspace("beta", "Beta Workspace");

    try {
      act(() => {
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(CardSlot, { id: "a", workspace: wsA }),
            createElement(CardSlot, { id: "b", workspace: wsB })
          )
        );
      });

      // Hover card A opens on pointer hover
      act(() => {
        handles.get("a")?.onPointerEnter?.();
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(true);
      expect(handles.get("b")?.open).toBe(false);

      // Hovering card B opens B and immediately closes A so cards never stack
      act(() => {
        handles.get("b")?.onPointerEnter?.();
        handles.get("b")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(false);
      expect(handles.get("b")?.open).toBe(true);
    } finally {
      act(() => root.unmount());
      client.clear();
    }
  });

  it("ignores focus-driven open requests when the pointer is not inside the row", () => {
    const client = new QueryClient();
    const root = setupDomRoot();
    const wsA = makeWorkspace("alpha", "Alpha Workspace");

    try {
      act(() => {
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(CardSlot, { id: "a", workspace: wsA })
          )
        );
      });

      // Focus without pointer hover cannot open the preview card
      act(() => {
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(false);

      // Hover -> click -> leave: suppressed during click, and lingering focus after leave cannot reopen
      act(() => {
        handles.get("a")?.onPointerEnter?.();
        handles.get("a")?.onPointerDownCapture?.();
        handles.get("a")?.onClickCapture?.();
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(false);

      act(() => {
        handles.get("a")?.onPointerLeave?.();
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(false);

      // A fresh pointer hover opens cleanly again
      act(() => {
        handles.get("a")?.onPointerEnter?.();
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(true);
    } finally {
      act(() => root.unmount());
      client.clear();
    }
  });

  it("keeps ownership intact across hidePreview close and reopen so a later card still closes it", () => {
    const client = new QueryClient();
    const root = setupDomRoot();
    const wsA = makeWorkspace("alpha", "Alpha Workspace");
    const wsB = makeWorkspace("beta", "Beta Workspace");

    const renderCards = (hideA: boolean) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(CardSlot, { id: "a", workspace: wsA, hidePreview: hideA }),
        createElement(CardSlot, { id: "b", workspace: wsB })
      );

    try {
      act(() => root.render(renderCards(false)));

      // Open A, force-close via hidePreview, restore hidePreview and reopen A
      act(() => {
        handles.get("a")?.onPointerEnter?.();
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(true);

      act(() => root.render(renderCards(true)));
      expect(handles.get("a")?.open).toBe(false);

      act(() => root.render(renderCards(false)));
      act(() => {
        handles.get("a")?.onPointerEnter?.();
        handles.get("a")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(true);

      // Opening B must still close A (A's new claim was not cleared by its earlier close)
      act(() => {
        handles.get("b")?.onPointerEnter?.();
        handles.get("b")?.onOpenChange?.(true);
      });
      expect(handles.get("a")?.open).toBe(false);
      expect(handles.get("b")?.open).toBe(true);
    } finally {
      act(() => root.unmount());
      client.clear();
    }
  });
});
