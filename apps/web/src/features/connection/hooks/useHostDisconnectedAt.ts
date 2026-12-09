import { useSyncExternalStore } from "react";
import { getRuntimeClient, onRuntimeChange } from "@/platform/ws";

function subscribe(callback: () => void): () => void {
  let stopState = getRuntimeClient().onStateChange(() => callback());
  const stopRuntime = onRuntimeChange(() => {
    stopState();
    stopState = getRuntimeClient().onStateChange(() => callback());
    callback();
  });
  return () => {
    stopRuntime();
    stopState();
  };
}

function getSnapshot(): number | null {
  return getRuntimeClient().getHostDisconnectedAt();
}

/** Timestamp (ms) when the remote computer went offline, reported by the relay. */
export function useHostDisconnectedAt(): number | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
