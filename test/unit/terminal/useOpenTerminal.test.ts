/** Opening a terminal: what one click asks for, and what the answer does to the tabs. */
import { MutationObserver, QueryClient, type MutationObserverOptions } from "@tanstack/react-query";
import { api } from "@shared/api";
import { beforeEach, expect, it, vi } from "vitest";
import { useOpenTerminal } from "@/features/terminal/hooks/useTerminals";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  call: vi.fn(),
  error: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useMutation: (options: MutationObserverOptions<void, Error, unknown>) => ({
    mutateAsync: (variables: unknown) =>
      new MutationObserver(state.queryClient, options).mutate(variables),
    isPending: state.queryClient.isMutating() > 0,
  }),
}));
vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: state.call }),
}));
vi.mock("sonner", () => ({ toast: { error: state.error } }));

const settle = () => new Promise((resolve) => setTimeout(resolve));
const tabs = (workspaceId = "w") => workspaceLayoutActions.getLayout(workspaceId).workspaceTabs;
let answer: (error?: Error) => void;

beforeEach(() => {
  vi.clearAllMocks();
  workspaceLayoutActions.resetAll();
  state.queryClient = new QueryClient();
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

it("takes two clicks on a launcher for one", async () => {
  const click = () => useOpenTerminal()({ workspaceId: "w" }, { replaceTabId: "launcher" });
  click();
  click();
  // Nobody clicked twice to run a task while a terminal is on its way.
  useOpenTerminal()({ workspaceId: "w", command: "bun test" });
  await settle();
  expect(state.call.mock.calls.map(([, input]) => input.command)).toEqual([undefined, "bun test"]);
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
