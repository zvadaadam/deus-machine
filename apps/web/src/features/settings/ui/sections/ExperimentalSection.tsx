import {
  EXPERIMENTAL_FEATURES,
  EXPERIMENTAL_FEATURE_KEYS,
  isExperimentalFeatureEnabled,
} from "@shared/experimental";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import type { SettingsSectionProps } from "./types";

export function ExperimentalSection({ settings, saveSetting }: SettingsSectionProps) {
  return (
    <FieldGroup className="gap-5">
      <div>
        <h3 className="text-base font-semibold">Experimental</h3>
        <p className="text-muted-foreground mt-1 text-sm">
          Early-access features that are still in development.
        </p>
      </div>

      {EXPERIMENTAL_FEATURE_KEYS.map((key) => {
        const feature = EXPERIMENTAL_FEATURES[key];
        return (
          <Field key={key} orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor={feature.id} className="text-sm">
                {feature.label}
              </FieldLabel>
              <FieldDescription>{feature.description}</FieldDescription>
            </FieldContent>
            <Switch
              id={feature.id}
              checked={isExperimentalFeatureEnabled(settings, key)}
              onCheckedChange={(checked) => saveSetting(key, checked)}
            />
          </Field>
        );
      })}
    </FieldGroup>
  );
}
