/**
 * Pure parser for `git clone --progress` and `gitInit` progress stream lines.
 * Turns raw stderr progress lines into structured, human-readable UI state.
 */

export interface ParsedGitProgress {
  /** Clean human-readable phase label (e.g. "Receiving objects", "Adding repository"). */
  phase: string;
  /** Determinate percentage (0..100) when known, or null for indeterminate phases. */
  percent: number | null;
  /** Formatted transfer/count metadata (e.g. "72,387 / 97,820 · 132.33 MiB · 18.43 MiB/s"), or null. */
  detail: string | null;
  /** Original raw line or status message. */
  raw: string;
}

export interface ParseGitProgressOptions {
  /** High-level status override (e.g. "Adding repository...") shown instead of raw git output. */
  statusMessage?: string | null;
  /** Label used before the first progress line arrives or for long unstructured output. */
  fallbackPhase?: string;
}

const DEFAULT_FALLBACK_PHASE = "Connecting";
const MAX_STAGE_LABEL_LENGTH = 40;
const MAX_PLAIN_STATUS_LENGTH = 48;

const CLONING_INTO_RE = /^Cloning into\s+(?:bare repository\s+)?'([^']+)'/i;
const CLONE_COMPLETE_RE = /^Clone complete\.?$/i;
const ENUMERATING_RE = /^Enumerating objects:\s*(\d+)/i;
const TOTAL_RE = /^Total\s+(\d+)\s*\(delta\s+(\d+)\)/i;
const PERCENT_STAGE_RE = /^([^:]{1,40}):\s*(\d{1,3})%\s*(?:\((\d+)\s*\/\s*(\d+)\))?(?:,\s*(.*))?$/;
const KEY_VALUE_RE = /^([A-Za-z][A-Za-z0-9 ]{1,36}):\s+(.+)$/;

/** Format an integer string with deterministic thousands separators (e.g. "72387" -> "72,387"). */
function formatCount(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Trim whitespace and trailing ellipsis/periods for crisp phase headers. */
function cleanLabel(text: string): string {
  return text
    .trim()
    .replace(/(?:\.{2,}|…|\.)+$/, "")
    .trim();
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Parse trailing git metrics like "132.33 MiB | 18.43 MiB/s, done." into clean tokens. */
function parseMetricsTail(tail: string): string[] {
  const withoutDone = tail.replace(/(?:,\s*)?\bdone\.?$/i, "").trim();
  if (!withoutDone) return [];

  return withoutDone
    .split(/[|,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^done\.?$/i.test(part));
}

/**
 * Parse a single git progress line (plus optional high-level `statusMessage` override)
 * into a structured progress summary safe for compact UI rendering.
 */
export function parseGitProgress(
  line: string | null | undefined,
  options: ParseGitProgressOptions = {}
): ParsedGitProgress {
  const fallback =
    cleanLabel(options.fallbackPhase ?? DEFAULT_FALLBACK_PHASE) || DEFAULT_FALLBACK_PHASE;

  const status = options.statusMessage?.trim();
  if (status) {
    return {
      phase: cleanLabel(status) || fallback,
      percent: null,
      detail: null,
      raw: status,
    };
  }

  const raw = line?.trim() ?? "";
  if (!raw) {
    return {
      phase: fallback,
      percent: null,
      detail: null,
      raw: "",
    };
  }

  const body = raw.replace(/^remote:\s*/i, "").trim();
  if (!body) {
    return {
      phase: fallback,
      percent: null,
      detail: null,
      raw,
    };
  }

  if (CLONE_COMPLETE_RE.test(body)) {
    return {
      phase: "Clone complete",
      percent: 100,
      detail: null,
      raw,
    };
  }

  const cloningInto = CLONING_INTO_RE.exec(body);
  if (cloningInto) {
    return {
      phase: "Cloning repository",
      percent: null,
      detail: cloningInto[1] ?? null,
      raw,
    };
  }

  const enumerating = ENUMERATING_RE.exec(body);
  if (enumerating) {
    const count = enumerating[1]!;
    const unit = count === "1" ? "object" : "objects";
    return {
      phase: "Enumerating objects",
      percent: null,
      detail: `${formatCount(count)} ${unit}`,
      raw,
    };
  }

  const total = TOTAL_RE.exec(body);
  if (total) {
    const objectCount = total[1]!;
    const deltaCount = total[2]!;
    return {
      phase: "Preparing objects",
      percent: null,
      detail: `${formatCount(objectCount)} objects · ${formatCount(deltaCount)} deltas`,
      raw,
    };
  }

  const stageMatch = PERCENT_STAGE_RE.exec(body);
  if (stageMatch) {
    const stageName = cleanLabel(stageMatch[1]!);
    if (stageName && stageName.length <= MAX_STAGE_LABEL_LENGTH) {
      const percent = clampPercent(Number.parseInt(stageMatch[2]!, 10));
      const detailParts: string[] = [];

      if (stageMatch[3] && stageMatch[4]) {
        detailParts.push(`${formatCount(stageMatch[3])} / ${formatCount(stageMatch[4])}`);
      }

      if (stageMatch[5]) {
        detailParts.push(...parseMetricsTail(stageMatch[5]));
      }

      return {
        phase: stageName,
        percent,
        detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
        raw,
      };
    }
  }

  const keyValue = KEY_VALUE_RE.exec(body);
  if (keyValue) {
    const label = cleanLabel(keyValue[1]!);
    const value = keyValue[2]!.trim();
    if (label && value) {
      return {
        phase: label,
        percent: null,
        detail: value,
        raw,
      };
    }
  }

  if (body.length <= MAX_PLAIN_STATUS_LENGTH) {
    return {
      phase: cleanLabel(body) || fallback,
      percent: null,
      detail: null,
      raw,
    };
  }

  return {
    phase: fallback,
    percent: null,
    detail: body,
    raw,
  };
}
