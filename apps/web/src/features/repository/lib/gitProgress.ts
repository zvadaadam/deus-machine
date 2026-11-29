/**
 * Pure parser for `git clone --progress` and `gitInit` progress lines.
 * Converts raw progress lines into structured, compact UI state.
 */

export interface ParsedGitProgress {
  /** Human-readable current phase (e.g. "Receiving objects", "Adding repository"). */
  phase: string;
  /** Determinate percentage (0..100) when available, otherwise null (indeterminate). */
  percent: number | null;
  /** Formatted transfer/count metadata (e.g. "72,387 / 97,820 · 132.33 MiB · 18.43 MiB/s"), or null. */
  detail: string | null;
  /** Original raw progress line or status message. */
  raw: string;
}

export interface ParseGitProgressOptions {
  /** High-level status override (e.g. "Adding repository...") shown instead of raw git output. */
  statusMessage?: string | null;
  /** Fallback label before any progress line arrives or for long unstructured lines. */
  fallbackPhase?: string;
}

const CLONING_INTO_RE = /^Cloning into\s+(?:bare repository\s+)?'([^']+)'/i;
const ENUMERATING_RE = /^Enumerating objects:\s*(\d+)/i;
const TOTAL_RE = /^Total\s+(\d+)\s*\(delta\s+(\d+)\)/i;
const PERCENT_STAGE_RE = /^([^:]{1,40}):\s*(\d{1,3})%\s*(?:\((\d+)\/(\d+)\))?(?:,\s*(.*))?$/;

const formatCount = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const cleanLabel = (text: string) =>
  text
    .trim()
    .replace(/(?:\.{2,}|…|\.)+$/, "")
    .trim();
const clampPercent = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

function parseTransferTail(tail: string): string[] {
  const trimmed = tail.replace(/(?:,\s*)?\bdone\.?$/i, "").trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[|,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^done\.?$/i.test(part));
}

export function parseGitProgress(
  line: string | null | undefined,
  options: ParseGitProgressOptions = {}
): ParsedGitProgress {
  const fallback = cleanLabel(options.fallbackPhase ?? "Connecting") || "Connecting";

  const status = options.statusMessage?.trim();
  if (status) {
    return { phase: cleanLabel(status) || fallback, percent: null, detail: null, raw: status };
  }

  const raw = line?.trim() ?? "";
  const body = raw.replace(/^remote:\s*/i, "").trim();
  if (!body) {
    return { phase: fallback, percent: null, detail: null, raw };
  }

  if (/^Clone complete\.?$/i.test(body)) {
    return { phase: "Clone complete", percent: 100, detail: null, raw };
  }

  const cloningInto = CLONING_INTO_RE.exec(body);
  if (cloningInto) {
    return { phase: "Cloning repository", percent: null, detail: cloningInto[1] ?? null, raw };
  }

  const enumerating = ENUMERATING_RE.exec(body);
  if (enumerating) {
    const count = enumerating[1]!;
    return {
      phase: "Enumerating objects",
      percent: null,
      detail: `${formatCount(count)} ${count === "1" ? "object" : "objects"}`,
      raw,
    };
  }

  const total = TOTAL_RE.exec(body);
  if (total) {
    return {
      phase: "Preparing objects",
      percent: null,
      detail: `${formatCount(total[1]!)} objects · ${formatCount(total[2]!)} deltas`,
      raw,
    };
  }

  const stage = PERCENT_STAGE_RE.exec(body);
  if (stage) {
    const phase = cleanLabel(stage[1]!);
    if (phase) {
      const details: string[] = [];
      if (stage[3] && stage[4]) {
        details.push(`${formatCount(stage[3])} / ${formatCount(stage[4])}`);
      }
      if (stage[5]) {
        details.push(...parseTransferTail(stage[5]));
      }
      return {
        phase,
        percent: clampPercent(Number.parseInt(stage[2]!, 10)),
        detail: details.length > 0 ? details.join(" · ") : null,
        raw,
      };
    }
  }

  const colon = body.indexOf(": ");
  if (colon > 0 && colon <= 36) {
    const phase = cleanLabel(body.slice(0, colon));
    const detail = body.slice(colon + 2).trim();
    if (phase && detail) {
      return { phase, percent: null, detail, raw };
    }
  }

  if (body.length <= 48) {
    return { phase: cleanLabel(body) || fallback, percent: null, detail: null, raw };
  }

  return { phase: fallback, percent: null, detail: body, raw };
}
