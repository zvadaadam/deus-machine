// Bind a chat step to the same live account and action as Settings or Customize.
// A click arranges one follow-up for this chat. Reading a card never sends one.
import { useState } from "react";
import type { PersonStep } from "@shared/person-step";
import { HARNESSES } from "@shared/harnesses";
import { catalogApp } from "@shared/integrations/compose";
import type { AppView } from "@shared/integrations/types";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useIntegrations, useInstall } from "@/features/customize/api/integrations.queries";
import { signInNeedsThisComputer, useConnectFlow } from "@/features/customize/lib/useConnectFlow";
import { AccountSection, AppSwitch } from "@/features/customize/ui/AppDetail";
import { useAgentAuth } from "@/features/settings/api/settings.queries";
import {
  installLocalAgent,
  localSignIn,
  readLocalAgent,
  signInLocalAgent,
} from "@/features/settings/lib/local-agent-login";
import { useGhSignIn } from "@/features/workspace/api";
import { openExternal } from "@/platform/native/window";
import { needsRemoteAuth } from "@/platform/ws/device-auth";
import { uiActions } from "@/shared/stores/uiStore";
import { useSession } from "../context";
import { useStartStep, useCheckOnReturn } from "../hooks/StepDelivery";
import { PersonStepCard, type PersonStepState } from "./PersonStepCard";

type Start = ReturnType<typeof useStartStep>;
type StepOf<K> = Extract<PersonStep, { step: K }>;

export function Step({ step, partId }: { step: PersonStep; partId: string }) {
  const { sessionId } = useSession();
  const start = useStartStep(sessionId, partId, step);
  switch (step.step) {
    case "github":
      return <GitHubStep start={start} />;
    case "agent":
      return <AgentStep step={step} start={start} />;
    case "app":
      return <AppStep step={step} start={start} />;
  }
}

function GitHubStep({ start }: { start: Start }) {
  const login = useGhSignIn(undefined, { quiet: true });
  const status = login.ghStatus;
  useCheckOnReturn(status.refetch);
  const gh = status.data;
  function read(): PersonStepState {
    if (status.isError && !status.isFetching) return { status: "unknown" };
    if (!gh || status.isError) return { status: "checking" };
    if (gh.isAuthenticated) return { status: "done", as: gh.login ? `@${gh.login}` : undefined };
    if (!gh.isInstalled) return { status: "unavailable", why: "missing" };
    if (login.page) return { status: "doing", code: login.page.code };
    return { status: "todo", busy: login.isPending };
  }
  const state = read();
  function act() {
    if (state.status === "unknown") return void status.refetch();
    if (login.page) {
      login.openPage();
      return;
    }
    if (login.isPending) return;
    const cancel = start();
    void login.mutateAsync().catch(cancel);
  }
  return <PersonStepCard step={{ step: "github" }} name="GitHub" state={state} onAction={act} />;
}

function AgentStep({ step, start }: { step: StepOf<"agent">; start: Start }) {
  const { agent } = step;
  const auth = useAgentAuth();
  useCheckOnReturn(auth.refetch);
  const [busy, setBusy] = useState(false);
  const local = readLocalAgent(auth, agent);
  const login = localSignIn(local);
  const page = local.status === "signed-out" ? local.login?.url : undefined;

  function read(): PersonStepState {
    switch (local.status) {
      case "checking":
        return { status: "checking" };
      case "failed":
        return auth.isFetching ? { status: "checking" } : { status: "unknown" };
      case "signed-in":
        return { status: "done", as: local.auth.email };
      case "first-turn":
      case "install-failed":
        return { status: "todo", way: "install", busy };
      case "installing":
        return { status: "doing", install: { percent: local.percent } };
      case "not-installed":
        return { status: "unavailable", why: "missing" };
      case "signed-out":
        if (!page)
          return { status: "todo", way: login?.kind === "start" ? undefined : "setup", busy };
        if (!local.login?.userCode && needsRemoteAuth())
          return { status: "unavailable", why: "other-computer" };
        return { status: "doing", code: local.login?.userCode };
    }
  }
  const state = read();
  async function act() {
    if (state.status === "unknown") return void auth.refetch();
    if (busy) return;
    const cancel = start();
    setBusy(true);
    try {
      if (page) await openExternal(page);
      else if (state.status === "todo" && state.way === "install")
        await installLocalAgent(agent, cancel);
      else if (login?.kind === "start") {
        await signInLocalAgent(agent, login.auth, {
          preferDeviceCode: needsRemoteAuth(),
          onError: cancel,
        });
        void auth.refetch();
      } else uiActions.showAISettings("local");
    } finally {
      setBusy(false);
    }
  }
  return <PersonStepCard step={step} name={HARNESSES[agent].label} state={state} onAction={act} />;
}

function AppStep({ step, start }: { step: StepOf<"app">; start: Start }) {
  const { data, error, refetch, isLoading } = useIntegrations();
  const view = data && catalogApp(data, step.app);
  if (!view) {
    if (!isLoading && !error) return null;
    return (
      <PersonStepCard
        step={step}
        name="App"
        state={{ status: isLoading ? "checking" : "unknown" }}
        onAction={refetch}
      />
    );
  }
  if (view.readiness === "ready")
    return (
      <PersonStepCard
        step={step}
        name={view.app.name}
        icon={view.app.icon}
        state={{ status: "done", as: view.connection?.label ?? undefined }}
        onAction={refetch}
      />
    );
  return <Connect step={step} start={start} view={view} />;
}

function Connect({ step, view, start }: { step: StepOf<"app">; start: Start; view: AppView }) {
  const flow = useConnectFlow({ quiet: true });
  const install = useInstall();
  const [cancelSetup, setCancelSetup] = useState<() => void>();
  const { app, readiness, unavailable } = view;
  const setupNeeded =
    readiness === "disabled" ||
    unavailable === "account" ||
    app.auth.kind === "bearer" ||
    app.auth.kind === "env" ||
    app.auth.kind === "header";
  function read(): PersonStepState {
    if (unavailable === "soon") return { status: "unavailable", why: "soon" };
    if (signInNeedsThisComputer(view)) return { status: "unavailable", why: "other-computer" };
    if (setupNeeded) return { status: "todo", way: "setup" };
    if (flow.redirected) return { status: "doing" };
    if (app.auth.kind === "none")
      return { status: "todo", way: "install", busy: install.isPending };
    return {
      status: "todo",
      way: readiness === "needs_reauth" ? "again" : undefined,
      busy: flow.pending,
    };
  }
  function act() {
    const cancel = start();
    if (setupNeeded) setCancelSetup(() => cancel);
    else if (app.auth.kind === "none")
      void install.mutateAsync({ kind: "app", id: app.id }).catch(cancel);
    else flow.start(view, undefined, cancel);
  }
  return (
    <>
      <PersonStepCard step={step} name={app.name} icon={app.icon} state={read()} onAction={act} />
      <Dialog
        open={!!cancelSetup}
        onOpenChange={(open) => {
          if (!open) {
            cancelSetup?.();
            setCancelSetup(undefined);
          }
        }}
      >
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>{app.name}</DialogTitle>
          {readiness === "disabled" ? <AppSwitch view={view} /> : <AccountSection view={view} />}
        </DialogContent>
      </Dialog>
    </>
  );
}
