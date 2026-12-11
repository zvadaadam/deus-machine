/**
 * ConnectPage -- the computers this Deus account can reach through the relay.
 *
 * A computer appears here once Deus on it is signed in to the same account
 * with Remote access on. Opening one goes to /s/{id}; same-account browsers
 * connect directly unless the computer requires a pairing code.
 */

import { useCallback, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Cloud, LogOut, Monitor, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatTimeAgo } from "@/shared/lib/formatters";
import { cn } from "@/shared/lib/utils";
import { machineFingerprint, removeMachine, type RemoteMachine } from "@/platform/ws/relay-access";
import { beginWebCloudLogin } from "@/features/session/cloud/webCloudDirectConfig";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { useRemoteMachines } from "@/shared/hooks/useRemoteMachines";
import { useDeusCloudSession } from "@/shared/hooks/useDeusCloudSession";
import { native } from "@/platform";

export function ConnectPage() {
  const navigate = useNavigate();
  const { account, machines, isLoading, isError, error, refetch } = useRemoteMachines();
  const session = useDeusCloudSession().data;
  const [confirming, setConfirming] = useState<RemoteMachine | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const confirmRemove = useCallback(async () => {
    if (!account || !confirming) return;
    const machine = confirming;
    setRemoving(machine.id);
    try {
      await removeMachine(account, machine.id);
      setConfirming((cur) => (cur?.id === machine.id ? null : cur));
      await refetch();
      toast.success(`Removed "${machine.name}"`);
    } catch {
      toast.error("Couldn't remove the computer. Try again.");
    } finally {
      setRemoving(null);
    }
  }, [account, confirming, refetch]);

  const handleSignOut = useCallback(async () => {
    setSigningOut(true);
    try {
      await native.deusCloud.signOut();
    } finally {
      setSigningOut(false);
    }
  }, []);

  const identityLabel = session?.signedIn
    ? (session.accountEmail ?? session.accountName ?? null)
    : null;

  return (
    <div className="bg-background flex min-h-dvh items-center justify-center p-4 sm:p-6">
      <div className="border-border-subtle bg-bg-surface/90 w-full max-w-[400px] space-y-6 rounded-2xl border px-6 py-8 shadow-sm sm:px-7">
        <div className="flex flex-col items-center gap-4 text-center">
          <div className="border-border-subtle bg-muted/70 flex size-11 items-center justify-center rounded-xl border shadow-xs">
            <Monitor className="text-foreground/85 size-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-foreground text-xl font-semibold tracking-tight">Your computers</h1>
            <p className="text-muted-foreground max-w-[316px] text-sm leading-relaxed">
              {account
                ? "Computers signed in to this Deus account with Remote access on."
                : "Sign in with the Deus account your computer uses."}
            </p>
          </div>
        </div>

        {!account ? (
          <Button className="h-10 w-full" onClick={() => beginWebCloudLogin("/connect")}>
            Continue with Deus
          </Button>
        ) : isLoading ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1].map((row) => (
              <div key={row} className="bg-muted/40 h-14 animate-pulse rounded-xl" />
            ))}
          </div>
        ) : isError ? (
          <div className="space-y-3 text-center">
            <p className="text-destructive text-sm" role="alert">
              {error instanceof Error ? error.message : "Couldn't load your computers."}
            </p>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        ) : machines.length === 0 ? (
          <p className="text-muted-foreground border-border-subtle/70 bg-muted/25 rounded-xl border px-4 py-3.5 text-center text-sm leading-relaxed">
            No computers yet. In Deus on your computer, open Settings → Remote access and turn it
            on.
          </p>
        ) : (
          <ul className="space-y-2">
            {machines.map((machine) => (
              <li
                key={machine.id}
                className="border-border-subtle/70 bg-muted/25 hover:bg-muted/50 flex items-center gap-1 rounded-xl border pr-2 transition-colors"
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-3 px-3.5 py-2.5 text-left"
                  onClick={() => navigate({ to: "/s/$serverId", params: { serverId: machine.id } })}
                >
                  <span className="border-border-subtle/70 bg-bg-surface relative flex size-8 shrink-0 items-center justify-center rounded-lg border">
                    <Monitor className="text-muted-foreground size-4" />
                    {machine.online !== null && (
                      <span
                        data-slot="connect-machine-dot"
                        data-online={machine.online ? "true" : "false"}
                        className={cn(
                          "ring-bg-surface absolute -right-1 -bottom-0.5 size-2.5 rounded-full ring-2",
                          machine.online ? "bg-success" : "bg-text-muted/40"
                        )}
                      />
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{machine.name}</span>
                    <span className="text-muted-foreground block text-xs">
                      {machine.online === true
                        ? "Online"
                        : machine.online === false
                          ? machine.last_seen_at
                            ? `Offline · Last seen ${formatTimeAgo(machine.last_seen_at)}`
                            : "Offline"
                          : machine.last_seen_at
                            ? `Connected ${formatTimeAgo(machine.last_seen_at)}`
                            : "Not connected yet"}
                      <span className="font-mono"> · {machineFingerprint(machine.id)}</span>
                    </span>
                  </span>
                </button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => setConfirming(machine)}
                  disabled={removing === machine.id}
                  title={`Remove ${machine.name}`}
                  aria-label={`Remove ${machine.name}`}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="border-border-subtle/70 flex flex-col items-center gap-3 border-t pt-4">
          {servesCloudAtRoot() && (
            <Link
              to="/"
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium transition-colors"
            >
              <Cloud className="size-3.5" />
              Open Deus Cloud
            </Link>
          )}
          {account && (
            <div className="text-text-muted flex items-center gap-2 text-xs">
              {identityLabel && <span className="max-w-[220px] truncate">{identityLabel}</span>}
              {identityLabel && <span aria-hidden>·</span>}
              <button
                type="button"
                disabled={signingOut}
                onClick={() => void handleSignOut()}
                className="hover:text-foreground inline-flex items-center gap-1 transition-colors"
              >
                <LogOut className="size-3" />
                Sign out
              </button>
            </div>
          )}
        </div>
      </div>

      <Dialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Remove computer?</DialogTitle>
            <DialogDescription>
              {confirming ? confirming.name : "This computer"} will be disconnected from your Deus
              account. You can add it again anytime from Settings → Remote access on that computer.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => void confirmRemove()}
              disabled={removing !== null}
            >
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
