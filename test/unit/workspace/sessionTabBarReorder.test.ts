import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { DragEndEvent } from "@dnd-kit/core";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionTabBar } from "@/features/session/ui/tabs/SessionTabBar";
import type { ChatTab } from "@/features/session/ui/tabs/types";

const captured = vi.hoisted(() => ({
  onDragEnd: null as ((event: DragEndEvent) => void) | null,
}));

vi.mock("@/features/session/ui/tabs/SessionTab", () => ({
  SessionTab: () => null,
}));

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: ({
      onDragEnd,
      children,
    }: {
      onDragEnd?: (event: DragEndEvent) => void;
      children: ReactNode;
    }) => {
      captured.onDragEnd = onDragEnd ?? null;
      return createElement("div", null, children);
    },
  };
});

const tabs: ChatTab[] = [
  {
    kind: "session",
    id: "tab-a",
    sessionId: "a",
    agentHarness: "claude-code",
    hasStarted: true,
    sequence: 1,
  },
  {
    kind: "session",
    id: "tab-b",
    sessionId: "b",
    agentHarness: "claude-code",
    hasStarted: true,
    sequence: 2,
  },
];

it("passes active and over tab IDs to onTabReorder instead of a stale tab array", () => {
  const onTabReorder = vi.fn();
  renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(SessionTabBar, {
        workspaceId: "w",
        tabs,
        activeTabId: "tab-a",
        onTabChange: vi.fn(),
        onTabReorder,
      })
    )
  );

  expect(captured.onDragEnd).toBeTypeOf("function");

  captured.onDragEnd!({ active: { id: "tab-a" }, over: null } as unknown as DragEndEvent);
  captured.onDragEnd!({
    active: { id: "tab-a" },
    over: { id: "tab-a" },
  } as unknown as DragEndEvent);
  expect(onTabReorder).not.toHaveBeenCalled();

  captured.onDragEnd!({
    active: { id: "tab-b" },
    over: { id: "tab-a" },
  } as unknown as DragEndEvent);
  expect(onTabReorder).toHaveBeenCalledExactlyOnceWith("tab-b", "tab-a");
});
