import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "@/shared/api/queryKeys";
import { CATALOG_MODEL_LISTS, defaultModelId } from "@shared/models";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionComposer } from "@/features/session/ui/SessionComposer";
import {
  emptyComposer,
  sessionComposerActions as actions,
} from "@/features/session/store/sessionComposerStore";
import type { WorkspaceKind } from "@shared/enums";
import type { SessionTurn } from "@shared/types/session";

const state = vi.hoisted(() => ({
  hasSession: true,
  harness: "codex-app-server",
  optimistic: false,
  queued: false,
  turns: undefined as SessionTurn[] | undefined,
  error: null as Error | null,
  input: vi.fn(),
  actions: vi.fn(() => ({})),
  retry: vi.fn(),
}));
vi.mock("@/shared/hooks/useGateways", () => ({
  useGateways: () => ({
    data: state.optimistic
      ? [
          {
            preset: "custom",
            ref: "source",
            revision: "rev",
            formats: ["responses"],
            models: [{ id: "fixture", label: "Fixture", provider: "openai" }],
          },
        ]
      : [],
  }),
}));
vi.mock("@/features/session/api/session.queries", () => ({
  useQueuedMessages: () => ({ data: { items: state.queued ? [{ id: "waiting" }] : [] } }),
  useSessionWithMessages: () => ({
    session: state.hasSession
      ? {
          id: "session",
          agent_harness: state.harness,
          message_count: state.turns?.length,
          subscription_id: `added:${state.harness}`,
        }
      : undefined,
    messages: state.optimistic ? [{ seq: 0, role: "user", turn_id: "pending" }] : [],
    sessionStatus: "idle",
    loading: false,
    turns: state.turns,
    error: state.error,
    retry: state.retry,
  }),
}));
vi.mock("@/features/workspace/api/workspace.queries", () => ({
  useProjectEnvironment: () => ({ isSuccess: false }),
}));
vi.mock("@/features/subscriptions/api", () => ({
  useSubscriptions: () =>
    (["claude-code", "codex-app-server"] as const).flatMap((harness) =>
      [`cli:${harness}`, `added:${harness}`].map((id, index) => ({
        id,
        harness,
        name: id,
        state: "ready",
        isDefault: index === 0,
        limits: [],
      }))
    ),
}));
vi.mock("@/features/settings/api", () => ({ useDefaultThinkingLevel: () => "high" }));
vi.mock("@/features/session/hooks", () => ({ useSessionActions: state.actions }));
vi.mock("@/features/session/ui/MessageInput", () => ({
  MessageInput: (props: unknown) => {
    state.input(props);
    return null;
  },
}));

const client = new QueryClient();
const composer = (initialModel?: string, workspaceKind?: WorkspaceKind) =>
  createElement(
    QueryClientProvider,
    { client },
    createElement(SessionComposer, { sessionId: "session", initialModel, workspaceKind })
  );
const render = (initialModel?: string, workspaceKind?: WorkspaceKind) =>
  renderToStaticMarkup(composer(initialModel, workspaceKind));
const history: SessionTurn[] = [
  {
    turnId: "turn",
    startedAt: 1,
    execution: { harness: "codex-app-server", model: "gpt-5.6-sol" },
  },
];

beforeEach(() => {
  state.hasSession = true;
  state.harness = "codex-app-server";
  state.optimistic = false;
  state.queued = false;
  state.turns = undefined;
  state.error = null;
  client.clear();
  vi.clearAllMocks();
});

describe("composer history restoration", () => {
  it("allows undo while queued and retires a pick accepted in another window", () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
    const show = () => act(() => root.render(composer(undefined, "worktree")));
    try {
      state.turns = history;
      state.queued = true;
      client.setQueryData([...queryKeys.settings.agentModels, null], {
        lists: CATALOG_MODEL_LISTS,
      });
      const from = "codex-app-server:gpt-5.6-sol";
      actions.seedIfAbsent("session", emptyComposer(from, "high"));
      actions.pickModel("session", "claude-code:opus", "medium", from);
      show();
      expect(state.input.mock.lastCall?.[0]).toMatchObject({
        switchable: true,
        sendDisabledReason: expect.stringContaining("queued messages"),
        selection: { switchFrom: "codex-app-server" },
        // The other agent starts anew, on its own default and free to take another.
        subscription: { current: { id: "cli:claude-code" }, fixed: false },
      });
      state.queued = false;
      state.harness = "claude-code";
      show();
      state.harness = "codex-app-server";
      show();
      expect(state.input.mock.lastCall?.[0].selection).toMatchObject({
        model: from,
        switchFrom: undefined,
      });
      expect(state.input.mock.lastCall?.[0].subscription.current.id).toBe("added:codex-app-server");
    } finally {
      act(() => root.unmount());
      actions.discard("session");
      vi.unstubAllGlobals();
    }
  });

  it("allows a switch in a started local chat only when the queue is empty", () => {
    state.turns = history;
    state.queued = true;
    render(undefined, "worktree");
    expect(state.input.mock.lastCall?.[0].switchable).toBe(false);
    state.queued = false;
    render(undefined, "worktree");
    expect(state.input.mock.lastCall?.[0].switchable).toBe(true);
    render(undefined, "cloud");
    expect(state.input.mock.lastCall?.[0].switchable).toBe(false);
  });

  it("does not seed a default on failed history, then restores the model when history arrives", () => {
    state.error = new Error("offline");
    expect(render()).toContain("Couldn’t load this conversation.");
    expect(render()).toContain("Try again");
    expect(state.input).not.toHaveBeenCalled();
    state.error = null;
    state.turns = history;
    render();
    expect(state.input).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: expect.objectContaining({
          model: "codex-app-server:gpt-5.6-sol",
          picked: undefined,
        }),
      })
    );
  });

  it("waits for history even before the owning query or direct channel starts loading", () => {
    expect(render()).toContain("Loading conversation…");
    expect(state.input).not.toHaveBeenCalled();
  });

  it("keeps cached history usable after a refresh failure", () => {
    state.turns = history;
    state.error = new Error("refresh failed");
    render();
    expect(state.input).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: expect.objectContaining({
          model: "codex-app-server:gpt-5.6-sol",
          picked: undefined,
        }),
      })
    );
  });

  it("passes the catalog or live Codex default to an empty chat's input and send action", () => {
    state.turns = [];
    render();
    const harness = "codex-app-server";
    expect(state.input.mock.lastCall?.[0].selection.model).toBe(
      `${harness}:${defaultModelId(CATALOG_MODEL_LISTS, harness)}`
    );
    client.setQueryData([...queryKeys.settings.agentModels, null], {
      lists: [
        {
          harness,
          source: "live",
          models: ["first", "my-default"].map((id) => ({
            harness,
            id,
            label: id,
            thinking: { levels: ["medium"] },
            isDefault: id === "my-default",
          })),
        },
      ],
    });
    render();
    expect(state.input.mock.lastCall?.[0]).toMatchObject({
      selection: {
        model: "codex-app-server:my-default",
        picked: undefined,
        thinkingLevels: ["medium"],
      },
    });
    expect(state.actions).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "codex-app-server:my-default" })
    );
  });

  it("ignores a local-only seed on the first render of a known cloud workspace", () => {
    state.hasSession = false;
    expect(render("gemini:gemini-4-neon", "cloud")).toContain("Loading conversation…");
    expect(state.input).not.toHaveBeenCalled();
    expect(state.actions).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: undefined, workspaceKind: "cloud" })
    );
  });

  it("keeps the first gateway send on the chip while only its optimistic echo exists", () => {
    state.optimistic = true;
    state.turns = [];
    const picked = "gateway:codex-app-server:rev:fixture";
    render(picked, "worktree");
    expect(state.input.mock.lastCall?.[0]).toMatchObject({
      hasMessages: true,
      selection: { picked, model: picked, unavailable: undefined },
    });
  });

  it("honors an explicit new-chat choice before history exists", () => {
    render("codex-app-server:gpt-6-astra");
    expect(state.input).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: expect.objectContaining({ model: "codex-app-server:gpt-6-astra" }),
      })
    );
  });
});
