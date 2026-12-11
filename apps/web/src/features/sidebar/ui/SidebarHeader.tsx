import { useState } from "react";
import { match } from "ts-pattern";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Monitor,
  PanelLeftClose,
  Settings,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import { SidebarHeader as SidebarHeaderUI, useSidebar } from "@/components/ui/sidebar";
import { ProfileAvatar } from "./ProfileAvatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { capabilities } from "@/platform/capabilities";
import { getServerIdFromUrl, isRelayMode } from "@/shared/config/backend.config";
import { isCloudDirectWebMode, servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { useDeusCloudSession } from "@/shared/hooks/useDeusCloudSession";
import { useRemoteMachines, type RemoteMachineWithStatus } from "@/shared/hooks/useRemoteMachines";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { formatTimeAgo } from "@/shared/lib/formatters";
import { machineLastSeenIso, partitionRemoteMachines } from "@/shared/lib/remoteMachines";
import { useComputerName } from "@/features/settings/api/auth.queries";
import { cn } from "@/shared/lib/utils";
import {
  activityElsewhere,
  CLOUD_LABEL,
  organizationRowHint,
  rowSwitches,
  THIS_COMPUTER,
  type PlaceActivity,
  type PlaceRow,
} from "../lib/location";
import { useSidebarStore } from "../store/sidebarStore";
import { OrganizationTile } from "./OrganizationTile";
import type { SidebarHeaderProps, SidebarProfile } from "../model/types";

function CloudGlyph({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "bg-muted text-text-secondary flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
        className
      )}
    >
      <Cloud className="size-3.5" />
    </span>
  );
}

/**
 * SidebarHeader — where this window's workspaces run.
 *
 * The trigger names the window's place (this computer, an organization, or the one
 * cloud); the menu always renders two stable sections — `Computers` then `Cloud` —
 * across Desktop, Web Relay, and Hosted Web, followed by Settings.
 */
export function SidebarHeader({
  profile,
  places,
  onOpenSettings,
  onToggleSidebar,
  isExpanded,
}: SidebarHeaderProps) {
  const { isMobile, setOpenMobile } = useSidebar();
  const [offlineExpanded, setOfflineExpanded] = useState(false);

  const localRow = places.rows.find((row) => row.kind === "local");
  const cloudRows = places.rows.filter((row) => row.kind !== "local");
  const computerName = useComputerName(Boolean(localRow)).data;

  const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
  const modKey = isMac ? "⌘" : "Ctrl+";
  const toggleTitle = `${isExpanded ? "Collapse" : "Expand"} sidebar (${modKey}B)`;
  const localLabel = computerName || (capabilities.isDesktop ? "This Mac" : "This computer");
  const here = places.rows.find((row) => row.key === places.current);
  const label = here ? rowLabel(here, localLabel) : CLOUD_LABEL;
  // Work the sidebar does not list: a place other than this one has it.
  const elsewhere = activityElsewhere(places.activity, places.current);
  const hereMark = placeMark(here);
  const showLocalOnlineDot = !capabilities.isDesktop && isRelayMode();

  function handleOpenChange(open: boolean) {
    if (!open) setOfflineExpanded(false);
  }

  function handleChoose(row: PlaceRow) {
    if (isMobile && rowSwitches(row)) setOpenMobile(false);
    places.choose(row);
  }

  return (
    <SidebarHeaderUI className="drag-region flex-row items-center justify-between gap-1 px-1.5 py-1.5">
      <DropdownMenu onOpenChange={handleOpenChange}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${spoken(label, hereMark?.words)}, switch where workspaces run`}
            className="control-interaction hover:bg-foreground/[0.04] data-[state=open]:bg-foreground/[0.04] flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 outline-none"
          >
            <span className="relative flex shrink-0">
              <RowGlyph row={here} label={label} profile={profile} />
              {elsewhere && (
                <ActivityDot
                  activity={elsewhere}
                  className="ring-sidebar absolute -top-0.5 -right-0.5 ring-2"
                />
              )}
            </span>
            {isExpanded && (
              <>
                <span className="text-text-primary truncate text-sm font-medium">{label}</span>
                <PlaceMarkIcon mark={hereMark} />
                <ChevronDown className="text-text-muted size-3.5 shrink-0" />
              </>
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          <AccountEmail />
          <DropdownMenuLabel className="text-text-muted px-2 py-1 text-xs font-normal">
            Computers
          </DropdownMenuLabel>
          {localRow && (
            <PlaceItem
              key={localRow.key}
              row={localRow}
              label={localLabel}
              current={localRow.key === places.current && rowSwitches(localRow)}
              activity={places.activity[localRow.key] ?? null}
              profile={profile}
              showShortcut={isMac}
              showOnlineDot={showLocalOnlineDot}
              onChoose={handleChoose}
            />
          )}
          {!capabilities.isDesktop && (
            <WebRemoteComputersItems
              hasLocalRow={Boolean(localRow)}
              offlineExpanded={offlineExpanded}
              onToggleOffline={() => setOfflineExpanded((prev) => !prev)}
              onNavigate={() => isMobile && setOpenMobile(false)}
            />
          )}
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-text-muted px-2 py-1 text-xs font-normal">
            Cloud
          </DropdownMenuLabel>
          {cloudRows.map((row) => (
            <PlaceItem
              key={row.key}
              row={row}
              label={rowLabel(row, localLabel)}
              current={row.key === places.current && rowSwitches(row)}
              activity={places.activity[row.key] ?? null}
              profile={profile}
              showShortcut={isMac}
              onChoose={handleChoose}
            />
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onOpenSettings}>
            <Settings />
            Settings
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <button
        type="button"
        onClick={onToggleSidebar}
        aria-label={isExpanded ? "Collapse sidebar" : "Expand sidebar"}
        title={!isMobile ? toggleTitle : undefined}
        className={cn(
          "control-interaction text-text-muted hover:text-text-tertiary hover:bg-foreground/[0.04] flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
          !isExpanded && "opacity-60"
        )}
      >
        <PanelLeftClose className="h-[18px] w-[18px]" />
      </button>
    </SidebarHeaderUI>
  );
}

function rowLabel(row: PlaceRow, localLabel: string): string {
  return match(row)
    .with({ kind: "local" }, () => localLabel)
    .with({ kind: "cloud" }, () => CLOUD_LABEL)
    .with({ kind: "organization" }, (org) => org.name || CLOUD_LABEL)
    .exhaustive();
}

/**
 * What kind of place the closed trigger represents: this computer, or an
 * organization in the cloud. Inside the open dropdown, the `Computers` and
 * `Cloud` section labels carry that context so rows stay uncluttered.
 */
interface PlaceMark {
  Icon: LucideIcon;
  /** The mark in words, for accessible names. */
  words: string;
}

function placeMark(row: PlaceRow | undefined): PlaceMark | null {
  if (!row) return null;
  return match(row)
    .with({ kind: "local" }, (): PlaceMark => ({ Icon: Monitor, words: "this computer" }))
    .with({ kind: "cloud" }, () => null)
    .with({ kind: "organization" }, (): PlaceMark => ({ Icon: Cloud, words: "cloud" }))
    .exhaustive();
}

function PlaceMarkIcon({ mark }: { mark: PlaceMark | null }) {
  if (!mark) return null;
  return (
    <mark.Icon data-slot="place-mark" aria-hidden className="text-text-muted size-3 shrink-0" />
  );
}

/**
 * An accessible name of words joined by commas. It is an `aria-label`, not hidden text,
 * so a row's `innerText` stays the words it shows.
 */
function spoken(...words: (string | null | undefined)[]): string {
  return words.filter(Boolean).join(", ");
}

function RowGlyph({
  row,
  label,
  profile,
  className,
}: {
  row: PlaceRow | undefined;
  label: string;
  profile?: SidebarProfile;
  className?: string;
}) {
  if (!row || row.kind === "cloud") return <CloudGlyph className={className} />;
  if (row.kind === "organization") return <OrganizationTile name={label} className={className} />;
  return <ProfileAvatar profile={profile} label={label} className={className} />;
}

/** What a row that cannot switch yet says; choosing it does that (useWindowPlace). */
function rowHint(row: PlaceRow): string | null {
  return match(row)
    .with({ kind: "local" }, () => null)
    .with({ kind: "cloud" }, (cloud) =>
      match(cloud.state)
        .with("ready", () => null)
        .with("unavailable", () => "Not signed in")
        .with("signing-in", () => "Signing in…")
        .with("setting-up", () => "Setting up…")
        .with("retry", () => "Retry")
        .with("sign-in", () => "Sign in")
        .exhaustive()
    )
    .with({ kind: "organization" }, (org) => organizationRowHint(org.state))
    .exhaustive();
}

function PlaceItem({
  row,
  label,
  current,
  activity,
  profile,
  showShortcut,
  showOnlineDot = false,
  onChoose,
}: {
  row: PlaceRow;
  label: string;
  current: boolean;
  activity: PlaceActivity | null;
  profile?: SidebarProfile;
  showShortcut: boolean;
  showOnlineDot?: boolean;
  onChoose: (row: PlaceRow) => void;
}) {
  const hint = rowHint(row);
  const mark = placeMark(row);
  const disabled =
    (row.kind === "cloud" || row.kind === "organization") && row.state === "unavailable";
  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={() => onChoose(row)}
      aria-current={current ? "true" : undefined}
      aria-label={spoken(label, mark?.words, activity && activityWords(activity), hint)}
    >
      <span className="relative flex shrink-0">
        <RowGlyph row={row} label={label} profile={profile} className="h-5 w-5" />
        {showOnlineDot && (
          <span
            data-slot="machine-status-dot"
            data-online="true"
            className="bg-success ring-popover absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2"
          />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {activity && <ActivityDot activity={activity} />}
      {hint ? (
        <span className="text-text-muted shrink-0 text-xs">{hint}</span>
      ) : current ? (
        <Check className="text-text-secondary" />
      ) : (
        showShortcut &&
        row.shortcut && (
          <DropdownMenuShortcut className="tracking-normal">{row.shortcut}</DropdownMenuShortcut>
        )
      )}
    </DropdownMenuItem>
  );
}

/**
 * A place's activity, in the sidebar row's colours: unread is the row's gold dot,
 * working the colour of its working indicator.
 */
function ActivityDot({ activity, className }: { activity: PlaceActivity; className?: string }) {
  return (
    <span
      data-slot="place-activity"
      data-activity={activity}
      aria-label={activityWords(activity)}
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        activity === "unread" ? "bg-accent-gold" : "bg-muted-foreground",
        className
      )}
    />
  );
}

function activityWords(activity: PlaceActivity): string {
  return activity === "unread" ? "Unread reply" : "Working";
}

/** The Deus account's email, read only while the menu is open; nothing when signed out. */
function AccountEmail() {
  const session = useDeusCloudSession().data;
  const email = session?.signedIn ? session.accountEmail : null;
  if (!email) return null;
  return (
    <>
      <DropdownMenuLabel className="text-text-muted truncate font-normal">
        {email}
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
    </>
  );
}

/**
 * Account-tied remote computers rendered inside the `Computers` section on web
 * (both Hosted Web and Web Relay), with live status dots and smart inline
 * offline collapse (0 = none, 1 = inline, 2+ = expandable disclosure).
 */
function WebRemoteComputersItems({
  hasLocalRow,
  offlineExpanded,
  onToggleOffline,
  onNavigate,
}: {
  hasLocalRow: boolean;
  offlineExpanded: boolean;
  onToggleOffline: () => void;
  onNavigate: () => void;
}) {
  const relay = isRelayMode();
  const webRemote = isCloudDirectWebMode() || relay || servesCloudAtRoot();
  const { machines } = useRemoteMachines({ enabled: webRemote });
  if (!webRemote) return null;

  const currentServerId = relay ? getServerIdFromUrl() : null;
  const { inline, collapsedOffline } = partitionRemoteMachines(machines, {
    excludeId: currentServerId,
  });

  function openMachine(machineId: string) {
    useSidebarStore.getState().setPlace(THIS_COMPUTER);
    onNavigate();
    navigateWebPath(`/s/${encodeURIComponent(machineId)}`);
  }

  function openConnect() {
    onNavigate();
    navigateWebPath("/connect");
  }

  if (!hasLocalRow && machines.length === 0) {
    return (
      <DropdownMenuItem onSelect={openConnect}>
        <span className="bg-muted text-text-secondary flex h-5 w-5 shrink-0 items-center justify-center rounded-md">
          <Monitor className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate">Connect a computer</span>
      </DropdownMenuItem>
    );
  }

  return (
    <>
      {inline.map((machine) => (
        <RemoteMachineMenuItem
          key={machine.id}
          machine={machine}
          onSelect={() => openMachine(machine.id)}
        />
      ))}
      {collapsedOffline.length > 0 && (
        <>
          <DropdownMenuItem
            data-slot="offline-computers-toggle"
            aria-expanded={offlineExpanded}
            onSelect={(event) => {
              event.preventDefault();
              onToggleOffline();
            }}
          >
            {offlineExpanded ? (
              <ChevronDown className="text-text-muted size-3.5 shrink-0" />
            ) : (
              <ChevronRight className="text-text-muted size-3.5 shrink-0" />
            )}
            <span className="text-text-secondary min-w-0 flex-1 truncate">Offline computers</span>
            <span className="text-text-muted shrink-0 text-xs tabular-nums">
              {collapsedOffline.length}
            </span>
          </DropdownMenuItem>
          {offlineExpanded && (
            <>
              {collapsedOffline.map((machine) => (
                <RemoteMachineMenuItem
                  key={machine.id}
                  machine={machine}
                  inset
                  onSelect={() => openMachine(machine.id)}
                />
              ))}
              <DropdownMenuItem
                data-slot="manage-computers-item"
                className="text-text-muted pl-3 text-xs"
                onSelect={openConnect}
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                  <SlidersHorizontal className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate">Manage computers…</span>
              </DropdownMenuItem>
            </>
          )}
        </>
      )}
    </>
  );
}

function RemoteMachineMenuItem({
  machine,
  inset = false,
  onSelect,
}: {
  machine: RemoteMachineWithStatus;
  inset?: boolean;
  onSelect: () => void;
}) {
  const isOffline = machine.online === false;
  const lastSeen = isOffline ? machineLastSeenIso(machine) : null;
  const offlineMeta = lastSeen ? formatTimeAgo(lastSeen) : "Offline";

  return (
    <DropdownMenuItem
      className={cn(inset && "pl-3")}
      onSelect={onSelect}
      aria-label={spoken(
        machine.name,
        machine.online === true
          ? "online"
          : isOffline
            ? lastSeen
              ? `offline, last seen ${formatTimeAgo(lastSeen)}`
              : "offline"
            : undefined
      )}
    >
      <span className="bg-muted text-text-secondary relative flex h-5 w-5 shrink-0 items-center justify-center rounded-md">
        <Monitor className="size-3.5" />
        {machine.online !== null && (
          <span
            data-slot="machine-status-dot"
            data-online={machine.online ? "true" : "false"}
            className={cn(
              "ring-popover absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2",
              machine.online ? "bg-success" : "bg-text-muted/40"
            )}
          />
        )}
      </span>
      <span className={cn("min-w-0 flex-1 truncate", isOffline && "text-text-secondary")}>
        {machine.name}
      </span>
      {isOffline && <span className="text-text-muted shrink-0 text-xs">{offlineMeta}</span>}
    </DropdownMenuItem>
  );
}
