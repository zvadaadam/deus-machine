// backend/src/services/preview/keys.ts
// Stable per-(accountId, port, generation) 128-bit HMAC-SHA256 preview capability keys.
//
// Why deterministic HMAC instead of pure random per open:
// - Still 128-bit unguessable & cryptographically isolated per (account, port).
// - Survives 30-minute idle tunnel shutdowns and Mac restarts, so cookies, localStorage,
//   and mobile Safari bookmarks stay valid instead of resetting the browser origin.
// - Explicit `rotatePreviewKey(accountId, port)` bumps the generation counter, producing a
//   fresh key immediately and revoking anyone holding the previous link.

import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalDatabaseFile } from "../../lib/database";

interface KeyStoreData {
  /** 256-bit hex secret unique to this computer's Deus data directory. */
  secret: string;
  /** Monotonic generation counter per `${accountId}:${port}` (defaults to 0). */
  generations: Record<string, number>;
}

const SECRET_HEX_RE = /^[0-9a-f]{64}$/;

let cachedStore: KeyStoreData | null = null;
let pathOverride: string | null | undefined = undefined;

function keyStorePath(): string | null {
  if (pathOverride !== undefined) return pathOverride;
  try {
    const dbFile = canonicalDatabaseFile();
    if (!dbFile || dbFile === ":memory:") return null;
    return path.join(path.dirname(dbFile), "preview-keys.json");
  } catch {
    return null;
  }
}

function createFreshStore(): KeyStoreData {
  return {
    secret: randomBytes(32).toString("hex"),
    generations: {},
  };
}

function loadStore(): KeyStoreData {
  if (cachedStore) return cachedStore;

  const file = keyStorePath();
  if (file) {
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Never overwrite an existing unreadable key store (e.g. EACCES/EIO);
        // propagating keeps existing saved preview origins intact on disk.
        throw err;
      }
    }
    if (raw !== null) {
      let parsed: Partial<KeyStoreData>;
      try {
        parsed = JSON.parse(raw) as Partial<KeyStoreData>;
      } catch {
        // Unparseable JSON — regenerate a fresh random secret (invalidating all prior URLs).
        cachedStore = createFreshStore();
        persistStore(cachedStore);
        return cachedStore;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.secret === "string" &&
        SECRET_HEX_RE.test(parsed.secret)
      ) {
        const generations: Record<string, number> = {};
        if (parsed.generations !== undefined) {
          if (
            !parsed.generations ||
            typeof parsed.generations !== "object" ||
            Array.isArray(parsed.generations)
          ) {
            throw new Error("Corrupt preview key store: invalid generations map");
          }
          for (const [k, v] of Object.entries(parsed.generations)) {
            if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
              // Never silently reset a rotated port's generation to 0 (which could revive a revoked URL).
              throw new Error(`Corrupt preview key store: invalid generation for ${k}`);
            }
            generations[k] = v;
          }
        }
        cachedStore = { secret: parsed.secret, generations };
        return cachedStore;
      }
    }
  }

  cachedStore = createFreshStore();
  persistStore(cachedStore);
  return cachedStore;
}

function persistStore(store: KeyStoreData, strict = false): void {
  const file = keyStorePath();
  if (!file) return;
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    if (strict) throw err;
    // Non-fatal on initial seed: in-memory key remains valid for the current process lifetime.
  }
}

function generationKey(accountId: string, port: number): string {
  return `${accountId}:${port}`;
}

/** Derive the current stable 32-hex-char (128-bit) capability key for (accountId, port). */
export function derivePreviewKey(accountId: string, port: number): string {
  const store = loadStore();
  const gen = store.generations[generationKey(accountId, port)] ?? 0;
  return createHmac("sha256", Buffer.from(store.secret, "hex"))
    .update(`deus-preview-v1:${accountId}:${port}:${gen}`)
    .digest("hex")
    .slice(0, 32);
}

/** Increment the port's generation counter and return its new 128-bit capability key. */
export function rotatePreviewKey(accountId: string, port: number): string {
  const store = loadStore();
  const gKey = generationKey(accountId, port);
  const nextStore: KeyStoreData = {
    secret: store.secret,
    generations: {
      ...store.generations,
      [gKey]: (store.generations[gKey] ?? 0) + 1,
    },
  };
  // Persist BEFORE committing to cache so a failed write never reports a successful revocation.
  persistStore(nextStore, true);
  cachedStore = nextStore;
  return derivePreviewKey(accountId, port);
}

/** Test helper: reset cached key store and optionally override disk path (null = in-memory). */
export function _resetPreviewKeysForTest(overridePath?: string | null): void {
  cachedStore = null;
  pathOverride = overridePath;
}
