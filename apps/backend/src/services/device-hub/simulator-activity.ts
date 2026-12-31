import { SIMULATOR_IDLE_MINUTES, SIMULATOR_LIMIT } from "@shared/types/device-hub";
import { getDatabase } from "../../lib/database";
import { ConflictError } from "../../lib/errors";
import type { Released, TurnWatch } from "../agent/chat-turn";
import { agentHoldsSimulator } from "../device-use";
import { shutDownWorkspaceSimulator } from "./devices";
import type { DeviceHub } from "./manager";
import { actionPending, workingWorkspaces, simulatorStates } from "./simulator-cleanup";
import {
  ownedSimulators,
  requireLocalWorkspace,
  requireOwnSimulator,
} from "./workspace-simulators";

const idleMs = () => {
  const ms = Number(process.env.DEUS_SIMULATOR_IDLE_MS);
  return process.env.NODE_ENV !== "production" && Number.isFinite(ms) && ms > 0
    ? ms
    : SIMULATOR_IDLE_MINUTES * 60_000;
};

type Copy = ReturnType<typeof ownedSimulators>[number];
type Hub = Pick<DeviceHub, "endpoint" | "viewedSimulators" | "retireAfterShutdown">;

/** Only recorded, running copies get a clock. A restart gives them a full idle period. */
export class SimulatorActivity implements TurnWatch {
  private lastUse = new Map<string, number>();
  private order = 0;
  private reads = 0;
  private changed = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private boots = Promise.resolve();
  private disposed = false;

  constructor(private hub: Hub) {}

  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
  }

  started(id: string, order = ++this.order) {
    if (this.reads) this.changed.set(id.toUpperCase(), order);
    if (this.disposed) return;
    this.lastUse.set(id.toUpperCase(), Date.now());
    // The timer only reads local activity. Xcode runs on an actual shutdown.
    this.timer ??= setInterval(() => this.sweep(), Math.min(60_000, idleMs())).unref();
  }

  used(id: string) {
    const key = id.toUpperCase();
    if (!this.disposed && this.lastUse.has(key)) this.lastUse.set(key, Date.now());
  }

  stopped(id: string, order = ++this.order) {
    if (this.reads) this.changed.set(id.toUpperCase(), order);
    this.lastUse.delete(id.toUpperCase());
    if (!this.lastUse.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  // Xcode can answer after a boot, a stop or a newer list. Retain even stops
  // until the last overlapping read completes. Time only measures idleness.
  private async read(target?: string) {
    const order = ++this.order;
    this.reads++;
    try {
      const states = await simulatorStates();
      if (this.disposed) return { states };
      let superseded = false;
      for (const { udid } of ownedSimulators()) {
        if ((this.changed.get(udid) ?? 0) > order) {
          if (udid === target) superseded = true;
          continue;
        }
        const state = states.get(udid);
        if (state === "Shutdown" && !actionPending(udid)) this.stopped(udid, order);
        if (state === "Booted" || state === "Booting") {
          if (!this.lastUse.has(udid)) this.started(udid, order);
          else this.changed.set(udid, order);
        }
      }
      return { states, superseded };
    } finally {
      this.reads--;
      if (!this.reads) this.changed.clear();
    }
  }

  observe = async () => (await this.read()).states;

  asked() {}
  async released(sessionId: string, _turnId: string, { ended }: Released) {
    if (!ended || this.disposed) return;
    try {
      const copies = getDatabase()
        .prepare<
          [string],
          { udid: string }
        >("SELECT udid FROM workspace_simulators WHERE workspace_id = (SELECT workspace_id FROM sessions WHERE id=?)")
        .all(sessionId);
      if (!copies.length) return;
      // Even a brief turn between sweeps gets the full interval from its end.
      for (const { udid } of copies) this.used(udid);
      await this.observe();
    } catch (error) {
      console.warn("[Device] Could not check simulators after the turn", error);
    }
  }

  private activity() {
    const busy = workingWorkspaces();
    const viewed = this.hub.viewedSimulators();
    const idle: Copy[] = [];
    const inUse: string[] = [];
    const owned = new Map(ownedSimulators().map((row) => [row.udid, row]));
    for (const udid of this.lastUse.keys()) {
      const copy = owned.get(udid);
      if (!copy) {
        this.stopped(udid);
        continue;
      }
      const { workspace_id } = copy;
      if (
        viewed.has(udid) ||
        busy.has(workspace_id) ||
        actionPending(udid) ||
        agentHoldsSimulator(udid)
      ) {
        this.used(udid);
        inUse.push(copy.name);
      } else idle.push(copy);
    }
    idle.sort((a, b) => this.lastUse.get(a.udid)! - this.lastUse.get(b.udid)!);
    return { idle, inUse };
  }

  private async stop(id: string) {
    await shutDownWorkspaceSimulator(this.hub, id);
    this.stopped(id);
  }

  private sweep() {
    for (const { udid } of this.activity().idle) {
      if (Date.now() - this.lastUse.get(udid)! < idleMs()) break;
      void this.stop(udid).catch(() => this.used(udid));
    }
  }

  /** Serialize the admission decision through boot, never through streaming or a turn. */
  boot(
    workspaceId: string,
    id: string,
    caller: "agent" | "person",
    start: () => Promise<void>,
    signal?: AbortSignal
  ) {
    const check = () => {
      signal?.throwIfAborted();
      if (this.disposed) throw new ConflictError("Deus is quitting. Try again after it restarts.");
      requireLocalWorkspace(workspaceId);
      requireOwnSimulator(workspaceId, id);
    };
    const next = this.boots.then(async () => {
      check();
      if (caller === "agent" || ownedSimulators().length > SIMULATOR_LIMIT) {
        const key = id.toUpperCase();
        const read = () =>
          this.read(key).catch(() => {
            throw new ConflictError(
              "Xcode couldn’t check which simulators are running. Try again."
            );
          });
        let inventory = await read();
        check();
        if (inventory.superseded) {
          inventory = await read();
          check();
          if (inventory.superseded)
            throw new ConflictError("The simulator changed while Deus was checking it. Try again.");
        }
        const state = inventory.states.get(key);
        if (!state)
          throw new ConflictError("Xcode could not find this simulator. Check the Device tab.");
        if (state === "Booted" || state === "Booting") {
          this.started(id);
          return;
        }
        this.stopped(id);
        while (this.lastUse.size >= SIMULATOR_LIMIT) {
          const { idle, inUse } = this.activity();
          if (this.lastUse.size < SIMULATOR_LIMIT) break;
          if (caller === "agent" && inUse.length >= SIMULATOR_LIMIT) {
            throw new ConflictError(
              "Simulators are in use in " +
                [...new Set(inUse)].join(", ") +
                ". Wait for a free slot and do not start a simulator with `agent-device`."
            );
          }
          if (!idle.length) break;
          await this.stop(idle[0].udid);
          check();
        }
      }
      await start();
      this.started(id);
    });
    this.boots = next.catch(() => {});
    return next;
  }
}
