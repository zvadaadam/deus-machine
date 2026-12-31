/**
 * Database row types — internal to the backend.
 *
 * These match the raw shapes returned by better-sqlite3 queries.
 * They are NOT the API contract (see shared/types/ for that).
 * The `as` casts live in queries.ts, not in route handlers.
 */

import type {
  AutomationPausedReason,
  AutomationRunStatus,
  AutomationRunTrigger,
  AutomationSessionPolicy,
  AutomationStatus,
  InitFetchIssue,
  MessageRole,
  SessionStatus,
  SetupStatus,
  WorkspaceKind,
  WorkspaceState,
  WorkspaceStatus,
} from "@shared/enums";
import type { WorkspaceChat } from "@shared/types/workspace";
import type { ErrorCategory } from "@shared/protocol-types";

// ─── repositories ────────────────────────────────────────────

export interface RepositoryRow {
  id: string;
  name: string;
  /** Null for a project that is not on this computer (cloud only). */
  root_path: string | null;
  git_default_branch: string;
  sort_order: number;
  git_origin_url: string | null;
  updated_at: string;
}

/** Project groups count workspaces across every place, including those outside the sidebar filter. */
export interface RepositoryWithCountsRow extends RepositoryRow {
  cloud_count: number;
  archived_count: number;
}

// ─── workspaces ──────────────────────────────────────────────

export interface WorkspaceRow {
  role?: "coordinator" | null;
  id: string;
  repository_id: string;
  slug: string;
  title: string | null;
  git_branch: string | null;
  git_target_branch: string | null;
  /** Where the files live: 'worktree' (local) | 'cloud' (agnt sandbox). */
  kind: WorkspaceKind;
  /** agnt workspace id backing a cloud workspace (null for local). */
  provider_workspace_id: string | null;
  /** The cloud organization it runs in (null for local, or not yet known: the default one). */
  organization_id: string | null;
  state: WorkspaceState;
  status: WorkspaceStatus;
  current_session_id: string | null;
  pr_url: string | null;
  pr_number: number | null;
  pr_state: "open" | "merged" | "closed" | null;
  pr_is_draft: number;
  pr_review_status: "approved" | "changes_requested" | "review_required" | "none" | null;
  pr_has_conflicts: number;
  pr_ci_status: "passing" | "failing" | "pending" | "unknown" | null;
  pr_checked_at: string | null;
  archive_commit: string | null;
  archived_at: string | null;
  archived_by: string | null;
  setup_status: SetupStatus;
  init_stage: string | null;
  error_message: string | null;
  error_detail: string | null;
  git_source_branch: string | null;
  init_fetch_issue: InitFetchIssue | null;
  last_inline_mint_at: number | null;
  started_by: string | null;
  first_session_id: string | null;
  first_harness: string | null;
  updated_at: string;
}

/** Workspace with its repository and, when the query joins it, its active chat. */
export interface WorkspaceWithDetailsRow {
  // From workspaces table
  id: string;
  repository_id: string;
  slug: string;
  title: string | null;
  git_branch: string | null;
  git_target_branch: string | null;
  /** Where the files live: 'worktree' (local) | 'cloud' (agnt sandbox). */
  kind: WorkspaceKind;
  /** agnt workspace id backing a cloud workspace (null for local). */
  provider_workspace_id: string | null;
  /** The cloud organization it runs in (null for local, or not yet known: the default one). */
  organization_id: string | null;
  state: WorkspaceState;
  start_recoverable: boolean;
  status: WorkspaceStatus;
  current_session_id: string | null;
  pr_url: string | null;
  pr_number: number | null;
  pr_state: "open" | "merged" | "closed" | null;
  pr_is_draft: number;
  pr_review_status: "approved" | "changes_requested" | "review_required" | "none" | null;
  pr_has_conflicts: number;
  pr_ci_status: "passing" | "failing" | "pending" | "unknown" | null;
  pr_checked_at: string | null;
  init_stage: string | null;
  updated_at: string;

  // Project preparation status
  setup_status: SetupStatus;
  error_message: string | null;
  error_detail: string | null;
  init_fetch_issue: InitFetchIssue | null;

  // From repositories JOIN
  repo_name: string | null;
  root_path: string | null;
  git_default_branch: string | null;
  /** Only in by-repo query */
  repo_sort_order?: number;
  /** Repository remote when the query includes it (e.g. setup and its retry). */
  git_origin_url?: string | null;

  /** The list, detail and delta reads include the workspace's visible chats. */
  chats?: WorkspaceChat[];
  // From sessions JOIN (null when no active session)
  session_status: SessionStatus | null;
  latest_message_sent_at: string | null;
  /** The first chat's id, minted with the workspace, and that chat's own status and when it was last spoken to. */
  first_session_id?: string | null;
  first_session_status?: SessionStatus | null;
  first_session_last_message_at?: string | null;
}

// ─── sessions ────────────────────────────────────────────────

export interface SessionRow {
  id: string;
  workspace_id: string;
  agent_harness: string;
  agent_session_id: string | null;
  agent_messages: boolean;
  /** Whether this conversation started with its workspace's board tools (0 | 1 | null). */
  board_tools?: number | null;
  /** The bot whose chat this is (Experimental: Bots). */
  bot_id: string | null;
  /** Its number in its workspace, from 1, assigned by trigger. */
  chat?: number | null;
  gateway_revision?: string | null;
  subscription_id?: string | null;
  /** agnt session id for cloud-workspace sessions (null for local). */
  provider_session_id: string | null;
  title: string | null;
  status: SessionStatus;
  message_count: number;
  error_message: string | null;
  error_category: ErrorCategory | null;
  last_user_message_at: string | null;
  context_token_count: number;
  context_used_percent: number;
  is_hidden: boolean; // SQLite stores as INTEGER 0/1, coerced by coerceSessionBooleans
  /** Who started the chat, as the engine's origin (JSON); null for the person. */
  started_by?: string | null;
  updated_at: string;
}

/** Session joined with workspace info. */
export interface SessionWithDetailsRow extends SessionRow {
  slug: string | null;
  workspace_state: string | null;
  /** Owning workspace's kind, joined on s.workspace_id ("worktree" | "cloud"). */
  workspace_kind: WorkspaceKind | null;
}

// ─── messages ────────────────────────────────────────────────

export interface MessageRow {
  id: string;
  session_id: string;
  seq: number;
  role: MessageRole;
  turn_id: string | null;
  model: string | null;
  sent_at: string | null;
  parent_tool_call_id: string | null;
  /** The engine's origin of a user message not the person's, as JSON. */
  origin: string | null;
  steer_id: string | null;
}

export interface PartRow {
  id: string;
  message_id: string;
  session_id: string;
  seq: number;
  type: string;
  data: string;
  tool_call_id: string | null;
  tool_name: string | null;
  parent_tool_call_id: string | null;
}

/** One row of the compactions table (engine `session.compaction` entity). */
export interface CompactionRow {
  compaction_id: string;
  session_id: string;
  turn_id: string;
  status: string;
  trigger: string | null;
  pre_tokens: number | null;
  post_tokens: number | null;
  summary: string | null;
  created_at: string;
}

/** MessageRow enriched with the engine Part snapshots from the parts table. */
export interface MessageRowWithParts extends Omit<MessageRow, "origin"> {
  /** Who sent a user message when not the person (`ReportedOrigin`). */
  origin: import("@zvada/agent-server/protocol").ReportedOrigin | null;
  parts: Array<
    import("@shared/protocol-types").Part | import("@shared/protocol-types").UnknownPart
  >;
}

// ─── automations (cache of the agnt platform's rows) ─────────

export interface AutomationRow {
  /** agnt automation id. */
  id: string;
  /** Display name (the platform's mutable description). */
  name: string;
  prompt: string;
  cron: string | null;
  timezone: string | null;
  /** spec.environment — the repo link (repo-<slug>-<hash8>). */
  environment: string;
  /** Local repo resolved from the environment name; null off this machine. */
  repository_id: string | null;
  status: AutomationStatus;
  paused_reason: AutomationPausedReason | null;
  session_policy: AutomationSessionPolicy;
  model: string | null;
  thinking_level: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  consecutive_failures: number;
  created_by: string;
  /** Adopted deus workspace row for the held sandbox. */
  workspace_id: string | null;
  /** The cloud organization it was listed under (null for rows from before that was kept). */
  organization_id: string | null;
  synced_at: string;
  updated_at: string;
}

/** List/detail shape: row + the derived fields the UI renders. */
export interface AutomationWithDetailsRow extends AutomationRow {
  repo_name: string | null;
  last_run_status: AutomationRunStatus | null;
}

export interface AutomationRunRow {
  /** agnt run id. */
  id: string;
  automation_id: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  provider_session_id: string | null;
  session_id: string | null;
  workspace_id: string | null;
  scheduled_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  stop_reason: string | null;
  error_message: string | null;
  cost: number | null;
  summary: string | null;
}
