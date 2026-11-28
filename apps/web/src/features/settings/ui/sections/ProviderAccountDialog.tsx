import { useEffect, useRef, useState, type ReactElement } from "react";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { match, P } from "ts-pattern";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type {
  ProviderAccount,
  ProviderAuthMethod,
  ProviderDefinition,
  ProviderLogin,
  ProviderLoginOptions,
} from "@shared/types/provider-account";
import {
  cancelProviderAccountLogin,
  captureProviderAccountTransport,
  saveProviderAccountSecret,
  startProviderAccountLogin,
  waitForProviderAccountLogin,
  type ProviderAccountTransport,
} from "../../api/provider-accounts.service";
import { SegmentedControl } from "./SegmentedControl";

type ConnectionState =
  | { stage: "idle" }
  | { stage: "starting" | "saving" }
  | { stage: "waiting"; login: ProviderLogin }
  | { stage: "error"; message: string; retry?: ProviderLoginOptions };

type PendingOperation =
  | {
      kind: "login";
      controller: AbortController;
      cancelled: boolean;
      loginId?: string;
      transport?: ProviderAccountTransport;
    }
  | {
      kind: "save";
      controller: AbortController;
    };

export type ProviderAccountModalMode =
  | { kind: "add" }
  | { kind: "replace"; account: ProviderAccount };

export function ProviderAccountDialog({
  provider,
  mode,
  returnFocus,
  onClose,
  onConnected,
}: {
  provider: ProviderDefinition;
  mode: ProviderAccountModalMode;
  returnFocus?: () => void;
  onClose: () => void;
  onConnected: () => Promise<void>;
}): ReactElement {
  const replacingAccount = mode.kind === "replace" ? mode.account : undefined;
  const subscriptionName = provider.subscriptionName ?? provider.name;
  const tokenSetup = provider.subscriptionTokenSetup;
  const startsDeviceLoginImmediately =
    replacingAccount?.authMethod === "subscription" && !tokenSetup;
  const defaultMethod: ProviderAuthMethod = replacingAccount
    ? replacingAccount.authMethod
    : provider.authMethods.includes("subscription")
      ? "subscription"
      : "api_key";

  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState("");
  const [method, setMethod] = useState<ProviderAuthMethod>(defaultMethod);
  const [connection, setConnection] = useState<ConnectionState>(() =>
    startsDeviceLoginImmediately ? { stage: "starting" } : { stage: "idle" }
  );
  const pending = useRef<PendingOperation | null>(null);
  const mounted = useRef(true);
  const secretInput = useRef<HTMLInputElement>(null);

  const readsSecret = method === "api_key" || Boolean(tokenSetup);
  const secretLabel = method === "api_key" ? "API key" : "subscription token";
  const saving = connection.stage === "saving";
  const busy = saving || connection.stage === "starting" || connection.stage === "waiting";

  const cancelPending = async () => {
    const current = pending.current;
    pending.current = null;
    if (!current) return;
    current.controller.abort();
    if (current.kind !== "login") return;
    current.cancelled = true;
    if (current.loginId) {
      try {
        await cancelProviderAccountLogin(current.loginId, current.transport);
      } catch (error) {
        if (mounted.current) {
          toast.error(
            error instanceof Error
              ? error.message
              : "Couldn't cancel sign-in. The code will expire automatically."
          );
        }
      }
    }
  };

  const startLogin = async (options: ProviderLoginOptions) => {
    if (pending.current) return;
    const current: PendingOperation = {
      kind: "login",
      controller: new AbortController(),
      cancelled: false,
    };
    pending.current = current;
    setConnection({ stage: "starting" });
    try {
      const transport = await captureProviderAccountTransport();
      if (current.cancelled) return;
      current.transport = transport;
      // Do not pass the user-cancel signal to POST /logins: aborting it discards the
      // loginId while the server may have already started the login. Instead, if the user
      // cancels while starting, cancel the returned loginId with the originating transport.
      const login = await startProviderAccountLogin(options, undefined, transport);
      if (current.cancelled) {
        void cancelProviderAccountLogin(login.loginId, transport).catch(() => {});
        return;
      }
      current.loginId = login.loginId;
      setConnection({ stage: "waiting", login });
      await waitForProviderAccountLogin(login.loginId, current.controller.signal, transport);
      if (current.cancelled || current.controller.signal.aborted) return;
      await onConnected();
      if (mounted.current) {
        toast.success(`${provider.name} account connected`);
        onClose();
      }
    } catch (error) {
      if (!current.cancelled && !current.controller.signal.aborted && mounted.current) {
        setConnection({
          stage: "error",
          message: error instanceof Error ? error.message : "Sign-in failed.",
          retry: options,
        });
      }
    } finally {
      if (pending.current === current) pending.current = null;
    }
  };

  const saveSecret = async () => {
    if (pending.current || !secret.trim()) return;
    const value = secret.trim();
    setSecret("");
    const current: PendingOperation = { kind: "save", controller: new AbortController() };
    pending.current = current;
    setConnection({ stage: "saving" });
    try {
      // A direct request keeps secret-bearing variables out of Query's mutation cache.
      await saveProviderAccountSecret(
        {
          provider: provider.id,
          authMethod: method,
          secret: value,
          ...(!replacingAccount && label.trim() ? { label: label.trim() } : {}),
          ...(replacingAccount ? { replaceAccountId: replacingAccount.id } : {}),
        },
        current.controller.signal
      );
      if (current.controller.signal.aborted) return;
      await onConnected();
      if (mounted.current) {
        toast.success(`${provider.name} ${secretLabel} connected`);
        onClose();
      }
    } catch (error) {
      if (!current.controller.signal.aborted && mounted.current) {
        setConnection({
          stage: "error",
          message: error instanceof Error ? error.message : "Couldn't save the credential.",
        });
      }
    } finally {
      if (pending.current === current) pending.current = null;
    }
  };

  useEffect(() => {
    mounted.current = true;
    // Defer the initial device-login request by a microtask so React StrictMode's
    // synchronous mount → cleanup → remount never starts a duplicate server login.
    let startCancelled = false;
    if (startsDeviceLoginImmediately && replacingAccount) {
      queueMicrotask(() => {
        if (!startCancelled && mounted.current) {
          void startLogin({
            provider: provider.id,
            replaceAccountId: replacingAccount.id,
          });
        }
      });
    }
    return () => {
      startCancelled = true;
      mounted.current = false;
      const current = pending.current;
      pending.current = null;
      if (!current) return;
      current.controller.abort();
      if (current.kind === "login") current.cancelled = true;
      // If a login was already waiting, do not cancel with a potentially new identity on
      // unmount; only abort the event stream. An in-flight POST /logins cancels with its
      // captured originating transport when it resolves above.
    };
    // Run once for this dialog instance (caller keys by mode).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClose = () => {
    if (saving) return;
    setSecret("");
    void cancelPending();
    onClose();
  };

  const title = replacingAccount
    ? startsDeviceLoginImmediately
      ? `Reconnect ${provider.name}`
      : `Replace ${secretLabel}`
    : `Connect ${provider.name}`;

  const description = replacingAccount
    ? `Update credentials for ${replacingAccount.label}.`
    : "Saved to Deus Cloud. Does not change your local CLI login.";

  let submitLabel = `Connect ${subscriptionName}`;
  if (method === "api_key") {
    submitLabel = replacingAccount ? "Save replacement key" : "Add API key";
  } else if (replacingAccount && readsSecret) {
    submitLabel = "Save replacement token";
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) handleClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"
        showCloseButton={!saving}
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (saving) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          if (replacingAccount && readsSecret) {
            event.preventDefault();
            secretInput.current?.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocus) {
            event.preventDefault();
            returnFocus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {match(connection)
          .with({ stage: "waiting" }, ({ login }) => (
            <ProviderDeviceLogin provider={provider} login={login} onCancel={handleClose} />
          ))
          .with({ stage: P.union("starting", "saving") }, ({ stage }) => (
            <div className="flex items-center justify-between gap-3 py-4">
              <p role="status" className="text-text-muted flex items-center gap-2 text-sm">
                <Loader2 className="size-4 animate-spin" />
                {stage === "starting" ? "Preparing sign-in…" : `Validating ${secretLabel}…`}
              </p>
              {stage === "starting" && (
                <Button size="sm" variant="ghost" onClick={handleClose}>
                  Cancel
                </Button>
              )}
            </div>
          ))
          .with({ stage: P.union("idle", "error") }, (state) =>
            startsDeviceLoginImmediately && replacingAccount ? (
              <div className="space-y-4">
                {state.stage === "error" && (
                  <div
                    role="alert"
                    className="border-destructive/30 bg-destructive-tint rounded-lg border p-3"
                  >
                    <p className="text-accent-red-muted text-sm">{state.message}</p>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <Button type="button" size="sm" variant="ghost" onClick={handleClose}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      void startLogin(
                        state.stage === "error" && state.retry
                          ? state.retry
                          : { provider: provider.id, replaceAccountId: replacingAccount.id }
                      )
                    }
                  >
                    Try again
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {state.stage === "error" && (
                  <div
                    role="alert"
                    className="border-destructive/30 bg-destructive-tint space-y-2 rounded-lg border p-3"
                  >
                    <p className="text-accent-red-muted text-sm">{state.message}</p>
                    {state.retry && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          if (state.retry) void startLogin(state.retry);
                        }}
                      >
                        Try again
                      </Button>
                    )}
                  </div>
                )}
                <form
                  className="space-y-3.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!provider.authMethods.includes(method)) return;
                    if (readsSecret) void saveSecret();
                    else
                      void startLogin({
                        provider: provider.id,
                        ...(replacingAccount
                          ? { replaceAccountId: replacingAccount.id }
                          : label.trim()
                            ? { label: label.trim() }
                            : {}),
                      });
                  }}
                >
                  {!replacingAccount && provider.authMethods.length > 1 && (
                    <SegmentedControl
                      mode="group"
                      size="sm"
                      label={`${provider.name} connection method`}
                      value={method}
                      disabled={busy}
                      onValueChange={(next) => {
                        setMethod(next);
                        setSecret("");
                        setConnection({ stage: "idle" });
                      }}
                      options={provider.authMethods.map((option) => ({
                        value: option,
                        label:
                          option === "api_key" ? "API key" : `${subscriptionName} subscription`,
                      }))}
                    />
                  )}

                  {!replacingAccount && (
                    <div className="grid gap-1.5">
                      <Label htmlFor={`account-name-${provider.id}`} className="text-xs">
                        Account name <span className="text-text-muted font-normal">(optional)</span>
                      </Label>
                      <Input
                        id={`account-name-${provider.id}`}
                        aria-label={`${provider.name} account name`}
                        placeholder="e.g. Personal or Work"
                        maxLength={80}
                        value={label}
                        onChange={(event) => setLabel(event.target.value)}
                        disabled={busy}
                      />
                    </div>
                  )}

                  {method === "subscription" && tokenSetup && (
                    <div className="space-y-2">
                      <p className="text-text-muted text-xs leading-relaxed">
                        {provider.subscriptionInstructions}
                      </p>
                      <div className="border-border-subtle bg-bg-muted flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                        <code className="text-text-primary truncate text-xs font-medium">
                          {tokenSetup.command}
                        </code>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label="Copy setup command"
                          onClick={() =>
                            void navigator.clipboard.writeText(tokenSetup.command).then(
                              () => toast.success("Command copied"),
                              () =>
                                toast.error(
                                  "Couldn't copy. Select the command and copy it manually."
                                )
                            )
                          }
                        >
                          <Copy className="size-3.5" />
                        </Button>
                      </div>
                      <a
                        className="text-text-muted hover:text-foreground inline-flex items-center gap-1 text-xs underline underline-offset-2"
                        href={tokenSetup.documentationUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Setup instructions
                        <ExternalLink className="size-3" />
                      </a>
                    </div>
                  )}

                  {readsSecret && (
                    <div className="grid gap-1.5">
                      <Label
                        htmlFor={`account-secret-${provider.id}`}
                        className="text-xs capitalize"
                      >
                        {secretLabel}
                      </Label>
                      <Input
                        id={`account-secret-${provider.id}`}
                        ref={secretInput}
                        aria-label={`${provider.name} ${secretLabel}`}
                        type="password"
                        autoComplete="off"
                        placeholder={`Paste ${secretLabel}`}
                        value={secret}
                        onChange={(event) => setSecret(event.target.value)}
                        disabled={busy}
                      />
                      <p className="text-text-muted text-xs">
                        {method === "api_key"
                          ? `API usage is billed by ${provider.vendor}.`
                          : `Uses your ${subscriptionName} subscription.`}{" "}
                        Saved credentials are encrypted and are never shown again.
                      </p>
                    </div>
                  )}

                  <div className="flex justify-end gap-2 pt-1">
                    <Button type="button" size="sm" variant="ghost" onClick={handleClose}>
                      {replacingAccount ? "Cancel replacement" : "Cancel"}
                    </Button>
                    <Button
                      size="sm"
                      type="submit"
                      disabled={
                        busy ||
                        !provider.authMethods.includes(method) ||
                        (readsSecret && !secret.trim())
                      }
                    >
                      {submitLabel}
                    </Button>
                  </div>
                </form>
              </div>
            )
          )
          .exhaustive()}
      </DialogContent>
    </Dialog>
  );
}

function ProviderDeviceLogin({
  provider,
  login,
  onCancel,
}: {
  provider: ProviderDefinition;
  login: ProviderLogin;
  onCancel: () => void;
}): ReactElement {
  const name = provider.subscriptionName ?? provider.name;
  return (
    <div className="space-y-4">
      <p className="text-text-muted text-sm">
        Open {name} and enter this one-time code.
        {provider.subscriptionInstructions && ` ${provider.subscriptionInstructions}`}
      </p>
      <div className="border-border-subtle bg-bg-muted/60 space-y-3 rounded-xl border p-4 text-center">
        <p className="text-text-muted text-[11px] font-medium tracking-wider uppercase">
          One-time code
        </p>
        <code className="text-text-primary block text-xl font-semibold tracking-[0.16em]">
          {login.userCode}
        </code>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button
            size="sm"
            variant="outline"
            aria-label="Copy sign-in code"
            onClick={() =>
              void navigator.clipboard.writeText(login.userCode).then(
                () => toast.success("Code copied"),
                () => toast.error("Couldn't copy. Select the code and copy it manually.")
              )
            }
          >
            <Copy className="size-3.5" />
            Copy code
          </Button>
          <Button size="sm" asChild>
            <a href={login.verificationUrl} target="_blank" rel="noopener noreferrer">
              Open {name} <ExternalLink className="size-3.5" />
            </a>
          </Button>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <p role="status" className="text-text-muted flex items-center gap-2 text-xs">
          <Loader2 className="size-3.5 animate-spin" />
          Waiting for approval · expires at{" "}
          {new Date(login.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
        </p>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
