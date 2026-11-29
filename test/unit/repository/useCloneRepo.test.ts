import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import type { Repository } from "@/features/repository/types";
import { useCloneRepo } from "@/app/layouts/hooks/useCloneRepo";

type StreamCallback = (event: { line: string }) => void;

const harness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const cleanups: (() => void)[] = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effectRan = false;

  const streamState = {
    filter: null as unknown,
    onEvent: null as StreamCallback | null,
  };

  const runtime = {
    state: "connected" as "connected" | "disposed" | "revoked",
    connected: true,
    connect: vi.fn<() => Promise<void>>(),
    call: vi.fn(),
    getState() {
      return this.state;
    },
    isConnected() {
      return this.connected;
    },
  };

  const toastSuccess = vi.fn();
  const toastError = vi.fn();
  const getHomeDir = vi.fn<() => Promise<string>>();

  return {
    states,
    refs,
    cleanups,
    streamState,
    runtime,
    toastSuccess,
    toastError,
    getHomeDir,
    reset() {
      states.length = 0;
      refs.length = 0;
      cleanups.length = 0;
      stateIndex = 0;
      refIndex = 0;
      effectRan = false;
      streamState.filter = null;
      streamState.onEvent = null;
      runtime.state = "connected";
      runtime.connected = true;
      runtime.connect.mockReset().mockResolvedValue(undefined);
      runtime.call.mockReset();
      toastSuccess.mockReset();
      toastError.mockReset();
      getHomeDir.mockReset().mockResolvedValue("/Users/tester");
    },
    beginRender() {
      stateIndex = 0;
      refIndex = 0;
    },
    nextState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIndex++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    nextRef<T>(initial: T): { current: T } {
      const idx = refIndex++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    runEffect(effect: () => void | (() => void)) {
      if (!effectRan) {
        effectRan = true;
        const cleanup = effect();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
    },
    unmount() {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => harness.nextState(initial),
    useRef: <T>(initial: T) => harness.nextRef(initial),
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(factory: () => T) => factory(),
    useEffect: (effect: () => void | (() => void)) => harness.runEffect(effect),
  };
});

vi.mock("@/shared/hooks/useStream", () => ({
  useStream: (_stream: unknown, filter: unknown, onEvent: StreamCallback) => {
    harness.streamState.filter = filter;
    harness.streamState.onEvent = filter ? onEvent : null;
  },
}));

vi.mock("@/platform/ws", () => ({
  getRuntimeClient: () => harness.runtime,
}));

vi.mock("@/platform", () => ({
  native: {
    dialog: {
      getHomeDir: () => harness.getHomeDir(),
    },
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => harness.toastSuccess(...args),
    error: (...args: unknown[]) => harness.toastError(...args),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRepo(name: string): Repository {
  return {
    id: `repo-${name}`,
    name,
    root_path: `/Users/tester/Developer/${name}`,
    default_branch: "main",
    git_origin_url: `https://github.com/zvadaadam/${name}`,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

describe("useCloneRepo", () => {
  const addRepoOrUseExisting = vi.fn<(path: string) => Promise<Repository>>();
  const onAdded = vi.fn<(repo: Repository) => void>();

  function renderHook() {
    harness.beginRender();
    return useCloneRepo({ addRepoOrUseExisting, onAdded });
  }

  beforeEach(() => {
    harness.reset();
    addRepoOrUseExisting.mockReset();
    onAdded.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    harness.unmount();
    vi.restoreAllMocks();
  });

  it("keeps cloning in the background when the modal is dismissed and registers the repo on completion", async () => {
    const cloneDeferred = deferred<{ path: string }>();
    const repo = makeRepo("rafina");
    harness.runtime.call.mockReturnValueOnce(cloneDeferred.promise);
    addRepoOrUseExisting.mockResolvedValueOnce(repo);

    let hook = renderHook();
    hook.setShowCloneModal(true);
    hook = renderHook();
    expect(hook.showCloneModal).toBe(true);

    // Start cloning with owner/repo shorthand
    const run = hook.handleCloneRepository("zvadaadam/rafina", "");
    await Promise.resolve();
    hook = renderHook();

    expect(hook.cloning).toBe(true);
    expect(hook.cloneRepoName).toBe("rafina");
    expect(harness.runtime.call).toHaveBeenCalledWith(
      api.gitClone,
      { url: "zvadaadam/rafina", targetPath: "/Users/tester/Developer/rafina" },
      { timeoutMs: 300_000 }
    );

    // Dismiss the modal mid-clone -> hides dialog without cancelling the clone
    hook.closeCloneModal();
    hook = renderHook();

    expect(hook.showCloneModal).toBe(false);
    expect(hook.cloning).toBe(true);
    expect(hook.cloneRepoName).toBe("rafina");
    expect(hook.cloneGithubUrl).toBe("zvadaadam/rafina");
    // Stream remains subscribed while cloning in the background
    expect(harness.streamState.filter).toEqual({ operation: "clone" });

    // Progress continues updating live while modal is hidden
    harness.streamState.onEvent?.({
      line: "Receiving objects:  74% (72387/97820), 132.33 MiB | 18.43 MiB/s",
    });
    hook = renderHook();
    expect(hook.cloneProgress).toMatchObject({
      phase: "Receiving objects",
      percent: 74,
      detail: "72,387 / 97,820 · 132.33 MiB · 18.43 MiB/s",
    });

    // Attempting to start a second clone while one is running is ignored
    await hook.handleCloneRepository("other/repo", "");
    expect(harness.runtime.call).toHaveBeenCalledTimes(1);

    // Finish git clone -> Phase 2 (addRepoOrUseExisting) MUST still run!
    cloneDeferred.resolve({ path: "/Users/tester/Developer/rafina" });
    await run;
    hook = renderHook();

    expect(addRepoOrUseExisting).toHaveBeenCalledWith("/Users/tester/Developer/rafina");
    expect(hook.cloning).toBe(false);
    expect(hook.showCloneModal).toBe(false);
    expect(hook.cloneRepoName).toBeNull();
    expect(hook.cloneGithubUrl).toBe("");
    // Does not yank the user away when completed in background
    expect(onAdded).not.toHaveBeenCalled();

    expect(harness.toastSuccess).toHaveBeenCalledWith(
      '"rafina" cloned',
      expect.objectContaining({
        action: expect.objectContaining({
          label: "Open",
          onClick: expect.any(Function),
        }),
      })
    );
    // Clicking "Open" on the toast navigates to the new repo
    const toastOptions = harness.toastSuccess.mock.calls[0]![1] as {
      action: { onClick: () => void };
    };
    toastOptions.action.onClick();
    expect(onAdded).toHaveBeenCalledWith(repo);
  });

  it("navigates immediately when the clone finishes with the modal still open", async () => {
    const repo = makeRepo("rafina");
    harness.runtime.call.mockResolvedValueOnce({ path: "/Users/tester/Developer/rafina" });
    addRepoOrUseExisting.mockResolvedValueOnce(repo);

    let hook = renderHook();
    hook.setShowCloneModal(true);
    hook = renderHook();

    await hook.handleCloneRepository("https://github.com/zvadaadam/rafina", "");
    hook = renderHook();

    expect(addRepoOrUseExisting).toHaveBeenCalledWith("/Users/tester/Developer/rafina");
    expect(onAdded).toHaveBeenCalledWith(repo);
    expect(hook.showCloneModal).toBe(false);
    expect(hook.cloning).toBe(false);
    expect(harness.toastSuccess).toHaveBeenCalledWith('"rafina" cloned');
  });

  it("preserves error and inputs on background failure and lets the user view or dismiss", async () => {
    const cloneDeferred = deferred<{ path: string }>();
    harness.runtime.call.mockReturnValueOnce(cloneDeferred.promise);

    let hook = renderHook();
    hook.setShowCloneModal(true);
    hook = renderHook();

    const run = hook.handleCloneRepository(
      "https://github.com/zvadaadam/private-repo",
      "/Users/tester/Work"
    );
    await Promise.resolve();
    hook = renderHook();

    // Hide modal while cloning
    hook.closeCloneModal();
    hook = renderHook();
    expect(hook.showCloneModal).toBe(false);

    // Clone fails while hidden
    cloneDeferred.reject(new Error("fatal: repository not found"));
    await run;
    hook = renderHook();

    expect(hook.cloning).toBe(false);
    expect(hook.showCloneModal).toBe(false);
    expect(hook.cloneError).toBe("fatal: repository not found");
    expect(hook.cloneGithubUrl).toBe("https://github.com/zvadaadam/private-repo");
    expect(hook.cloneTargetPath).toBe("/Users/tester/Work");
    expect(hook.cloneRepoName).toBe("private-repo");
    expect(addRepoOrUseExisting).not.toHaveBeenCalled();

    expect(harness.toastError).toHaveBeenCalledWith(
      'Failed to clone "private-repo"',
      expect.objectContaining({
        description: "fatal: repository not found",
        action: expect.objectContaining({
          label: "View",
          onClick: expect.any(Function),
        }),
      })
    );

    // Clicking "View" reopens the modal with the error and inputs intact
    const errorToastOptions = harness.toastError.mock.calls[0]![1] as {
      action: { onClick: () => void };
    };
    errorToastOptions.action.onClick();
    hook = renderHook();
    expect(hook.showCloneModal).toBe(true);
    expect(hook.cloneError).toBe("fatal: repository not found");
    expect(hook.cloneGithubUrl).toBe("https://github.com/zvadaadam/private-repo");

    // Dismissing from idle resets everything
    hook.closeCloneModal();
    hook = renderHook();
    expect(hook.showCloneModal).toBe(false);
    expect(hook.cloneError).toBeNull();
    expect(hook.cloneGithubUrl).toBe("");
    expect(hook.cloneRepoName).toBeNull();
  });

  it("supports dismissing a background clone error directly from the sidebar", async () => {
    const cloneDeferred = deferred<{ path: string }>();
    harness.runtime.call.mockReturnValueOnce(cloneDeferred.promise);

    let hook = renderHook();
    hook.setShowCloneModal(true);
    hook = renderHook();

    const run = hook.handleCloneRepository("zvadaadam/broken", "");
    await Promise.resolve();
    hook = renderHook();
    hook.closeCloneModal();

    cloneDeferred.reject(new Error("Permission denied (publickey)."));
    await run;
    hook = renderHook();

    expect(hook.cloneError).toBe("Permission denied (publickey).");
    hook.dismissCloneError();
    hook = renderHook();

    expect(hook.cloneError).toBeNull();
    expect(hook.cloneRepoName).toBeNull();
    expect(hook.cloneGithubUrl).toBe("");
  });
});
