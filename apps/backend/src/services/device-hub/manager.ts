import { mkdir, readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { delimiter, join } from "node:path";
import { subscriptionKey } from "@deus/runtime-client";
import type { HubView } from "@shared/api/device-hub";
import { createBackendChildEnv } from "@shared/lib/child-env";
import { HUB_STREAM_MODE, type DeviceSetup, type HubStatus } from "@shared/types/device-hub";
import { getErrorMessage } from "@shared/lib/errors";
import { request } from "./devices";
import { launch } from "./process";
import { bootIdentity, deviceSets } from "./simctl";
import { SimulatorActivity } from "./simulator-activity";
import { pendingSimulatorActions } from "./simulator-cleanup";
import { deviceToolchains, liveViewSupport } from "./support";
import {
  cliPath,
  installHub,
  installPath,
  prepareDirectories,
  validInstall,
  withTempDirectory,
} from "./storage";
import { simulatorEnv } from "./xcode-env";
import { finishSimulatorCreations } from "./workspace-simulators";

export interface HubEndpoint {
  origin: string;
  token: string;
}

async function discover(
  directory: string,
  pid: number | undefined,
  signal: AbortSignal
): Promise<HubEndpoint> {
  for (;;) {
    signal.throwIfAborted();
    for (const file of await readdir(directory)) {
      const match = /^server-(\d+)\.json$/.exec(file);
      if (!match) continue;
      // Expo publishes this 0600 file by rename after listen(). Never return its URL or contents to a client.
      const text = await readFile(join(directory, file), "utf8");
      let state;
      try {
        state = JSON.parse(text);
      } catch {
        throw new Error("The device service wrote an unreadable discovery file.");
      }
      const port = Number(match[1]);
      const origin = `http://127.0.0.1:${port}`;
      if (
        pid &&
        state?.pid === pid &&
        state.port === port &&
        port > 0 &&
        port <= 65535 &&
        state.url === origin &&
        typeof state.token === "string" &&
        state.token.length > 0
      )
        return { origin, token: state.token };
    }
    await delay(50, undefined, { signal });
  }
}

interface HubOptions {
  directory: string;
  changed: (status: HubStatus, view: HubView) => void;
  powerChanged?: (workspaceId: string, deviceId: string, booted: boolean) => void;
  setupChanged: () => void;
  idleMs?: number;
}

export class DeviceHub {
  readonly simulators = new SimulatorActivity(this);
  status: HubStatus = { phase: "idle" };
  endpoint: HubEndpoint | null = null;
  private readonly views = new Set<HubView>();
  private idle?: NodeJS.Timeout;
  private retireWhenIdle = false;
  private controller?: AbortController;
  private running?: Promise<void>;
  private disposed = false;
  private installed?: boolean;
  /** Last launchd PID (0 after our shutdown), or an external stop before/after input retirement. */
  private readonly boots = new Map<string, number | "off" | "retired">();

  constructor(private readonly options: HubOptions) {}

  follow(scope: HubView) {
    // Two connections can follow the same workspace and device.
    const view = { ...scope };
    this.views.add(view);
    clearTimeout(this.idle);
    if (this.status.phase === "idle" || this.status.phase === "error") this.start();
    return () => {
      this.views.delete(view);
      if (view.platform === "ios" && view.deviceId) this.simulators.used(view.deviceId);
      this.stopWhenIdle();
    };
  }

  private stopWhenIdle() {
    if (this.views.size || this.disposed) return;
    clearTimeout(this.idle);
    if (!this.retireWhenIdle) {
      this.idle = setTimeout(() => this.controller?.abort(), this.options.idleMs ?? 180_000);
      return;
    }
    const pending = pendingSimulatorActions();
    if (pending) void pending.then(() => this.stopWhenIdle());
    else this.controller?.abort();
  }

  // After a background shutdown, a warm serve-sim can show the
  // restored phone but drop every tap. Keep other viewers and actions alive.
  retireAfterShutdown(id: string) {
    // Another viewer may keep this same process alive through the next boot.
    this.forgetBoot(id);
    this.retireWhenIdle = true;
    this.stopWhenIdle();
  }

  /** Include every window, even one waiting for its first frame. */
  viewedSimulators() {
    const ids = new Set<string>();
    for (const view of this.views) {
      if (view.platform === "ios" && view.deviceId) ids.add(view.deviceId.toUpperCase());
    }
    return ids;
  }

  displayedDevice(workspaceId: string) {
    const status = this.status;
    if (status.phase !== "ready" || !this.endpoint || this.controller?.signal.aborted) return null;
    // A viewer can disappear without sending a final write. Its subscription is the lease.
    const view = [...this.views]
      .reverse()
      .find(
        (v) =>
          v.workspaceId === workspaceId &&
          v.displayedInstance === status.instance &&
          v.platform &&
          v.deviceId &&
          (v.platform !== "ios" || !this.isStopped(v.deviceId))
      );
    if (!view?.platform || !view.deviceId || !/^[a-zA-Z0-9_:.[\]-]+$/.test(view.deviceId))
      return null;
    return { platform: view.platform, id: view.deviceId };
  }

  async initializeSetup() {
    try {
      const installed = await validInstall(await installPath(this.options.directory));
      // A simultaneous first viewer may already have validated or installed a newer tree.
      if (this.installed === undefined) this.setInstalled(installed);
    } catch (error) {
      if (this.installed !== undefined || this.status.phase !== "idle") return;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.setInstalled(false);
      else
        this.set({
          phase: "error",
          message: "Devices could not be set up.",
          detail: getErrorMessage(error),
        });
    }
  }

  setupState(): DeviceSetup {
    switch (this.status.phase) {
      case "error":
        return { setup: "failed", error: this.status.detail };
      case "idle":
        return { setup: this.installed ? "ready" : "new", error: null };
      case "ready":
        return { setup: "ready", error: null };
      case "starting":
      case "installing":
        return { setup: "working", error: null };
    }
  }

  private setInstalled(installed: boolean) {
    if (this.installed === installed) return;
    this.installed = installed;
    this.options.setupChanged();
  }

  retry() {
    if (this.status.phase !== "error") return;
    this.start();
    this.stopWhenIdle();
  }

  /** Shut down from the bar retires the input channel while the viewer stays attached. */
  forgetBoot(id: string) {
    this.boots.set(id, 0);
    this.simulators.stopped(id);
  }

  isStopped(id: string) {
    const boot = this.boots.get(id);
    return boot === "off" || boot === "retired";
  }

  private reportPower(id: string, booted: boolean) {
    const workspaces = new Set(
      [...this.views]
        .filter((v) => v.platform === "ios" && v.deviceId === id)
        .map((v) => v.workspaceId)
    );
    for (const workspace of workspaces) this.options.powerChanged?.(workspace, id, booted);
  }

  private async observedShutdown(id: string, signal: AbortSignal) {
    if (this.boots.get(id) === "retired") return;
    if (!this.isStopped(id)) {
      this.boots.set(id, "off");
      this.reportPower(id, false);
    }
    // serve-sim discovery closes a stopped phone's input and answers null. Until
    // its five-second boot cache expires, try this read again on the next sweep.
    // Never send shutdown here: the person could already have restarted the phone.
    const path = "/vendor/serve-sim/api?device=" + encodeURIComponent(id);
    const session = await request(this.endpoint, path, undefined, 5000).catch(() => false);
    if (session === null && !signal.aborted && this.boots.get(id) === "off")
      this.boots.set(id, "retired");
  }

  private async watchBoots(signal: AbortSignal) {
    const { boots } = this;
    boots.clear();
    while (!signal.aborted) {
      const shown = new Set(
        [...this.views].filter((v) => v.platform === "ios").map((v) => v.deviceId)
      );
      let inventory: ReturnType<typeof deviceSets> | undefined;
      for (const id of shown) {
        if (!id) continue;
        const last = boots.get(id);
        const stopped = this.isStopped(id);
        const pid = stopped ? null : await bootIdentity(id).catch(() => null);
        // A look that a shutdown overtook tells of the boot before it.
        if (signal.aborted || boots.get(id) !== last) continue;
        if (pid) {
          // The old native input channel continues to accept taps after reboot but drops them.
          if (last && last !== pid) return this.controller?.abort();
          boots.set(id, pid);
          continue;
        }

        // A busy Xcode can lose a PID probe. Only an explicit Shutdown is conclusive.
        // Once off, watch the device list instead of spawning processes on a stopped phone.
        inventory ??= deviceSets().catch(() => []);
        const state = (await inventory)
          .flatMap(([, rows]) => rows)
          .find((d) => d.udid === id)?.state;
        if (signal.aborted || boots.get(id) !== last) continue;
        if (state === "Shutdown") {
          await this.observedShutdown(id, signal);
        } else if (state === "Booted" && stopped) {
          // A fast reboot can beat discovery. Only reuse the hub after confirmed retirement.
          if (last !== "retired") return this.controller?.abort();
          boots.delete(id);
          this.reportPower(id, true);
        }
      }
      await delay(2500, undefined, { signal });
    }
  }

  async shutdown() {
    this.disposed = true;
    this.simulators.dispose();
    clearTimeout(this.idle);
    this.controller?.abort();
    await Promise.all([this.running, finishSimulatorCreations()]);
  }

  private set(status: HubStatus) {
    this.status = status;
    this.options.setupChanged();
    const scopes = new Map([...this.views].map((view) => [subscriptionKey(view), view]));
    for (const view of scopes.values()) this.options.changed(status, view);
  }

  private start() {
    if (this.running || this.disposed) return;
    this.retireWhenIdle = false;
    const controller = new AbortController();
    this.controller = controller;
    this.running = this.run(controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        let message = "Devices could not start.";
        if (this.status.phase === "installing") message = "Devices could not be set up.";
        if (this.status.phase === "ready") message = "The device connection stopped.";
        this.set({ phase: "error", message, detail: getErrorMessage(error) });
      })
      .finally(() => {
        this.endpoint = null;
        this.running = undefined;
        this.controller = undefined;
        if (controller.signal.aborted) {
          this.set({ phase: "idle" });
          if (this.views.size) this.start();
        }
      });
  }

  private async run(signal: AbortSignal) {
    const base = this.options.directory;
    const env = createBackendChildEnv();
    this.set({ phase: "starting" });
    const { installer, androidSdk } = await deviceToolchains();
    if (liveViewSupport(process.platform, process.arch, installer) !== "available")
      throw new Error("The Device tab needs the local Apple silicon runtime.");
    signal.throwIfAborted();
    const run = await prepareDirectories(base);
    const installed = await installPath(base);
    this.setInstalled(await validInstall(installed));
    if (!this.installed) {
      this.set({ phase: "installing" });
      await installHub(base, installed, env, signal);
      this.setInstalled(true);
      this.set({ phase: "starting" });
    }

    if (androidSdk) {
      env.ANDROID_HOME = androidSdk;
      env.ANDROID_SDK_ROOT = androidSdk;
      env.PATH = [join(androidSdk, "platform-tools"), join(androidSdk, "emulator"), env.PATH]
        .filter(Boolean)
        .join(delimiter);
    }
    await withTempDirectory(join(run, "hub-"), async (directory) => {
      const stateDirectory = join(directory, "state");
      const simDirectory = join(directory, "serve-sim");
      const stop = new AbortController();
      const processSignal = AbortSignal.any([signal, stop.signal]);
      await Promise.all([
        mkdir(stateDirectory, { mode: 0o700 }),
        mkdir(simDirectory, { mode: 0o700 }),
      ]);
      const hub = launch(
        [
          cliPath,
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--require-token",
          "--transport",
          HUB_STREAM_MODE,
        ],
        installed,
        {
          ...simulatorEnv(env),
          EXPO_DEVICE_HUB_STATE_DIR: stateDirectory,
          SERVE_SIM_STATE_DIR: simDirectory,
        },
        processSignal,
        { directory }
      );
      const timeout = setTimeout(
        () =>
          stop.abort(new Error("The device service did not report its address within 30 seconds.")),
        30_000
      );
      try {
        this.endpoint = await Promise.race([
          discover(stateDirectory, hub.child.pid, processSignal),
          hub.closed.then((): never => {
            throw new Error("The device service exited before it was ready.");
          }),
        ]);
        clearTimeout(timeout);
        this.set({ phase: "ready", instance: crypto.randomUUID() });
        await Promise.race([hub.closed, this.watchBoots(processSignal)]);
        throw new Error("The device service exited.");
      } catch (error) {
        stop.signal.throwIfAborted();
        throw error;
      } finally {
        clearTimeout(timeout);
        this.endpoint = null;
        stop.abort();
        await hub.closed.catch(() => {});
      }
    });
  }
}
