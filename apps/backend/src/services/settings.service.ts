import { isPublicSetting, type Settings } from "@shared/types/settings";
import fs from "fs";
import path from "path";
import { DB_PATH } from "../lib/database";
import { PreferencesFile } from "../lib/schemas";
import { invalidate } from "./query-engine";

function preferencesPath(): string {
  return path.join(path.dirname(DB_PATH), "preferences.json");
}

// Read from disk once; every write below clears it. Callers get their own copy.
let cached: Record<string, unknown> | null = null;

function readPreferences(): Record<string, unknown> {
  cached ??= loadPreferences();
  return structuredClone(cached);
}

function loadPreferences(): Record<string, unknown> {
  const file = preferencesPath();
  if (!fs.existsSync(file)) {
    return {};
  }

  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    const parsed = PreferencesFile.safeParse(raw);
    if (!parsed.success) {
      console.error("[settings] Invalid preferences.json, returning raw:", parsed.error.issues);
      return typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    }
    return parsed.data;
  } catch (error) {
    console.error("[settings] Error reading preferences.json:", error);
    return {};
  }
}

function writePreferences(settings: Record<string, unknown>): void {
  const file = preferencesPath();
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Preferences also hold private addresses and machine secrets. The mode applies only to a file
  // this write creates, so a temp file an interrupted save left behind goes first.
  const tmpPath = file + ".tmp";
  fs.rmSync(tmpPath, { force: true });
  fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, file);
  cached = null;
}

export function getAllSettings(): Settings {
  return Object.fromEntries(
    Object.entries(readPreferences()).filter(([key]) => isPublicSetting(key))
  );
}

/** Get a single setting value by key. Returns the parsed value or null. */
export function getSetting(key: string): unknown {
  const prefs = readPreferences();
  return key in prefs ? prefs[key] : null;
}

export function saveSetting(key: string, value: unknown): void {
  const current = readPreferences();
  current[key] = value;
  writePreferences(current);
  if (isPublicSetting(key))
    invalidate(key === "server_name" ? ["settings", "relayStatus"] : ["settings"]);
}
