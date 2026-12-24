// backend/src/services/agent/client.ts
// The backend's link to the engine, which runs in this process
// (apps/agent-server): the standard @zvada/agent-server wire on an in-process
// channel, through AgentServerClient (typed quick-ack turns, per-session seq
// dedupe, gap healing via events/replay). The engine's deus MCP tools call the
// backend back (`onToolRequest`) and name sessions (`onTitle`).

import { dirname, join, resolve } from "node:path";
import { AgentServerClient, type SessionEventGap } from "@zvada/agent-server/client";
import type { HostToolSource } from "@zvada/agent-server/core";
import type {
  InitializeResult,
  TurnCancelResult,
  TurnStartParams,
  TurnStartResult,
} from "@zvada/agent-server/protocol";
import type { DecodedWireEventEnvelope } from "@shared/protocol-types";
import { knownHarness } from "@shared/harnesses";
import type { AgentInfo } from "@shared/agent-info";
import {
  beforeCancel,
  beginTurnStart,
  cliLaunchers,
  closeBrowserSession,
  setBrowserInstanceScope,
  startEngine,
  stopEngine,
  sweepStaleBrowserSessions,
  type SessionTitle,
} from "../../../../agent-server";

export { closeBrowserSession };
import { DB_PATH } from "../../lib/database";
import { simulatorEnv } from "../device-hub/xcode-env";
import { gatewayCredential } from "../gateways/turn";
import { hasAgentMessages } from "./agent-messages";

// ============================================================================
// Types
// ============================================================================

export interface AgentLinkOptions {
  /**
   * Every sequenced lifecycle envelope (post-dedupe, in seq order), Law-6
   * decoded: an event type — or a part — this build does not know arrives
   * preserved, not dropped, so the sink decides what to do with it.
   */
  onEnvelope: (envelope: DecodedWireEventEnvelope) => void;
  onEventGap?: (gap: SessionEventGap) => void;
  /** Tool round-trips from the Deus tools the engine gives every harness (getDiff,
   *  getTerminalOutput, …). */
  onToolRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Session title from Claude's own summary. */
  onTitle: (payload: SessionTitle) => void;
  /** A chat's tools: the Deus tools, with the session tools beside them. */
  sessionTools?: (sessionId: string, own: HostToolSource) => HostToolSource;
}

// ============================================================================
// AgentLink
// ============================================================================

export class AgentLink {
  private closed = false;

  private constructor(
    private readonly client: AgentServerClient,
    private readonly agents: AgentInfo[],
    readonly refreshCliLaunchers?: () => Promise<void>
  ) {}

  /** Start the engine and connect to it. */
  static async open(
    options: AgentLinkOptions,
    runtime?: Parameters<typeof startEngine>[1]
  ): Promise<AgentLink> {
    const transport = startEngine(
      {
        credentials: gatewayCredential,
        hasAgentMessages,
        request: options.onToolRequest,
        title: options.onTitle,
        ...(options.sessionTools ? { sessionTools: options.sessionTools } : {}),
      },
      runtime
    );
    const dataDir = dirname(resolve(DB_PATH));
    const refresh = runtime || DB_PATH === ":memory:" ? undefined : await cliLaunchers(dataDir);
    const developerDir = simulatorEnv().DEVELOPER_DIR;
    if (developerDir) process.env.DEVELOPER_DIR = developerDir;
    // A chat that never closes its agent-device session must not hold the device, or leave agent-device's daemon running, for good.
    process.env.AGENT_DEVICE_SESSION_IDLE_TIMEOUT_MS ??= String(30 * 60_000);
    // Deus's pinned agent-device must not meet a daemon of another version; device claims stay shared, so two daemons still hand a simulator over.
    // Absolute: an agent's shell runs in its worktree, and must name the same folder.
    process.env.AGENT_DEVICE_STATE_DIR ??= join(dataDir, "agent-device");
    // Scope agent-browser sessions and startup sweep to this backend's DB path so
    // dev worktrees and the installed app never touch each other's browsers.
    setBrowserInstanceScope(resolve(DB_PATH));
    if (runtime === undefined) {
      void sweepStaleBrowserSessions();
    }
    try {
      const client = await AgentServerClient.attach(transport, {
        requestTimeoutMs: 30_000,
        clientInfo: { name: "deus-backend" },
      });
      client.onEvent(options.onEnvelope);
      if (options.onEventGap) client.onEventGap(options.onEventGap);
      const init = await client.initialize();
      // The backend is the engine's only client: it hears every session, not
      // only while a turn it started runs (wire protocol 6).
      await client.subscribeAll();
      await refresh?.();
      return new AgentLink(client, toAgentInfos(init), refresh);
    } catch (err) {
      await stopEngine();
      throw err;
    }
  }

  /** Quick-ack turn start; completion arrives as the turn.ended event. */
  async startTurn(params: TurnStartParams): Promise<TurnStartResult> {
    const refused = beginTurnStart(params);
    try {
      const result = await this.client.startTurn(params);
      if (result?.terminal) refused();
      return result;
    } catch (err) {
      refused();
      throw err;
    }
  }

  /**
   * Cancel the session's active turn (idempotent). Returns the wire's single
   * outcome: `cancelled` (the harness confirmed), `unconfirmed` (dispatched
   * best-effort — turn.ended stays the source of truth) or `no_active_turn`.
   */
  async cancelTurn(sessionId: string, turnId?: string): Promise<TurnCancelResult> {
    await beforeCancel(sessionId);
    return this.client.cancelTurn(sessionId, turnId);
  }

  /** The engine's own client, for what the standard wire carries beyond turns (logins). */
  get engine(): AgentServerClient {
    return this.client;
  }

  isConnected(): boolean {
    return !this.closed;
  }

  getAgents(): ReadonlyArray<AgentInfo> {
    return this.agents;
  }

  /** Close the client and stop the engine: turns under way are cancelled, the CLIs stopped. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.client.close();
    } finally {
      await stopEngine();
    }
  }
}

/**
 * Initialize result → the settings surface. Only harnesses the engine
 * actually registered appear in `result.harnesses`, and their capabilities are
 * the NEGOTIATED ones — deus no longer fabricates a feature matrix that could
 * drift from what the engine will really do. Harnesses deus doesn't offer in
 * the composer (e.g. `acp`) are filtered out here, not renamed.
 */
function toAgentInfos(result: InitializeResult): AgentInfo[] {
  return Object.entries(result.harnesses).flatMap(([harness, capabilities]) => {
    const type = knownHarness(harness);
    return type ? [{ type, capabilities }] : [];
  });
}
