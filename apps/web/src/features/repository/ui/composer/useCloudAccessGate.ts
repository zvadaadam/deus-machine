/**
 * useCloudAccessGate — the cloud-access gate behind the composer's Cloud toggle,
 * lifted out of CloudToggle so the toggle stays a toggle.
 *
 * Owns the whole "can this repo run in the cloud?" state machine in ONE place.
 * A single `intent` (the repo the user asked to run in the cloud) drives it:
 * - while the verdict is still loading the intent is HELD — cloud is NOT
 *   selected, so a fast toggle+submit can't create a doomed workspace before the
 *   verdict arrives;
 * - `ok` / `unknown` → select cloud;
 * - `needs_grant` → open the Grant modal (derived from intent + verdict).
 * App installs finish out-of-band on github.com with no callback, so while an
 * intent is live the access query re-checks on the window-focus event (see
 * useCloudRepoAccess) — event-driven, not a poll — and returning from GitHub
 * continues into cloud on its own. The intent is pinned to its repo, so
 * switching the picker mid-flow drops it rather than acting on the wrong repo,
 * and to its organization, so choosing another one asks again for that one. It
 * ends once that organization is known not to be ready and no setup is running
 * (`heldCloudIntent`), so it never turns the cloud on by itself later.
 */
import { useEffect, useState } from "react";
import { match } from "ts-pattern";
import { heldCloudIntent } from "../../lib/cloudControl";
import { useCloudRepoAccess } from "./useCloudRepoAccess";

export interface CloudAccessGate {
  /** True while the Grant modal should be shown. */
  grantOpen: boolean;
  /** `owner/name` the open modal is prompting for (for its copy). */
  slug: string | null;
  onOpenChange: (open: boolean) => void;
  /**
   * Call when the user flips the toggle. Returns true if it intercepted — the
   * caller must then NOT switch to cloud (the gate drives the transition once
   * the verdict resolves).
   */
  interceptCloud: (on: boolean) => boolean;
  /**
   * The composer's organization menu chose `organizationId` (set as the composer's
   * organization in the same event): go into the cloud there once its verdict is a go,
   * or ask for access. Always held, since the verdict read so far is the old one's.
   */
  requestCloud: (organizationId: string | null) => void;
}

export function useCloudAccessGate({
  repoId,
  organizationId = null,
  cloudReady,
  settingUp = false,
  location,
  onLocationChange,
}: {
  repoId: string | null | undefined;
  /** The organization the workspace would run in; the backend's default when null. */
  organizationId?: string | null;
  /** That organization is ready (or, with no list, the cloud available); undefined until known. */
  cloudReady: boolean | undefined;
  /** A cloud setup is running on this computer. */
  settingUp?: boolean;
  location: "local" | "cloud";
  onLocationChange: (location: "local" | "cloud") => void;
}): CloudAccessGate {
  const signedIn = cloudReady === true;
  // The cloud intent: the repo the user asked to run in the cloud. Non-null =
  // we're resolving it (holding, prompting, or continuing). Pinned to its repo
  // and organization so a mid-flow switch drops it rather than acting on the wrong one.
  // With no repo chosen (the organization menu only) it waits for the organization alone.
  const [intent, setIntent] = useState<{
    repoId: string | null;
    organizationId: string | null;
  } | null>(null);
  // Tracks dismissal independently of `location` so cloud-only projects (where
  // HomeView forces `location === "cloud"` via ignoreLocation) can dismiss the
  // Grant Access modal without an effect immediately re-opening it.
  const [dismissed, setDismissed] = useState<{
    repoId: string | null;
    organizationId: string | null;
  } | null>(null);
  const access = useCloudRepoAccess(repoId, {
    organizationId,
    enabled: signedIn,
    watch: intent !== null,
  });
  // A terminal fetch error (retries exhausted) is treated as "unknown" — a
  // failed access check must NOT strand the intent as forever-loading; it falls
  // through to the non-blocking path (select cloud), matching the resolver's
  // "never block on uncertainty" rule. The create-time safety net is the backstop.
  const status = access.isError ? "unknown" : access.data?.status;

  const isDismissedForCurrent =
    dismissed !== null &&
    dismissed.repoId === (repoId ?? null) &&
    dismissed.organizationId === organizationId;

  // Clear stale dismissal once the target changes or access succeeds (so a later
  // revocation can prompt again).
  if (dismissed !== null && (!isDismissedForCurrent || status === "ok" || status === "unknown")) {
    setDismissed(null);
  }

  // Resolve the intent as its verdict and readiness arrive (or drop it if the repo
  // or organization changed, or the organization is known not to be ready).
  useEffect(() => {
    if (!intent) return;
    if (intent.repoId !== (repoId ?? null) || intent.organizationId !== organizationId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- drop stale cloud intent when repo or organization changes
      setIntent(null);
      return;
    }
    match(heldCloudIntent({ forRepo: intent.repoId !== null, status, cloudReady, settingUp }))
      .with("go", () => {
        setIntent(null);
        onLocationChange("cloud"); // cloneable (App/public) or unknowable — allow
      })
      .with("end", () => setIntent(null))
      // needs_grant → grantOpen (below) shows the modal; undefined → still loading.
      .with("hold", () => undefined)
      .exhaustive();
  }, [intent, repoId, organizationId, status, cloudReady, settingUp, onLocationChange]);

  // Keep the invariant: location is "cloud" ONLY while the CURRENT repo's verdict
  // is a confirmed go (ok / unknown). Anything else with cloud selected — the
  // picker switched to an uncached repo (status undefined) or access was revoked
  // mid-session (needs_grant) — reverts to local and re-arms the intent (unless
  // the user already dismissed the prompt for this cloud-only repo/org), so a
  // stale cloud selection can't be submitted before the new verdict lands.
  useEffect(() => {
    if (
      signedIn &&
      location === "cloud" &&
      repoId &&
      status !== "ok" &&
      status !== "unknown" &&
      !isDismissedForCurrent
    ) {
      onLocationChange("local");
      // eslint-disable-next-line react-hooks/set-state-in-effect -- arm gate intent atomically when reverting unverified cloud location
      setIntent({ repoId, organizationId });
    }
  }, [signedIn, location, status, repoId, organizationId, isDismissedForCurrent, onLocationChange]);

  const grantOpen =
    intent !== null &&
    intent.repoId === (repoId ?? null) &&
    intent.organizationId === organizationId &&
    status === "needs_grant";

  return {
    grantOpen,
    slug: grantOpen ? (access.data?.slug ?? intent?.repoId ?? null) : null,
    onOpenChange: (open) => {
      if (!open) {
        setIntent(null);
        if (repoId) setDismissed({ repoId, organizationId });
      }
    },
    interceptCloud: (on) => {
      if (!on) {
        setIntent(null); // toggling off cancels any pending / grant intent
        return false;
      }
      if (!repoId) return false;
      // Only a resolved "go" verdict enables cloud immediately. needs_grant OR a
      // still-loading verdict HOLDS the intent (no premature cloud); the resolve
      // effect continues once the verdict arrives.
      if (status === "ok" || status === "unknown") return false;
      setDismissed(null);
      setIntent({ repoId, organizationId });
      return true;
    },
    requestCloud: (chosen) => {
      setDismissed(null);
      setIntent({ repoId: repoId ?? null, organizationId: chosen });
    },
  };
}
