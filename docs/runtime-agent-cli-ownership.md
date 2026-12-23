# Runtime and agent CLI ownership

## What installs on first use

The desktop app, development and the npm CLI start the engine in pinned mode
(`apps/agent-server/agents/core/engine.ts`). The engine owns the versions,
checksums and cache for Claude Code, Codex and Gemini's `agy`. To change a pin,
update `@zvada/agent-server`. An explicit CLI path overrides the pin.

Onboarding and Settings → AI Providers ask the engine to prepare the chosen
agent. A first turn can start the same install. The chat and the provider row
follow `agentCliProgress`. Reading the login or model list starts no download.

After engine startup, `apps/backend/src/services/agent/service.ts` asks it to
prepare Claude Code and Codex if they have a local chat with a sent message.
This runs in the background so a changed pin can download before the next turn.
Gemini waits for the person's choice.

## What ships

`bun run build:runtime` stages the backend bundle the npm CLI uses and the
desktop runtime under `dist/runtime`. The desktop's `Resources/bin` contains

- `deus-runtime`, the backend compiled by Bun in `scripts/runtime/native-runtime.ts`.
- `gh`, pinned in `scripts/runtime/gh-cli-contract.json`, and standalone `rg`,
  pinned in `scripts/runtime/agent-clis.ts`. Both verify the release archive's
  SHA-256 for each target.
- `agent-browser` and `agent-device`, staged from the lockfile by
  `agent-clis.ts`. The former launches `agent-browser-bin`. The latter runs
  `agent-device-package/` with the adjacent `deus-runtime` as Bun
  (`BUN_BE_BUN=1`) or with `bun` from PATH in a checkout.

`apps/runtime/index.ts` puts the packaged bin folder first on PATH, followed
by system folders. In `bun run dev` and `dev:web`, `prepare-dev-agent-clis.ts`
stages the host's tools. The engine keeps that folder first and adds login
shell paths (`apps/agent-server/agents/environment`). The engine cache stays
off PATH. A terminal command like `claude` needs its own install on PATH.

## What proves it

| Check                                                         | What it verifies                                                                                                                                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| afterPack (`scripts/runtime/electron-builder-after-pack.cjs`) | Each target omits the agent CLIs. The shipped binaries and canvas match the target. The runtime links only system libraries.                                                                                |
| `smoke:packaged-runtime`                                      | The tools report versions, including agent-device's pin. The runtime opens a terminal, draws with canvas, uses SQLite and starts the backend. With an empty cache the engine reports first use at each pin. |
| `smoke:packaged-desktop`                                      | The desktop starts the backend and opens a window with a fresh home.                                                                                                                                        |
| afterSign (`scripts/runtime/electron-builder-after-sign.cjs`) | The runtime has its entitlements and 4 KB pages.                                                                                                                                                            |
| `release.yml` → Verify macOS artifacts                        | Signing, notarization, Gatekeeper acceptance and stapled DMGs.                                                                                                                                              |
| `smoke:cli-package`                                           | The npm CLI installs and starts.                                                                                                                                                                            |

`bun run package:mac:dir -- --arch <arm64|x64>` packages a macOS app directory
through the same hooks as CI.
