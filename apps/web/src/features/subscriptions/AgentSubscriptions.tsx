// Under an agent in Settings → AI Providers: how much of each of its subscriptions is used,
// the ones added beside the terminal's own login, and adding another.
import { useState } from "react";
import { Ellipsis, Plus } from "lucide-react";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES } from "@shared/harnesses";
import { api } from "@shared/api";
import { isTerminalLogin, planName, takesSeveral, type Subscription } from "@shared/subscriptions";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cancelLocalSignIn } from "@/features/settings/lib/local-agent-login";
import { LoginCodeForm } from "@/features/settings/ui/sections/LoginCodeForm";
import { MetaPill } from "@/features/settings/ui/sections/ProviderRow";
import { openExternal } from "@/platform/native/window";
import { call } from "@/platform/ws";
import { attempt, makeDefault, signInSubscription } from "./api";
import { UsageColumns } from "./UsageLine";

export function AgentSubscriptions({
  harness,
  subscriptions,
  ready,
  now,
}: {
  harness: AgentHarness;
  subscriptions: Subscription[];
  /** The agent's CLI is here, so another account can sign in. */
  ready: boolean;
  now: number;
}) {
  const [adding, setAdding] = useState(false);
  const several = subscriptions.length > 1;
  const canAdd = ready && takesSeveral(harness);
  // Alone, the terminal's login is the agent's own row above: only its usage is new here.
  const only = several ? undefined : subscriptions[0];
  if (!several && !canAdd && !only?.limits.length) return null;
  const signingIn = subscriptions.some((entry) => entry.state === "signing_in");
  return (
    <div className="space-y-3 pr-4 pb-3.5 pl-13">
      {only?.state === "ready" && <UsageColumns subscription={only} now={now} roomy />}
      {several && (
        <ul className="space-y-3.5" aria-label={`${HARNESSES[harness].label} subscriptions`}>
          {subscriptions.map((subscription) => (
            <SubscriptionRow key={subscription.id} subscription={subscription} now={now} />
          ))}
        </ul>
      )}
      {canAdd && (
        <Button
          variant="ghost"
          size="xs"
          className="text-text-secondary -ml-2 pointer-coarse:min-h-11"
          disabled={adding || signingIn}
          onClick={() => {
            setAdding(true);
            void signInSubscription({ harness }).finally(() => setAdding(false));
          }}
        >
          <Plus className="size-3" />
          Add subscription
        </Button>
      )}
    </div>
  );
}

function SubscriptionRow({ subscription, now }: { subscription: Subscription; now: number }) {
  const { id, name, email, state, login, isDefault } = subscription;
  const plan = planName(subscription);
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = (action: Promise<unknown>) => {
    setBusy(true);
    void action.finally(() => setBusy(false));
  };
  // The terminal's login is signed in and out on the agent's own row.
  const added = !isTerminalLogin(id);
  const url = login?.url ?? login?.codeUrl;
  return (
    <li>
      <div className="flex min-h-7 items-center gap-1.5">
        {renaming ? (
          <Rename
            name={name}
            onDone={(next) => {
              setRenaming(false);
              if (next) run(attempt(call(api.updateSubscription, { id, name: next })));
            }}
          />
        ) : (
          <span className="truncate text-sm font-medium">{name}</span>
        )}
        {plan && <MetaPill>{plan}</MetaPill>}
        {isDefault && <MetaPill tone="accent">Default</MetaPill>}
        <span className="text-text-muted min-w-0 flex-1 truncate text-xs">
          {state === "signing_in"
            ? "Waiting for sign-in…"
            : state === "signed_out"
              ? "Signed out"
              : email}
        </span>
        {added && state === "signed_out" && (
          <Button
            variant="outline"
            size="xs"
            className="pointer-coarse:min-h-11"
            disabled={busy}
            onClick={() => run(signInSubscription({ id }))}
          >
            Reconnect
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              disabled={busy}
              aria-label={`${name} options`}
              className="size-7 pointer-coarse:size-11"
            >
              <Ellipsis className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {state === "signing_in" ? (
              <>
                {url && (
                  <DropdownMenuItem onSelect={() => void openExternal(url)}>
                    Open sign-in page
                  </DropdownMenuItem>
                )}
                {login && (
                  <DropdownMenuItem onSelect={() => run(cancelLocalSignIn(login.loginId))}>
                    Cancel sign-in
                  </DropdownMenuItem>
                )}
              </>
            ) : (
              <>
                {!isDefault && state === "ready" && (
                  <DropdownMenuItem onSelect={() => run(makeDefault(id))}>
                    Use for new chats
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => setRenaming(true)}>Rename</DropdownMenuItem>
                {added && (
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => run(attempt(call(api.removeSubscription, { id })))}
                  >
                    Remove
                  </DropdownMenuItem>
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {login?.codeUrl && !login.url && (
        <div className="mt-2">
          <LoginCodeForm loginId={login.loginId} />
        </div>
      )}
      {state === "ready" && (
        <UsageColumns subscription={subscription} now={now} roomy className="mt-1" />
      )}
    </li>
  );
}

function Rename({ name, onDone }: { name: string; onDone: (next?: string) => void }) {
  const [value, setValue] = useState(name);
  const next = value.trim();
  const done = () => onDone(next && next !== name ? next : undefined);
  return (
    <Input
      autoFocus
      aria-label="Subscription name"
      value={value}
      maxLength={40}
      className="h-7 w-40 text-sm"
      onFocus={(event) => event.target.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={done}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") done();
        else if (event.key === "Escape") {
          event.stopPropagation();
          onDone();
        }
      }}
    />
  );
}
