import { describe, expect, it } from "vitest";
import { resolveCloneTargetPath } from "@shared/clone-address";
import { extractRepoNameFromUrl } from "@/shared/lib/utils";

describe("extractRepoNameFromUrl", () => {
  it.each([
    ["zvadaadam/rafina", "rafina"],
    ["acme/widget.git", "widget"],
    ["  acme/widget  ", "widget"],
    ["acme/.github", "github"],
    ["https://github.com/zvadaadam/rafina", "rafina"],
    ["https://github.com/acme/widget.git", "widget"],
    ["https://github.com/acme/widget.git/", "widget"],
    ["https://gitlab.example.com:8443/group/sub/tool", "tool"],
    ["git@github.com:zvadaadam/rafina.git", "rafina"],
    ["git@gitlab.com:group/sub/widget", "widget"],
    ["ssh://git@github.com/zvadaadam/rafina.git", "rafina"],
    ["ssh://git.example.com:2222/acme/widget", "widget"],
  ])("extracts repo name from %j -> %j", (input, expected) => {
    expect(extractRepoNameFromUrl(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "just-a-name",
    "x".repeat(501),
    "https://github.com/acme/wid get",
    "http://github.com/acme/widget",
    "-uhttps://github.com/acme/widget",
    "/Users/someone/widget",
    "./widget",
    "~/widget",
    "../widget",
    "file:///Users/someone/widget",
    "ext::sh%20-c%20touch",
    "git://github.com/acme/widget",
    "github.com:acme/widget",
    "https://github.com",
    "https://github.com/acme/widget?x=1",
    "https://github.com/acme/widget#main",
    "https://someone:secret@github.com/acme/widget",
    "https://token@github.com/acme/widget",
    "ssh://git:secret@github.com/acme/widget",
    "acme/..",
    "https://github.com/acme/..",
    "acme/.git",
    "acme/...",
  ])("rejects invalid or unsafe address %j", (input) => {
    expect(extractRepoNameFromUrl(input)).toBeNull();
  });
});

describe("resolveCloneTargetPath", () => {
  it.each([
    ["/Users/adam/Developer", "rafina", "/Users/adam/Developer/rafina"],
    ["/Users/adam/Developer/", "rafina", "/Users/adam/Developer/rafina"],
    ["/Users/adam/Developer///", "rafina", "/Users/adam/Developer/rafina"],
    ["/Users/adam/my-rafina", "rafina", "/Users/adam/my-rafina/rafina"],
    ["/Users/adam/Developer/rafina", "rafina", "/Users/adam/Developer/rafina"],
    ["/Users/adam/Developer/rafina/", "rafina", "/Users/adam/Developer/rafina"],
    ["rafina", "rafina", "rafina"],
    ["/", "rafina", "/rafina"],
    ["", "rafina", "rafina"],
  ])("resolves (%j, %j) -> %j", (baseDir, repoName, expected) => {
    expect(resolveCloneTargetPath(baseDir, repoName)).toBe(expected);
  });
});
