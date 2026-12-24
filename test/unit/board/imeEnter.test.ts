import { act, createElement, forwardRef, type ComponentProps, type KeyboardEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BoardDetail } from "@shared/boards";
import { api } from "@shared/api";
import { BoardComposer } from "@/features/board/BoardComposer";
import { useWorkspaceMention } from "@/features/board/WorkspaceMention";
import {
  composerStore,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";
import { isImeComposing } from "@/shared/lib/keyboard";

const calls = vi.hoisted(() => ({
  textareaProps: null as ComponentProps<"textarea"> | null,
  runtimeCall: vi.fn(),
}));

vi.mock("@/components/ui/input-group", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input-group")>();
  const InputGroupTextarea = forwardRef<
    HTMLTextAreaElement,
    ComponentProps<typeof actual.InputGroupTextarea>
  >((props, ref) => {
    calls.textareaProps = props;
    return createElement(actual.InputGroupTextarea, { ...props, ref });
  });
  return { ...actual, InputGroupTextarea };
});

vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: calls.runtimeCall }),
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useLayoutEffect: react.useEffect };
});

const board: BoardDetail = {
  id: "board-ime",
  name: "Release",
  workspace_id: "lead",
  coordinator_name: "Lead",
  project_name: "Studio",
  last_seq: 1,
  waiting: 0,
  delivery_session_id: "chat-1",
  delivery_title: null,
  delivery_chat: 1,
  delivery_harness: "claude-code",
  read_only: null,
  coordinator_model: "claude-code:sonnet",
  worker_models: ["claude-code:sonnet"],
  workspaces: {
    mobile: { name: "Mobile", archived: false },
  },
};

function makeKeyEvent(
  nativeEvent: Partial<Pick<globalThis.KeyboardEvent, "isComposing" | "keyCode">>
) {
  return {
    key: "Enter",
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    nativeEvent,
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent<HTMLTextAreaElement> & { preventDefault: ReturnType<typeof vi.fn> };
}

let root: Root;
let client: QueryClient;

beforeEach(() => {
  client = new QueryClient();
  calls.textareaProps = null;
  calls.runtimeCall.mockReset().mockResolvedValue({});
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
});

afterEach(() => {
  act(() => root.unmount());
  sessionComposerActions.discard(`board:${board.id}`);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("detects both standard isComposing and WebKit keyCode 229 IME commits", () => {
  expect(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
  expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  expect(isImeComposing({})).toBe(false);
});

it("WorkspaceMention ignores WebKit keyCode 229 and isComposing Enter without picking", () => {
  let draft = "@Mob";
  const setDraft = vi.fn((next: string) => {
    draft = next;
  });
  let mention!: ReturnType<typeof useWorkspaceMention>;

  function Harness() {
    mention = useWorkspaceMention(draft, setDraft, [{ id: "mobile", name: "Mobile" }], 8000);
    return null;
  }

  act(() => root.render(createElement(Harness)));
  act(() => {
    mention.textareaProps.onFocus();
    mention.track({ selectionStart: draft.length } as HTMLTextAreaElement);
  });
  expect(mention.open).toBe(true);

  const webkitCommit = makeKeyEvent({ isComposing: false, keyCode: 229 });
  const composing = makeKeyEvent({ isComposing: true, keyCode: 13 });
  expect(mention.onKeyDown(webkitCommit)).toBe(false);
  expect(mention.onKeyDown(composing)).toBe(false);
  expect(setDraft).not.toHaveBeenCalled();

  const plainEnter = makeKeyEvent({ isComposing: false, keyCode: 13 });
  act(() => {
    expect(mention.onKeyDown(plainEnter)).toBe(true);
  });
  expect(setDraft).toHaveBeenCalledExactlyOnceWith("@Mobile ");
});

it("BoardComposer ignores WebKit keyCode 229 and isComposing Enter without submitting", async () => {
  const composerId = `board:${board.id}`;
  const store = composerStore();
  sessionComposerActions.setDraft(composerId, "日本語テスト");
  vi.spyOn(store, "getInitialState").mockImplementation(store.getState);

  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BoardComposer, { board, posts: [], onPosted: vi.fn() })
    )
  );

  const onKeyDown = calls.textareaProps?.onKeyDown;
  expect(onKeyDown).toBeTypeOf("function");

  for (const nativeEvent of [
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ]) {
    const event = makeKeyEvent(nativeEvent);
    onKeyDown!(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  }
  expect(calls.runtimeCall).not.toHaveBeenCalled();

  const plainEnter = makeKeyEvent({ isComposing: false, keyCode: 13 });
  onKeyDown!(plainEnter);
  expect(plainEnter.preventDefault).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(calls.runtimeCall).toHaveBeenCalledExactlyOnceWith(
      api.postBoardMessage,
      expect.objectContaining({ boardId: board.id, body: "日本語テスト" })
    )
  );
});
