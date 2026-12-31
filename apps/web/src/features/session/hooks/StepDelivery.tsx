// Only the window where the person used the card speaks for it. Its pending sends
// follow that window across chat changes and a reload during sign-in.
import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createStore, useStore } from "zustand";
import { z } from "zod";
import { toast } from "sonner";
import { api } from "@shared/api";
import { PersonStepSchema, type PersonStep } from "@shared/person-step";
import { getErrorMessage } from "@shared/lib/errors";
import { catalogApp } from "@shared/integrations/compose";
import type { Session } from "@shared/types/session";
import { queryKeys } from "@/shared/api/queryKeys";
import { runtimeForQueryClient } from "@/platform/ws/runtime-client";
import { onFocus } from "@/platform/native/window";
import { useAgentAuth } from "@/features/settings/api/settings.queries";
import { readLocalAgent } from "@/features/settings/lib/local-agent-login";
import { useGhStatus } from "@/features/workspace/api";
import { useIntegrations } from "@/features/customize/api/integrations.queries";

const click = z.object({
  sessionId: z.string(),
  partId: z.string(),
  step: PersonStepSchema,
  after: z.string().optional(),
  until: z.number(),
});
type Click = z.infer<typeof click>;

function windowSteps(key: string) {
  let saved: Click[] = [];
  try {
    saved = click.array().parse(JSON.parse(sessionStorage.getItem(key) ?? "[]"));
  } catch {
    /* This tab can still follow a step until it closes. */
  }
  const store = createStore(() => saved.filter((row) => row.until > Date.now()));
  store.subscribe((pending) => {
    try {
      if (pending.length) sessionStorage.setItem(key, JSON.stringify(pending));
      else sessionStorage.removeItem(key);
    } catch {
      /* Storage is unavailable. */
    }
  });
  return store;
}

const windows = new WeakMap<QueryClient, ReturnType<typeof windowSteps>>();

function pendingFor(client: QueryClient) {
  let store = windows.get(client);
  if (!store) {
    const id = runtimeForQueryClient(client)?.identity;
    store = windowSteps("person-steps:" + JSON.stringify([id?.host, id?.account]));
    windows.set(client, store);
  }
  return store;
}

export function useStartStep(sessionId: string, partId: string, step: PersonStep) {
  const client = useQueryClient();
  const store = pendingFor(client);
  return () => {
    const chat = client.getQueryData<Session>(queryKeys.sessions.detail(sessionId));
    const after = chat?.last_user_message_at ?? undefined;
    const row = { sessionId, partId, step, after, until: Date.now() + 10 * 60_000 };
    store.setState(
      (rows) => [...rows.filter((r) => r.sessionId !== sessionId || r.partId !== partId), row],
      true
    );
    return () => store.setState((rows) => rows.filter((r) => r !== row), true);
  };
}

/** A terminal sign-in has no event. Check when a card opens and on return to Deus. */
export function useCheckOnReturn(
  refetch?: (options: { cancelRefetch: false }) => Promise<unknown>
) {
  useEffect(() => {
    if (!refetch) return;
    const read = () => void refetch({ cancelRefetch: false });
    read();
    return onFocus(read);
  }, [refetch]);
}

export function StepDelivery() {
  const rows = useStore(pendingFor(useQueryClient()));
  return rows.map((row) => <Follow key={row.partId} row={row} />);
}

function useStepDone(step: PersonStep) {
  const gh = useGhStatus(step.step === "github");
  const auth = useAgentAuth(step.step === "agent");
  const apps = useIntegrations({ enabled: step.step === "app" });
  useCheckOnReturn(step.step === "github" ? gh.refetch : undefined);
  useCheckOnReturn(step.step === "agent" ? auth.refetch : undefined);
  switch (step.step) {
    case "github":
      return gh.data?.isAuthenticated && !gh.isError;
    case "agent":
      return readLocalAgent(auth, step.agent).status === "signed-in";
    case "app":
      return apps.data && !apps.error && catalogApp(apps.data, step.app)?.readiness === "ready";
  }
}

function Follow({ row }: { row: Click }) {
  const client = useQueryClient();
  const done = useStepDone(row.step);
  useEffect(() => {
    const { step, sessionId, partId, after } = row;
    const store = pendingFor(client);
    const runtime = runtimeForQueryClient(client);
    const forget = () => store.setState((rows) => rows.filter((r) => r !== row), true);
    const remaining = row.until - Date.now();
    if (!done || !runtime) {
      const timer = setTimeout(forget, remaining);
      return () => clearTimeout(timer);
    }
    // Consume before sending, including on StrictMode's second effect and a lost acknowledgement.
    if (!store.getState().includes(row)) return;
    forget();
    if (remaining > 0)
      void runtime
        .call(api.continueAfterStep, { sessionId, partId, step, after })
        .catch((error) => toast.error(getErrorMessage(error)));
    return undefined;
  }, [client, row, done]);
  return null;
}
