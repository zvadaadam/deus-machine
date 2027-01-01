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
  type AuthLogin,
  type HarnessAuth,
  type HarnessCli,
  type HarnessCliProgress,
  type ModelList,
} from "@zvada/agent-server/protocol";
import type { AgentAuthAnswer, AgentSignInAnswer } from "@shared/agent-auth";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES, LOCAL_HARNESSES } from "@shared/harnesses";
import { CATALOG_MODEL_LISTS } from "@shared/models";
import { agentAuthChanges, agentCliProgress } from "@shared/api/settings";
import { getErrorMessage } from "@shared/lib/errors";
import { ConflictError, ValidationError } from "../../lib/errors";
import { publish } from "../streams";
import { accountChanged } from "./step-waits";
import { recordInstallFailure } from "./chat-turn";

/** What a sign-in's start answered, without the handle's functions. */
function answerOf(handle: LoginHandle): AuthLogin {
  const { done: _done, complete: _complete, cancel: _cancel, ...login } = handle;
  return login;
}

const ownLogin = (auth?: HarnessAuth) =>
  auth?.state === "signed_in" ? auth.source === "login" : undefined;

export class LocalAgents {
  /** Sign-ins this backend started and has not seen end: their code and cancel need the handle. */
  private readonly handles = new Map<string, LoginHandle>();
  private readonly cliFailures = new Map<string, number>();
  private readonly cliLogins = new Map<string, boolean>();
  /** A turn sent before a login event ran on the previous login. */
  private readonly loginEvents = new Map<string, { count: number; starting: number }>();
  private readonly offs: (() => void)[];

  constructor(
    private readonly client: AgentServerClient,
    private readonly refreshCliLaunchers?: () => Promise<void>
  ) {
    this.offs = [
      client.onAuthUpdated((update) => {
        this.countLoginEvent(update.auth.harness);
        this.rememberLogin(update.auth.harness, update.auth);
        // An ended sign-in leaves the list before the windows read it again.
        if (update.login) this.handles.delete(update.login.loginId);
        publish(agentAuthChanges, {}, update);
        accountChanged(update.auth.harness);
      }),
      client.onCliProgress((progress) => {
        if (progress.phase === "failed") recordInstallFailure(progress.harness);
        this.publishCliProgress(progress);
      }),
    ];
  }

  /** The note assumes a CLI login while status is unknown. A request always confirms it. */
  usesOwnLogin(harness: AgentHarness) {
    return this.cliLogins.get(harness) ?? true;
  }

  private rememberLogin(harness: string, auth?: HarnessAuth) {
    const login = ownLogin(auth);
    if (login === undefined) this.cliLogins.delete(harness);
    else this.cliLogins.set(harness, login);
  }

  private async readAuth(harnesses: AgentHarness[]) {
    try {
      const auth = await this.client.authStatus({ harnesses });
      for (const id of harnesses)
        this.rememberLogin(
          id,
          auth.find((entry) => entry.harness === id)
        );
      return auth;
    } catch (error) {
      for (const id of harnesses) this.cliLogins.delete(id);
      throw error;
    }
  }

  /** No version while a sign-in is starting: a pasted key is stored before its start answers. */
  loginVersion(harness: string) {
    const events = this.loginEvents.get(harness);
    return events?.starting ? undefined : (events?.count ?? 0);
  }

  private countLoginEvent(harness: string) {
    const events = this.loginEvents.get(harness) ?? { count: 0, starting: 0 };
    events.count++;
    this.loginEvents.set(harness, events);
    return events;
  }

  async confirmOwnLogin(harness: AgentHarness, since: number | undefined) {
    const [auth] = await this.readAuth([harness]);
    return (
      auth?.harness === harness &&
      ownLogin(auth) === true &&
      !auth.loginUnderWay &&
      since !== undefined &&
      this.loginVersion(harness) === since
    );
  }

  /**
   * One harness's CLI and login (all by default), and the sign-ins under way.
   * No `env`, as Deus's turns send none: the CLI and login they run on.
   */
  async status(harness?: AgentHarness): Promise<AgentAuthAnswer> {
    const harnesses = harness ? [harness] : [...LOCAL_HARNESSES];
    const [clis, auth] = await Promise.all([
      this.client.listClis(harnesses),
      this.readAuth(harnesses),
    ]);
    return { auth, clis, logins: [...this.handles.values()].map(answerOf) };
  }

  /** A turn normally installs its own CLI. On a switch, do this before releasing the old agent. */
  async prepareSwitch(harness: AgentHarness, signal?: AbortSignal) {
    const name = HARNESSES[harness].label;
    const [cli] = await this.client.prepareClis([harness], { signal });
    if (cli?.state === "failed")
      throw new ConflictError(`Couldn't install ${name}. Try again in Settings → AI Providers.`);
    const [auth] = await this.readAuth([harness]);
    if (auth?.state === "signed_out")
      throw new ConflictError(`Sign in to ${name} in Settings → AI Providers before switching.`);
    if (auth?.state !== "signed_in")
      throw new ConflictError(
        `Couldn't confirm your ${name} sign-in. Check Settings → AI Providers.`
      );
  }

  /**
   * The models each harness offers a turn in `cwd`, as its CLI lists them for
   * this computer's login (the engine keeps a list ten minutes and reads again
   * when a login changes). A CLI that does not answer gets the engine's own
   * catalog, with the reason. No `env`, as for `status`.
   */
  async models(cwd?: string, harness?: AgentHarness): Promise<ModelList[]> {
    const harnesses = harness ? [harness] : LOCAL_HARNESSES;
    const settled = await Promise.allSettled(
      harnesses.map((id) => this.client.listModels({ harness: id, ...(cwd && { cwd }) }))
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
    if (progress.phase === "ready") accountChanged(progress.harness);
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
      const [auth] = await this.readAuth([harness]);
      const chosen = auth?.methods.find((candidate) => candidate.id === method);
      if (auth && chosen && signedInBy(auth, chosen)) {
        accountChanged(harness);
        return { already: auth };
      }
    }
    const events = this.countLoginEvent(harness);
    let handle: LoginHandle;
    events.starting++;
    try {
      handle = await this.client.login(harness, method, apiKey ? { apiKey } : {});
    } finally {
      events.starting--;
    }
    const login = answerOf(handle);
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
    const handle = this.handles.get(loginId);
    if (!handle) throw new ValidationError("That sign-in is no longer under way: start it again.");
    return handle.complete(code.trim());
  }

  async cancel(loginId: string): Promise<void> {
    await this.handles.get(loginId)?.cancel();
  }

  /** The CLI's own sign-out: the terminal's login too, as it is the same one. */
  logout(harness: AgentHarness): Promise<HarnessAuth> {
    return this.client.logout(harness);
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.handles.clear();
  }
}
