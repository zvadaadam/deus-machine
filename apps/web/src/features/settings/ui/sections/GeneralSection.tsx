import { useState, useEffect } from "react";
import { match } from "ts-pattern";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { RotateCcw, Loader2, RefreshCw, CheckCircle2, AlertCircle, Download } from "lucide-react";
import { useUIStore } from "@/shared/stores/uiStore";
import { capabilities } from "@/platform";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { releaseUrl, useUpdateContext } from "@/features/updates";
import { CHAT_VIEWS, chatView } from "../../lib/chatView";
import type { GeneralSectionProps } from "./types";

export function GeneralSection({ settings, saveSetting, theme, setTheme }: GeneralSectionProps) {
  const closeSettings = useUIStore((s) => s.closeSettings);
  const updateCtx = useUpdateContext();
  const [currentVersion, setCurrentVersion] = useState<string>(__APP_VERSION__);
  const [manualCheck, setManualCheck] = useState<"idle" | "checking" | "up-to-date">("idle");
  const update = updateCtx?.state;
  const isChecking = manualCheck === "checking" || update?.stage === "checking";

  useEffect(() => {
    if (window.electronAPI) {
      window.electronAPI
        .getAppVersion()
        .then(setCurrentVersion)
        .catch(() => {
          /* Expected: electronAPI may exist but getAppVersion can fail in non-Electron environments */
        });
    }
  }, []);

  useEffect(() => {
    if (manualCheck !== "up-to-date") return;
    const timer = setTimeout(() => setManualCheck("idle"), 3000);
    return () => clearTimeout(timer);
  }, [manualCheck]);

  async function handleCheckForUpdates() {
    if (!updateCtx) return;
    setManualCheck("checking");
    const result = await updateCtx.check();
    setManualCheck(result?.supported && !result.available ? "up-to-date" : "idle");
  }

  return (
    <FieldGroup className="gap-5">
      <div>
        <h3 className="text-base font-semibold">General</h3>
        <p className="text-muted-foreground mt-1 text-sm">Appearance and display preferences.</p>
      </div>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="theme">Theme</FieldLabel>
          <FieldDescription>Choose how Deus looks on this device.</FieldDescription>
        </FieldContent>
        <Select
          value={theme}
          onValueChange={(value: "light" | "dark" | "system") => setTheme(value)}
        >
          <SelectTrigger id="theme" className="min-w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="light">Light</SelectItem>
            <SelectItem value="dark">Dark</SelectItem>
            <SelectItem value="system">System</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {!isCloudDirectWebMode() && (
        <>
          <Separator />
          <Field orientation="responsive">
            <FieldContent>
              <FieldLabel htmlFor="diff-view">Diff view mode</FieldLabel>
              <FieldDescription>How file changes appear in the diff viewer.</FieldDescription>
            </FieldContent>
            <Select
              value={settings.diff_view_mode ?? "unified"}
              onValueChange={(value) => saveSetting("diff_view_mode", value)}
            >
              <SelectTrigger id="diff-view" className="min-w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unified">Unified</SelectItem>
                <SelectItem value="split">Split</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </>
      )}
      <Separator />
      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="chat-view">Chat view</FieldLabel>
          <FieldDescription>
            Read messages with the work folded, or follow the full run.
          </FieldDescription>
        </FieldContent>
        <Select
          value={chatView(settings)}
          onValueChange={(value) => saveSetting("chat_view", value)}
        >
          <SelectTrigger id="chat-view" className="min-w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CHAT_VIEWS.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {/* Replay onboarding — desktop only (requires Electron window effects) */}
      {capabilities.nativeOnboarding && (
        <>
          <Separator />
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label className="text-sm">Onboarding</Label>
              <p className="text-muted-foreground text-sm">Replay the setup walkthrough.</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                const ok = await saveSetting("onboarding_completed", false);
                if (ok) closeSettings();
              }}
            >
              <RotateCcw className="mr-1.5 size-3.5" />
              Replay
            </Button>
          </div>
        </>
      )}

      {/* Updates — desktop only */}
      {capabilities.autoUpdate && (
        <>
          <Separator />

          <div className="space-y-2">
            <Label className="text-sm">Version</Label>
            <p className="text-foreground flex items-center gap-2 font-mono text-base">
              {currentVersion ? `v${currentVersion}` : "Loading..."}
              {import.meta.env.DEV && (
                <span className="bg-warning/15 text-warning rounded px-1.5 py-0.5 text-xs font-semibold">
                  DEV
                </span>
              )}
            </p>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <Label className="text-sm">Check for updates</Label>
              {update && update.stage !== "error" && (
                <p className="text-muted-foreground text-sm">
                  {update.stage === "unsupported"
                    ? update.reason
                    : "Updates download automatically in the background."}
                </p>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCheckForUpdates}
              disabled={
                !update ||
                isChecking ||
                update.stage === "downloading" ||
                update.stage === "unsupported"
              }
            >
              {isChecking ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 size-3.5" />
              )}
              {isChecking ? "Checking..." : "Check now"}
            </Button>
          </div>

          {update &&
            match(update)
              .with({ stage: "ready" }, (state) => (
                <div className="bg-primary/5 border-primary/20 flex items-center justify-between gap-4 rounded-lg border p-3">
                  <div className="flex items-center gap-2">
                    <Download className="text-primary size-4" />
                    <span className="text-sm">
                      Update <span className="font-semibold">v{state.version}</span> is ready
                    </span>
                  </div>
                  <Button size="sm" onClick={() => void updateCtx.install()}>
                    Restart to update
                  </Button>
                </div>
              ))
              .with({ stage: "downloading" }, () => (
                <div className="text-muted-foreground flex items-center gap-2 text-sm">
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>Downloading update...</span>
                </div>
              ))
              .with({ stage: "error" }, (state) => (
                <div className="text-destructive flex items-center gap-2 text-sm">
                  <AlertCircle className="size-3.5" />
                  <span title={state.error}>
                    {state.version ? (
                      <>
                        Update v{state.version} couldn't be installed.{" "}
                        <a
                          className="underline"
                          href={releaseUrl(state.version)}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Download it from GitHub
                        </a>
                        .
                      </>
                    ) : (
                      "Couldn't get the latest update. Deus will try again."
                    )}
                  </span>
                </div>
              ))
              .with({ stage: "idle" }, { stage: "checking" }, { stage: "unsupported" }, () => null)
              .exhaustive()}

          {manualCheck === "up-to-date" && (
            <div className="text-muted-foreground flex items-center gap-2 text-sm">
              <CheckCircle2 className="text-success size-3.5" />
              <span>You're on the latest version.</span>
            </div>
          )}
        </>
      )}
    </FieldGroup>
  );
}
