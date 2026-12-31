import type { LimitWindow } from "@zvada/agent-server/protocol";
import type { SubscriptionLimit } from "@shared/subscriptions";

// Until the engine pin includes model-scoped windows, the extra field is optional.
type Window = LimitWindow & { label?: string };

function identify(window: Window) {
  const { id } = window;
  if (id === "five_hour") return { id, label: "5h" };
  if (id === "seven_day") return { id, label: "Week" };
  if (id === "seven_day_oauth_apps") return { id, label: "OAuth apps" };
  if (id === "seven_day_opus" || id === "seven_day_sonnet") {
    const model = id === "seven_day_opus" ? "Opus" : "Sonnet";
    return { id: `seven_day:${model.toLowerCase()}`, model, label: model };
  }
  // Providers can add meters unrelated to this chat. A raw key is not a display name.
  const label = window.label?.trim();
  if (!label) return;
  const weekly = /^(.+):seven_day$/.exec(id);
  if (weekly) return { id: `seven_day:${weekly[1]}`, model: label, label };
  return { id, label };
}

const order = (id: string) => (id === "five_hour" ? 0 : id === "seven_day" ? 1 : 2);

/** A poll and any number of turns can report parts of the same plan, out of order. */
export class SubscriptionUsage {
  private windows = new Map<string, { at: number; limit: SubscriptionLimit }>();
  readAt?: number;
  plan?: string;

  get limits() {
    return Array.from(this.windows.values(), ({ limit }) => limit).sort(
      (a, b) => order(a.id) - order(b.id) || a.label.localeCompare(b.label)
    );
  }

  merge(windows: Window[], at: number, plan?: string) {
    if (plan && at >= (this.readAt ?? 0)) this.plan = plan;
    this.readAt = Math.max(at, this.readAt ?? 0);
    for (const window of windows) {
      const identity = identify(window);
      if (!identity) continue;
      const prior = this.windows.get(identity.id);
      const observed = window.observedAt ?? at;
      if (prior && prior.at > observed) continue;
      const previous = prior?.limit;
      const samePeriod =
        previous?.resetsAt === undefined ||
        (previous.resetsAt > observed &&
          (window.resetsAt === undefined || window.resetsAt === previous.resetsAt));
      const percent = window.usedPercent;
      this.windows.set(identity.id, {
        at: observed,
        limit: {
          ...identity,
          usedPercent:
            percent !== undefined
              ? Math.max(0, Math.min(100, percent))
              : samePeriod
                ? previous?.usedPercent
                : undefined,
          resetsAt: window.resetsAt ?? (samePeriod ? previous?.resetsAt : undefined),
        },
      });
    }
  }
}
