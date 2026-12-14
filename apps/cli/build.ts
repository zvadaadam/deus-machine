/**
 * Build script for @deus/cli
 *
 * 1. Bundle the CLI TypeScript → dist/cli.js (esbuild)
 * 2. Stage the shared runtime artifact (the backend bundle, which runs the engine)
 * 3. Copy the staged runtime bundles into bundles/ for npm distribution
 */

import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { resolve, join, dirname } from "path";
import { fileURLToPath } from "url";
import { stageRuntime } from "../../scripts/runtime/stage";
import { resolveRuntimeStagePaths } from "../../shared/runtime";

const __filename = fileURLToPath(import.meta.url);
const cliDir = dirname(__filename);
const monorepoRoot = resolve(cliDir, "../..");

async function main() {
  console.log("Building deus-machine CLI...\n");

  // Step 1: Bundle CLI TypeScript
  console.log("1. Bundling CLI...");
  await build({
    entryPoints: [join(cliDir, "src/cli.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: join(cliDir, "dist/cli.js"),
    external: [
      "better-sqlite3",
      "node-pty",
      "ws",
      "@sentry/node",
      "@openai/codex",
      "@napi-rs/canvas",
      "agent-browser",
    ],
    packages: "external",
    minify: false,
    sourcemap: false,
    logLevel: "info",
  });

  // Step 2: Create bin/ entry point
  console.log("\n2. Creating bin/deus.js...");
  mkdirSync(join(cliDir, "bin"), { recursive: true });
  writeFileSync(join(cliDir, "bin/deus.js"), `#!/usr/bin/env node\nimport "../dist/cli.js";\n`, {
    mode: 0o755,
  });

  // Step 3: Stage shared runtime
  console.log("\n3. Staging shared runtime...");
  stageRuntime({ log: (line) => console.log(`   ${line}`), preserveElectron: true });
  const runtimePaths = resolveRuntimeStagePaths(monorepoRoot);

  // Step 4: Copy staged bundles for distribution
  console.log("\n4. Copying runtime bundles...");
  const bundlesDir = join(cliDir, "bundles");
  rmSync(bundlesDir, { recursive: true, force: true });
  mkdirSync(bundlesDir, { recursive: true });

  const copies = [
    ...["LICENSE", "NOTICE"].map((file) => ({
      src: join(monorepoRoot, "node_modules/@deus/screen-studio", file),
      dest: join(bundlesDir, "screen-studio", file),
      name: `recorder ${file}`,
    })),
    {
      src: runtimePaths.common.backendBundle,
      dest: join(bundlesDir, "server.bundled.cjs"),
      name: "backend bundle",
    },
  ];

  for (const copy of copies) {
    if (!existsSync(copy.src)) {
      console.error(`   ✗ ${copy.name} not found: ${copy.src}`);
      process.exit(1);
    }
    cpSync(copy.src, copy.dest, { recursive: true });
    console.log(`   ✓ ${copy.name}`);
  }

  console.log("\n✓ Build complete!");
  console.log(`  CLI: ${join(cliDir, "dist/cli.js")}`);
  console.log(`  Bin: ${join(cliDir, "bin/deus.js")}`);
  console.log(`  Bundles: ${bundlesDir}`);
  console.log("\nTo test locally:");
  console.log("  node apps/cli/bin/deus.js start");
  console.log("\nTo release from main:");
  console.log("  gh workflow run release.yml --ref main -f bump=patch");
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
