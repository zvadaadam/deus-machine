/**
 * Notifies the desktop user when a new same-account browser connects through
 * the relay for the first time, with a quick action to open Settings → Remote Access
 * and revoke it if unexpected.
 */
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { capabilities } from "@/platform/capabilities";
import { deviceDisplayName } from "@/features/auth/lib/device-name";
import { uiActions, useUIStore } from "@/shared/stores/uiStore";
import { usePairedDevices } from "../api/auth.queries";
import { useSettings } from "../api/settings.queries";

export function useDeviceArrivals() {
  const remoteAccessEnabled = useSettings().data?.remote_access_enabled === true;
  const enabled = capabilities.isDesktop && remoteAccessEnabled;
  const { data: devices } = usePairedDevices(enabled);
  const onAccessPage = useUIStore((s) => s.settingsOpen && s.activeSettingsSection === "access");
  const seenRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!enabled) {
      seenRef.current = null;
      return;
    }
    if (!devices) return;
    if (seenRef.current === null) {
      seenRef.current = new Set(devices.map((d) => d.id));
      return;
    }
    for (const device of devices) {
      if (seenRef.current.has(device.id)) continue;
      seenRef.current.add(device.id);
      if (device.user_agent !== "account-auto" || onAccessPage) continue;
      toast(`${deviceDisplayName(device)} connected`, {
        id: `device-auto-connected-${device.id}`,
        description: "Signed in to your Deus account",
        duration: 8_000,
        action: {
          label: "Manage",
          onClick: () => {
            uiActions.openSettings();
            uiActions.setActiveSettingsSection("access");
          },
        },
      });
    }
  }, [devices, enabled, onAccessPage]);
}
