// Narrow compatibility boundary for the local agent-server build. The published
// client lacks authLimits and the cli_login answer. Never send a named login
// through the older engine: an ignored option would run as the terminal user.
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentServerClient } from "@zvada/agent-server/client";
import type { CredentialSource } from "@zvada/agent-server/core";
import type { HarnessAuth, LimitWindow } from "@zvada/agent-server/protocol";
import type { AgentHarness } from "@shared/enums";
import { uuidv7 } from "@shared/lib/uuid";
import { ConflictError } from "../../lib/errors";
import { gatewayCredential } from "../gateways/turn";
import { holdingTurn } from "./chat-turn";

type Login = { harness: AgentHarness; env?: Record<string, string> };
type Usage =
  | { available: true; windows: LimitWindow[]; planType?: string }
  | { available: false; reason: string };

type SubscriptionClient = AgentServerClient & {
  authLimits(login: Login, options: { signal: AbortSignal }): Promise<Usage>;
};

function supported(client: AgentServerClient): client is SubscriptionClient {
  return "authLimits" in client && typeof client.authLimits === "function";
}

export function requireSubscriptionEngine(client: AgentServerClient) {
  if (!supported(client))
    throw new ConflictError("Update the local agent engine to use additional subscriptions.");
}

export function readUsage(client: AgentServerClient, login: Login, signal: AbortSignal) {
  return supported(client) ? client.authLimits(login, { signal }) : undefined;
}

export function loginOptions(
  harness: AgentHarness,
  folder?: string
): { env?: Record<string, string> } {
  if (!folder) return {};
  return { env: { [harness === "claude-code" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: folder } };
}

export function namedStore(auth: HarnessAuth) {
  return "store" in auth && typeof auth.store === "string" ? auth.store : undefined;
}

// A model request is independent of every live turn and of concurrent picker reads.
const listings = new Map<string, { harness: AgentHarness; folder: string }>();

export async function subscriptionModels(
  client: AgentServerClient,
  params: { harness: AgentHarness; cwd?: string },
  folder: string
) {
  const sessionId = `models:${uuidv7()}`;
  const home =
    params.harness === "codex-app-server"
      ? await mkdtemp(join(dirname(folder), "models-"))
      : undefined;
  listings.set(sessionId, { harness: params.harness, folder });
  try {
    return await client.listModels({
      ...params,
      sessionId,
      ...(home && { env: { CODEX_HOME: home } }),
    });
  } finally {
    listings.delete(sessionId);
    if (home) await rm(home, { recursive: true, force: true });
  }
}

/** Codex resumes threads from a chat's own home. The login may change, this folder cannot. */
export async function codexSessionHome(
  root: string,
  sessionId: string,
  resume: boolean,
  named: boolean
) {
  const home = join(root, "chats", Buffer.from(sessionId).toString("base64url"));
  if (resume) {
    const exists = await stat(home).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!exists) {
      // Older chats live in the terminal's shared Codex home. A different
      // CODEX_HOME cannot be assumed to contain their thread.
      if (named)
        throw new ConflictError(
          "This Codex chat uses this computer’s original history. Open a new chat to use another subscription."
        );
      return;
    }
  } else {
    await mkdir(home, { recursive: true, mode: 0o700 });
  }
  return home;
}

type CliLogin = { type: "cli_login"; folder: string };
async function credentials(
  request: Parameters<CredentialSource>[0],
  signal?: AbortSignal
): Promise<Awaited<ReturnType<CredentialSource>> | CliLogin> {
  const { sessionId, harness } = request;
  if (request.purpose === "models") {
    if (!sessionId?.startsWith("models:")) return;
    const selection = listings.get(sessionId);
    if (selection?.harness !== harness) throw new ConflictError("This model request has ended.");
    return { type: "cli_login", folder: selection.folder };
  }
  if (request.turnId) {
    const holder = holdingTurn(request.sessionId);
    if (!holder || holder.turnId !== request.turnId || holder.phase === "preparing")
      throw new ConflictError("This turn is no longer active.");
    if (holder.loginFolder) {
      if (holder.requested?.harness !== harness || request.rejectedSha256 || holder.gateway)
        throw new ConflictError("The selected subscription does not belong to this turn.");
      return { type: "cli_login", folder: holder.loginFolder };
    }
  }
  return gatewayCredential(request, signal);
}

// Remove this assertion along with SubscriptionClient once the new package is pinned.
export const turnCredential = credentials as CredentialSource;
