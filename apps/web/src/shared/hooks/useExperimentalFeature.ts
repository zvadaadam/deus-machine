import { isExperimentalFeatureEnabled, type ExperimentalFeatureKey } from "@shared/experimental";
import type { Settings } from "@shared/types/settings";
import { queryClient } from "@/shared/api/queryClient";
import { queryKeys } from "@/shared/api/queryKeys";
import { useSettings } from "@/features/settings/api/settings.queries";

export function useExperimentalFeature(feature: ExperimentalFeatureKey): boolean {
  const { data: settings } = useSettings();
  return isExperimentalFeatureEnabled(settings, feature);
}

/** Synchronous snapshot of an experimental flag from the active TanStack Query settings cache. */
export function isExperimentalFeatureEnabledNow(feature: ExperimentalFeatureKey): boolean {
  const settings = queryClient.getQueryData<Settings>(queryKeys.settings.all);
  return isExperimentalFeatureEnabled(settings, feature);
}
