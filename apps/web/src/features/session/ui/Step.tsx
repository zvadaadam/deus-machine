// A card shows the live account. Only a click lets the backend resume this chat.
// Reserve a browser tab during the gesture, before the backend checks the account.
import { useState } from "react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { appStepAction, type PersonStep } from "@shared/person-step";
import { HARNESSES } from "@shared/harnesses";
import { catalogApp } from "@shared/integrations/compose";
import type { AppView } from "@shared/integrations/types";
import { useIntegrations } from "@/features/customize/api/integrations.queries";
import { signInNeedsThisComputer, useConnectFlow } from "@/features/customize/lib/useConnectFlow";
import { useAgentAuth } from "@/features/settings/api/settings.queries";
import {
  installLocalAgent,
  readLocalAgent,
  signInLocalAgent,
} from "@/features/settings/lib/local-agent-login";
import { chatLogin } from "@/features/settings/ui/sections/LoginCodeForm";
import { useGhSignIn } from "@/features/workspace/api";
import { openExternalPending, type PendingExternalWindow } from "@/platform/native/window";
import { call } from "@/platform/ws";
import { needsRemoteAuth } from "@/platform/ws/device-auth";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { uiActions } from "@/shared/stores/uiStore";
import { useSession } from "../context";
import { PersonStepCard, type PersonStepState } from "./PersonStepCard";

type Props<K extends PersonStep["step"] = PersonStep["step"]> = {
  step: Extract<PersonStep, { step: K }>;
  partId: string;
};

function useClick<K extends PersonStep["step"]>(
  { step, partId }: Props<K>,
  refresh: () => unknown
) {
  const { sessionId } = useSession();
  const [busy, setBusy] = useState(false);
  async function run(action?: () => unknown, tab?: PendingExternalWindow) {
    if (busy) return;
    setBusy(true);
    try {
      const { done } = await call(api.awaitStep, { sessionId, partId, step });
      if (done || !action) {
        tab?.cancel();
        await refresh();
      } else await action();
    } catch (error) {
      tab?.cancel();
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  function open(action: (tab: PendingExternalWindow) => unknown) {
    if (busy) return;
    const tab = openExternalPending();
    void run(() => action(tab), tab);
  }
  return { busy, run, open };
}

export function Step({ step, partId }: Props) {
  switch (step.step) {
    case "github":
      return <GitHubStep step={step} partId={partId} />;
    case "agent":
      return <AgentStep step={step} partId={partId} />;
    case "app":
      return <AppStep step={step} partId={partId} />;
  }
}

function GitHubStep(props: Props<"github">) {
  const login = useGhSignIn(undefined, { quiet: true });
  const status = login.ghStatus;
  const click = useClick(props, status.refetch);
  const gh = status.data;
  const failed = status.isError || gh?.checkFailed;
  function read(): PersonStepState {
    if (failed && !status.isFetching) return { status: "unknown" };
    if (!gh || failed) return { status: "checking" };
    if (gh.isAuthenticated) return { status: "done", as: gh.login ? `@${gh.login}` : undefined };
    if (!gh.isInstalled) return { status: "unavailable", why: "missing" };
    if (login.page) return { status: "doing", code: login.page.code };
    return { status: "todo", busy: click.busy || login.isPending };
  }
  function act() {
    if (failed) return void status.refetch();
    const page = login.page;
    click.open(page ? (tab) => tab.open(page.url) : login.mutate);
  }
  return <PersonStepCard step={props.step} name="GitHub" state={read()} onAction={act} />;
}

function AgentStep(props: Props<"agent">) {
  const { agent } = props.step;
  const auth = useAgentAuth();
  const click = useClick(props, auth.refetch);
  const local = readLocalAgent(auth, agent);
  const login = chatLogin(local, click.run);
  const page =
    local.status === "signed-out" ? (local.login?.url ?? local.login?.codeUrl) : undefined;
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
        return { status: "todo", way: "install", busy: click.busy };
      case "installing":
        return { status: "doing", install: { percent: local.percent } };
      case "not-installed":
        return { status: "unavailable", why: "missing" };
      case "signed-out":
        if (!page)
          return { status: "todo", way: login.auth ? undefined : "setup", busy: click.busy };
        if (!local.login?.userCode && !login.form && needsRemoteAuth())
          return { status: "unavailable", why: "other-computer" };
        return { status: "doing", code: local.login?.userCode };
    }
  }
  const state = read();
  function act() {
    if (state.status === "unknown") return void click.run();
    if (page) return click.open((tab) => tab.open(page));
    if (state.status === "todo" && state.way === "install")
      return void click.run(() => installLocalAgent(agent));
    const method = login.auth;
    if (method)
      return click.open((tab) =>
        signInLocalAgent(agent, method, { preferDeviceCode: needsRemoteAuth(), tab })
      );
    void click.run(() => uiActions.showAISettings("local"));
  }
  return (
    <>
      <PersonStepCard
        step={props.step}
        name={HARNESSES[agent].label}
        state={state}
        onAction={act}
      />
      {login.form}
    </>
  );
}

function AppStep(props: Props<"app">) {
  const enabled = useExperimentalFeature("experimental_customize");
  const { data, error, refetch, isLoading } = useIntegrations();
  const click = useClick(props, refetch);
  const view = data && catalogApp(data, props.step.app);
  if (!view && !error && !isLoading) return null;
  const action = view && appStepAction(view);
  if (enabled && !error && view && action === "connect")
    return <Connect step={props.step} view={view} click={click} />;
  function read(): PersonStepState {
    if (!enabled) return { status: "unavailable", why: "customize-off" };
    if (error) return { status: "unknown" };
    if (!view) return { status: "checking" };
    if (action === "unavailable") return { status: "unavailable", why: "soon" };
    if (action === "done") return { status: "done", as: view.connection?.label ?? undefined };
    const todo = { status: "todo", busy: click.busy } as const;
    if (view.readiness === "disabled") return { ...todo, way: "off" };
    if (view.readiness === "ready") return { ...todo, way: view.checkedAt ? "check" : "unchecked" };
    return { ...todo, way: "setup" };
  }
  return (
    <PersonStepCard
      step={props.step}
      name={view?.app.name ?? "App"}
      icon={view?.app.icon}
      state={read()}
      onAction={() => click.run(error ? undefined : () => uiActions.openCustomize(props.step.app))}
    />
  );
}

function Connect({
  step,
  view,
  click,
}: {
  step: Props<"app">["step"];
  view: AppView;
  click: ReturnType<typeof useClick>;
}) {
  const flow = useConnectFlow({ quiet: true });
  const url = flow.redirectUrl;
  let state: PersonStepState;
  if (signInNeedsThisComputer(view)) state = { status: "unavailable", why: "other-computer" };
  else if (url) state = { status: "doing" };
  else
    state = {
      status: "todo",
      way: view.readiness === "needs_reauth" ? "again" : undefined,
      busy: click.busy || flow.pending,
    };
  return (
    <PersonStepCard
      step={step}
      name={view.app.name}
      icon={view.app.icon}
      state={state}
      onAction={() => click.open((tab) => (url ? tab.open(url) : flow.start(view, undefined, tab)))}
    />
  );
}
