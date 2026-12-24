// Exercise the shared gh and ripgrep download cache offline.
// Only bytes matching the release digest may reach the unpacker.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { releaseArchive } from "../../../scripts/runtime/lib/release-archive.mjs";

it("checks cached and downloaded archives against the pin", async () => {
  const root = mkdtempSync(join(tmpdir(), "deus-release-"));
  const file = join(root, "tool.tar.gz");
  const pin = createHash("sha256").update("release").digest("hex");
  const download = vi
    .fn()
    .mockResolvedValueOnce(new Response("wrong"))
    .mockResolvedValueOnce(new Response("release"));
  vi.stubGlobal("fetch", download);
  const get = () => releaseArchive("https://example.com/tool.tar.gz", file, pin, vi.fn());
  try {
    writeFileSync(file, "corrupt");
    await expect(get()).rejects.toThrow("Checksum mismatch");
    expect(readFileSync(await get(), "utf8")).toBe("release");
    expect(await get()).toBe(file);
    expect(download).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});
