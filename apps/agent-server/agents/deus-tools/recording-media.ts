// The desktop already ships Bun inside deus-runtime. Keep the two large codecs
// out of the installer and only provision them when the first capture needs them.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createBackendChildEnv } from "@shared/lib/child-env";

const run = promisify(execFile);
type Media = { ffmpeg: string; ffprobe: string };

async function usable({ ffmpeg, ffprobe }: Media): Promise<boolean> {
  try {
    const [encoders] = await Promise.all([
      run(ffmpeg, ["-hide_banner", "-encoders"], { timeout: 5000 }),
      run(ffprobe, ["-version"], { timeout: 5000 }),
    ]);
    return /\blibx264\b/.test(encoders.stdout);
  } catch {
    return false;
  }
}

function binaries(root: string): Media {
  const bin = (tool: string) =>
    join(
      root,
      "node_modules",
      "@seankit",
      `${tool}-${process.platform}-${process.arch}`,
      "bin",
      tool
    );
  return { ffmpeg: bin("ffmpeg"), ffprobe: bin("ffprobe") };
}

async function provision(runtime: string, resources: string, database: string): Promise<Media> {
  const manifest = join(resources, "app.asar.unpacked/resources/recording-media");
  const lock = await readFile(join(manifest, "bun.lock"));
  const version = createHash("sha256").update(lock).digest("hex").slice(0, 12);
  const base = join(dirname(database), "recording-media");
  const installed = join(base, `${process.platform}-${process.arch}-${version}`);
  const tools = binaries(installed);
  if (await usable(tools)) return tools;

  await mkdir(base, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(base, ".install-"));
  try {
    const cwd = join(stage, "media");
    await mkdir(cwd);
    for (const file of ["package.json", "bun.lock"]) {
      await copyFile(join(manifest, file), join(cwd, file));
    }
    await run(
      runtime,
      [
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--no-progress",
        "--cache-dir",
        join(stage, "cache"),
      ],
      {
        cwd,
        env: createBackendChildEnv({ BUN_BE_BUN: "1" }),
        timeout: 120_000,
      }
    );
    if (!(await usable(binaries(cwd)))) throw new Error("Missing FFmpeg, libx264 or FFprobe");
    // Only the database owner installs here. Replace an incomplete installation
    // once the new pair has actually run.
    await rm(installed, { recursive: true, force: true });
    await rename(cwd, installed);
    return tools;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function prepare(): Promise<void> {
  const {
    SCREEN_STUDIO_FFMPEG,
    SCREEN_STUDIO_FFPROBE,
    DEUS_RUNTIME_EXECUTABLE,
    DEUS_RESOURCES_PATH,
    DATABASE_PATH,
  } = process.env;
  if (
    await usable({
      ffmpeg: SCREEN_STUDIO_FFMPEG ?? "ffmpeg",
      ffprobe: SCREEN_STUDIO_FFPROBE ?? "ffprobe",
    })
  )
    return;

  if (
    SCREEN_STUDIO_FFMPEG ||
    SCREEN_STUDIO_FFPROBE ||
    process.env.DEUS_PACKAGED !== "1" ||
    !DEUS_RUNTIME_EXECUTABLE ||
    !DEUS_RESOURCES_PATH ||
    !DATABASE_PATH
  ) {
    throw new Error(
      "Recording needs FFmpeg with libx264 and FFprobe. Install both or check SCREEN_STUDIO_FFMPEG and SCREEN_STUDIO_FFPROBE."
    );
  }
  const tools = await provision(DEUS_RUNTIME_EXECUTABLE, DEUS_RESOURCES_PATH, DATABASE_PATH).catch(
    () => {
      throw new Error(
        "Could not install recording tools. Check the connection and disk space, then retry recording_start."
      );
    }
  );
  // Both capture and its detached render worker read these absolute paths.
  process.env.SCREEN_STUDIO_FFMPEG = tools.ffmpeg;
  process.env.SCREEN_STUDIO_FFPROBE = tools.ffprobe;
}

let ready: Promise<void> | undefined;

/** Concurrent chats share setup. Slow downloads continue without starting a late capture. */
export async function ensureRecordingMedia(): Promise<void> {
  ready ??= prepare().catch((error) => {
    ready = undefined;
    throw error;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Recording tools are still installing. Retry recording_start in 15 seconds."
              )
            ),
          25_000
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
