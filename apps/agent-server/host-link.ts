// agent-server/host-link.ts
// The deus MCP tools' handle on the backend, which runs the engine in its own
// process: the backend registers itself once (`setHost`, from `startEngine`),
// and each tool's request is a call into it, bounded by the tool's deadline.

import type { CredentialSource, HostToolSource } from "@zvada/agent-server/core";
import type {
  GetDiffRequest,
  GetDiffResponse,
  DiffCommentRequest,
  DiffCommentResponse,
  GetTerminalOutputRequest,
  GetTerminalOutputResponse,
  AutomationUpdateRequest,
  AutomationUpdateResponse,
  ArtifactRpcRequest,
  ArtifactRpcResponse,
} from "./rpc-schemas";

/** A session's title, from Claude's own summary. */
export interface SessionTitle {
  sessionId: string;
  agentHarness: string;
  title: string;
}

/** What the backend answers for the engine. */
export interface DeusHost {
  credentials?: CredentialSource;
  /** Whether this chat was given the tool for messaging the person. */
  hasAgentMessages?(sessionId: string): boolean;
  /** A chat's tools: the Deus tools `own`, with the session tools the backend adds beside them. */
  sessionTools?(sessionId: string, own: HostToolSource): HostToolSource;
  /** A deus MCP tool's request (getDiff, automation/update, …). */
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** A session's title, to name the session and an untitled workspace. */
  title(payload: SessionTitle): void;
}

/** Timeout for data-fetching requests that should resolve quickly. */
const DATA_QUERY_TIMEOUT_MS = 10_000;

/** Timeout for automation writes — Deus Cloud round-trips, possibly including
 *  a lazy environment create before the automation itself. */
const AUTOMATION_TIMEOUT_MS = 30_000;

let host: DeusHost | null = null;

/** The current host authorizes a turn or listing before the engine selects its login. */
export const heldCredential: CredentialSource = async (request, signal) => {
  if (!host) throw new Error("Deus host not connected.");
  return host.credentials?.(request, signal);
};

/** A chat's tools, as the backend composes them; the Deus tools alone when it adds none. */
export function chatTools(sessionId: string, own: HostToolSource): HostToolSource {
  return host?.sessionTools?.(sessionId, own) ?? own;
}

/** The backend, or none (it stopped the engine). */
export function setHost(next: DeusHost | null): void {
  host = next;
}

function requestHost<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
  if (!host) return Promise.reject(new Error("Deus host not connected."));
  const answer = host.request(method, params as Record<string, unknown>);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${method} timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
    answer.then(
      (value) => {
        clearTimeout(timer);
        resolve(value as T);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** A session's title for the backend; false when none is registered (the next turn end retries). */
export function notifyTitle(payload: SessionTitle): boolean {
  if (!host) return false;
  host.title(payload);
  return true;
}

/** What the Deus tools ask their host. */
export const HostRpc = {
  hasAgentMessages(sessionId: string): boolean {
    return host?.hasAgentMessages?.(sessionId) ?? false;
  },
  requestGetDiff(r: GetDiffRequest): Promise<GetDiffResponse> {
    return requestHost("getDiff", r, DATA_QUERY_TIMEOUT_MS);
  },
  requestDiffComment(r: DiffCommentRequest): Promise<DiffCommentResponse> {
    return requestHost("diffComment", r, DATA_QUERY_TIMEOUT_MS);
  },
  requestGetTerminalOutput(r: GetTerminalOutputRequest): Promise<GetTerminalOutputResponse> {
    return requestHost("getTerminalOutput", r, DATA_QUERY_TIMEOUT_MS);
  },
  /** The agent-device session a chat's workspace drives, and its Device tab's device. */
  requestAgentDevice(r: { sessionId: string }): Promise<{ session: string; udid: string | null }> {
    return requestHost("agentDevice", r, DATA_QUERY_TIMEOUT_MS);
  },
  requestDeviceOpen(r: {
    sessionId: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    // Xcode may need to create a copy, shut another down, then boot.
    const ms = 7 * 60_000;
    const deadline = AbortSignal.timeout(ms);
    return requestHost(
      "deviceOpen",
      { ...r, signal: r.signal ? AbortSignal.any([r.signal, deadline]) : deadline },
      ms
    );
  },
  requestAutomationUpdate(r: AutomationUpdateRequest): Promise<AutomationUpdateResponse> {
    // Cloud round-trips: a create may lazily provision the repo's platform
    // environment before the automation itself — give it real headroom.
    return requestHost("automation/update", r, AUTOMATION_TIMEOUT_MS);
  },
  requestArtifact(r: ArtifactRpcRequest): Promise<ArtifactRpcResponse> {
    return requestHost("artifact/rpc", r, DATA_QUERY_TIMEOUT_MS);
  },
};
