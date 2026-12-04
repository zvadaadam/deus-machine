// apps/web/src/features/session/cloud/cloudDataAdapter.ts
// The fully-Mac-closed WEB data source.
//
// A browser with no Mac backend can't answer `q:request`, so the sidebar and
// session-detail reads come from agnt's dashboard REST instead. This maps agnt's
// session/workspace rows onto the SAME `RepoGroup[]` / `Session` shapes the deus
// UI already renders, and registers itself as the platform-ws request
// interceptor — but ONLY in web-direct mode (`installCloudDataAdapter` is a no-op
// otherwise, so every backed build is untouched).
//
// Session MESSAGES are NOT served here: in direct mode the agnt socket folds them
// into the message cache (see cloudFrameHandler). This adapter is discovery +
// metadata only — "which sessions exist, and what does this one look like".

import type { RepoGroup, Workspace } from "@shared/types/workspace";
import type { Session } from "@shared/types/session";
import type { CloudOrganizations } from "@shared/types/environment-secrets";
import type { AgentHarness, SessionStatus, WorkspaceState } from "@shared/enums";
import { parseGitRepoRef, type ParsedGitRepoRef } from "@shared/git-origin";
import { CLOUD_HARNESSES } from "@shared/harnesses";
import { DEFAULT_AGENT_HARNESS } from "@shared/models";
import { toast } from "sonner";
import { setQueryRequestInterceptor } from "@/platform/ws";
import { getRuntimeClient, onRuntimeChange } from "@/platform/ws/query-protocol-client";
import type { RuntimeClient } from "@/platform/ws/runtime-client";
import { runtimeForQueryClient } from "@/platform/ws/runtime-client";
import { queryClient } from "@/shared/api/queryClient";
import type { QueryClient } from "@tanstack/react-query";
import { readWebDirectChatView } from "@/features/settings/lib/chatView";
import { getDeploymentMode } from "@/shared/config/backend.config";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { hasParkedDirectQuestion } from "./directQuestionState";
import {
  resolveAgntBaseUrl,
  readWebCloudSessionBearer,
  isCloudDirectWebMode,
  handleWebCloudSessionExpired,
} from "./webCloudDirectConfig";

/** One row of `GET /dashboard/orgs/:orgId/sessions` (snake_case on the wire). */
interface AgntSession {
  id: string;
  status: string;
  workspace_id: string;
  workspace_status: string;
  sandbox_id: string | null;
  title: string | null;
  repo: string | null;
  branch: string | null;
  /** The engine the session runs (from its create-time metadata); absent on
   *  rows created before the harness was stamped. */
  harness?: string | null;
  created_at: string;
  updated_at: string;
  /** The organization it was listed under (set here, not on the wire). */
  organization_id?: string;
}

/** Discovery defaults to Claude for a cloud row without a recognized harness. */
function mapHarness(harness: string | null | undefined): AgentHarness {
  return CLOUD_HARNESSES.find((id) => id === harness) ?? DEFAULT_AGENT_HARNESS;
}

/** A 401 from agnt — the deus_cloud_session lapsed; the caller re-triggers login. */
export class CloudSessionExpiredError extends Error {
  constructor() {
    super("Your Deus Cloud session expired — sign in again");
    this.name = "CloudSessionExpiredError";
  }
}

// ---- agnt REST ----

async function dashboardGet<T>(path: string, bearer: string): Promise<T> {
  const res = await fetch(`${resolveAgntBaseUrl()}${path}`, {
    headers: { authorization: `Bearer ${bearer}` },
  });
  if (res.status === 401) throw new CloudSessionExpiredError();
  if (!res.ok) throw new Error(`agnt ${path} failed (${res.status})`);
  return (await res.json()) as T;
}

/**
 * agnt's list envelope. `has_more` flags the server-side cap — a cursor is the
 * follow-up there; until then the cut must at least never be silent here.
 */
interface DashboardList<T> {
  items?: T[];
  has_more?: boolean;
}

// One notice per outage, not one per discovery tick: latched until a fully
// successful fetch re-arms it.
let orgFailureNoticed = false;

async function fetchAllCloudSessions(): Promise<AgntSession[]> {
  // Bind every request in the fan-out to the credential at admission. A sign-in
  // during the org lookup must not mix one account's orgs with another's bearer.
  const bearer = await readWebCloudSessionBearer();
  if (!bearer) throw new CloudSessionExpiredError();
  const orgs = await dashboardGet<DashboardList<{ id: string }>>("/dashboard/orgs", bearer);
  if (orgs.has_more) {
    console.warn(
      "[cloudDataAdapter] /dashboard/orgs truncated (has_more) — sessions in the orgs past the cap are not listed"
    );
  }
  const results = await Promise.allSettled(
    (orgs.items ?? []).map(async (org) => {
      const page = await dashboardGet<DashboardList<AgntSession>>(
        `/dashboard/orgs/${encodeURIComponent(org.id)}/sessions`,
        bearer
      );
      if (page.has_more) {
        console.warn(
          `[cloudDataAdapter] org ${org.id} has more sessions than the server cap (has_more) — older ones are not listed`
        );
      }
      return (page.items ?? []).map((item) => ({ ...item, organization_id: org.id }));
    })
  );
  // One org failing must not blank the others. An auth failure is not "one
  // org", though — the bearer is dead for all of them — so it propagates.
  const sessions: AgntSession[] = [];
  let failed = 0;
  for (const result of results) {
    if (result.status === "fulfilled") {
      sessions.push(...result.value);
      continue;
    }
    if (result.reason instanceof CloudSessionExpiredError) throw result.reason;
    failed += 1;
    console.warn("[cloudDataAdapter] org session list failed:", result.reason);
  }
  if (failed === 0) {
    orgFailureNoticed = false;
  } else if (failed === results.length) {
    // EVERY org failed (a single-org account, or agnt down): rejecting keeps
    // TanStack's last good list on screen instead of replacing it with a
    // misleading "no sessions".
    throw new Error("Couldn't load your cloud sessions");
  } else if (!orgFailureNoticed) {
    orgFailureNoticed = true;
    toast.error("Couldn't load sessions for one of your organizations");
  }
  return sessions;
}

/**
 * The account's organizations, as the hosted web has them: the platform's own list,
 * each ready (this browser acts in each with the person's session), the first the
 * default. The same value a backend pushes (`cloudOrganizations`).
 */
async function fetchCloudOrganizations(): Promise<CloudOrganizations> {
  const bearer = await readWebCloudSessionBearer();
  if (!bearer) throw new CloudSessionExpiredError();
  const orgs = await dashboardGet<
    DashboardList<{ id: string; name?: string; role?: string }> & { account_id?: string }
  >("/dashboard/orgs", bearer);
  const items = (orgs.items ?? []).map((org) => ({
    id: org.id,
    name: org.name ?? "",
    role: org.role ?? "member",
    ready: true,
  }));
  return {
    available: true,
    accountId: orgs.account_id ?? null,
    defaultOrganizationId: items[0]?.id ?? null,
    items,
  };
}

// A short in-flight cache so the near-simultaneous "workspaces" (sidebar) and
// "session" (open panel) reads share one round-trip. TTL is tiny — freshness
// comes from re-fetch on focus/interval, not from holding this.
const LIST_TTL_MS = 3000;
const listCaches = new WeakMap<QueryClient, { at: number; promise: Promise<AgntSession[]> }>();

/**
 * Drop the in-flight list cache so the NEXT read hits agnt. Event-driven
 * refreshes (turn boundaries) call this before invalidating — inside the TTL
 * they'd otherwise refetch the cached list and see the pre-event status.
 */
export function bustCloudSessionsListCache(owner: QueryClient = queryClient): void {
  listCaches.delete(owner);
}

function getCloudSessions(owner: QueryClient): Promise<AgntSession[]> {
  const now = Date.now();
  const listCache = listCaches.get(owner);
  if (listCache && now - listCache.at < LIST_TTL_MS) return listCache.promise;
  const promise = fetchAllCloudSessions().catch((err) => {
    if (listCaches.get(owner)?.promise === promise) listCaches.delete(owner);
    throw err;
  });
  listCaches.set(owner, { at: now, promise });
  return promise;
}

// ---- mapping: agnt canonical status → deus vocabulary ----

function mapSessionStatus(agnt: string): SessionStatus {
  // agnt: provisioning | ready | running | paused | stopped | error
  if (agnt === "running") return "working";
  if (agnt === "error") return "error";
  return "idle";
}

function mapWorkspaceState(agnt: string): WorkspaceState {
  // agnt workspace: provisioning | running | paused | stopped | error | deleted
  if (agnt === "provisioning") return "initializing";
  if (agnt === "error") return "error";
  if (agnt === "deleted") return "archived";
  return "ready";
}

const CLOUD_FALLBACK_REPO = "Cloud";

interface CloudRepoBucket {
  repoId: string;
  parsed: ParsedGitRepoRef | null;
  sessions: AgntSession[];
}

/**
 * agnt workspace statuses that `cloudPresence` parks on (asleep / waking).
 * The Mac driver mirrors these into `init_stage`; discovery must do the same
 * or a paused sandbox presents as awake — the wake affordance hides and the
 * Files/Changes/Terminal panels fire at a sidecar that isn't running.
 */
function parkedInitStage(workspaceStatus: string): string | null {
  return workspaceStatus === "paused" ||
    workspaceStatus === "stopped" ||
    workspaceStatus === "resuming"
    ? workspaceStatus
    : null;
}

/** Discovery still reports a session waiting on a direct question as running. */
function sessionStatus(s: AgntSession, owner: QueryClient): SessionStatus {
  return hasParkedDirectQuestion(s.id, owner) ? "needs_response" : mapSessionStatus(s.status);
}

/**
 * Each cloud session presents as its own sidebar item — 1:1 session↔item, keyed
 * by the agnt session id (which is also the provider session id the direct lane
 * connects to). Worktree-only fields (root_path, git worktree, PR) are
 * nulled/empty: a cloud sandbox has no local checkout.
 */
function toWorkspace(
  s: AgntSession,
  owner: QueryClient,
  repoId: string,
  repoName: string
): Workspace {
  const status = sessionStatus(s, owner);
  return {
    id: s.id,
    repository_id: repoId,
    // Not the title: under a titled row the sidebar shows `slug` as the
    // secondary line, where it would just repeat the title. The branch is
    // real context; the id prefix keeps untitled rows labelled.
    // Titled rows get the branch as their secondary line; UNTITLED rows are
    // labelled by the id prefix so several fresh sessions on `main` stay
    // distinguishable.
    slug: s.title ? (s.branch ?? s.id.slice(0, 8)) : s.id.slice(0, 8),
    title: s.title,
    git_branch: s.branch,
    git_target_branch: null,
    kind: "cloud",
    provider_workspace_id: s.workspace_id,
    organization_id: s.organization_id ?? null,
    state: mapWorkspaceState(s.workspace_status),
    status: "in-progress",
    current_session_id: s.id,
    chats: [{ id: s.id, status, error_category: null, last_user_message_at: s.updated_at }],
    session_status: status,
    latest_message_sent_at: s.updated_at,
    updated_at: s.updated_at,
    repo_name: repoName,
    root_path: "",
    workspace_path: "",
    setup_status: "completed",
    init_stage: parkedInitStage(s.workspace_status),
    error_message: null,
  };
}

export function mapToRepoGroups(
  agntSessions: AgntSession[],
  owner: QueryClient = queryClient
): RepoGroup[] {
  const buckets = new Map<string, CloudRepoBucket>();
  for (const s of agntSessions) {
    const parsed = s.repo ? parseGitRepoRef(s.repo) : null;
    const repoId = parsed ? parsed.key : CLOUD_FALLBACK_REPO;
    let bucket = buckets.get(repoId);
    if (!bucket) {
      bucket = { repoId, parsed, sessions: [] };
      buckets.set(repoId, bucket);
    }
    bucket.sessions.push(s);
  }

  const shortNameCounts = new Map<string, number>();
  for (const bucket of buckets.values()) {
    const shortKey = (bucket.parsed?.shortName ?? CLOUD_FALLBACK_REPO).toLowerCase();
    shortNameCounts.set(shortKey, (shortNameCounts.get(shortKey) ?? 0) + 1);
  }

  const candidateCounts = new Map<string, number>();
  for (const bucket of buckets.values()) {
    if (!bucket.parsed) continue;
    const shortKey = bucket.parsed.shortName.toLowerCase();
    if ((shortNameCounts.get(shortKey) ?? 0) > 1) {
      const candidate = bucket.parsed.qualifiedName ?? bucket.parsed.hostQualifiedName;
      if (candidate) {
        const candidateKey = candidate.toLowerCase();
        candidateCounts.set(candidateKey, (candidateCounts.get(candidateKey) ?? 0) + 1);
      }
    }
  }

  return [...buckets.values()].map((bucket, index) => {
    const { repoId, parsed, sessions } = bucket;
    let repoName = CLOUD_FALLBACK_REPO;
    let disambiguated = false;

    if (parsed) {
      const shortCollides = (shortNameCounts.get(parsed.shortName.toLowerCase()) ?? 0) > 1;
      if (shortCollides && parsed.qualifiedName) {
        const candidateCollides =
          (candidateCounts.get(parsed.qualifiedName.toLowerCase()) ?? 0) > 1;
        repoName =
          candidateCollides && parsed.hostQualifiedName
            ? parsed.hostQualifiedName
            : parsed.qualifiedName;
        disambiguated = true;
      } else if (shortCollides && parsed.hostQualifiedName) {
        repoName = parsed.hostQualifiedName;
        disambiguated = true;
      } else {
        repoName = parsed.shortName;
      }
    }

    return {
      repo_id: repoId,
      repo_name: repoName,
      ...(disambiguated ? { repo_name_disambiguated: true } : {}),
      sort_order: index,
      workspaces: sessions.map((s) => toWorkspace(s, owner, repoId, repoName)),
    };
  });
}

/** The session-detail shape the direct lane + header read (drives useIsDirectSession). */
export function toSession(s: AgntSession, owner: QueryClient = queryClient): Session {
  return {
    id: s.id,
    workspace_id: s.workspace_id,
    agent_harness: mapHarness(s.harness),
    agent_messages: false,
    bot_id: null,
    provider_session_id: s.id,
    workspace_kind: "cloud",
    title: s.title,
    status: sessionStatus(s, owner),
    // Discovery carries no count, but the chat tabs hydrate ONCE from this row
    // and label `message_count === 0` "New chat" — a title is only ever minted
    // after the first turn, so it's an honest has-started proxy. The real count
    // lands on `sessions.detail` when the socket snapshot arrives.
    message_count: s.title ? 1 : 0,
    context_token_count: 0,
    context_used_percent: 0,
    is_hidden: false,
    last_user_message_at: s.title ? s.updated_at : null,
    updated_at: s.updated_at,
  };
}

// ---- the interceptor ----

/**
 * Serve the deus frontend's read resources from agnt in web-direct mode. Returns
 * a promise for a resource it owns, or null to fall through to the (absent) WS —
 * MESSAGES intentionally falls through: the direct socket folds them, and a
 * direct session's Mac message-lane is disabled anyway.
 */
export function cloudDataRequestInterceptor(
  resource: string,
  params?: Record<string, unknown>
): Promise<unknown> | null {
  const owner = queryClient;
  switch (resource) {
    case "workspaces":
      return withAuthGuard(
        getCloudSessions(owner).then((list) => mapToRepoGroups(list, owner)),
        owner
      );
    case "session": {
      const sessionId = params?.sessionId as string | undefined;
      if (!sessionId) return null;
      return withAuthGuard(
        getCloudSessions(owner).then((list) => {
          const found = list.find((s) => s.id === sessionId);
          if (!found) throw new Error("Session not found");
          return toSession(found, owner);
        }),
        owner
      );
    }
    case "sessions": {
      // Sessions for a workspace (the chat-tab list). 1:1 here, so it's the
      // single session whose id === the workspace item id.
      const workspaceId = params?.workspaceId as string | undefined;
      return withAuthGuard(
        getCloudSessions(owner).then((list) =>
          list
            .filter((s) => s.id === workspaceId || s.workspace_id === workspaceId)
            .map((s) => toSession(s, owner))
        ),
        owner
      );
    }
    case "cloudOrganizations":
      return withAuthGuard(fetchCloudOrganizations(), owner);
    case "settings":
      // The shell gates on this q: read; in web-direct, reading preferences live
      // in browser localStorage and onboarding is already complete.
      return Promise.resolve({
        onboarding_completed: true,
        chat_view: readWebDirectChatView(),
      });
    default:
      // Everything else (messages — folded by the socket; and Mac-only
      // resources) falls through to the transport, which answers honestly that
      // there is no backend. See query-protocol-client's web-direct gating.
      return null;
  }
}

/** On an expired bearer (agnt 401), drop it + re-auth; the error still surfaces. */
function withAuthGuard<T>(promise: Promise<T>, owner: QueryClient): Promise<T> {
  return promise.catch((err) => {
    const state = runtimeForQueryClient(owner)?.getState();
    if (
      err instanceof CloudSessionExpiredError &&
      owner === queryClient &&
      state !== "disposed" &&
      state !== "revoked"
    ) {
      handleWebCloudSessionExpired();
    }
    throw err;
  });
}

/**
 * Discovery has no push in web-direct (the q: subscriptions are no-ops), and
 * the workspace/session hooks assume push freshness (`staleTime: Infinity`, no
 * focus refetch) — so without a cadence, a session created on another client or
 * a background status change never appears for the page's lifetime. A modest
 * interval invalidates the discovery-served keys; only ACTIVE queries refetch,
 * and the adapter's in-flight cache coalesces the fan-out to one agnt list call.
 */
const DISCOVERY_REFRESH_MS = 60_000;

function startDiscoveryRefresh(runtime: RuntimeClient): void {
  const refreshDiscovery = () => {
    void runtime.queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    void runtime.queryClient.invalidateQueries({ queryKey: ["sessions", "by-workspace"] });
    void runtime.queryClient.invalidateQueries({ queryKey: ["cloudOrganizations"] });
  };
  // Hidden tabs skip the tick (a backgrounded tab shouldn't poll agnt all
  // day); regaining visibility refreshes immediately, so returning to the tab
  // never waits out the interval. A true push source is the agnt-side
  // follow-up — the dashboard has no event channel to subscribe to yet.
  const timer = setInterval(() => {
    if (!document.hidden) refreshDiscovery();
  }, DISCOVERY_REFRESH_MS);
  const visible = () => {
    if (!document.hidden) refreshDiscovery();
  };
  document.addEventListener("visibilitychange", visible);
  runtime.onDispose(() => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", visible);
  });
}

let installed = false;
/**
 * Register the cloud data adapter for `"web-direct"` whenever this build serves
 * Deus Cloud at `/`, even if the user first landed on `/connect` or `/s/:id`.
 * That allows `selectRuntime()` to switch smoothly between Deus Cloud and a Mac
 * in-memory with zero full-page reloads.
 */
export function installCloudDataAdapter(): void {
  if (installed) return;
  const servesRoot = servesCloudAtRoot();
  if (!servesRoot && !isCloudDirectWebMode()) return;
  installed = true;
  const targetMode = servesRoot ? "web-direct" : getDeploymentMode();
  setQueryRequestInterceptor(cloudDataRequestInterceptor, targetMode);
  const configure = () => {
    bustCloudSessionsListCache();
    const runtime = getRuntimeClient();
    if (runtime.identity.host === targetMode) startDiscoveryRefresh(runtime);
  };
  configure();
  onRuntimeChange(configure);
}
