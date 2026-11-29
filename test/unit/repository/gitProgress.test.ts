import { describe, expect, it } from "vitest";
import { parseGitProgress } from "@/features/repository/lib/gitProgress";

describe("parseGitProgress", () => {
  it("returns fallback phase when no line or status message is provided", () => {
    expect(parseGitProgress(null)).toEqual({
      phase: "Connecting",
      percent: null,
      detail: null,
      raw: "",
    });
    expect(parseGitProgress("   ", { fallbackPhase: "Initializing..." })).toEqual({
      phase: "Initializing",
      percent: null,
      detail: null,
      raw: "",
    });
  });

  it("prioritizes statusMessage over raw git progress lines", () => {
    const rawLine = "Receiving objects:  74% (72387/97820), 132.33 MiB | 18.43 MiB/s";
    expect(parseGitProgress(rawLine, { statusMessage: "Adding repository..." })).toEqual({
      phase: "Adding repository",
      percent: null,
      detail: null,
      raw: "Adding repository...",
    });
  });

  it("parses Cloning into lines as indeterminate with target path detail", () => {
    expect(parseGitProgress("Cloning into '/Users/adam/Developer/rafina'...")).toEqual({
      phase: "Cloning repository",
      percent: null,
      detail: "/Users/adam/Developer/rafina",
      raw: "Cloning into '/Users/adam/Developer/rafina'...",
    });

    expect(parseGitProgress("Cloning into bare repository '/tmp/repo.git'...")).toEqual({
      phase: "Cloning repository",
      percent: null,
      detail: "/tmp/repo.git",
      raw: "Cloning into bare repository '/tmp/repo.git'...",
    });
  });

  it("parses remote enumerating objects and total object summary lines", () => {
    expect(parseGitProgress("remote: Enumerating objects: 97820, done.")).toEqual({
      phase: "Enumerating objects",
      percent: null,
      detail: "97,820 objects",
      raw: "remote: Enumerating objects: 97820, done.",
    });

    expect(parseGitProgress("remote: Enumerating objects: 1, done.")).toEqual({
      phase: "Enumerating objects",
      percent: null,
      detail: "1 object",
      raw: "remote: Enumerating objects: 1, done.",
    });

    expect(
      parseGitProgress(
        "remote: Total 97820 (delta 65432), reused 97500 (delta 65120), pack-reused 0 (from 0)"
      )
    ).toEqual({
      phase: "Preparing objects",
      percent: null,
      detail: "97,820 objects · 65,432 deltas",
      raw: "remote: Total 97820 (delta 65432), reused 97500 (delta 65120), pack-reused 0 (from 0)",
    });
  });

  it("parses remote counting and compressing objects with percentages", () => {
    expect(parseGitProgress("remote: Counting objects:  45% (1234/2742)")).toEqual({
      phase: "Counting objects",
      percent: 45,
      detail: "1,234 / 2,742",
      raw: "remote: Counting objects:  45% (1234/2742)",
    });

    expect(parseGitProgress("remote: Compressing objects: 100% (1200/1200), done.")).toEqual({
      phase: "Compressing objects",
      percent: 100,
      detail: "1,200 / 1,200",
      raw: "remote: Compressing objects: 100% (1200/1200), done.",
    });
  });

  it("parses Receiving objects with counts, transfer size, and throughput", () => {
    const line = "Receiving objects:  74% (72387/97820), 132.33 MiB | 18.43 MiB/s";
    expect(parseGitProgress(line)).toEqual({
      phase: "Receiving objects",
      percent: 74,
      detail: "72,387 / 97,820 · 132.33 MiB · 18.43 MiB/s",
      raw: line,
    });

    const doneLine = "Receiving objects: 100% (97820/97820), 184.21 MiB | 19.10 MiB/s, done.";
    expect(parseGitProgress(doneLine)).toEqual({
      phase: "Receiving objects",
      percent: 100,
      detail: "97,820 / 97,820 · 184.21 MiB · 19.10 MiB/s",
      raw: doneLine,
    });
  });

  it("parses Resolving deltas, Updating files, Filtering content, and Clone complete", () => {
    expect(parseGitProgress("Resolving deltas:  52% (34012/65408)")).toEqual({
      phase: "Resolving deltas",
      percent: 52,
      detail: "34,012 / 65,408",
      raw: "Resolving deltas:  52% (34012/65408)",
    });

    expect(parseGitProgress("Updating files:  33% (410/1242)")).toEqual({
      phase: "Updating files",
      percent: 33,
      detail: "410 / 1,242",
      raw: "Updating files:  33% (410/1242)",
    });

    expect(parseGitProgress("Filtering content:  60% (3/5), 42.10 MiB | 5.12 MiB/s")).toEqual({
      phase: "Filtering content",
      percent: 60,
      detail: "3 / 5 · 42.10 MiB · 5.12 MiB/s",
      raw: "Filtering content:  60% (3/5), 42.10 MiB | 5.12 MiB/s",
    });

    expect(parseGitProgress("Clone complete.")).toEqual({
      phase: "Clone complete",
      percent: 100,
      detail: null,
      raw: "Clone complete.",
    });
  });

  it("parses gitInit custom progress messages cleanly", () => {
    expect(parseGitProgress("Downloading template...")).toEqual({
      phase: "Downloading template",
      percent: null,
      detail: null,
      raw: "Downloading template...",
    });

    expect(parseGitProgress("GitHub repository created: https://github.com/acme/demo")).toEqual({
      phase: "GitHub repository created",
      percent: null,
      detail: "https://github.com/acme/demo",
      raw: "GitHub repository created: https://github.com/acme/demo",
    });
  });

  it("handles over-100 percentages and very long unstructured lines without breaking", () => {
    expect(parseGitProgress("Receiving objects: 140% (10/10)")).toEqual({
      phase: "Receiving objects",
      percent: 100,
      detail: "10 / 10",
      raw: "Receiving objects: 140% (10/10)",
    });

    const longBanner = `remote: ${"A".repeat(220)}`;
    expect(parseGitProgress(longBanner, { fallbackPhase: "Cloning" })).toEqual({
      phase: "Cloning",
      percent: null,
      detail: "A".repeat(220),
      raw: longBanner,
    });
  });
});
