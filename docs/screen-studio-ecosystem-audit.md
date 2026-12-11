# Screen Studio: open-source code audit

Research snapshot: 2026-11-07. Companion: [implementation plan](screen-studio-all-surfaces-plan.md). Baseline: [`@deus/screen-studio` 0.2.0](../packages/screen-studio/README.md), not the older prototype in the attached transcript.

## Product clarification

The intended product is a package any agent can use to record its actual work across controllable surfaces and automatically produce a video for humans. It is not an editor. Editor implementations below remain research references for capture and presentation; interactive editing, project checkpoints and external-editor interchange are outside the current product scope. The revised [implementation plan](screen-studio-all-surfaces-plan.md) reflects this boundary.

## Decision

Keep Screen Studio's recorder-independent bundle and editing engine. Add capture providers and stronger job contracts around it. The most useful references are **OpenScreen for native capture**, **Agent Device for mobile capture ownership and recovery**, **Agent Browser and Playwright for browser streaming**, and **Cua Driver for action evidence**. WebReel is worth studying for deterministic browser demos, but it is not an all-surface recording foundation.

The existing package already has detached CLI capture, shared SDK/MCP tools, real-frame readiness, deadlines, fragmented MP4 recovery, action observation, result-aware pacing, a common edit map, bounded pixel-memory rendering, and chapters. Replacing those with another project's pipeline would discard working behavior. The material gaps are isolated window capture, audio tracks, Android and physical iOS, target changes, and durable/cancellable export jobs.

This audit cloned **18 repositories**, read their implementation paths, queried **12 npm package names**, inspected the published Screenplay archive, ran the existing Screen Studio suite, and executed two focused code probes. “Top” here means useful to this architecture; this is a bounded technical shortlist, not a claim to enumerate every open-source recorder or rank adoption by stars.

## Evidence and reproducibility

The shallow, sparse Git checkouts are in `.context/recording-audit/repos/`. They contain source and Git history metadata; dependencies were not installed and their applications were not launched. The manifest records full commit IDs and sparse paths. All external source links below are pinned to those commits. A development checkout and the latest published npm package can differ.

Research artifacts:

- `.context/recording-audit/manifest.json`: clone identities and commits.
- `.context/recording-audit/npm-metadata.json`: registry responses, versions, engine requirements and archive URLs.
- `.context/recording-audit/screenplay-tarball-files.json`: published archive inventory.
- `.context/recording-audit/probe-screenplay.ts` / `.json`: actual planner execution.
- `.context/recording-audit/probe-adapter.ts` / `.json`: actual Deus importer execution against current Agent Device event shapes.

Executed validation: `bun run --cwd packages/screen-studio test` — **10 files, 98 tests passed**. This includes synthetic capture through real FFmpeg, detached start/stop and recovery cases. It does not qualify live Windows, Wayland, physical iOS, Android, or native desktop capture. External platform behavior below is established by source inspection unless explicitly described as a probe. Production source was not changed.

## What is worth adopting

| Project                     | Primary role                               | Agent interface found                                              | Most useful lesson                                                       | Adoption decision                                                     |
| --------------------------- | ------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| OpenScreen                  | Native recorder and editable video project | CLI, stdio MCP, in-app server                                      | Native window source, shared document operations, render selected frames | First native reference; possible external import/export integration   |
| Agent Device                | Mobile automation and recording            | CLI, MCP over shared command metadata                              | Device-specific capture facts, ownership fences, checkpointed stop       | Preferred mobile integration boundary                                 |
| Agent Browser               | Browser automation daemon                  | CLI, MCP calling CLI                                               | Separate capture session, decoupled frame ACKs, bounded queues           | Integrate through supported endpoints or imported media               |
| Playwright + Playwright MCP | Browser engine and agent tools             | SDK, CLI machinery, MCP                                            | Shared screencast fan-out, explicit timestamps, per-page recordings      | Browser compatibility/reference provider                              |
| Cua Driver                  | Desktop automation and evidence            | CLI, MCP, SDK                                                      | Before/after evidence, truthful outcomes, platform recording backend     | Enrich existing trajectory import                                     |
| WebReel                     | Scripted browser demos                     | CLI, core library; no MCP implementation found in inspected source | Frame-clock cursor/HUD, reusable scenarios                               | Optional deterministic demo workflow                                  |
| Screenplay                  | Scenario execution and video direction     | CLI and MCP call shared core                                       | Take/plan separation, narrative holds, inspectable storyboard            | Learn direction patterns; do not depend on broken published SDK entry |
| Cap                         | Native recording, editing, cloud service   | Local recording CLI; checked-in MCP is cloud management            | Detached workers, durable sessions, device feed ownership                | Architectural reference, component-level license review               |
| Recordly                    | Native creator/editor application          | Electron IPC; no MCP server found in inspected app source          | Cursor sidecars, audio alignment, native export fallbacks                | Editing reference; window mode is region capture                      |
| zoooomrec                   | Small Swift recorder and renderer          | CLI                                                                | Host-clock events, click clustering, manual zoom hints                   | Small native/zoom reference                                           |
| screenstudio-alt            | Python/Swift editing toolkit               | Scripts and local editor; no MCP found                             | Idle evidence intersection, FCPXML, editable regions                     | Import/export and editing reference                                   |
| screcord                    | Native macOS recording CLI                 | CLI with terminal controls                                         | Fragmented/segmented files, audio meters, chapter sidecars               | Native audio/recovery reference                                       |
| agent-screen-recorder       | Browser/native recording prototype         | JS CLI and wrapper API                                             | Explicit action metadata, inspect/frame workflow                         | Prototype reference only                                              |
| screencli                   | Browser agent plus recording product       | CLI; own cloud agent loop                                          | Bounded agent run, verdict plus video                                    | Poor fit as neutral capture dependency                                |
| Agent Desktop               | Native automation                          | CLI and generated MCP catalog                                      | Shared schemas, cancellation, qualified refs, traces                     | Controller/event provider, not video encoder                          |
| Mediabunny                  | Media processing library                   | TypeScript library; no recording MCP                               | Server codec extension, precise samples, native frame reuse              | Benchmark later; no immediate renderer replacement                    |
| scap                        | Native capture library                     | Rust library                                                       | Platform capture abstraction                                             | Evaluate selectively; unbounded frame queue needs attention           |

## Surface coverage is more specific than “desktop” or “mobile”

| Surface                          | Deus today                                                   | Best inspected path                                           | Important distinction                                                                      |
| -------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Chromium page/tab                | CDP or existing browser frame stream, passive input observer | Agent Browser, Playwright                                     | Page pixels exclude browser chrome; hidden/minimized content can stop painting             |
| Electron content                 | CDP-addressable content / supplied frame stream              | Same browser backend                                          | Capturing a webview is different from capturing its containing OS window                   |
| Firefox/WebKit                   | No direct native provider in this package                    | Playwright-controlled recording/import                        | Do not assume Chromium CDP works on other engines                                          |
| Full display                     | FFmpeg platform input                                        | OpenScreen, Cap, screcord, Cua                                | Includes whatever the display presents; cursor/audio policy must be explicit               |
| Isolated macOS window            | Missing                                                      | OpenScreen's `desktopIndependentWindow` path; screcord        | Independent window source differs from a crop of the desktop                               |
| Visible window region with menus | No dedicated window mode                                     | Recordly; Screenplay's desktop driver                         | Preserves overlapping popovers, but also captures occlusion/unrelated pixels               |
| Windows window/display           | No dedicated native WGC provider                             | Native helpers in OpenScreen/Recordly, Cap capture families   | Source identity, DPI, window movement and minimized behavior need qualification            |
| Linux X11/Wayland                | FFmpeg display path is not universal desktop support         | X11 capture; portal/PipeWire or compositor-specific providers | Wayland consent and compositor capabilities are part of the source contract                |
| iOS Simulator                    | Direct `simctl recordVideo`; touch events via controller     | Agent Device simulator runtime                                | Sparse frames, startup timing and finalization differ from CDP                             |
| Physical iOS                     | Import only; no first-class capture provider                 | Agent Device's supported runner backend                       | Selected backend matters; inspected XCTest-backed physical target is refused for recording |
| Android emulator/device          | Import only; no first-class capture provider                 | Agent Device's segmented `screenrecord` lifecycle             | Chunk handovers and rotation create media-time discontinuities                             |
| System audio, mic, webcam        | Not a complete capture/edit track pipeline                   | OpenScreen, Cap, screcord                                     | Separate tracks need their own timestamps and explicit retiming policy                     |

An isolated window source still does not prove that a minimized app keeps rendering. A browser viewport still does not prove that a background tab repaints. Discovery should return capabilities and limitations for the selected source, and runtime capture should report lost visibility or stopped frames.

## 1. WebReel: valuable for authored browser demos

**Execution.** The Commander `record` command resolves configuration and runs each video through `runVideo`. The runner launches its own Chrome, configures viewport/device scale, navigates and waits for readiness, then executes the scenario. This is an authored automation workflow, not passive attachment to any agent's current work. The `@webreel/core` package separates useful primitives from the CLI. [Runner][wr-runner] · [CLI][wr-cli]

**Capture and clock.** `Recorder.captureLoop` requests JPEGs through `Page.captureScreenshot`, writes them to an FFmpeg image pipe, and advances an interaction timeline. Cursor/HUD samples are keyed to frame count. The recorder handles writable backpressure and duplicates frames when capture is late, but caps each observed gap at three frame slots. Consequently a long stall is not represented as a guaranteed wall-clock interval; this is appropriate only if the intended demo clock and its actions remain aligned. Capture stops after ten consecutive screenshot errors. The temporary MP4 uses `+faststart`, unlike Deus's fragmented capture recovery path. [Recorder][wr-recorder] · [Timeline][wr-timeline]

**Take for Deus.** Scenario includes, reusable browser setup and deterministic cursor pacing make sense as an optional authoring layer above our recorder. Keep the agent's browser and capture ownership separate by default. Keep event logs rather than allocating a permanent per-frame semantic timeline for long unattended recordings. No MCP server was found in the inspected package source; a CLI being usable by an agent is not the same as shipping MCP.

## 2. Screenplay: strongest compact direction model, with concrete caveats

**CLI/MCP.** CLI commands and MCP call shared `core` functions. MCP exposes guide/check/record/render. A process-wide promise queue serializes work; a recording is a whole scenario job rather than an independently stoppable session. Progress notifications and storyboard images are good agent feedback. `check` can perform real interactions, so it is not merely static validation. [MCP][sp-mcp] · [Core][sp-core]

**Data flow.** A versioned `Take` records source dimensions, scale, frame/video source, actions, waits, navigation and target boxes. `planTake` derives source/output pieces, camera state, cursor movement, captions, callouts and narration placement. Narration can extend a step by holding its last frame. The frame reader caches one frame; the video reader streams decoded RGBA with a small queue. This is a good separation between capture, editorial decisions and pixel rendering. [Take][sp-take] · [Planner][sp-plan] · [Readers][sp-readers]

**Desktop qualification.** The macOS driver primarily runs `screencapture` on display 1 and crops to a window rectangle. Other paths use display/region FFmpeg inputs. This is not OS-isolated window capture. Startup alignment includes estimates; it should not be treated as frame-accurate input evidence without measurement. [Desktop implementation][sp-desktop]

**Executed finding.** A 60-second wait passed to the actual planner becomes one 2.4-second piece: **25× effective speed**. The source comments describe a 0.9-second normal-speed head and an 8× remainder, but the implementation emits one linear piece and applies a duration cap. Do not port that timing behavior; Deus already has an explicit edit map with rate limits.

**Published package finding.** Registry `agent-screenplay@0.1.7` advertises `dist/index.js` and `dist/index.d.ts`, but both are absent from its tarball; `dist/cli.js` exists. The CLI and internal source are usable references, but a normal SDK import is not established by `package.json`. This was checked against the archive, not inferred from README wording. [Package declaration][sp-package] · [Registry record](https://registry.npmjs.org/agent-screenplay/0.1.7)

## 3. OpenScreen: best fit for native capture and editable agent workflows

**Authority and transports.** Stdio MCP reuses the document executor. When the desktop app is open, document calls route to that app, keeping the editor's project and checkpoints authoritative; otherwise operations run against project files. Media tools inject their recorder dependency: an app session uses its existing recorder, while CLI/stdio can use a runner. That avoids spawning a second competing recording owner. [Stdio routing][os-stdio] · [Media tools][os-media]

**Agent editing.** Stop returns a project and attempts to create a checkpoint. `setPointerTrack` accepts external pointer information; document operations edit the saved project. `getFrames` can render selected project frames without encoding the entire video. It explicitly distinguishes project-ruler time from exported-file time and detects edits made since an export. This is more useful for an agent iteration loop than “export again and watch the whole video.” Media tools prevent a capture and heavy export from running together in their own instance. [Media lifecycle and frame inspection][os-media]

**Native implementation.** The Swift helper has a real `SCContentFilter(desktopIndependentWindow:)` branch. Its capture sizing uses the filter's content geometry; helpers also handle audio, cursor exclusion and fragmented output. Read the sizing and timestamp-gating helpers alongside the main recorder: coordinate conversion and monotonic sample acceptance are part of capture correctness. [Native recorder][os-native] · [Sizing][os-size] · [Timestamp gate][os-gate]

**Take for Deus.** Build a small native-helper protocol with a first-frame handshake and structured terminal result. Adopt checkpoint/revision-aware inspection and normalized pointer interchange. Avoid requiring the complete Electron editor for our headless package. CLI export still has a substantial runtime/display footprint; source availability does not make it a small server dependency. Its root license is MIT; inspect dependency/binary licenses separately when selecting components. [License][os-license]

## 4. Cap: study recording ownership separately from its MCP product

**CLI lifecycle.** `record` can re-exec the same binary as a detached session worker. The parent resolves the target before spawning, writes worker logs, waits for a session state, and emits the recording ID. If it cannot deliver the start result, it requests stop so the user does not lose the only handle to an active recorder. Unix and Windows detach differently. Session state is written atomically; a stop sentinel also works where Unix signals do not. [Recording CLI][cap-record] · [Session store][cap-session]

**Capture composition.** Local recording builds studio/instant recording actors and explicitly holds camera/microphone feed locks for their lifetime. The source even distinguishes camera availability from whether the selected recording mode actually records that camera. That is the right level of capability disclosure for “all surfaces.”

**MCP distinction.** At this pinned commit, `apps/cli/src/mcp.rs` serves tools backed by `AgentClient`: cloud caps, accounts, organizations and related service operations. It is not a local start/stop recording adapter. Do not recommend `cap mcp serve` as a drop-in local recorder based on product-level descriptions. [MCP implementation][cap-mcp]

**Take for Deus.** Keep our worker model; strengthen durable result delivery and repeated-stop/export recovery. Prefer backend events and IPC for live control in Deus, retaining files for recovery rather than copying Cap's polling into the app. Cap's root license identifies most code as AGPLv3 and the `cap-camera*` / `scap-*` families as MIT; use component-specific evidence rather than calling the entire repository MIT. [License map][cap-license]

## 5. Recordly: polished editor, deliberately different window semantics

**Capture.** Its Swift recorder deliberately captures a display and crops the selected window/area so menus and popovers appear as they do on screen. The tests explicitly guard against `desktopIndependentWindow`. This corrects the superficial assumption that “ScreenCaptureKit window recording” necessarily means isolated capture. The Windows helper uses WGC/native encoding and announces started only after setup and a written frame. [macOS recorder][rl-native] · [Capture tests][rl-tests] · [Windows helper][rl-win]

**Timing and rendering.** Cursor data lives in sidecars, normalized to source coordinates. Pause duration is removed from the cursor clock. Native video/audio paths reject non-monotonic samples, and the renderer has native/WebCodecs paths, queue controls and encoder capability probing. These are useful implementation references, although the application is much heavier than a reusable capture library. [Telemetry][rl-cursor] · [Exporter][rl-export]

**Take for Deus.** Offer two explicit modes: isolated-window and visible-region-with-popovers. Do not silently substitute one for the other. Keep original video, cursor and audio separately editable. Borrow the concept of encoder capability negotiation and fallback diagnostics; do not import the whole UI or assume its GPU paths are portable to our Node backend. No MCP server was found in the inspected Electron/React source. The repository carries AGPL terms. [License][rl-license]

## 6. zoooomrec: readable Swift capture and zoom mechanics

The CLI records the main display to a bundle, then optionally renders. It supports a duration or stop via hotkey/SIGINT; an omitted duration is not bounded unattended capture. `ScreenRecorder` funnels stop triggers through a lock and a continuation resumed at most once. Capture is native ScreenCaptureKit with the cursor omitted from pixels. [CLI][zr-cli] · [Recorder][zr-capture]

The event recorder samples cursor movement and listens for clicks/hotkey markers. It timestamps events with the host clock, then aligns them to the first video presentation time. Missing event-tap permission degrades to movement-only recording. Events are accumulated in memory and written after capture, so this is not equivalent to Deus's append-only crash-resilient event journal. [Events][zr-events]

AutoZoom groups clicks by time and distance, pads each group, merges nearby groups to prevent repeated zoom-in/out, and uses a click-weighted centroid. This is a small, understandable reference for shot stability. It has no result-region understanding comparable to our current planner. Native audio and a general MCP lifecycle are not present in the inspected path. [Zoom engine][zr-zoom]

## 7. screenstudio-alt: useful editorial algorithms and interchange

The toolkit separates event logging, analysis, Python rendering and a local browser editor. `polish.py` finds frozen pixels in the original video, intersects that with gaps in input activity when events exist, and builds a retime map. The editor subtracts zoom regions from eligible idle spans so a moment deliberately framed is not simultaneously sped through. This is a useful conservative editorial rule. [Analysis][sa-polish] · [Editor][sa-studio]

Its pipeline orders source-time overlays, retiming and output-time framing explicitly. It supports target bounding boxes, remapped timestamps, speed regions and FCPXML export. The later renderer streams source frames, but review temporary-file and encoder paths before treating it as a bounded-resource service; a desktop script's resource assumptions are not an agent job contract. [Renderer][sa-render] · [FCPXML][sa-fcpxml]

Take for Deus: editable speed/zoom regions, an exchange format for external editors, and a rule that semantic holds override automatic compression. Preserve our existing result detection: an animation or generated result cannot be classified solely by lack of input. This is a script/skill toolkit rather than a published neutral recording SDK or MCP service.

## 8. screencli: an agent product, not a neutral recorder

The recording session creates a new Playwright browser/context with `recordVideo`. It finalizes on context close, with a 60-second close timeout. Its close routine chooses the first `.webm` in the recording directory, so source-to-page identity should not be assumed in a multi-page integration. [Browser session][sc-session]

The agent loop is coupled to its cloud proxy; the inspected code explicitly requires login and does not support local/BYO-key recordings. It bounds steps and total run time, detects repeated unchanged observations, and produces a verdict. These safeguards are useful, but replacing Deus's controller with that loop would change the product boundary. [Agent loop][sc-agent]

The trim planner keeps action-centered intervals with 0.8 seconds before and 1.5 after, merging small gaps. It does not independently prove that a delayed result outside those windows is unimportant. Adopt “video plus honest verdict” as an artifact convention, not its agent loop or event-only clipping policy. [Trim planner][sc-trim]

## 9. agent-screen-recorder: clear prototype boundaries

The JS CLI exposes `run`, native `start/stop`, `windows/displays`, `frame`, `render`, `inspect` and packaging commands. Browser automation uses Playwright and explicit wrappers that record target boxes, points and labels; text capture is opt-in. The browser clock starts after creating the page rather than from a measured first media frame. [CLI][asr-cli] · [Browser recorder][asr-recorder]

Native recording spawns a detached Swift binary and stores one session file inside the project root. Without a fixed duration, readiness is checked by sleeping 500 ms and seeing whether the process survived. That is weaker than a first-frame acknowledgement, and the one global session file is unsuitable for parallel workspace sessions. The native source is useful to read, but the orchestration is a prototype reference. [Swift helper][asr-native]

The repository package is private and the queried `@raft/agent-screen-recorder` registry name returned 404. No top-level license file was found in the cloned tree. Do not treat “public GitHub” as an established npm distribution or permission to copy its code. Learn the explicit action schema and artifact inspection flow; retain Deus's stronger readiness and ownership model. [Package][asr-package]

## 10. screcord: native audio and long-running recording reference

This Swift CLI supports display, region, window and app filters; system/mic audio; duration; terminal pause/marker/stop; and session segmentation. Its ScreenCaptureKit implementation uses a real independent-window filter, writes fragmented media, handles writer readiness, and adjusts timestamps across pauses. [CLI][scr-cli] · [Recorder][scr-capture]

`SessionStore` atomically records part files, active part, status and heartbeat. Finished parts survive a later failure. This is a useful alternative to one ever-growing capture file for long takes. Chapter markers are sidecars. `--idle-stop` uses audio RMS silence: it is not visual idle detection or semantic wait compression. [Session store][scr-session] · [Audio meter][scr-audio]

Take for Deus: per-track health, meaningful capture diagnostics, segment manifests and explicit audio behavior. Terminal controls do not substitute for session-addressed CLI/MCP stop. No MCP implementation was found in the inspected source.

## 11. Agent Browser: coordinate recording with the browser daemon

The Rust MCP adapter turns tool calls into commands to the same executable with JSON output, reusing CLI parsing and daemon behavior. Tool profiles limit exposed tools. The stdio request loop is synchronous at this commit: a long tool call prevents later messages on that connection from being handled until it returns. This is a transport limitation, not proof the browser daemon itself cannot stop from another client. [MCP][ab-mcp]

Recording attaches a second flattened CDP session to the page target so it does not fight the live viewer's screencast session. It publishes attachment identity before awaiting the attach response because the event can arrive first. Capture event draining is separate from encoding so FFmpeg backpressure does not stall frame acknowledgements. Bounded encoder/contact-sheet channels, an initial frame, cursor history and changed-frame inspection make this a much stronger reference than a simple screenshot loop. [Recording implementation][ab-record]

Take for Deus: prefer sharing a stream already owned by a browser session; when attaching independently, give the recorder its own target/session lifecycle. Persist capture quality facts rather than hiding duplicates/drops. Do not place the only stop route behind a serialized automation MCP connection. Our current `agent-browser` source already discovers its CDP URL and joins an existing viewer stream when possible. [Our source resolution](../packages/screen-studio/src/capture/sources.ts)

The npm `0.41.2` registry record requires Node **>=24**, while this cloned `package.json` says **>=22**. Deus targets Node 22. Qualify the published artifact, not just the source tree, before adding it as an in-process dependency. An external binary integration avoids conflating these runtimes. [Registry record](https://registry.npmjs.org/agent-browser/0.41.2)

## 12. Agent Device: deepest mobile lifecycle reference

**CLI/MCP parity.** MCP tool metadata comes from the shared command surface. The executor validates inputs, projects structured results, and distinguishes operator configuration from model-writable command inputs. This is a useful antidote to independently maintained CLI and MCP schemas. However, the inspected stdio server serializes its payload queue, so stop on that same connection can wait behind another command. [Tool projection][ad-mcp] · [Queue][ad-server]

**Simulator.** The Apple runtime uses `simctl`, retains durable process identity, and writes native media separately from the eventual export. Stop proceeds through recorder observation, collection, finalization and cleanup. A nonzero recorder exit does not automatically discard playable footage. Recovery can finish an already-ended simulator recording and disclose that touch events were lost with the daemon. [Apple runtime][ad-apple]

**Physical iOS.** The selected backend determines availability: the inspected facts reject physical devices using the XCTest backend and allow the supported runner route. The runner sizes its AVAssetWriter from a bootstrap screenshot, then captures frames on a timer with deadlines. This is screenshot-based video, not evidence of universal hardware display streaming or audio support. It resolves the display hosting the target app rather than blindly taking the main screen. [Runner recorder][ad-swift] · [Screen selection][ad-screen]

**Android.** The runtime rotates recordings at 170 seconds to avoid the platform recorder's 180-second limit. It tries to overlap chunk startup, falls back to sequential replacement when necessary, and tracks whether an old recorder was retired by itself or ended unexpectedly. Stop synchronously closes admission to new chunks; in-flight launches are either committed or retained as recovery evidence. Device-side manifests keep pending paths and process ownership. This is precisely the complexity a basic `adb screenrecord` wrapper misses. [Android runtime][ad-android]

**Recovery.** Shared stop sequencing checkpoints confirmed stop, collected copy and finalized export. Retrying can reuse a collected copy or finished export instead of adding an overlay twice. Live handles share in-flight/completed finish work and permit retries after failure. [Stop sequence][ad-stop] · [Live handle][ad-live]

**Take for Deus.** Integrate Agent Device via supported commands and returned artifacts first; avoid cloning its provisioning/runtime internals into our package. Import chunk timing, warning and overlay facts. A probe of our current adapter found `back-swipe` becomes `other`, and pinch `scale` is dropped. Preserve these semantics deliberately. “Touches are burned in” is conditional on the actual export, not a universal property of Agent Device files. [Current upstream shape][ad-schema] · [Our adapter](../packages/screen-studio/src/adapters/agent-device.ts)

## 13. Agent Desktop: controller and trace source, not a recorder

The Rust implementation has a CLI command tree and an MCP catalog derived from it. MCP runs CLI commands, forwards process-level options, caps simultaneous calls at eight, rejects oversized messages, and handles cancellation separately. It demonstrates how CLI/MCP parity can coexist with an interruptible request loop. [MCP implementation][adt-mcp]

Native snapshots and qualified element refs ground actions in a particular observation/window. Trace commands expose/export evidence. A Screen Recording permission check in a desktop automation tool is not proof that the tool produces video; no video-recording lifecycle was found in the inspected command surface. [Trace route][adt-trace] · [Snapshot ownership][adt-snapshot]

Take for Deus: consume action disposition, target identity and snapshot geometry as optional annotations. Keep automation and media capture separate. Do not draw a confident click or reuse a box after a stale reference, and do not infer “nothing happened” merely because a command returned an error after partial execution.

## 14. Cua Driver: useful evidence, with clock assumptions to tighten

Its shared tool registry exposes trajectory start/stop/status/replay to CLI and MCP. Recording writes action JSON plus before/after screenshots and accessibility state, and can additionally record video. State capture is bounded; unavailable evidence is classified rather than replaced by a fake successful observation. Explicit action outcomes include confirmed, partial, unverifiable, suspected no-op and refused. [Recording tools][cua-tools] · [Trajectory recorder][cua-record] · [Action outcomes][cua-action]

Video is behind `VideoBackend`: native macOS ScreenCaptureKit, FFmpeg on Windows/X11, and compositor-specific paths on Wayland. The trajectory tool's optional video targets the main display, while per-turn screenshots target windows. These coordinate spaces must not be equated. The recording session state lives in the daemon; a restart does not restore a durable live session. [Video boundary][cua-video]

**Clock review.** The source comments claim a shared monotonic anchor, but the inspected start path takes `Instant::now()` for cursor sampling, starts video through a factory that accepts no clock anchor, and later stores `now_ms()` for turn-relative timestamps. `now_ms()` is wall-clock time. The video metadata exposes duration/finalized but no first-frame PTS mapping. This does not establish millisecond alignment across all three streams. Treat exact alignment as unverified until measured; preserve uncertainty on import.

**Take for Deus.** Keep the current conservative refusal to place window-local click coordinates onto a display recording without a transform. Extend import to consume evidence/outcome fields instead of simply skipping every error as “nothing happened.” Correct the stale help hint that suggests `video: true`: this inspected tool schema uses `record_video`. Driver files are MIT; Cua Spaces uses FSL-1.1-MIT and is a separate licensing boundary. [Driver manifest][cua-license] · [Spaces license][cua-spaces]

## 15. Mediabunny: media infrastructure, not capture ownership

`@mediabunny/server` registers native audio/video encoders and decoders plus a video transformer over NodeAV/FFmpeg. It supports hardware-context selection and can reference an existing native frame instead of copying it. Video encoding uses an explicit microsecond time base, stores precise timings, drains packets, flushes and releases codec resources. [Registration][mb-index] · [Encoder][mb-encoder]

This is attractive for typed media pipelines, muxing, track handling and future preview/export parity. It does not solve source discovery, permissions, window identity, recording ownership or semantic direction. It also brings a native codec dependency. Our existing FFmpeg/canvas renderer already streams frames; replacement needs a measured advantage in CPU, memory, throughput or audio features. Keep it as a benchmark candidate after the capture contracts are stable. Package metadata declares MPL-2.0. [Server package][mb-package]

## 16. scap: useful platform library with an important queue caveat

The Rust `Capturer` builds a platform engine with FPS, target, crop, cursor and audio options, then returns frames through a channel. Platform implementations exist for macOS, Windows and Linux; the public options themselves disclose that some exclusions/audio support are platform-specific. It is a capture primitive, not a finished recording CLI/MCP or editor. [Capturer][scap-capture] · [Platform dispatch][scap-engine]

The inspected constructor uses `std::sync::mpsc::channel()`, an unbounded queue, and has a TODO around repeated start. A slow encoder can therefore accumulate frames unless a consuming integration drains/drops/coalesces them. Do not inherit this as our memory policy. It also means “high performance capture library” is not a complete guarantee of bounded recording memory. Evaluate MIT capture components selectively, with explicit source-loss and backpressure behavior. [Package][scap-package]

## 17–18. Playwright and Playwright MCP: follow the implementation across repositories

The `playwright-mcp` repository is now a thin entry wrapper: `cli.js` delegates to `playwright-core/lib/coreBundle`, and `index.js` exports the connection factory. Auditing only that repository would miss the actual tool implementation. The inspected package pins a Playwright alpha, so the corresponding current main source is architectural evidence, not proof of exact packaged behavior. [MCP wrapper][pw-wrapper] · [Package pin][pw-package]

The real tools live in `playwright-core/src/tools`. The devtools capability includes video start/stop, chapter cards and action overlays. Start can record existing tabs; context code starts per-page files and returns multiple filenames. With animated cursor enabled, actions are paced by 800 ms. This changes the observed workflow timing and should be an explicit presentation mode, not silently enabled for evidence capture. [Video tools][pw-tools] · [Context lifecycle][pw-context]

The browser server has one screencast with multiple clients; a newly attached client receives a cached last frame and removing a client releases its pending work so it cannot hold other consumers' acknowledgements. The recorder wraps JPEG frames in timestamped Matroska input and lets FFmpeg produce the desired cadence. This is a useful alternative to blindly assigning every arriving screenshot the next frame number. The inspected pipe writes do not themselves await `drain`, so benchmark sustained overload rather than assuming bounded encoder buffering. [Screencast][pw-cast] · [Video recorder][pw-recorder]

MCP passes request cancellation signals to the backend and disposes it on connection close. Take the shared backend and stream fan-out patterns; preserve our raw bundle and edit-after-capture boundary. For Firefox/WebKit, qualify the selected Playwright engine's recording path rather than advertising general browser support based only on Chromium tests. [MCP server][pw-server]

## Concrete issues to address in Deus

| Priority | Finding                                                                             | Evidence                                   | Proposed response                                                                        |
| -------- | ----------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| P0       | Agent `recording_stop` is marked idempotent but calls `renderBundle` each time      | `src/agent-tools.ts` stop handler          | Persist/reuse an export job keyed by bundle revision and render options                  |
| P0       | Long export is awaited inside stop/render tool call                                 | Same handler and `src/mcp/server.ts`       | Separate stop completion from export completion; expose job status/cancel                |
| P0       | Public tool result errors often become strings                                      | `failure()` and missing-focus branch       | Stable error codes, retryability, recovery hints and `isError`; structured result fields |
| P1       | Host start schema only directly selects browser/simulator                           | `src/agent-tools.ts`, host resolver        | Return per-source capabilities, then enable native/mobile targets as implemented         |
| P1       | Geometry is a viewport/media pair, not a history of transforms                      | `src/bundle/schema.ts`                     | Versioned geometry intervals for moved windows, rotation and changed displays            |
| P1       | Cua importer assumes turn-relative time is media time                               | `src/adapters/cua.ts`; upstream start path | Import a measured time map or attach uncertainty; fix option hint                        |
| P1       | Mobile event projection loses back-swipe/pinch information                          | Executed adapter probe                     | Preserve semantic direction, scale, provenance and overlay state                         |
| P1       | No first-class audio track/edit policy                                              | Current backend and manifest shapes        | Separate source tracks and explicit audio time mapping                                   |
| P2       | Edited-plan previews require a rendered file; raw-media contact sheets already work | `src/render/inspect.ts` and MCP            | Plan/revision-addressed selected-frame rendering and checkpointed edits                  |

These are code findings and implementation recommendations, not fixes shipped by this audit. The [companion plan](screen-studio-all-surfaces-plan.md) turns them into ordered work with acceptance criteria.

## Published npm snapshot

Checked directly against registry metadata on the research date; versions are not installation recommendations.

| Package                            | Latest observed | Engine declaration / finding                                       |
| ---------------------------------- | --------------- | ------------------------------------------------------------------ |
| `webreel`, `@webreel/core`         | 0.1.4           | Node >=18; Apache-2.0                                              |
| `agent-screenplay`                 | 0.1.7           | Node >=20; MIT; advertised SDK entry files absent from archive     |
| `agent-browser`                    | 0.41.2          | Published Node >=24 differs from cloned source Node >=22           |
| `agent-desktop`                    | 1.2.0           | Node >=18 wrapper; native platform binary still required           |
| `agent-device`                     | 0.21.36         | Node >=22.12; source checkout identifies itself as 0.21.37-dev     |
| `screencli`                        | 0.3.12          | Node >=18; cloned source package identifies itself as 0.3.7        |
| `mediabunny`, `@mediabunny/server` | 1.65.2          | MPL-2.0; server extension uses NodeAV                              |
| `playwright`                       | 1.65.0          | Node >=20                                                          |
| `@playwright/mcp`                  | 0.0.84          | Node >=18 wrapper; inspected source pins alpha Playwright packages |
| `@raft/agent-screen-recorder`      | Not found       | Registry 404; repository package is private                        |

OpenScreen and Recordly are desktop applications, Cap and screcord have native CLI distributions, zoooomrec is Swift, and scap is Rust. They should not be presented as interchangeable npm libraries. Licensing identifiers here are repository/package facts; no code was copied from them into production.

## Pinned repository inventory

| Checkout                | Repository                                                                                  | Commit                                     |
| ----------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `webreel`               | [vercel-labs/webreel](https://github.com/vercel-labs/webreel)                               | `1504682685514107e48a1696490666eb9ed7da14` |
| `screenplay`            | [gmpetrov/agent-screenplay](https://github.com/gmpetrov/agent-screenplay)                   | `a06347813d65de74d7a228d0bb353ca9e3fdbe37` |
| `openscreen`            | [getopenscreen/openscreen](https://github.com/getopenscreen/openscreen)                     | `e1d9ff98a4546337057bd3cd13fb1fdcf2725095` |
| `cap`                   | [CapSoftware/Cap](https://github.com/CapSoftware/Cap)                                       | `36fe0c6c329b059d306846176008da248d5e30cf` |
| `recordly`              | [webadderallorg/Recordly](https://github.com/webadderallorg/Recordly)                       | `109ca3a13c362e969d9add25d1f93406c36dba2a` |
| `zoooomrec`             | [theangeloumali/zoooomrec](https://github.com/theangeloumali/zoooomrec)                     | `5b23b2f7f3e1fff76c0bf9a38b253936084f4eb4` |
| `screenstudio-alt`      | [connerkward/screenstudio-alt-skill](https://github.com/connerkward/screenstudio-alt-skill) | `61a0b303ce3a73d103398fee7ecb5fa31f8a0994` |
| `screencli`             | [usefulagents/screencli](https://github.com/usefulagents/screencli)                         | `c37f17e7c731224d3ce379aa9e5370fa2c2752ee` |
| `agent-screen-recorder` | [botiverse/agent-screen-recorder](https://github.com/botiverse/agent-screen-recorder)       | `63c3cf20e77af8fa2802e53d468becd33ae94eb1` |
| `screcord`              | [bcharleson/screcord](https://github.com/bcharleson/screcord)                               | `c8d6e37f70301009fa8bc8b8a86686e1b65ab681` |
| `agent-browser`         | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser)                   | `4b0e9f01fa8d214d39bbfe5391257640634fb9a0` |
| `agent-device`          | [callstack/agent-device](https://github.com/callstack/agent-device)                         | `709b869bd4c10af22423985be0e937af49db09cd` |
| `agent-desktop`         | [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop)                   | `b43ac4f6e892ef608f8851428613c4009f0e84c7` |
| `cua`                   | [trycua/cua](https://github.com/trycua/cua)                                                 | `62530d915b2e7c191f88a8555643621b25d93b25` |
| `mediabunny`            | [Vanilagy/mediabunny](https://github.com/Vanilagy/mediabunny)                               | `173f6b70765fa3a6ffc1c82737514416fa559ef5` |
| `scap`                  | [CapSoftware/scap](https://github.com/CapSoftware/scap)                                     | `c03f15a4631f40cd8d2e36807befb83b314cfeb7` |
| `playwright-mcp`        | [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp)                     | `404be8eb89abecff77a55152b6d843d140c78372` |
| `playwright`            | [microsoft/playwright](https://github.com/microsoft/playwright)                             | `07c7069cdbb1f5c7331d3f4d2abd864dcfde745a` |

<!-- PINNED_SOURCES -->

[wr-runner]: https://github.com/vercel-labs/webreel/blob/1504682685514107e48a1696490666eb9ed7da14/packages/webreel/src/lib/runner.ts
[wr-cli]: https://github.com/vercel-labs/webreel/blob/1504682685514107e48a1696490666eb9ed7da14/packages/webreel/src/commands/record.ts
[wr-recorder]: https://github.com/vercel-labs/webreel/blob/1504682685514107e48a1696490666eb9ed7da14/packages/@webreel/core/src/recorder.ts
[wr-timeline]: https://github.com/vercel-labs/webreel/blob/1504682685514107e48a1696490666eb9ed7da14/packages/@webreel/core/src/timeline.ts
[sp-mcp]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/src/mcp/server.ts
[sp-core]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/src/core.ts
[sp-take]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/src/take.ts
[sp-plan]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/src/direct/plan.ts
[sp-readers]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/src/render/sources.ts
[sp-desktop]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/src/drivers/desktop.ts
[sp-package]: https://github.com/gmpetrov/agent-screenplay/blob/a06347813d65de74d7a228d0bb353ca9e3fdbe37/package.json
[os-stdio]: https://github.com/getopenscreen/openscreen/blob/e1d9ff98a4546337057bd3cd13fb1fdcf2725095/electron/mcp/stdio-server.ts
[os-media]: https://github.com/getopenscreen/openscreen/blob/e1d9ff98a4546337057bd3cd13fb1fdcf2725095/electron/mcp/media-tools.ts
[os-native]: https://github.com/getopenscreen/openscreen/blob/e1d9ff98a4546337057bd3cd13fb1fdcf2725095/electron/native/screencapturekit/Sources/OpenScreenScreenCaptureKitHelper/ScreenCaptureRecorder.swift
[os-size]: https://github.com/getopenscreen/openscreen/blob/e1d9ff98a4546337057bd3cd13fb1fdcf2725095/electron/native/screencapturekit/Sources/OpenScreenCaptureCore/CaptureSizing.swift
[os-gate]: https://github.com/getopenscreen/openscreen/blob/e1d9ff98a4546337057bd3cd13fb1fdcf2725095/electron/native/screencapturekit/Sources/OpenScreenCaptureCore/VideoTimestampGate.swift
[os-license]: https://github.com/getopenscreen/openscreen/blob/e1d9ff98a4546337057bd3cd13fb1fdcf2725095/LICENSE
[cap-record]: https://github.com/CapSoftware/Cap/blob/36fe0c6c329b059d306846176008da248d5e30cf/apps/cli/src/record.rs
[cap-session]: https://github.com/CapSoftware/Cap/blob/36fe0c6c329b059d306846176008da248d5e30cf/apps/cli/src/session.rs
[cap-mcp]: https://github.com/CapSoftware/Cap/blob/36fe0c6c329b059d306846176008da248d5e30cf/apps/cli/src/mcp.rs
[cap-license]: https://github.com/CapSoftware/Cap/blob/36fe0c6c329b059d306846176008da248d5e30cf/LICENSE
[rl-native]: https://github.com/webadderallorg/Recordly/blob/109ca3a13c362e969d9add25d1f93406c36dba2a/electron/native/ScreenCaptureKitRecorder.swift
[rl-tests]: https://github.com/webadderallorg/Recordly/blob/109ca3a13c362e969d9add25d1f93406c36dba2a/electron/native/ScreenCaptureKitRecorder.test.ts
[rl-win]: https://github.com/webadderallorg/Recordly/blob/109ca3a13c362e969d9add25d1f93406c36dba2a/electron/native/wgc-capture/src/main.cpp
[rl-cursor]: https://github.com/webadderallorg/Recordly/blob/109ca3a13c362e969d9add25d1f93406c36dba2a/electron/ipc/cursor/telemetry.ts
[rl-export]: https://github.com/webadderallorg/Recordly/blob/109ca3a13c362e969d9add25d1f93406c36dba2a/src/lib/exporter/modernVideoExporter.ts
[rl-license]: https://github.com/webadderallorg/Recordly/blob/109ca3a13c362e969d9add25d1f93406c36dba2a/LICENSE.md
[zr-cli]: https://github.com/theangeloumali/zoooomrec/blob/5b23b2f7f3e1fff76c0bf9a38b253936084f4eb4/Sources/ZoooomrecCLI/RecordCommand.swift
[zr-capture]: https://github.com/theangeloumali/zoooomrec/blob/5b23b2f7f3e1fff76c0bf9a38b253936084f4eb4/Sources/CaptureEngine/ScreenRecorder.swift
[zr-events]: https://github.com/theangeloumali/zoooomrec/blob/5b23b2f7f3e1fff76c0bf9a38b253936084f4eb4/Sources/CaptureEngine/EventRecorder.swift
[zr-zoom]: https://github.com/theangeloumali/zoooomrec/blob/5b23b2f7f3e1fff76c0bf9a38b253936084f4eb4/Sources/ZoomEngine/AutoZoom.swift
[sa-polish]: https://github.com/connerkward/screenstudio-alt-skill/blob/61a0b303ce3a73d103398fee7ecb5fa31f8a0994/src/polish.py
[sa-studio]: https://github.com/connerkward/screenstudio-alt-skill/blob/61a0b303ce3a73d103398fee7ecb5fa31f8a0994/src/studio.py
[sa-render]: https://github.com/connerkward/screenstudio-alt-skill/blob/61a0b303ce3a73d103398fee7ecb5fa31f8a0994/src/render.py
[sa-fcpxml]: https://github.com/connerkward/screenstudio-alt-skill/blob/61a0b303ce3a73d103398fee7ecb5fa31f8a0994/src/fcpxml.py
[sc-session]: https://github.com/usefulagents/screencli/blob/c37f17e7c731224d3ce379aa9e5370fa2c2752ee/src/browser/session.ts
[sc-agent]: https://github.com/usefulagents/screencli/blob/c37f17e7c731224d3ce379aa9e5370fa2c2752ee/src/agent/loop.ts
[sc-trim]: https://github.com/usefulagents/screencli/blob/c37f17e7c731224d3ce379aa9e5370fa2c2752ee/src/video/trim.ts
[asr-cli]: https://github.com/botiverse/agent-screen-recorder/blob/63c3cf20e77af8fa2802e53d468becd33ae94eb1/src/cli.js
[asr-recorder]: https://github.com/botiverse/agent-screen-recorder/blob/63c3cf20e77af8fa2802e53d468becd33ae94eb1/src/recorder.js
[asr-native]: https://github.com/botiverse/agent-screen-recorder/blob/63c3cf20e77af8fa2802e53d468becd33ae94eb1/native/macos-recorder/Sources/raft-record/main.swift
[asr-package]: https://github.com/botiverse/agent-screen-recorder/blob/63c3cf20e77af8fa2802e53d468becd33ae94eb1/package.json
[scr-cli]: https://github.com/bcharleson/screcord/blob/c8d6e37f70301009fa8bc8b8a86686e1b65ab681/Sources/screcord/CLI.swift
[scr-capture]: https://github.com/bcharleson/screcord/blob/c8d6e37f70301009fa8bc8b8a86686e1b65ab681/Sources/screcord/ScreenRecorder.swift
[scr-session]: https://github.com/bcharleson/screcord/blob/c8d6e37f70301009fa8bc8b8a86686e1b65ab681/Sources/screcord/SessionStore.swift
[scr-audio]: https://github.com/bcharleson/screcord/blob/c8d6e37f70301009fa8bc8b8a86686e1b65ab681/Sources/screcord/AudioMeter.swift
[ab-mcp]: https://github.com/vercel-labs/agent-browser/blob/4b0e9f01fa8d214d39bbfe5391257640634fb9a0/cli/src/mcp.rs
[ab-record]: https://github.com/vercel-labs/agent-browser/blob/4b0e9f01fa8d214d39bbfe5391257640634fb9a0/cli/src/native/recording.rs
[ad-mcp]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/src/mcp/command-tools.ts
[ad-server]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/src/mcp/server.ts
[ad-apple]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/packages/platform-apple/src/recording/runtime.ts
[ad-swift]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+ScreenRecorder.swift
[ad-screen]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerAppScreenCapture.swift
[ad-android]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/packages/platform-android/src/recording/runtime.ts
[ad-stop]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/packages/capture-kit/src/recording/stop-sequence.ts
[ad-live]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/packages/capture-kit/src/screen-recording-live-handle.ts
[ad-schema]: https://github.com/callstack/agent-device/blob/709b869bd4c10af22423985be0e937af49db09cd/packages/contracts/src/screen-recording-runtime.ts
[adt-mcp]: https://github.com/vercel-labs/agent-desktop/blob/b43ac4f6e892ef608f8851428613c4009f0e84c7/src/mcp/mod.rs
[adt-trace]: https://github.com/vercel-labs/agent-desktop/blob/b43ac4f6e892ef608f8851428613c4009f0e84c7/src/dispatch/trace.rs
[adt-snapshot]: https://github.com/vercel-labs/agent-desktop/blob/b43ac4f6e892ef608f8851428613c4009f0e84c7/crates/core/src/snapshot/snapshot_owner.rs
[cua-tools]: https://github.com/trycua/cua/blob/62530d915b2e7c191f88a8555643621b25d93b25/libs/cua-driver/rust/crates/cua-driver-core/src/recording_tools.rs
[cua-record]: https://github.com/trycua/cua/blob/62530d915b2e7c191f88a8555643621b25d93b25/libs/cua-driver/rust/crates/cua-driver-core/src/recording.rs
[cua-action]: https://github.com/trycua/cua/blob/62530d915b2e7c191f88a8555643621b25d93b25/libs/cua-driver/rust/crates/cua-driver-core/src/action_record.rs
[cua-video]: https://github.com/trycua/cua/blob/62530d915b2e7c191f88a8555643621b25d93b25/libs/cua-driver/rust/crates/cua-driver-core/src/video.rs
[cua-license]: https://github.com/trycua/cua/blob/62530d915b2e7c191f88a8555643621b25d93b25/libs/cua-driver/rust/Cargo.toml
[cua-spaces]: https://github.com/trycua/cua/blob/62530d915b2e7c191f88a8555643621b25d93b25/libs/cua-spacesd/LICENSE
[mb-index]: https://github.com/Vanilagy/mediabunny/blob/173f6b70765fa3a6ffc1c82737514416fa559ef5/packages/server/src/index.ts
[mb-encoder]: https://github.com/Vanilagy/mediabunny/blob/173f6b70765fa3a6ffc1c82737514416fa559ef5/packages/server/src/video-encoder.ts
[mb-package]: https://github.com/Vanilagy/mediabunny/blob/173f6b70765fa3a6ffc1c82737514416fa559ef5/packages/server/package.json
[scap-capture]: https://github.com/CapSoftware/scap/blob/c03f15a4631f40cd8d2e36807befb83b314cfeb7/src/capturer/mod.rs
[scap-engine]: https://github.com/CapSoftware/scap/blob/c03f15a4631f40cd8d2e36807befb83b314cfeb7/src/capturer/engine/mod.rs
[scap-package]: https://github.com/CapSoftware/scap/blob/c03f15a4631f40cd8d2e36807befb83b314cfeb7/Cargo.toml
[pw-wrapper]: https://github.com/microsoft/playwright-mcp/blob/404be8eb89abecff77a55152b6d843d140c78372/cli.js
[pw-package]: https://github.com/microsoft/playwright-mcp/blob/404be8eb89abecff77a55152b6d843d140c78372/package.json
[pw-tools]: https://github.com/microsoft/playwright/blob/07c7069cdbb1f5c7331d3f4d2abd864dcfde745a/packages/playwright-core/src/tools/backend/video.ts
[pw-context]: https://github.com/microsoft/playwright/blob/07c7069cdbb1f5c7331d3f4d2abd864dcfde745a/packages/playwright-core/src/tools/backend/context.ts
[pw-cast]: https://github.com/microsoft/playwright/blob/07c7069cdbb1f5c7331d3f4d2abd864dcfde745a/packages/playwright-core/src/server/screencast.ts
[pw-recorder]: https://github.com/microsoft/playwright/blob/07c7069cdbb1f5c7331d3f4d2abd864dcfde745a/packages/playwright-core/src/server/videoRecorder.ts
[pw-server]: https://github.com/microsoft/playwright/blob/07c7069cdbb1f5c7331d3f4d2abd864dcfde745a/packages/playwright-core/src/tools/utils/mcp/server.ts
