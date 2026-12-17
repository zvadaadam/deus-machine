import { useEffect, useState } from "react";
import { ACTIVE_TURN_STATUSES, type SessionStatus, type WorkspaceKind } from "@shared/enums";
import { locationOf } from "@/features/sidebar/lib/location";

export const hasLimitReset = (resetsAt: number): boolean => resetsAt <= Date.now();

const MAX_TIMEOUT_MS = 2_147_483_647;

/** Tracks whether a usage-limit reset timestamp has passed, updating once the boundary arrives. */
export function useLimitReset(resetsAt?: number): boolean {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (resetsAt === undefined) return;
    const remaining = resetsAt - Date.now();
    if (remaining <= 0) return;
    const bump = () => setTick((n) => n + 1);
    const timer = setTimeout(bump, Math.min(remaining + 50, MAX_TIMEOUT_MS));
    const onVisible = () => {
      if (document.visibilityState === "visible" && hasLimitReset(resetsAt)) bump();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  }, [resetsAt, tick]);

  return resetsAt !== undefined && hasLimitReset(resetsAt);
}

export function willQueueMessage(kind?: WorkspaceKind | null, status?: SessionStatus): boolean {
  return (
    kind != null &&
    locationOf({ kind }) === "local" &&
    status !== undefined &&
    ACTIVE_TURN_STATUSES.includes(status)
  );
}
