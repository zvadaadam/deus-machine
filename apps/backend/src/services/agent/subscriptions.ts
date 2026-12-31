// Accounts local to this host. SQLite remembers names and choices. The CLI alone
// owns the login in each private folder, including its creation and renewal.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentServerClient, LoginHandle } from "@zvada/agent-server/client";
import type { AuthLogin, HarnessAuth, SessionLimitsEvent } from "@zvada/agent-server/protocol";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES, LOCAL_HARNESSES } from "@shared/harnesses";
import { uuidv7 } from "@shared/lib/uuid";
import { chatHasStarted } from "@shared/session";
import {
  canRun,
  chatMoves,
  terminalLogin,
  startedChatMoves,
  takesSeveral,
  type Subscription,
} from "@shared/subscriptions";
import type { SessionRow } from "../../db/types";
import { canonicalDatabaseFile, getDatabase } from "../../lib/database";
import { ConflictError, ValidationError } from "../../lib/errors";
import { invalidate } from "../query-engine";
import { subscriptionInUse } from "./chat-turn";
import { SubscriptionUsage } from "./subscription-usage";
import {
  codexSessionHome,
  loginOptions,
  namedStore,
  readUsage,
  requireSubscriptionEngine,
  subscriptionModels,
} from "./subscription-engine";

type Saved = Pick<Subscription, "id" | "harness" | "name"> & { is_default: number };
type Account = Saved & {
  auth?: HarnessAuth;
  usage: SubscriptionUsage;
  busy?: "login" | "removing";
  login?: AuthLogin;
  read?: Promise<void>;
};
type Chat = Pick<
  SessionRow,
  "message_count" | "last_user_message_at" | "subscription_id" | "agent_session_id"
>;

const belongsTo = (auth: HarnessAuth, row: Saved, folder?: string) =>
  auth.harness === row.harness && (namedStore(auth) ?? folder) === folder;
const signedInHere = (auth: HarnessAuth) =>
  auth.state === "signed_in" && auth.source === "login" && auth.credential === "subscription";
const terminal = (row: Saved) => row.id === terminalLogin(row.harness);
const missing = () =>
  new ValidationError("This subscription is no longer available. Choose another subscription.");
const signedOut = (row: Saved) =>
  new ConflictError(
    `Sign in to ${row.name} in Settings → AI Providers or choose another subscription.`
  );

export function loginAnswer(handle: LoginHandle): AuthLogin {
  const { done: _done, complete: _complete, cancel: _cancel, ...login } = handle;
  return login;
}

export class Subscriptions {
  private saved?: Map<string, Account>;
  private readonly signIns = new Map<string, LoginHandle>();
  private readonly openingHomes = new Set<Promise<string | undefined>>();
  private readonly stop = new AbortController();
  private lastRead?: number;
  private wake?: NodeJS.Timeout;

  constructor(
    private readonly client: AgentServerClient,
    private readonly root?: string
  ) {}

  private get rows() {
    if (!this.saved) {
      const rows = new Map<string, Account>();
      for (const harness of LOCAL_HARNESSES.filter(takesSeveral)) {
        const id = terminalLogin(harness);
        rows.set(id, {
          id,
          harness,
          name: "This computer",
          is_default: 0,
          usage: new SubscriptionUsage(),
        });
      }
      const saved = getDatabase()
        .prepare<[], Saved>("SELECT id, harness, name, is_default FROM subscriptions ORDER BY id")
        .all();
      for (const row of saved) rows.set(row.id, { ...row, usage: new SubscriptionUsage() });
      this.saved = rows;
    }
    return this.saved;
  }

  private account(id: string, harness?: AgentHarness) {
    const row = this.rows.get(id);
    if (!row || (harness && row.harness !== harness)) throw missing();
    if (row.busy === "removing") throw new ConflictError("This subscription is being removed.");
    return row;
  }

  private defaultId(harness: AgentHarness) {
    for (const row of this.rows.values()) {
      if (row.harness === harness && row.is_default) return row.id;
    }
    return terminalLogin(harness);
  }

  private directory() {
    if (this.root) return this.root;
    const db = canonicalDatabaseFile();
    if (db !== ":memory:") return `${db}.subscriptions`;
  }

  private folder(row: Saved) {
    if (terminal(row)) return undefined;
    // IDs come from our registry, never a request path or an account label.
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.id)) throw missing();
    const root = this.directory();
    if (!root) throw new ConflictError("Adding a subscription needs a saved database.");
    return join(root, row.id);
  }

  private view(row: Account): Subscription {
    const { id, name, harness, auth, usage } = row;
    const login = row.login ?? auth?.loginUnderWay;
    return {
      id,
      name,
      harness,
      state: login ? "signing_in" : auth?.state === "signed_out" ? "signed_out" : "ready",
      email: auth?.email,
      plan: auth?.label ?? auth?.plan ?? usage.plan,
      login,
      isDefault: this.defaultId(harness) === id,
      limits: usage.limits,
      readAt: usage.readAt,
    };
  }

  /** The live operation must be synchronous. Coalesce subscribers and manual refreshes. */
  snapshot() {
    if (this.lastRead === undefined || Date.now() - this.lastRead >= 5 * 60_000)
      void this.refresh();
    // Invalidation re-runs snapshot only while subscribed. The last viewer
    // leaving therefore stops polling without a background provider read.
    this.wake ??= setTimeout(() => {
      this.wake = undefined;
      invalidate(["subscriptions"]);
    }, 5 * 60_000).unref();
    return LOCAL_HARNESSES.flatMap((harness) =>
      [...this.rows.values()].filter((row) => row.harness === harness).map((row) => this.view(row))
    );
  }

  async refresh() {
    this.lastRead = Date.now();
    await Promise.all([...this.rows.values()].map((row) => this.read(row)));
  }

  private current(row: Account) {
    return !this.stop.signal.aborted && this.rows.get(row.id) === row;
  }

  private record(row: Account, auth: HarnessAuth) {
    const prior = row.auth;
    if (isDeepStrictEqual(auth, prior)) return;
    if (
      auth.state === "signed_out" ||
      (prior &&
        (prior.email !== auth.email ||
          prior.organization !== auth.organization ||
          prior.source !== auth.source ||
          prior.credential !== auth.credential))
    )
      row.usage = new SubscriptionUsage();
    row.auth = auth;
    invalidate(["subscriptions"]);
  }

  private async status(row: Account) {
    const before = row.auth;
    const folder = this.folder(row);
    const [auth] = await this.client.authStatus({
      harnesses: [row.harness],
      ...loginOptions(row.harness, folder),
    });
    if (!this.current(row) || row.busy) return;
    // A login notification or a more recent read won the race.
    if (row.auth !== before) return row.auth;
    if (!auth || !belongsTo(auth, row, folder)) return;
    this.record(row, auth);
    return auth;
  }

  authChanged(auth: HarnessAuth) {
    if (!this.saved) return;
    const folder = namedStore(auth);
    const row = [...this.saved.values()].find(
      (candidate) => candidate.harness === auth.harness && this.folder(candidate) === folder
    );
    if (!row || row.busy) return;
    this.record(row, auth);
    if (auth.state === "signed_in") void this.read(row);
  }

  private read(row: Account) {
    if (row.busy) return;
    if (row.read) return row.read;
    const pending = this.poll(row)
      .catch(() => {
        // A CLI can be offline. Keep the last reading, including its original timestamp.
      })
      .finally(() => {
        if (row.read === pending) delete row.read;
      });
    row.read = pending;
    return pending;
  }

  private async poll(row: Account) {
    const { harness } = row;
    const auth = await this.status(row);
    if (auth?.state !== "signed_in" || auth.credential !== "subscription") return;
    const at = Date.now();
    const target = row.usage;
    const usage = await readUsage(
      this.client,
      { harness, ...loginOptions(harness, this.folder(row)) },
      this.stop.signal
    );
    if (!this.current(row) || row.busy || row.usage !== target) return;
    if (usage?.available) {
      row.usage.merge(usage.windows, at, usage.planType);
      invalidate(["subscriptions"]);
    } else if (usage?.reason === "signed_out") {
      this.record(row, { harness, state: "signed_out", methods: auth.methods });
    }
  }

  limits(id: string, event: SessionLimitsEvent) {
    const row = this.rows.get(id);
    if (!row || row.busy || row.auth?.state === "signed_out") return;
    row.usage.merge(event.windows, event.timestamp, event.planType);
    invalidate(["subscriptions"]);
  }

  /** Synchronous with the turn claim. Old native chats predate the picker and used the terminal. */
  select(harness: AgentHarness, chat: Chat | undefined, requested?: string, active?: string) {
    if (!takesSeveral(harness)) {
      if (requested) throw missing();
      return;
    }
    const started = !!(active || (chat && (chatHasStarted(chat) || chat.agent_session_id)));
    const prior = active ?? chat?.subscription_id ?? (started ? terminalLogin(harness) : undefined);
    const id = requested ?? prior ?? this.defaultId(harness);
    if (started && prior !== id && !chatMoves(harness, chat?.subscription_id))
      throw new ConflictError(
        "This chat needs its original subscription. Open a new chat to use another."
      );
    const row = this.account(id, harness);
    // The terminal CLI can still use an environment key or offer its own sign-in card.
    if (terminal(row)) return id;
    this.requireAvailable(row);
    return id;
  }

  private requireAvailable(row: Account) {
    if (row.busy || row.auth?.state === "signed_out" || row.auth?.loginUnderWay)
      throw signedOut(row);
    requireSubscriptionEngine(this.client);
  }

  requireAlternative(harness: AgentHarness, chat: Chat, id: string, model?: string) {
    if ((chat.subscription_id ?? terminalLogin(harness)) === id)
      throw new ConflictError("Choose a different subscription to continue.");
    this.select(harness, undefined, id);
    const row = this.account(id, harness);
    if (!canRun(this.view(row), model, Date.now()))
      throw new ConflictError(
        "This subscription has no usage left for this model. Choose another."
      );
  }

  async prepareTurn(id: string, sessionId: string, resume: boolean) {
    const row = this.account(id);
    const folder = this.folder(row);
    if (folder) {
      const auth = await this.status(row);
      if (!auth || auth.loginUnderWay || !signedInHere(auth)) throw signedOut(row);
    }
    const root = row.harness === "codex-app-server" && this.directory();
    if (!root) return { folder, home: undefined };
    this.stop.signal.throwIfAborted();
    const opening = codexSessionHome(root, sessionId, resume, !!folder);
    this.openingHomes.add(opening);
    try {
      return { folder, home: await opening };
    } finally {
      this.openingHomes.delete(opening);
    }
  }

  models(harness: AgentHarness, cwd?: string, id?: string) {
    const params = { harness, ...(cwd && { cwd }) };
    if (!takesSeveral(harness)) {
      if (id) throw missing();
      return this.client.listModels(params);
    }
    const row = this.account(id ?? this.defaultId(harness), harness);
    if (terminal(row)) return this.client.listModels(params);
    this.requireAvailable(row);
    return subscriptionModels(this.client, params, this.folder(row)!);
  }

  private save(row: Saved) {
    getDatabase()
      .prepare(
        `INSERT INTO subscriptions (id, harness, name, is_default) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, is_default = excluded.is_default`
      )
      .run(row.id, row.harness, row.name, row.is_default);
  }

  update({ id, name, isDefault }: { id: string; name?: string; isDefault?: true }) {
    const row = this.account(id);
    if (row.busy) throw new ConflictError("Finish signing in first.");
    if (isDefault && row.auth?.state !== "signed_in") throw signedOut(row);
    const previous = this.account(this.defaultId(row.harness));
    const next = { ...row, name: name ?? row.name, is_default: isDefault ? 1 : row.is_default };
    getDatabase().transaction(() => {
      if (isDefault && previous !== row && previous.is_default)
        this.save({ ...previous, is_default: 0 });
      this.save(next);
    })();
    if (isDefault) previous.is_default = 0;
    row.is_default = next.is_default;
    row.name = next.name;
    invalidate(["subscriptions"]);
  }

  async add(harness: AgentHarness) {
    if (!takesSeveral(harness))
      throw new ValidationError("This agent uses only this computer’s login.");
    const id = uuidv7();
    const number = [...this.rows.values()].filter((row) => row.harness === harness).length + 1;
    const row: Account = {
      id,
      harness,
      name: `${HARNESSES[harness].label} ${number}`,
      is_default: 0,
      usage: new SubscriptionUsage(),
    };
    return { id, login: await this.signIn(row, true) };
  }

  async reconnect(id: string) {
    return { login: await this.signIn(this.account(id), false) };
  }

  private requireIdle(row: Account) {
    if (terminal(row)) throw new ValidationError("Manage this computer’s login in AI Providers.");
    if (row.busy) throw new ConflictError("Finish the current sign-in first.");
    if (subscriptionInUse(row.id))
      throw new ConflictError("Wait for the chats using this subscription to finish.");
    requireSubscriptionEngine(this.client);
  }

  private async signIn(row: Account, adding: boolean) {
    this.requireIdle(row);
    const folder = this.folder(row)!;
    const { id, harness } = row;
    row.busy = "login";
    const failed = async () => {
      if (row.login) this.signIns.delete(row.login.loginId);
      delete row.busy;
      delete row.login;
      if (adding) {
        this.rows.delete(id);
        await rm(folder, { recursive: true, force: true });
      }
    };
    let handle: LoginHandle;
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      this.stop.signal.throwIfAborted();
      handle = await this.client.login(
        harness,
        harness === "claude-code" ? "claudeai" : "chatgpt",
        loginOptions(harness, folder)
      );
    } catch (error) {
      await failed();
      throw error;
    }
    const login = loginAnswer(handle);
    row.login = login;
    this.rows.set(id, row);
    this.signIns.set(login.loginId, handle);
    invalidate(["subscriptions"]);
    void handle.done
      .then((auth) => {
        if (!this.current(row)) return;
        if (!belongsTo(auth, row, folder) || !signedInHere(auth)) return failed();
        if (adding) this.save(row);
        delete row.busy;
        delete row.login;
        row.usage = new SubscriptionUsage();
        this.record(row, auth);
        void this.read(row);
      }, failed)
      .catch(() => {
        delete row.login;
        delete row.busy;
        if (adding) this.rows.delete(id);
        console.warn("[Subscriptions] Could not finish saving or cleaning up a login.");
      })
      .finally(() => {
        this.signIns.delete(login.loginId);
        if (!this.stop.signal.aborted) invalidate(["subscriptions"]);
      });
    return login;
  }

  signInHandle(loginId: string) {
    return this.signIns.get(loginId);
  }

  async remove(id: string) {
    const row = this.account(id);
    this.requireIdle(row);
    if (
      !startedChatMoves(row.harness) &&
      getDatabase().prepare("SELECT 1 FROM sessions WHERE subscription_id = ? LIMIT 1").get(id)
    )
      throw new ConflictError(
        "Claude chats still need this subscription’s history. Keep it connected and choose a different default for new chats."
      );
    const folder = this.folder(row)!;
    row.busy = "removing";
    try {
      await row.read;
      this.stop.signal.throwIfAborted();
      const auth = await this.client.logout(row.harness, loginOptions(row.harness, folder));
      if (!belongsTo(auth, row, folder) || auth.state !== "signed_out")
        throw new ConflictError(
          "Could not confirm sign-out. Try removing this subscription again."
        );
      this.stop.signal.throwIfAborted();
      this.record(row, auth);
      await rm(folder, { recursive: true, force: true });
      this.stop.signal.throwIfAborted();
      getDatabase().prepare("DELETE FROM subscriptions WHERE id = ?").run(id);
      this.rows.delete(id);
    } finally {
      delete row.busy;
      if (!this.stop.signal.aborted) invalidate(["subscriptions"]);
    }
  }

  async dispose() {
    this.stop.abort();
    clearTimeout(this.wake);
    this.signIns.clear();
    // Stop releases a chat immediately. Shutdown must finish any mkdir it left
    // in flight before the host can move or remove the database directory.
    await Promise.allSettled(this.openingHomes);
  }
}
