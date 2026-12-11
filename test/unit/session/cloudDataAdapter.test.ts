import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sessionToTab } from "@/app/layouts/chatTabsSync";
import { chatTabLabel } from "@/features/session/ui/tabs/types";
import { toast } from "sonner";
import {
  mapToRepoGroups,
  toSession,
  cloudDataRequestInterceptor,
  bustCloudSessionsListCache,
  CloudSessionExpiredError,
} from "@/features/session/cloud/cloudDataAdapter";
import { handleWebCloudSessionExpired } from "@/features/session/cloud/webCloudDirectConfig";
import { queryClient, setActiveQueryClient } from "@/shared/api/queryClient";
import { RuntimeClient } from "@/platform/ws/runtime-client";

// Partial discovery failures surface through sonner; node-env has no toaster.
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
// The 401 path re-authenticates through window.location, absent here — the
// contract under test is that it is CALLED, not where it navigates.
vi.mock("@/features/session/cloud/webCloudDirectConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/session/cloud/webCloudDirectConfig")>()),
  handleWebCloudSessionExpired: vi.fn(),
}));

const agntSession = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "sess_1",
  status: "running",
  workspace_id: "ws_1",
  workspace_status: "running",
  sandbox_id: "sb_1",
  title: "Fix the bug",
  repo: "acme/app",
  branch: "main",
  created_at: "2026-08-30T00:00:00Z",
  updated_at: "2026-08-31T00:00:00Z",
  ...over,
});

type Groups = ReturnType<typeof mapToRepoGroups>;

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const fail = (status: number) => ({ ok: false, status, json: async () => ({}) });

/** fetch routed by path — per-org lists resolve concurrently, so call ORDER is not a contract. */
function routeFetch(routes: Record<string, () => unknown>) {
  const fetchMock = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) throw new Error(`unexpected fetch ${path}`);
    return route();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function stubBearer() {
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => (k === "deus_cloud_session" ? "the.bearer.jwt" : null),
    setItem: () => {},
    removeItem: () => {},
  } as unknown as Storage);
}

beforeEach(() => {
  // The 3s in-flight cache would otherwise hand one test's list to the next.
  bustCloudSessionsListCache();
});

describe("mapToRepoGroups", () => {
  it("groups sessions by repo and maps each to a cloud workspace item", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "a", repo: "acme/app" }),
      agntSession({ id: "b", repo: "acme/app" }),
      agntSession({ id: "c", repo: "acme/api" }),
    ] as never);
    expect(groups).toHaveLength(2);
    const app = groups.find((g) => g.repo_name === "app")!;
    expect(app.repo_id).toBe("acme/app");
    expect(app.workspaces.map((w) => w.id)).toEqual(["a", "b"]);
    const w = app.workspaces[0];
    expect(w).toMatchObject({
      id: "a",
      kind: "cloud",
      repository_id: "acme/app",
      current_session_id: "a", // opening the item opens this session
      provider_workspace_id: "ws_1",
      repo_name: "app",
      chats: [
        {
          id: "a",
          status: "working",
          error_category: null,
          last_user_message_at: "2026-08-31T00:00:00Z",
        },
      ],
      session_status: "working", // agnt "running" → deus "working"
    });
  });

  it("extracts a clean repo name from GitHub URLs", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "a", repo: "https://github.com/zvadaadam/deus-machine" }),
    ] as never);
    expect(groups).toHaveLength(1);
    expect(groups[0].repo_id).toBe("https://github.com/zvadaadam/deus-machine");
    expect(groups[0].repo_name).toBe("deus-machine");
    expect(groups[0].repo_name_disambiguated).toBeUndefined();
    expect(groups[0].workspaces[0].repo_name).toBe("deus-machine");
    expect(groups[0].workspaces[0].repository_id).toBe("https://github.com/zvadaadam/deus-machine");
  });

  it("merges HTTPS, HTTP, .git, SSH, trailing-slash and casing variants into one normalized group", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: "https://github.com/zvadaadam/agent-server.git" }),
      agntSession({ id: "2", repo: "https://github.com/zvadaadam/agent-server" }),
      agntSession({ id: "3", repo: "git@github.com:zvadaadam/agent-server.git" }),
      agntSession({ id: "4", repo: "ssh://git@github.com/zvadaadam/agent-server.git/" }),
      agntSession({ id: "5", repo: "HTTPS://GITHUB.COM/ZVADAADAM/AGENT-SERVER.GIT/" }),
      agntSession({ id: "6", repo: "http://github.com/zvadaadam/agent-server.git" }),
    ] as never);
    expect(groups).toHaveLength(1);
    expect(groups[0].repo_id).toBe("https://github.com/zvadaadam/agent-server");
    expect(groups[0].repo_name).toBe("agent-server");
    expect(groups[0].workspaces.map((w) => w.id)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(groups[0].workspaces.every((w) => w.repo_name === "agent-server")).toBe(true);
  });

  it("parses and merges non-GitHub git URLs (GitLab, Bitbucket, custom hosts)", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: "https://gitlab.com/org/sub/my-app.git" }),
      agntSession({ id: "2", repo: "git@gitlab.com:org/sub/my-app.git" }),
      agntSession({ id: "3", repo: "https://bitbucket.org/team/service.git/" }),
      agntSession({ id: "4", repo: "https://git.example.com:8443/team/project.git" }),
    ] as never);
    expect(groups.map((g) => ({ id: g.repo_id, name: g.repo_name }))).toEqual([
      { id: "https://gitlab.com/org/sub/my-app", name: "my-app" },
      { id: "https://bitbucket.org/team/service", name: "service" },
      { id: "https://git.example.com:8443/team/project", name: "project" },
    ]);
    expect(groups[0].workspaces.map((w) => w.id)).toEqual(["1", "2"]);
  });

  it("disambiguates distinct repos sharing a short name (case-insensitively) without affecting others", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: "https://github.com/zvadaadam/demo" }),
      agntSession({ id: "2", repo: "https://github.com/octocat/Demo.git" }),
      agntSession({ id: "3", repo: "https://github.com/zvadaadam/deus-machine" }),
    ] as never);
    expect(
      groups.map((g) => ({
        id: g.repo_id,
        name: g.repo_name,
        disambiguated: g.repo_name_disambiguated ?? false,
        wsRepoName: g.workspaces[0].repo_name,
      }))
    ).toEqual([
      {
        id: "https://github.com/zvadaadam/demo",
        name: "zvadaadam/demo",
        disambiguated: true,
        wsRepoName: "zvadaadam/demo",
      },
      {
        id: "https://github.com/octocat/demo",
        name: "octocat/Demo",
        disambiguated: true,
        wsRepoName: "octocat/Demo",
      },
      {
        id: "https://github.com/zvadaadam/deus-machine",
        name: "deus-machine",
        disambiguated: false,
        wsRepoName: "deus-machine",
      },
    ]);
  });

  it("includes host when colliding repos share the same owner/repo across different hosts", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: "https://github.com/acme/demo" }),
      agntSession({ id: "2", repo: "https://gitlab.com/acme/demo.git" }),
    ] as never);
    expect(groups.map((g) => g.repo_name)).toEqual([
      "github.com/acme/demo",
      "gitlab.com/acme/demo",
    ]);
    expect(groups.every((g) => g.repo_name_disambiguated === true)).toBe(true);
  });

  it("includes host when colliding single-segment URLs lack an owner namespace", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: "https://one.example/demo.git" }),
      agntSession({ id: "2", repo: "https://two.example/demo.git" }),
    ] as never);
    expect(groups.map((g) => g.repo_name)).toEqual(["one.example/demo", "two.example/demo"]);
    expect(groups.every((g) => g.repo_name_disambiguated === true)).toBe(true);
  });

  it("checks host fallback labels against namespace-qualified labels to prevent collisions", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: "https://one.example/demo.git" }),
      agntSession({ id: "2", repo: "https://other.example/one.example/demo.git" }),
    ] as never);
    expect(groups.map((g) => g.repo_name)).toEqual([
      "one.example/demo",
      "other.example/one.example/demo",
    ]);
    expect(groups.every((g) => g.repo_name_disambiguated === true)).toBe(true);
  });

  it("falls back to a 'Cloud' group when the workspace has a null or empty repo", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: null }),
      agntSession({ id: "2", repo: "" }),
      agntSession({ id: "3", repo: "   " }),
    ] as never);
    expect(groups).toHaveLength(1);
    expect(groups[0].repo_id).toBe("Cloud");
    expect(groups[0].repo_name).toBe("Cloud");
    expect(groups[0].workspaces.map((w) => w.id)).toEqual(["1", "2", "3"]);
  });

  it("disambiguates a repo literally named 'cloud' when a null-repo Cloud group also exists", () => {
    const groups = mapToRepoGroups([
      agntSession({ id: "1", repo: null }),
      agntSession({ id: "2", repo: "https://github.com/acme/cloud" }),
    ] as never);
    expect(groups.map((g) => g.repo_name)).toEqual(["Cloud", "acme/cloud"]);
    expect(groups[0].repo_name_disambiguated).toBeUndefined();
    expect(groups[1].repo_name_disambiguated).toBe(true);
  });

  it("does not echo the title into the slug (the sidebar's secondary line)", () => {
    const [titled] = mapToRepoGroups([agntSession({ branch: "feat/x" })] as never);
    expect(titled.workspaces[0].slug).toBe("feat/x");
    const [untitled] = mapToRepoGroups([
      agntSession({ id: "abcdef0123", title: null, branch: null }),
    ] as never);
    expect(untitled.workspaces[0].slug).toBe("abcdef01");
  });
});

describe("toSession", () => {
  it("opens an untitled direct chat as New chat", () => {
    const row = toSession(agntSession({ title: null, status: "ready" }) as never);
    const tab = sessionToTab(row, 4);
    expect(tab.hasStarted).toBe(false);
    expect(chatTabLabel(tab)).toBe("New chat");
  });

  it("maps an agnt session to the detail the direct lane reads", () => {
    expect(toSession(agntSession({ id: "x", status: "ready" }) as never)).toMatchObject({
      id: "x",
      provider_session_id: "x", // id IS the provider id — drives useIsDirectSession
      workspace_kind: "cloud",
      status: "idle", // agnt "ready" → deus "idle"
      agent_harness: "claude-code",
    });
  });

  it("maps agnt statuses: running→working, error→error, else→idle", () => {
    expect(toSession(agntSession({ status: "running" }) as never).status).toBe("working");
    expect(toSession(agntSession({ status: "error" }) as never).status).toBe("error");
    expect(toSession(agntSession({ status: "paused" }) as never).status).toBe("idle");
    expect(toSession(agntSession({ status: "provisioning" }) as never).status).toBe("idle");
  });
});

describe("cloudDataRequestInterceptor", () => {
  beforeEach(() => {
    stubBearer();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns null for resources it does not own (falls through to the socket)", () => {
    expect(cloudDataRequestInterceptor("messages", { sessionId: "s" })).toBeNull();
    expect(cloudDataRequestInterceptor("unknown")).toBeNull();
  });

  it("stubs 'settings' with onboarding completed and browser-local chat view preference", async () => {
    await expect(cloudDataRequestInterceptor("settings")).resolves.toEqual({
      onboarding_completed: true,
      chat_view: "bubbles",
    });
  });

  it("answers 'cloudOrganizations' from the platform's list, every organization ready", async () => {
    routeFetch({
      "/dashboard/orgs": () =>
        ok({
          account_id: "acc_1",
          items: [
            { id: "org_a", name: "Acme", role: "owner" },
            { id: "org_b", name: "Beta", role: "member" },
          ],
        }),
    });
    await expect(cloudDataRequestInterceptor("cloudOrganizations")).resolves.toEqual({
      available: true,
      accountId: "acc_1",
      defaultOrganizationId: "org_a",
      items: [
        { id: "org_a", name: "Acme", role: "owner", ready: true },
        { id: "org_b", name: "Beta", role: "member", ready: true },
      ],
    });
  });

  it("routes 'workspaces' to agnt and maps the result to RepoGroup[]", async () => {
    const fetchMock = vi
      .fn()
      // GET /dashboard/orgs
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ items: [{ id: "org_1" }] }),
      })
      // GET /dashboard/orgs/org_1/sessions
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ items: [agntSession({ id: "s1", repo: "acme/app" })] }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const groups = (await cloudDataRequestInterceptor("workspaces")) as Groups;
    expect(groups[0].repo_id).toBe("acme/app");
    expect(groups[0].repo_name).toBe("app");
    expect(groups[0].workspaces[0].id).toBe("s1");
    // Bearer rode the request.
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Bearer the.bearer.jwt");
  });
});

describe("multi-org discovery", () => {
  const twoOrgs = () => ok({ items: [{ id: "org_1" }, { id: "org_2" }] });
  const org1Sessions = () => ok({ items: [agntSession({ id: "s1", repo: "acme/app" })] });

  beforeEach(() => {
    stubBearer();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(toast.error).mockClear();
    vi.mocked(handleWebCloudSessionExpired).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the orgs that answered when one fails, and says so once per outage", async () => {
    const outage = {
      "/dashboard/orgs": twoOrgs,
      "/dashboard/orgs/org_1/sessions": org1Sessions,
      "/dashboard/orgs/org_2/sessions": () => fail(500),
    };
    routeFetch(outage);
    const groups = (await cloudDataRequestInterceptor("workspaces")) as Groups;
    expect(groups.flatMap((g) => g.workspaces.map((w) => w.id))).toEqual(["s1"]);
    expect(console.warn).toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      "Couldn't load sessions for one of your organizations"
    );

    // The next discovery tick during the same outage stays quiet.
    bustCloudSessionsListCache();
    await cloudDataRequestInterceptor("workspaces");
    expect(toast.error).toHaveBeenCalledTimes(1);

    // Recovery re-arms the notice for the next outage.
    bustCloudSessionsListCache();
    routeFetch({ ...outage, "/dashboard/orgs/org_2/sessions": () => ok({ items: [] }) });
    await cloudDataRequestInterceptor("workspaces");
    bustCloudSessionsListCache();
    routeFetch(outage);
    await cloudDataRequestInterceptor("workspaces");
    expect(toast.error).toHaveBeenCalledTimes(2);

    // Leave the latch re-armed for the suites that follow.
    bustCloudSessionsListCache();
    routeFetch({ ...outage, "/dashboard/orgs/org_2/sessions": () => ok({ items: [] }) });
    await cloudDataRequestInterceptor("workspaces");
  });

  it("still propagates an auth failure from any org as session-expired", async () => {
    routeFetch({
      "/dashboard/orgs": twoOrgs,
      "/dashboard/orgs/org_1/sessions": org1Sessions,
      "/dashboard/orgs/org_2/sessions": () => fail(401),
    });
    await expect(cloudDataRequestInterceptor("workspaces")).rejects.toBeInstanceOf(
      CloudSessionExpiredError
    );
    expect(handleWebCloudSessionExpired).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("warns when the server capped a list (has_more) rather than cutting silently", async () => {
    routeFetch({
      "/dashboard/orgs": () => ok({ items: [{ id: "org_1" }] }),
      "/dashboard/orgs/org_1/sessions": () =>
        ok({ items: [agntSession({ id: "s1" })], has_more: true }),
    });
    const groups = (await cloudDataRequestInterceptor("workspaces")) as Groups;
    expect(groups[0].workspaces).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("has_more"));
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("discovery account boundaries", () => {
  it.each([200, 401])("keeps a late %s response on its original account", async (status) => {
    const previous = queryClient;
    const open = () => {
      throw new Error("No q: socket for discovery");
    };
    const a = new RuntimeClient({ host: "direct", account: "A", grant: "A" }, { open });
    const b = new RuntimeClient({ host: "direct", account: "B", grant: "B" }, { open });
    let bearer = "A";
    vi.stubGlobal("sessionStorage", { getItem: () => bearer });
    vi.mocked(handleWebCloudSessionExpired).mockClear();
    let finishA!: (value: unknown) => void;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const authorization = (init.headers as Record<string, string>).authorization;
      if (new URL(url).pathname === "/dashboard/orgs") {
        if (authorization === "Bearer A")
          return new Promise((resolve) => {
            finishA = resolve;
          });
        return ok({ items: [{ id: "B-org" }] });
      }
      return ok({
        items: [agntSession({ id: authorization === "Bearer A" ? "A-session" : "B-session" })],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      setActiveQueryClient(a.queryClient);
      const pendingA = cloudDataRequestInterceptor("workspaces")!;
      const resultA = pendingA.then(
        (data) => ({ data }),
        (error) => ({ error })
      );
      await vi.waitFor(() => expect(finishA).toBeTypeOf("function"));
      a.dispose();
      bearer = "B";
      setActiveQueryClient(b.queryClient);
      const dataB = (await cloudDataRequestInterceptor("workspaces")) as Groups;
      expect(dataB[0].workspaces[0].id).toBe("B-session");
      finishA(status === 401 ? fail(401) : ok({ items: [{ id: "A-org" }] }));
      const old = await resultA;
      if (status === 200) {
        expect((old as { data: Groups }).data[0].workspaces[0].id).toBe("A-session");
        const requestA = fetchMock.mock.calls.find(([url]) =>
          new URL(url).pathname.includes("/A-org/")
        );
        expect(requestA?.[1].headers).toEqual({ authorization: "Bearer A" });
      } else expect((old as { error: Error }).error).toBeInstanceOf(CloudSessionExpiredError);
      expect(handleWebCloudSessionExpired).not.toHaveBeenCalled();
      const count = fetchMock.mock.calls.length;
      expect(await cloudDataRequestInterceptor("workspaces")).toEqual(dataB);
      expect(fetchMock).toHaveBeenCalledTimes(count);
    } finally {
      setActiveQueryClient(previous);
      a.dispose();
      b.dispose();
      vi.unstubAllGlobals();
    }
  });
});
