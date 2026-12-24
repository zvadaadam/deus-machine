/** Opening a terminal: what a button and a task ask for, and what the answer does to the tabs. */
import { MutationObserver, QueryClient, type MutationObserverOptions } from "@tanstack/react-query";
import { api } from "@shared/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOpenTerminal, useTerminalButton } from "@/features/terminal/hooks/useTerminals";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  listed: undefined as { id: string; title: string }[] | undefined,
  call: vi.fn(),
  error: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => state.queryClient,
  useQuery: () => ({ data: state.listed }),
  useMutationState: () => [],
  useMutation: (options: MutationObserverOptions<void, Error, unknown>) => ({
    mutateAsync: (variables: unknown) =>
      new MutationObserver(state.queryClient, options).mutate(variables),
  }),
}));
vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: state.call }),
}));
vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: () => {} }));
vi.mock("sonner", () => ({ toast: { error: state.error } }));

const settle = () => new Promise((resolve) => setTimeout(resolve));
const tabs = (workspaceId = "w") => workspaceLayoutActions.getLayout(workspaceId).workspaceTabs;
let answer: (error?: Error) => void;

beforeEach(() => {
  vi.clearAllMocks();
  workspaceLayoutActions.resetAll();
  state.queryClient = new QueryClient();
  state.listed = undefined;
  state.call.mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        answer = (error) => (error ? reject(error) : resolve());
      })
  );
});

it("places the tab when the backend has the terminal, not before", async () => {
  const launcher = workspaceLayoutActions.addNewTab("w");
  const before = tabs();
  useOpenTerminal()(
    { workspaceId: "w", title: "Run app", command: "bun run dev" },
    { replaceTabId: launcher }
  );
  await settle();
  expect(state.call).toHaveBeenCalledExactlyOnceWith(api.openTerminal, {
    workspaceId: "w",
    id: expect.any(String),
    title: "Run app",
    command: "bun run dev",
  });
  expect(tabs()).toBe(before);
  answer();
  await settle();
  const { id } = state.call.mock.lastCall![1];
  expect(tabs()).toEqual([before[0], { id, kind: "terminal" }]);
  expect(workspaceLayoutActions.getLayout("w").activeWorkspaceTabId).toBe(id);
});

describe("a Terminal button", () => {
  const requests = () =>
    state.call.mock.calls.map(([, { workspaceId, command }]) => [workspaceId, command]);

  it("opens one however often it is pressed before there is an answer", async () => {
    state.listed = [];
    // One rendered callback, as two quick clicks find it.
    const press = useTerminalButton("w");
    press();
    press();
    press("launcher");
    // Neither another workspace nor a task waits for it.
    useTerminalButton("other")();
    useOpenTerminal()({ workspaceId: "w", command: "bun test" });
    await settle();
    expect(requests()).toEqual([
      ["w", undefined],
      ["other", undefined],
      ["w", "bun test"],
    ]);
  });

  it("is not held up by a task that starts", async () => {
    state.listed = [];
    useOpenTerminal()({ workspaceId: "w", command: "bun test" });
    useTerminalButton("w")();
    await settle();
    expect(requests()).toEqual([
      ["w", "bun test"],
      ["w", undefined],
    ]);
  });

  it("shows the one there is, and in a New Tab opens another", async () => {
    state.listed = [{ id: "one", title: "Terminal 1" }];
    useTerminalButton("w")();
    await settle();
    expect(state.call).not.toHaveBeenCalled();
    expect(tabs()).toEqual([{ id: "one", kind: "terminal" }]);
    const launcher = workspaceLayoutActions.addNewTab("w");
    useTerminalButton("w")(launcher);
    await settle();
    answer();
    await settle();
    expect(tabs()).toHaveLength(2);
    expect(tabs()[1].kind).toBe("terminal");
  });

  it("does nothing until it is known whether there is one", async () => {
    useTerminalButton("w")();
    useTerminalButton(null)();
    await settle();
    expect(state.call).not.toHaveBeenCalled();
    expect(tabs()).toEqual([]);
  });
});

it("says why one was refused, and leaves the launcher to try again", async () => {
  const launcher = workspaceLayoutActions.addNewTab("w");
  const before = tabs();
  const open = () => useOpenTerminal()({ workspaceId: "w" }, { replaceTabId: launcher });
  open();
  await settle();
  answer(new Error("50 terminals are open."));
  await settle();
  expect(state.error).toHaveBeenCalledExactlyOnceWith("50 terminals are open.");
  expect(tabs()).toBe(before);
  open();
  await settle();
  expect(state.call).toHaveBeenCalledTimes(2);
});

it("leaves a hidden panel hidden when it is asked to", async () => {
  workspaceLayoutActions.setPanelMode("w", "chat");
  useOpenTerminal()({ workspaceId: "w" }, { reveal: false });
  await settle();
  answer();
  await settle();
  expect(tabs()).toHaveLength(1);
  expect(workspaceLayoutActions.getLayout("w").panelMode).toBe("chat");
  useOpenTerminal()({ workspaceId: "w" });
  await settle();
  answer();
  await settle();
  expect(workspaceLayoutActions.getLayout("w").panelMode).toBe("split");
});
