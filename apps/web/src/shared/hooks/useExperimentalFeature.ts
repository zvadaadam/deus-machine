import { isExperimentalFeatureEnabled, type ExperimentalFeatureKey } from "@shared/experimental";
import { useSettings } from "@/features/settings/api/settings.queries";

export function useExperimentalFeature(feature: ExperimentalFeatureKey): boolean {
  const { data: settings } = useSettings();
  return isExperimentalFeatureEnabled(settings, feature);
}
