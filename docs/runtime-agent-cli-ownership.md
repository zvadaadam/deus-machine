# Runtime and agent CLI ownership

## What installs on first use

The desktop app, development and the npm CLI start the engine in pinned mode
(`apps/agent-server/agents/core/engine.ts`). The engine owns the versions,
checksums and cache for Claude Code, Codex and Gemini's `agy`. To change a pin,
update `@zvada/agent-server`. Explicit CLI paths in the process environment
override the pins. The login shell's profile cannot set `CLAUDE_CLI_PATH`
or `CODEX_CLI_PATH` for the engine.

Onboarding and Settings → AI Providers ask the engine to prepare the chosen
agent. A first turn can start the same install. The chat shows progress above
the message box while it waits. This row and the provider row follow
`agentCliProgress`. Reading the login or model list starts no download.
The chat keeps its install error even when another chat later succeeds.

Once the backend is ready, `apps/backend/src/services/agent/service.ts` asks
the engine to prepare each local agent with an accepted send in the last
14 days, including Gemini. This runs in the background so a changed pin can
download before the next turn. Preparing marks a build used, so older chats
are excluded to let the engine prune idle builds.

## What ships

`bun run build:runtime` stages the backend bundle the npm CLI uses and the
desktop runtime under `dist/runtime`. The desktop's `Resources/bin` contains

- `deus-runtime`, the backend compiled by Bun in `scripts/runtime/native-runtime.ts`.
- `gh`, pinned in `scripts/runtime/gh-cli-contract.json`, and standalone `rg`,
  pinned in `scripts/runtime/agent-clis.ts`. Both verify the release archive's
  SHA-256 for each target.
- `agent-browser` and `agent-device`, staged from the lockfile by
  `agent-clis.ts`. The former launches `agent-browser-bin` and, in a chat's
  session, serves Deus's guide from `agent-browser-skills/` through
  `agent-browser skills get core`. The npm CLI has no launcher and does not
  carry the guide. The latter runs
  `agent-device-package/` with the adjacent `deus-runtime` as Bun
  (`BUN_BE_BUN=1`) or with `bun` from PATH in a checkout.

`apps/runtime/index.ts` puts the packaged bin folder first on PATH, followed
by system folders. In `bun run dev` and `dev:web`, `prepare-dev-agent-clis.ts`
stages the host's tools. The engine keeps that folder first and adds login
shell paths (`apps/agent-server/agents/environment`). A Codex chat runs each
command in a non-login shell (since `@zvada/agent-server` 0.3.39), so this
order holds for the whole chat: before, Codex replaced it a few seconds in
with the PATH of the person's interactive shell, and a personal
`agent-browser` ran in place of the one shipped. A `.zshenv` that puts a
folder first still wins, since zsh reads it for every shell. In terminals and
local agent shells, Deus puts `cli-launchers` beside the database last on
PATH. A personal `claude`, `codex` or `agy` takes precedence if Deus saw its
folder on PATH at startup.

At startup and after each install, `apps/agent-server/agents/core/cli-launchers.ts`
asks the engine which CLIs are ready. Each launcher disables self-updates
and runs the CLI at its real path so it can find its sibling files.
The engine does not count terminal use, so it can remove a build used only
in terminals after 14 days and Deus removes its launcher at the next refresh.
Typing the command starts no download. The cache itself stays off PATH.

## What proves it

| Check                                                         | What it verifies                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| afterPack (`scripts/runtime/electron-builder-after-pack.cjs`) | The bin folder contains exactly the listed tools. The shipped binaries and canvas match the target. The runtime links only system libraries.                                                                                                                              |
| `release.yml` → `smoke:packaged-runtime -- --install-codex`   | On macOS and Linux the packaged backend installs Codex through `agentPrepareClis`. The smoke runs the cached executable with `--version` and checks the engine pin.                                                                                                       |
| `smoke:packaged-runtime`                                      | The tools report versions, including agent-device's pin. A chat's `agent-browser skills get core` prints Deus's guide. The runtime opens a terminal, draws with canvas, uses SQLite and starts the backend. With an empty cache the engine reports first use at each pin. |
| `smoke:packaged-desktop`                                      | The desktop starts the backend and opens a window with a fresh home.                                                                                                                                                                                                      |
| afterSign (`scripts/runtime/electron-builder-after-sign.cjs`) | The runtime has its entitlements and 4 KB pages.                                                                                                                                                                                                                          |
| `release.yml` → Verify macOS artifacts                        | Signing, notarization, Gatekeeper acceptance and stapled DMGs.                                                                                                                                                                                                            |
| `smoke:cli-package`                                           | The npm CLI installs and starts.                                                                                                                                                                                                                                          |

`bun run package:mac:dir -- --arch <arm64|x64>` packages a macOS app directory
through the same hooks as CI.
