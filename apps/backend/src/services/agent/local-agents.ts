// backend/src/services/agent/local-agents.ts
// The local agents as the engine has them, over the standard wire: each
// harness's CLI (`clis/*`: the one turns run, installed ahead of a turn with
// its progress) and its login (`auth/*`: as the CLI says it, a sign-in
// through the CLI's own flow, the code a sign-in from another device shows,
// cancel and sign out). Clients follow `agentCliProgress` while a CLI installs,
// and `agentAuthChanges` for a login that changes and a sign-in that starts
// or ends, whoever caused it.

import {
  ConnectionClosedError,
  LoginError,
  type AgentServerClient,
  type LoginHandle,
} from "@zvada/agent-server/client";
import {
  classifyError,
  signedInBy,
  type HarnessAuth,
  type HarnessCli,
  type HarnessCliProgress,
  type ModelList,
} from "@zvada/agent-server/protocol";
import type { AgentAuthAnswer, AgentSignInAnswer } from "@shared/agent-auth";
import type { AgentHarness } from "@shared/enums";
import { LOCAL_HARNESSES } from "@shared/harnesses";
import { CATALOG_MODEL_LISTS } from "@shared/models";
import { agentAuthChanges, agentCliProgress } from "@shared/api/settings";
import { getErrorMessage } from "@shared/lib/errors";
import { ValidationError } from "../../lib/errors";
import { publish } from "../streams";
import { recordInstallFailure } from "./chat-turn";
import { loginAnswer, type Subscriptions } from "./subscriptions";
import { namedStore } from "./subscription-engine";

export class LocalAgents {
  /** Sign-ins this backend started and has not seen end: their code and cancel need the handle. */
  private readonly handles = new Map<string, LoginHandle>();
  private readonly cliFailures = new Map<string, number>();
  private readonly offs: (() => void)[];

  constructor(
    private readonly client: AgentServerClient,
    private readonly refreshCliLaunchers?: () => Promise<void>,
    readonly subscriptions?: Subscriptions
  ) {
    this.offs = [
      client.onAuthUpdated((update) => {
        this.subscriptions?.authChanged(update.auth);
        if (namedStore(update.auth)) return;
        // An ended sign-in leaves the list before the windows read it again.
        if (update.login) this.handles.delete(update.login.loginId);
        publish(agentAuthChanges, {}, update);
      }),
      client.onCliProgress((progress) => {
        if (progress.phase === "failed") recordInstallFailure(progress.harness);
        this.publishCliProgress(progress);
      }),
    ];
  }

  /**
   * Terminal CLI status and sign-ins under way for one agent or all of them.
   * Added login folders have their own status in the subscriptions read.
   */
  async status(harness?: AgentHarness): Promise<AgentAuthAnswer> {
    const harnesses = harness ? [harness] : [...LOCAL_HARNESSES];
    const [clis, auth] = await Promise.all([
      this.client.listClis(harnesses),
      this.client.authStatus({ harnesses }),
    ]);
    return { auth, clis, logins: [...this.handles.values()].map(loginAnswer) };
  }

  /**
   * The models each CLI offers in `cwd` for the selected login or each agent's default.
   * A CLI that does not answer gets the engine's own catalog, with the reason.
   */
  async models(
    cwd?: string,
    harness?: AgentHarness,
    subscriptionId?: string
  ): Promise<ModelList[]> {
    if (subscriptionId && !harness)
      throw new ValidationError("Choose an agent for this subscription.");
    const harnesses = harness ? [harness] : LOCAL_HARNESSES;
    const settled = await Promise.allSettled(
      harnesses.map(async (id) =>
        this.subscriptions
          ? this.subscriptions.models(id, cwd, subscriptionId)
          : this.client.listModels({ harness: id, ...(cwd && { cwd }) })
      )
    );
    const closed = settled.find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected" && result.reason instanceof ConnectionClosedError
    );
    if (closed) throw closed.reason;
    if (settled.every((result) => result.status === "rejected")) {
      throw settled[0]!.reason;
    }

    const lists: ModelList[] = [];
    for (const [index, result] of settled.entries()) {
      if (result.status === "fulfilled") {
        lists.push(result.value);
        continue;
      }
      const id = harnesses[index]!;
      const fallback = CATALOG_MODEL_LISTS.find((entry) => entry.harness === id);
      lists.push({
        harness: id,
        models: fallback ? [...fallback.models] : [],
        source: "catalog",
        error: getErrorMessage(result.reason),
        fetchedAt: Date.now(),
      });
    }
    return lists;
  }

  private publishCliProgress(progress: HarnessCliProgress): void {
    if (progress.phase === "ready" || progress.phase === "failed")
      void this.refreshCliLaunchers?.();
    if (progress.phase === "failed") {
      this.cliFailures.set(progress.harness, (this.cliFailures.get(progress.harness) ?? 0) + 1);
    }
    publish(agentCliProgress, {}, progress);
  }

  /** Start this agent's install. The engine reports progress on `agentCliProgress`. */
  prepareCli(harness: AgentHarness): void {
    const before = this.cliFailures.get(harness);
    const report = (cli: Omit<HarnessCli, "harness" | "state">) => {
      if (this.cliFailures.get(harness) !== before) return;
      // The backend supplies this failure when the engine sent no failed progress.
      this.publishCliProgress({
        harness,
        phase: "failed",
        version: cli.version ?? "",
        receivedBytes: cli.receivedBytes ?? 0,
        totalBytes: cli.totalBytes,
        error: cli.error,
        category: cli.category,
      });
    };
    this.client.prepareClis([harness]).then(
      (clis) => {
        const failed = clis.find((cli) => cli.harness === harness && cli.state === "failed");
        if (failed) report(failed);
      },
      (error: unknown) => report({ error: getErrorMessage(error), category: classifyError(error) })
    );
  }

  /**
   * Status first: a login this computer already has of that kind (a
   * terminal's, another app's) is picked up and nothing opens. Otherwise the
   * CLI's own sign-in starts.
   */
  async signIn(harness: AgentHarness, method: string, apiKey?: string): Promise<AgentSignInAnswer> {
    if (!apiKey) {
      const [auth] = await this.client.authStatus({ harnesses: [harness] });
      const chosen = auth?.methods.find((candidate) => candidate.id === method);
      if (auth && chosen && signedInBy(auth, chosen)) return { already: auth };
    }
    const handle = await this.client.login(harness, method, apiKey ? { apiKey } : {});
    const login = loginAnswer(handle);
    this.handles.set(login.loginId, handle);
    // Every window shows it under way (Cancel, the code's form), not "Sign in".
    publish(agentAuthChanges, {}, { started: login });
    void handle.done.then(
      () => this.handles.delete(login.loginId),
      (error: unknown) => {
        this.handles.delete(login.loginId);
        // Its end was told on a connection that dropped: say so, and the UI reads again.
        if (error instanceof LoginError && error.outcome === "disconnected") {
          publish(
            agentAuthChanges,
            {},
            {
              login: { loginId: login.loginId, outcome: "disconnected" },
            }
          );
        }
      }
    );
    return { login };
  }

  /** The code the sign-in page showed on another device (Claude). */
  async complete(loginId: string, code: string): Promise<HarnessAuth> {
    const handle = this.handles.get(loginId) ?? this.subscriptions?.signInHandle(loginId);
    if (!handle) throw new ValidationError("That sign-in is no longer under way: start it again.");
    const auth = await handle.complete(code.trim());
    // The named login's folder is local to this host.
    if (namedStore(auth)) {
      const { store: _store, ...answer } = auth as HarnessAuth & { store: string };
      return answer;
    }
    return auth;
  }

  async cancel(loginId: string): Promise<void> {
    await (this.handles.get(loginId) ?? this.subscriptions?.signInHandle(loginId))?.cancel();
  }

  /** The CLI's own sign-out: the terminal's login too, as it is the same one. */
  logout(harness: AgentHarness): Promise<HarnessAuth> {
    return this.client.logout(harness);
  }

  dispose() {
    for (const off of this.offs.splice(0)) off();
    this.handles.clear();
    return this.subscriptions?.dispose();
  }
}
