import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
let runtime: string;
const media = () => import("../agents/deus-tools/recording-media");

beforeEach(() => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), "deus-media-"));
  runtime = join(root, "deus-runtime");
  vi.stubEnv("PATH", root);
  vi.stubEnv("DEUS_PACKAGED", "1");
  vi.stubEnv("DEUS_RUNTIME_EXECUTABLE", runtime);
  vi.stubEnv("DEUS_RESOURCES_PATH", root);
  vi.stubEnv("DATABASE_PATH", join(root, "deus.db"));
  vi.stubEnv("SCREEN_STUDIO_FFMPEG", undefined);
  vi.stubEnv("SCREEN_STUDIO_FFPROBE", undefined);
  const manifest = join(root, "app.asar.unpacked/resources/recording-media");
  mkdirSync(manifest, { recursive: true });
  for (const file of ["package.json", "bun.lock"]) writeFileSync(join(manifest, file), "{}");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function executable(path: string, script: string) {
  writeFileSync(path, "#!/bin/sh\nset -eu\n" + script, { mode: 0o700 });
}

it("reuses compatible tools and respects a broken explicit override", async () => {
  const { ensureRecordingMedia } = await media();
  executable(join(root, "ffmpeg"), "echo libx264");
  executable(join(root, "ffprobe"), "echo ffprobe");
  vi.stubEnv("SCREEN_STUDIO_FFMPEG", join(root, "missing"));
  await expect(ensureRecordingMedia()).rejects.toThrow("Recording needs FFmpeg");
  vi.stubEnv("SCREEN_STUDIO_FFMPEG", undefined);
  await ensureRecordingMedia();
  expect(readdirSync(root)).not.toContain("recording-media");
});

it("retries a failed install, shares the next one and uses the cache after a restart", async () => {
  const { ensureRecordingMedia } = await media();
  executable(runtime, "exit 1");
  await expect(ensureRecordingMedia()).rejects.toThrow("retry recording_start");
  expect(readdirSync(join(root, "recording-media"))).toEqual([]);

  const key = process.platform + "-" + process.arch;
  executable(
    runtime,
    `
[ "$BUN_BE_BUN" = 1 ] && [ -f package.json ] && [ -f bun.lock ] || exit 1
echo "$*" >> "$0.log"
for name in ffmpeg ffprobe; do
  dir="node_modules/@seankit/$name-${key}/bin"
  /bin/mkdir -p "$dir"
  printf '#!/bin/sh\\necho libx264\\n' > "$dir/$name"
  /bin/chmod +x "$dir/$name"
done`
  );
  await Promise.all([ensureRecordingMedia(), ensureRecordingMedia()]);
  const calls = readFileSync(runtime + ".log", "utf8")
    .trim()
    .split("\n");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("install --frozen-lockfile --ignore-scripts");
  const cached = process.env.SCREEN_STUDIO_FFMPEG;
  expect(cached).toContain(join(root, "recording-media"));
  expect(cached).not.toContain(".install-");

  vi.resetModules();
  vi.stubEnv("SCREEN_STUDIO_FFMPEG", undefined);
  vi.stubEnv("SCREEN_STUDIO_FFPROBE", undefined);
  executable(runtime, "exit 1");
  await (await media()).ensureRecordingMedia();
  expect(process.env.SCREEN_STUDIO_FFMPEG).toBe(cached);
});
