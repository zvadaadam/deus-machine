import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ cloudDirect: false }));
vi.mock("@/shared/config/webDirectMode", () => ({
  isCloudDirectWebMode: () => mode.cloudDirect,
}));

import {
  EXPERIMENTAL_FEATURES,
  EXPERIMENTAL_FEATURE_KEYS,
  isExperimentalFeatureEnabled,
} from "@shared/experimental";
import { PublicSettings, isPublicSetting } from "@shared/types/settings";
import { ExperimentalSection } from "@/features/settings/ui/sections/ExperimentalSection";
import { settingsNavigation } from "@/features/settings/settings-navigation";
import { staticCommands } from "@/features/command-palette/commands";

beforeEach(() => {
  mode.cloudDirect = false;
});

describe("experimental feature registry", () => {
  it("registers every experimental key in PublicSettings", () => {
    expect(EXPERIMENTAL_FEATURE_KEYS).toEqual([
      "coordinator_workspaces",
      "experimental_automations",
      "experimental_customize",
      "bots",
      "remote_preview",
    ]);

    for (const key of EXPERIMENTAL_FEATURE_KEYS) {
      expect(isPublicSetting(key)).toBe(true);
      expect(PublicSettings.safeParse({ [key]: true }).success).toBe(true);
      expect(PublicSettings.safeParse({ [key]: false }).success).toBe(true);
      expect(PublicSettings.safeParse({ [key]: "yes" }).success).toBe(false);
    }
  });

  it("defaults to disabled unless explicitly true", () => {
    for (const key of EXPERIMENTAL_FEATURE_KEYS) {
      expect(isExperimentalFeatureEnabled(undefined, key)).toBe(false);
      expect(isExperimentalFeatureEnabled(null, key)).toBe(false);
      expect(isExperimentalFeatureEnabled({}, key)).toBe(false);
      expect(isExperimentalFeatureEnabled({ [key]: false }, key)).toBe(false);
      expect(isExperimentalFeatureEnabled({ [key]: true }, key)).toBe(true);
    }
  });

  it("derives Settings → Experimental navigation keywords from the registry", () => {
    const experimental = settingsNavigation.find((section) => section.id === "experimental");
    expect(experimental).toBeDefined();
    const keywords = experimental!.keywords.map((keyword) => keyword.toLowerCase());
    expect(keywords).toContain("coordinator");
    expect(keywords).toContain("automations");
    expect(keywords).toContain("customize");
    for (const feature of Object.values(EXPERIMENTAL_FEATURES)) {
      expect(keywords).toContain(feature.label.toLowerCase());
      for (const keyword of feature.keywords) {
        expect(keywords).toContain(keyword.toLowerCase());
      }
    }
  });

  it("renders a switch for every registered experimental feature", () => {
    const html = renderToStaticMarkup(
      createElement(ExperimentalSection, {
        settings: { experimental_automations: true },
        saveSetting: vi.fn().mockResolvedValue(true),
      })
    );

    for (const [key, feature] of Object.entries(EXPERIMENTAL_FEATURES)) {
      expect(html).toContain(feature.label);
      expect(html).toContain(feature.description);
      expect(html).toContain(`id="${feature.id}"`);
      const checkedPattern = new RegExp(
        `id="${feature.id}"[^>]*aria-checked="${key === "experimental_automations" ? "true" : "false"}"`
      );
      const altCheckedPattern = new RegExp(
        `aria-checked="${key === "experimental_automations" ? "true" : "false"}"[^>]*id="${feature.id}"`
      );
      expect(checkedPattern.test(html) || altCheckedPattern.test(html)).toBe(true);
    }
  });

  it("gates command palette navigation for Automations and Customize on their flags", () => {
    const automations = staticCommands.find((cmd) => cmd.id === "open-automations");
    const customize = staticCommands.find((cmd) => cmd.id === "open-customize");
    expect(automations?.label).toBe("Go to Automations");
    expect(customize?.label).toBe("Go to Customize");

    expect(automations?.when?.()).toBe(false);
    expect(customize?.when?.()).toBe(false);
    expect(automations?.when?.({ settings: {} })).toBe(false);
    expect(customize?.when?.({ settings: {} })).toBe(false);

    expect(automations?.when?.({ settings: { experimental_automations: true } })).toBe(true);
    expect(customize?.when?.({ settings: { experimental_automations: true } })).toBe(false);

    expect(customize?.when?.({ settings: { experimental_customize: true } })).toBe(true);
    expect(automations?.when?.({ settings: { experimental_customize: true } })).toBe(false);

    mode.cloudDirect = true;
    expect(automations?.when?.({ settings: { experimental_automations: true } })).toBe(false);
    expect(customize?.when?.({ settings: { experimental_customize: true } })).toBe(false);
  });
});
