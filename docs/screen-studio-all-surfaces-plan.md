# Screen Studio: agent recording across surfaces

Revised 2026-11-07 after product clarification. This supersedes the earlier editor-oriented roadmap. Evidence: [ecosystem code audit](screen-studio-ecosystem-audit.md). Existing implementation: [capture design](screen-studio-capture-design.md).

## Product contract

**A package any agent can use to record the work it does, across the surfaces it controls, and produce a video a human can comfortably watch.**

The agent keeps its normal browser, desktop and device tools. Screen Studio discovers eligible sources, records them, observes or receives action evidence, and automatically produces a watchable result. No timeline editor, interactive editing product, project-document system, FCPXML feature, or agent-driven editing workflow is required. Raw media and metadata remain implementation artifacts for recovery, reproducibility and optional reprocessing.

Record actual work by default. A deliberate demonstration after completing a task can remain an optional mode. Automatic presentation may shorten waits and frame results, but must not invent successful actions or hide a failed outcome merely to improve the video.

## Immediate mismatches in our implementation

1. `agent-tools.ts` tells the agent to record a deliberate walkthrough after the work is done. Change the product guidance to support recording during execution. The current five-minute hosted default and ten-minute standalone default should be configurable for work sessions, with explicit bounds.
2. `RecordTarget` only names browser and simulator. The Deus host resolves those two from its session. Native windows and external controller sessions need a shared source contract.
3. Standalone `listSources()` enumerates configured CDP endpoints, booted simulators and displays. It also lists an `agent-browser:<session>` template and a synthetic test source as ready. These are not equivalent to discovered, usable surfaces owned by the current agent.
4. The standalone MCP server exposes discovery, but the host's shared `createAgentTools()` set does not include it. An agent should receive the same discovery model in either environment.
5. `recording_stop` awaits a render and repeats rendering on retries, despite its idempotent annotation. Keep the simple stop-and-get-video experience while making the implementation resumable and deduplicated.

Sources: [agent tools](../packages/screen-studio/src/agent-tools.ts), [source discovery](../packages/screen-studio/src/capture/sources.ts), [standalone MCP](../packages/screen-studio/src/mcp/server.ts), [Deus host integration](../apps/agent-server/agents/deus-tools/recording.ts).

## 1. Discover the agent's surfaces, not just the machine's screens

Unify two kinds of discovery:

- **Host/controller registration:** Deus, Agent Browser, Playwright, Cua or Agent Device supplies the stable identity and connection of the surface its agent is using.
- **Provider discovery:** the standalone recorder lists browser targets at known endpoints, native windows/displays, simulators and configured device connections.

Discovery alone cannot infer which agent owns a window, which remote endpoint it may use, or which of several identical tabs it intends to control. Preserve that distinction. Do not scan arbitrary networks or assume the frontmost window is the agent's target.

A proposed descriptor:

```ts
type RecordingSurface = {
  id: string; // stable handle, not a title or URL match
  kind: "browser" | "window" | "display" | "ios-simulator" | "ios-device" | "android";
  label: string;
  controller?: { name: string; sessionId: string };
  availability: "ready" | "permission-required" | "unavailable";
  reason?: string;
  captureMode: "isolated" | "visible-region" | "display";
  actions: "observed" | "controller-reported" | "none";
  audio: { system: boolean; microphone: boolean };
};
```

Keep credentials and low-level connection data behind the handle. List concrete surfaces separately from examples or unavailable providers. “Ready” means capture can be attempted with known prerequisites, while actual start still waits for a real frame.

Expose the same descriptor in CLI JSON, MCP and SDK. In Deus, scope registered surfaces to the current agent session; optionally show other discoverable sources with their relationship explicit.

## 2. A small agent interface

These are **proposed commands/tools**, not current syntax:

| Intent                                | CLI                                                     | MCP                 |
| ------------------------------------- | ------------------------------------------------------- | ------------------- |
| Find something to record              | `screen-studio surfaces --json`                         | `recording_sources` |
| Start recording work                  | `screen-studio start --source <id> --json`              | `recording_start`   |
| Explain a meaningful step, optionally | `screen-studio mark <recording> --title "Verify login"` | `recording_mark`    |
| Finish and receive a watchable result | `screen-studio stop <recording> --json`                 | `recording_stop`    |
| Reconnect/check progress              | `screen-studio status <recording> --json`               | `recording_status`  |

One typed service implements the behavior; CLI and MCP are adapters. SDK hosts register the same tools and supply their source registry. A short agent skill describes this workflow but is not required to understand the tool schemas.

`mark` is optional semantic context: intent, chapter, result or important failure. Agents should not need to report every click, tune zooms or construct a shot list. Existing chapter/focus/hold operations can remain advanced controls; they should not dominate the default workflow.

Stop finalizes capture and automatically requests the default human-friendly rendition. If rendering finishes promptly, return the video. Otherwise return the recording/job handle and progress, with a recoverable final result available through status. Repeated stop returns the same result. The raw original survives export failure.

A final result should include video path or host-provided URL, thumbnail, duration, chapters, a short factual outcome summary when supplied, and warnings about missing footage. Local file paths alone are insufficient for a remote agent or mobile viewer; hosts can publish an artifact reference without making cloud upload mandatory for the package.

## 3. The recorder observes; integrations add meaning

Use three levels of integration:

1. **Video only:** record any supported source. Produce conservative framing and pacing. Lack of telemetry must not make capture unusable.
2. **Passive observations:** use the existing trusted-input observer on browser pages; collect native pointer/window facts where supported. Record what actually reaches the surface.
3. **Controller events:** accept action start/end, target geometry, surface identity and outcome from the agent's existing tools. Required for many simulator/device actions and useful for semantic intent.

Browser observation already avoids the inaccuracies of timing every action from the beginning of an agent tool call. Keep it. For native actions, accessibility mutations may produce no mouse movement, so physical cursor logging alone is insufficient. Optional controller hooks supply that missing context without requiring the agent model to make another tool call for every action.

Keep provenance and partial/error outcomes. A failed tool can still have changed the screen. Window-local screenshot coordinates cannot be plotted onto display video without a transform. Do not turn uncertain telemetry into confident presentation.

## 4. Follow work across surfaces explicitly

Example: an agent changes settings in a desktop application, checks the browser, then verifies the iOS simulator. The desired result is one understandable recording of that task.

A controller/host can emit a surface-handoff event when it changes targets. The recorder starts a new segment, records the target identity and geometry, and uses a clean cut or short label in the final video. Preserve original segment clocks and disclose gaps. Do not pretend separate clips were captured continuously.

Without host hooks, support explicit source selection/switching; fixed-source recording remains a reliable standalone baseline. Automatic following should mean following the identified controller session, not following the human's OS focus or guessing from window titles. This also prevents one parallel agent's recording from switching to another agent's activity.

Prefer isolated windows/tabs when available. Offer visible-region capture explicitly when menus/popovers are needed. Minimized/hidden surfaces can stop repainting even when their automation API works; report this condition and qualify support per provider.

## 5. Automatic presentation for humans

The default output should show **what the agent tried, what it did, and what happened**.

- Preserve actions and their visible results at a readable speed.
- Shorten long waits using input plus visual evidence. No input does not mean nothing is happening.
- Frame the result, not only the point that was clicked. Keep orientation between steps and use gentle zoom only when it improves readability.
- Keep phones mostly at a static fit-to-frame view; use touch indicators rather than frequent zoom.
- Add restrained chapter/step labels from optional agent intent. Distinguish supplied intent from verified outcome.
- Show failures and incomplete outcomes honestly; offer the original capture for full evidence.

Our package already implements much of this: action observation, delayed result detection, edit maps, chapters, pointer presentation, phone framing and streaming rendering. Improve those defaults rather than building editing UI. Narration, advanced effects, camera overlays and external-editor exports are not prerequisites.

Internally, a sparse contact sheet can support automated export QA. It is a verification step, not an editing product. Check that key actions/results remain visible, output duration agrees with the plan, and the video is decodable.

## 6. What to reuse from the audited projects

| Project               | Relevant pattern for this product                                                              | Boundary                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Agent Browser         | Session identity, separate capture CDP session, frame ACKs independent from encoding           | Do not put the only stop path behind a busy automation connection                  |
| Playwright            | Shared screencast clients, timestamped video, per-page artifacts, cancellation plumbing        | Optional animated-cursor pacing changes task timing; keep raw work capture passive |
| Agent Device          | Mobile discovery/capability facts, native ownership, checkpointed stop, Android chunk recovery | Integrate supported commands/artifacts; avoid rebuilding its device runtime        |
| Cua Driver            | Before/after action evidence, partial outcomes, platform capture backend                       | Its window screenshots and display video have different coordinate spaces          |
| OpenScreen / screcord | Native window capture, first-frame readiness, audio timestamps, durable media                  | Read capture helpers; no editor dependency needed                                  |
| Cap                   | Detached session worker, atomic state, recording-ID delivery and recovery                      | Its inspected MCP is cloud management, not local recording                         |
| WebReel / Screenplay  | Deterministic timing and clear presentation ideas                                              | They drive authored scenarios; that is optional, not our main workflow             |
| Recordly              | Cursor sidecars and capture diagnostics                                                        | Its window mode is a screen-region crop, not isolated capture                      |

Detailed source paths and limitations are in the audit. None is a complete replacement for the package boundary we want.

## 7. Ordered implementation slices

| Priority | Deliverable                                                              | Acceptance                                                                                                                     |
| -------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1        | Correct live-work guidance; shared surface discovery in SDK, CLI and MCP | An agent sees concrete targets it can record; templates/test sources are not presented as ordinary ready surfaces              |
| 2        | Simple reliable stop-and-produce-video flow                              | Retries reuse work; progress survives tool timeout; stop reaches the recorder independently; raw footage remains after failure |
| 3        | First-class macOS window provider                                        | Real-frame readiness; explicit isolated/region modes; movement, scaling, close and minimized cases qualified                   |
| 4        | Common controller event and surface-handoff hook                         | Browser → desktop → simulator produces correctly ordered segments without mixing parallel agent sessions                       |
| 5        | Agent Device provider and importer fidelity                              | Simulator/Android/qualified physical iOS return playable footage; chunk gaps and gesture geometry survive import               |
| 6        | Windows and Linux providers                                              | Native/portal permissions, identity, source loss and backpressure tested on the actual platforms                               |
| 7        | Human-output quality and optional audio                                  | Important outcomes remain readable; no double cursor/touches; audio, when requested, stays aligned through retiming            |

Use a versioned segment/track manifest only as needed to represent source changes, rotation and audio. Keep existing bundle compatibility. Backend progress should use pushed events; CLI status remains available for reconnecting clients.

## Qualification tasks

Test workflows, not only command syntax:

- Any supported browser controller records a click, delayed generation and visible result without manual action-report calls.
- A desktop tool acts through accessibility without moving the system cursor; the result is still explained correctly.
- Two agents record different surfaces concurrently without switching targets or stopping each other.
- One task moves between browser, native window and simulator and produces one understandable result.
- A tool connection closes, an export fails, or a device disconnects; recoverable footage remains and the reported result is truthful.
- Long recording and slow encoding have bounded memory, working deadlines and disclosed missing frames.

The baseline remains the existing 98 passing Screen Studio tests from the audit. New real-platform acceptance runs are required before advertising additional capture support. No production implementation changes were made as part of this clarification.
