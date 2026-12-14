# Recording in Deus

The browser and device stay under Deus control. The recorder SDK provides
six tools on the existing `deus_chat_tools` MCP server. Each chat can have one
active recording. Tool registration starts no browser, download or extra server.

## From capture to chat

1. Open a page with the chat's `agent-browser` or select an iOS Simulator in the
   Device tab. Call `recording_start` (use `target: "simulator"` for iOS).
   Wait for `status: "recording"`. The browser adapter uses the active target ID
   so two tabs can share a URL. The simulator uses the workspace's agent-device
   session and selected UDID.
2. Perform the actions normally. Use `recording_chapter` for section titles,
   `recording_focus` for a specific element and `recording_hold` for a pause.
3. Call `recording_stop`. A separate process renders the video. The tool waits
   up to 40 seconds by default. Pass `waitSeconds: 0` for an immediate job.
4. Save `bundlePath`. If the result includes `nextCall`, call
   `recording_status` with its arguments until the video finishes or fails.
   `status` describes capture and `video.status` describes rendering. Both
   stop and status can deliver the playable card with chapters and events.

The app keeps each chat's bundles under the system temporary directory for
`/files/stream`. A later call in that chat can collect a job after a restart
while the files remain. Save videos you want to keep. Closing the chat's
browser session or shutting down the engine finalizes active capture. A render
that has already started can finish independently.

## Installation and updates

The workspace uses Bun to install the versioned tarball in `vendor/` as a
build dependency. The desktop compiles the SDK and worker into `deus-runtime`
and reuses its native canvas. The CLI bundles both into `server.bundled.cjs`.
Development runs the package's CLI for detached jobs.

The recorder needs FFmpeg with libx264 and FFprobe. The desktop checks the
login shell's tools first. If either is missing or incompatible, the first
recording uses the app's Bun runtime to install the platform-specific pair
from `resources/recording-media/bun.lock` with scripts disabled. The cache
lives beside the database. First use needs connectivity in that case.
Later recordings can use the cache offline. Explicit `SCREEN_STUDIO_FFMPEG`
and `SCREEN_STUDIO_FFPROBE` overrides take precedence. Development and the
Node CLI need local tools.

To update the recorder, test and pack the next version in its own repository.
The tarball is public in Git. Its `private` flag prevents npm publication.
Run the package smoke test to check for source files and source maps before
committing. Verify the SHA-256, replace the tarball and update the relative
`file:` dependency in `package.json`. Run `bun install` and commit the updated
lockfile with the tarball. Never point a release at a developer's workspace.
For media changes, regenerate the separate media lock with Bun and test the
packaged app with an empty media cache.

## Checks

- `bun run test:recording` uses a simulated agent-device CLI, real FFmpeg and
  a detached render. It checks per-chat access, reconnect and the MP4.
- `bun run test:agent-browser` records a real click with two identical browser
  URLs. It requires Chrome and the local media tools.
- `bun run test:app` checks the progress and final video cards.
- `bun run smoke:packaged-runtime` checks the built desktop's manifests,
  notices, native canvas, backend and engine. Build the app first.
