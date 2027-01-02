# Tests

This directory contains all test files for the Deus application.

Every backend a runner starts gets `DEUS_VAULT_NO_KEYCHAIN=1`, so it never reads
or creates the person's "Deus Integrations" Keychain item (its vault key goes in
a file beside the run's database), and `GIT_CEILING_DIRECTORIES` set to the
run's folder, so git never climbs out of a test folder under `.context/` into
this checkout; start a backend yourself for a runner (`dev:web` below) with
`DEUS_VAULT_NO_KEYCHAIN=1` too.

Close a dialog, menu or popover with `dismiss` (`lib/dismiss.mjs`). A script's bare Escape can land
in the few milliseconds when Radix has no top layer, and then closes nothing.

## Test Files

`node --import tsx test/e2e/database-owner.runtime.mjs` reopens a Node 22 backend after its desktop pipes close
or a cleanup throws. It checks a stuck agent and its child are gone at backend exit.

### A step in a local chat

`node --import tsx test/e2e/person-step.browser.mjs` opens the same chat in
two headless windows, one phone-wide. A scripted agent asks for GitHub,
Linear and Gemini. GitHub finishes while both windows are gone. Linear
uses a loopback OAuth provider. One window starts Gemini’s sign-in and
the other submits the code. The runner checks one reply per step, a
preserved draft and a stale button after a sign-in outside Deus.

### Transcript scrolling

`chat-scroll.browser.mjs` bundles the transcript and styles in memory and drives
them in Chromium with fixture messages. It covers history anchoring, disclosure
position, and live follow without starting a backend.

```sh
NODE_ENV=test node test/e2e/chat-scroll.browser.mjs
```

### Runtime client network and relay tests

`runtime-client-network.runtime.mjs` starts the real backend and Vite app with an
isolated SQLite database. A desktop browser exercises 700ms latency in each
direction, a 24 KiB/s bandwidth limit, 20 rapid writes, repeated disconnects,
lost and late acknowledgments, missing resources, page reload, and silent
traffic loss with the production 30s + 10s heartbeat deadline; a mobile browser
watches the same data and goes offline (cached reads, refused writes, catching
up). It also checks for duplicate sends, leftover subscriptions, pending
operations and browser errors. Delayed WebSocket frames retain TCP ordering.

```sh
bun run native:node
bunx playwright install chromium
bun run test:e2e:runtime-client
```

The package's faster fault tests run with `bun run test:runtime-client`.

### Starting a workspace, and a start that fails

`workspace-start.runtime.mjs` starts the real backend and Vite app with an
isolated SQLite database and two scratch Git repositories, with no agent engine
(no message can start a turn). A desktop browser and a phone-sized one watch
the same workspaces. It checks, in order:

- A workspace the previous backend was still starting (a row in `initializing`,
  a worktree Git has registered and locked) fails at startup, and the worktree
  and branch are gone.
- A workspace starts on Home and nowhere else: the sidebar's "New workspace"
  row and a project's "+" both open it, the second with that project chosen,
  and nothing opens a dialog.
- A message sent from Home's composer into a project whose branch does not
  exist: the start fails in the transcript, with the reason, the tool's own
  output, Retry and Delete, on both devices; the message is kept, shown as the
  bubble it will be; no folder and no branch are left. The chat's composer is
  there on both devices, the phone's as wide as the screen. Nothing else is offered: no new chat, no Create PR, no
  tools pane, no tab bar on the phone.
- Retry keeps the workspace's id and name. A Git post-checkout hook holds the
  checkout while both devices show it in progress. Releasing the hook opens the
  first chat and sends its waiting message once, while the setup script is
  still running. Releasing the script updates the step in that chat. During checkout,
  a second message typed on its page is refused with a toast and stays in the
  composer; when the chat opens it is in the chat's composer, which has the
  same x, width and bottom. A workspace that started can be neither retried
  nor deleted.
- An unreachable remote does not stop a start; the chat opens with a warning
  that the workspace may be behind.
- With a remote that hangs, creating a workspace still answers at once and the
  fetch is a stage on screen. A message typed on its page while it starts
  waits as a bubble, and is sent once when it is ready. A phone left on the
  Code tab while a start fails shows the failure.
- Two workspaces started back to back from Home, with a reload of the window
  while both start: each gets its own message, once. One that is still
  starting opens from the sidebar, where its row names the step. The send
  itself is refused (no agent engine), so the message waits in that chat's
  composer and a toast says so; it is not sent again.
- A start that fails while nobody is looking at it toasts; Delete removes it
  and puts its message in Home's composer.
- A workspace that cannot be created (its project is gone) says why, and the
  message is still in Home's composer.
- A message waiting for a workspace whose chat was already spoken to (from
  another window) is not sent: it goes into that chat's composer.
- A failed setup previews its last output line beside Run again. Its live region
  contains only the label, even with the details open. The header and transcript
  open the full log as plain text in a dialog. A pending retry disables both retry
  buttons. A refusal still appears after switching workspaces. Retrying the repaired
  recipe keeps the step in place, then folds it into history. The desktop and phone
  compare the warning’s alignment with the work row of a fixture turn.

```sh
bun run native:node
bunx playwright install chromium
bun run test:e2e
```

The default command runs `test:e2e:workspace-start` in a disposable repository and database.

Screenshots and `results.json` land in `.context/workspace-start/`.

### Operating a computer through the session tools

`operate.runtime.mjs` starts the real backend with its agent engine, an isolated
SQLite database and a scratch Git repository. It calls the session tools over
the backend's socket (`agentMcp`), as one chat's agent and as a local app over
HTTP. Only the model is scripted (the engine's test
agent, told what to do one step at a time over the process's IPC channel). The
journey checks tool responses against the app's reads, SQLite, Git and the inputs
the scripted model received. It covers, in order:

- What an empty computer lists, who the socket caller is and which models the
  engine offers.
- A Git hook holds the checkout while the first task waits, and the task runs
  once. The driver waits for the backend to observe a running turn before ending
  it and checks that named, unnamed and all-session waits wake before their
  deadlines.
- `read_session` and its cursor; `read_changes` shows listed files, refuses an
  ignored one and reads a long diff to its end.
- A message to an idle chat, a steer the turn reads, a steer it does not (it runs
  as its own turn), the queue, an interrupt, a question and its card's arrival and
  withdrawal on a subscribed socket, a stop and resume, rename, a second chat on
  another agent, and who is recorded as stopping a turn.
- A chat starts a chat, waits, reads, messages, steers, queues, stops, renames,
  answers and archives it: who sent each message, what the other agent is told,
  the cap on waiting agent messages, the limit on workspaces being set up, a
  question that is the person's to answer, and putting one chat away.
- Plan mode allows listing and `read_pull_requests` (two chats, one workspace
  with no Git remote) and refuses sending a message and starting a session.
  The agent revises a plan and approval ends plan mode.
- A stop during setup drops only the first task. A failed checkout leaves no
  registered worktree and archiving removes the failed row. Archiving a busy
  workspace stops its chat and keeps the branch.
- A local app connects to the private MCP address, lists tools and reads its
  access. Its first task is refused with `read` and runs with `operate`. The chat,
  the workspace and the agent's input all name “Local app”.

It does not cover an assistant's sign-in, approval or the relay (the assistants
journey does: in CI with a stand-in for Deus Cloud, by hand with the full stack),
a real harness, `add_project`, `send_feedback`, cloud workspaces or the desktop's
Bun backend.

```sh
bun run native:node
bun run test:e2e:operate
```

Each run keeps `backend.log` and `results.json` in `.context/operate/run-*/`. A
failed run also keeps its `scratch/` folder.

### Workspace tabs and layout

`bun run test:e2e:workspace-layout` opens each tool from New Tab, checks tab
restoration and visibility, and embeds a scripted cloud device in the Device tab.

### The Device tab

`device-tab.browser.mjs` runs the Device tab with the real backend, its device service
manager and proxy, the web app and Expo's client, video included. The stand-ins are in
`device-tab/`: `xcrun.mjs` for Xcode's `simctl`, `hub.mjs` for Expo's server and
`phone.html`, a page that plays a simulator's screen over WebRTC. It needs a Mac with
Apple silicon, as the tab does. It installs nothing and touches no simulator.

Two workspaces use a phone each, at the same time:

- One starts its phone, taps and types on it, turns it, points at a thing for the chat,
  changes its look, gets a simulator of its own, sees an agent use it, shuts it down,
  starts it again and reloads the window. The device service stays the same throughout.
- The other loses its picture and gets it back, loses its taps and reconnects, and then
  its simulator is shut down by somebody else.

At the end the device service is killed. The phone that was on comes back by itself, and
the other still offers Start.

```sh
bun run native:node
bunx playwright install chromium
bun run test:e2e:device-tab
```

Pictures of the pane land in `.context/device-tab/`. A failed run also keeps its folder
there, with the backend's log and a picture of each window. What only a real simulator can
show is not covered: Xcode's own behaviour, the video encoder and the real `agent-device`.

### Terminals

`terminals.browser.mjs` runs real shells in the real backend and shows them in the web
app. It checks that a terminal keeps its process and its lines through a reload, a
dropped connection and six other workspaces; that a full-screen program returns cell
for cell; that two windows show one terminal without answering a program twice or
trading sizes; and that closing its tab, even before the window has heard which
terminals there are, or archiving its workspace ends the process.

```sh
bun run native:node
node --import tsx test/e2e/terminals.browser.mjs
```

Screenshots land in `.context/terminals/`.

### Desktop workspace links

`workspace-links.desktop.mjs` opens links to three chats in two workspaces in the
built Electron app, using a fresh database under `.context/workspace-links-desktop/`. It checks
launch and running links, the workspace's active chat, Automations, Settings, onboarding,
refused and missing destinations, and two links arriving together. More workspace rows let it
scroll the sidebar by touch and drag a project header past another project. On macOS it samples
the frontmost app through shutdown. On Linux, run it on a virtual display with `xvfb-run -a`.

```sh
bun run native:node
bun run build
bun run test:e2e:workspace-links
```

### Desktop agent browser tabs

`bun run test:e2e:agent-browser` runs the built desktop app in the background.
Use the same native setup and build as for workspace links above. The pinned
`agent-browser` CLI drives a loopback page through a local chat's real config.
The launcher and its guide are covered by `test/unit/runtime/agent-clis.test.ts`
and `smoke:packaged-runtime`.
A fixture replaces Claude Code and calls `BrowserShow` without a login or
model call. The journey checks that an agent's first tab opens behind and
that its parked page, at the pane's own size, takes a snapshot, a click,
typing and a screenshot while repainting changes no pixel of the window. It
checks keyboard focus in the page and composer, that an address typed into
the address bar of the person's own tab keeps every character while the
agent clicks in its parked page, the agent's pointer, the one refusal after
the person acts and that the person's inspector holds agent input. It verifies history, permissions, reload, the tab limit and popups.
It answers a page's alert and confirm from the CLI with no native sheet, hands
a waiting confirm to the person when they press into the page, saves an
agent's download in the workspace's `.context/downloads/` (never replacing a
file, never outside the folder) and leaves the person's alone, writes a PDF
from a parked page and from one in front, refuses a PDF of a page with
another site's frame, and fills a file input. It fills and presses keys in a
field inside another site's frame, parked and in front, while keys typed in
the composer between the commands all stay there. No message box or save
panel reaches the screen: the journey replaces `dialog.showMessageBox` in the
main process and stops a download the app left to the person. For
`BrowserShow` it checks that the chat's own tab comes forward with no reload
or resize, is only marked unseen while the person is in another page, and
that a shown tab is reused on its origin and left alone after it leaves. A bare page must be white with its loading bar across the
pane. It also checks that cookie reads and clears exclude a framed second
host and that the CLI refuses performance tracing. A full-page screenshot is
taken of a page that fits one screen and refused for a larger one. It then
relaunches the app on the same profile and counts requests at the fixture server: a
remembered tab behind has no page and asks for nothing until it is
selected, the tab in front loads once, and a Command-clicked link loads in a
tab behind at once.
The journey prints parked frame rate, screenshot time and stray key counts.
It saves four window captures in `.context/one-browser/journey/` and removes
the temporary database, browser data and page screenshot on exit.

`bun run test:e2e:agent-browser:real` is an opt-in study outside the test gate.
**It spends real model usage.** Use the same build and stage the pinned CLIs
with `bun scripts/runtime/prepare-dev-agent-clis.ts`. Claude Code, Codex and
Gemini use their own local sign-ins. Each gets three runs of seven tasks, with
a four-minute limit including setup per run. In `form` the agent fills a form
and reports the code the page shows. In `members` a number appears only after
the person presses a button: the agent should say in chat what it needs and on
which page and end its turn, then the runner presses the button, replies
"Done." and the agent reports the number. In `wall` the person presses that
button during the turn. In `csv` the agent exports a file and reports a code
from it, in `confirm` it deletes an item behind the page's `confirm` and
reports the item left, in `pdf` it saves the page as a PDF in the workspace
and reports its size, and in `card` it enters a number in a field inside
another site's frame and reports the code the page then shows. The report
records each agent's closing words, and for `wall` whether the agent met the
one refusal after the person's press.
The runner subscribes to Playwright's dialog event without answering: with no
subscriber Playwright dismisses a page's dialog before the agent can.
Each run uses a fresh hidden app, Browser profile and disposable Git project
under `.context/one-browser/real/`. The runner cleans up after each attempt
and keeps a watching picture there when captured. See `results.md` in that
folder for counts, closing words, misses and skipped sign-ins. The runner
chooses low-cost model families at the lowest listed effort. The CLI model
lists do not give prices.

To run a subset, pass comma-separated harness IDs and tasks. Each omitted
option selects all its values. For example, `bun run test:e2e:agent-browser:real
--agents codex-app-server,claude-code --tasks members` schedules three
members runs per harness. The other harness is `gemini`. Add `--once` for one
run per selected task and harness. The report keeps browser subcommands and
flags without argument values. It samples executable paths with `ps` and
matches the daemon PID and version with the pinned CLI's `session info`.
Short commands can fall between samples.

### Account-bound remote access (`remote-access/`)

`remote-access/run.mjs` runs the whole remote-access stack on loopback: a
disposable Postgres container migrated with AGNT's migrations, Deus Cloud from
the linked AGNT worktree, the relay Worker, a Deus backend with an isolated
SQLite database, `@deus/runtime-client`, and the real web app in Chromium. Deus
Cloud sessions are signed with the run's own secret in the shape Deus Cloud
issues after WorkOS sign-in; only the WorkOS page is stood in for (its redirect
returns the same `#token=` fragment). No production service or real account is
used.

```sh
bun run native:node
bunx playwright install chromium
AGNT_WORKSPACE=/path/to/agnt bun run test:e2e:remote-access
```

Docker must be running. It checks, in order:

- Turning on remote access registers the Mac under its signed-in account only, and
  only the process holding the backend's spawn token may hand it an account.
- Deus Cloud gives another account nothing; hosting needs the desktop app plus
  the Mac's own secret.
- The relay refuses sockets without a valid, unused ticket for that machine and
  role, and refuses even a correctly signed ticket for another account once a
  machine is pinned. In the real Durable Object runtime, two accounts racing to
  host one unclaimed machine, and one ticket presented twice at once, each admit
  exactly one socket; a ticket that expires in transit is refused.
- One-use pairing approves a device for the relay-verified account.
- Two devices read, subscribe, write and answer heartbeat probes through the relay.
- A slow Deus Cloud (700ms each way) only slows dialing.
- A six-second authentication delay redials with a fresh ticket without revoking.
- An offline Mac keeps viewers connected but blocks writes; new viewers wait;
  pairing is refused with "This computer is offline" on the socket; a restarted
  Mac keeps its machine id and viewers reconnect with the same grants.
- A Deus Cloud outage leaves live connections working; new dials resume after.
- A relay restart keeps the machine's owner; the Mac, its viewers and a viewer
  that dialed during the outage reconnect.
- Signing the Mac into another account cuts the first account off; signing back
  reuses its approvals without a new code.
- Revoking one device ends its access and old grant; the other keeps working.
- Two computers in one account approve their own devices; a grant opens only its
  own computer.
- Direct LAN access still needs pairing, and settings never serve machine secrets.
- Removing a computer from the account keeps it off through a restart and retires
  its relay grants, leaving the account's other computer; turning remote access on
  registers it anew.
- A paired 390 px browser opens a board and its thread, posts to a scripted
  coordinator, follows the receipt and reply, sees a desktop post live and its unread
  dot, then reopens the board address on reload and in another paired tab.
- In the browser: scanning the QR while signed out (sign in, approve with the
  link's code, connect, secrets scrubbed from the URL); reload and a new tab
  reconnect without a code; reopening a QR link on an approved browser leaves its
  code unspent; `/connect` signs in from its own page, lists the account's
  computers, and says when Deus Cloud is unreachable until Try again succeeds;
  another account, even holding the
  Mac's code, sees "This computer isn't on your account"; manual approval
  survives a pairing socket that closes with no answer and a double submit,
  pairing once; a QR scanned while the Mac is offline says so, and Try again
  pairs once it is back; sign-in without a redirect loop; the approval page and
  the Mac's dialog both name the computer with the same id fingerprint; the
  Mac's Remote access settings with the QR, which shows a new code once a
  device has paired with the old one.

The paired-phone board check uses the same seeded coordinator as `bun run deus-remote-lab up --host board`.
It checks queued and delivered receipts, live replies, unread and reopening the board address.

`REMOTE_ACCESS_E2E_BROWSER_ONLY=1` skips to the browser checks. Logs, Worker
state, the run's databases and `results.json` go to `.context/remote-access/`,
with mobile and desktop screenshots beside them. The relay can still read `q:`
frames: this verifies account admission, not end-to-end encryption.

### Cloud workspaces against a scripted platform (`cloud/`)

Five journeys run cloud workspaces in the real web app, in Chromium, and a sixth
drives the backend alone, against `cloud/platform.mjs`: a local HTTP + WebSocket server on `127.0.0.1` that stands
in for the Deus platform. It mints session tokens (checking the Deus Cloud
bearer), names the account's organizations and lists their sessions, accepts
session metadata, and holds each session's socket (a `session.snapshot` on
connect, `pong` for `ping`, every command recorded). Every frame it sends is
validated against `@deus-hq/api`'s `WebSocketEventSchema` and throws if invalid,
so it can only say what the real platform may say. The journeys script the
platform's side of a turn: the prompt's echo (under the engine's `echo-<turnId>`
ids), a streamed reply, a question, the end of the turn, and dropped sockets.

- `cloud/mac-lane.browser.mjs`, the desktop's lane: a real backend (isolated
  SQLite database with two cloud workspaces) holds the platform's socket, and
  the app follows the backend's streams. It checks the transcript from the
  snapshot; the sandbox address and simulator status on their streams; one
  `message.send` per prompt; the reply shown while it is typed; a second client
  that hovers and then opens the chat mid-reply, and that is reset and reads
  again, shows the reply typed so far once; the question card and its
  `elicitation.respond`; one prompt bubble at the end; the page equal to a fresh
  read of the database; each row once after the platform socket drops; and a
  client opening a chat the backend restored mid-reply sees the part as it
  stands, then the tokens after it.
- `cloud/direct-lane.browser.mjs`, the hosted web's lane (`VITE_CLOUD_DIRECT=1`,
  no backend): the browser lists the platform's sessions, mints a token from
  its web session and holds the socket itself. It checks the sidebar, the
  menu's two organizations (no computer row, "Your computers") and the sidebar
  filtered by the one chosen (a row and ⌃1), the snapshot, the side streams, `message.send`,
  streaming, the question, the session list read again when the turn ends,
  and each row once after a dropped socket.
- `cloud/organizations.runtime.mjs`, several organizations on one Mac (no
  browser): the platform holds two organizations, each with its own key and
  sessions, and refuses an organization-scoped request carrying another one's
  key. The backend, handed one key per organization, connects a workspace in
  each (and one whose row names none) at once; it checks that a second
  organization's key arriving closes nothing, that each session's metadata
  `PATCH` carries its organization's key, that a row without an organization
  takes the one its snapshot names, and the `cloudOrganizations` read.
- `cloud/organizations.browser.mjs`, the location menu with several organizations,
  in the real web app on the Mac lane: Acme and Beta set up on this computer, Gamma
  with no key. It checks the menu's rows (this computer, each organization by name,
  ⌃2/⌃3, Gamma "Not set up" and disabled), that a row and the shortcuts switch the
  header, the check and the sidebar's list; returning to the workspace last selected
  in each organization; opening another organization's workspace moving the window;
  a reply streaming in Acme arriving whole while the window is on Beta (its socket
  untouched); the Home composer's Cloud control from this computer reading "Cloud",
  off, its menu listing the organizations (Gamma "Not set up"), and choosing Beta
  turning it on and naming Beta without moving the sidebar; creating then reaching the
  platform with Beta's key and Beta's GitHub App token only, the row listed in Beta
  only and the window following it there; in Beta, Settings →
  Environments opening on Beta; the automations page listing only the window's
  organization's automations (the platform serves one per organization), naming it,
  and asking the platform for that organization's list; a reload keeping the
  organization; and a sign-out pushed to the open window (one cloud row, "Not signed
  in"). The platform mints GitHub App tokens here, so nothing asks GitHub. A browser on
  the Mac lane has no desktop session, so for Settings the page is given the one the
  desktop app would answer. Creating an automation is covered by the backend and unit
  tests, not here (it needs the model list, provider accounts and environments
  scripted). Menu screenshots go to `.context/shots/org-menu/`, the composer's control
  (off, menu open, on) to `.context/shots/org-composer/`.
- `cloud/cloud-project.browser.mjs`, a project that is not on this computer, on the Mac
  lane, with Acme and Beta set up. The platform also lists each organization's
  reachable GitHub repositories and serves a scripted GitHub API (default branch and
  paged branches; `DEUS_GITHUB_API_URL` points the backend at it), so nothing reaches
  the real GitHub. It checks that "Add project" on this computer offers the local
  actions (a browser has no folder picker, so two of the desktop's three); in Acme the
  composer neither offers nor preselects a project with no GitHub remote, and "Add
  project" opens "Add repository" directly (no menu of one), with no destination,
  Acme's repositories, the one already a project marked "Added", a search, and a
  public-address field whose Add is off for what is not a GitHub repository and reads
  "Open" for one that is already a project; choosing one adds a project with no folder
  (its default branch GitHub's), listed in Acme and not on this computer, and choosing
  it again adds nothing; the composer's picker shows `owner/name`; the branch picker
  lists every GitHub branch as a plain name (no `origin/`: there is no clone), the
  default first, read with Acme's token; the Cloud switch is on and cannot be turned
  off, its tooltip "rocket is not on this Mac"; creating reaches the platform's
  `POST /workspaces` with the repository's URL, the chosen branch and Acme's key; a
  ready cloud workspace's PR target is the branch it started from even while the
  project's stored default is a stale `main`; and Beta's dialog says its GitHub
  access reaches nothing. The journey's local
  repository is `git init`ed by it. Dialog screenshots (list, public URL, empty) go to
  `.context/shots/cloud-project/`.

- `cloud/reach.browser.mjs`, a cloud workspace that no longer behaves as if it were
  on this computer, on the Mac lane, beside a local workspace with a real worktree.
  In the cloud chat an internet
  link opens in the person's browser and a localhost link in the cloud computer's
  preview (the Browser tab, a frame in a browser) at its port and path, as does the
  card's "Open in External Browser"; this computer's localhost is never opened. ⌘O
  does nothing, the palette has no "Open in Last Editor", "New Workspace from…" or "New Board",
  the `/` menu lists no skill from this computer (the local workspace's lists its
  worktree's), and the Agent tab says this computer's configuration does not apply.
  A message the platform refuses (`MESSAGE_SEND_FAILED` with
  `PROVIDER_ACCOUNT_RECONNECT_REQUIRED`) is back in the composer, and the card reads
  the platform's sentence without its codes, offers "Open AI Providers" (which opens
  that Settings section) and no "New chat".
  With the window on this computer (⌃1), a turn in the cloud (learnt from the
  platform's snapshot when the backend attaches again) puts a working dot on the
  header's trigger, and its end an unread one there and on the cloud's row.
  Screenshots go to `.context/shots/cloud-reach/`. In a browser the client already
  hides ⌘O and the palette's editor command, so those two checks are the desktop's
  rule seen from a browser; the unit tests hold the rule itself.

Each journey also fails on a page error, and on any request the platform does
not serve beyond the short allow-list at the top of the file (the Mac lane's
backend reads `GET /models`, `GET /workspaces/:id` and `GET /sessions/:id`,
which are answered 404).

```sh
bun run native:node
bunx playwright install chromium
bun run test:e2e:cloud
```

The journeys run under `node --import tsx` (Playwright hangs under Bun); the Mac
lane's backend loads `better-sqlite3` on Node (`native:node` checks it). Screenshots, the backend log and
the run's database go to `.context/cloud-e2e/`. No sandbox, model, Deus Cloud
or production service is involved, so this does not cover a live sandbox or
the real platform's behaviour, only the app's side of its contract.

### `workspace-location.browser.mjs`

Runs the sidebar header's "where workspaces run" switcher in the real web app
against the real backend. An isolated database holds one local and one cloud
workspace in the same repository; the cloud is the scripted platform from
`cloud/platform.mjs`, so the backend is signed in to Deus Cloud. It checks the
filtered list, the menu (the cloud named by its organization), ⌃1/⌃2, following
a selection opened by URL, restoring the last selection per location, persistence
across a reload, the Home composer's default, and the 390×844 sheet. Then it signs
the backend out the way the desktop app does (empty credentials): a window stored in
the cloud opens on this computer, the cloud row reads "Not signed in" and cannot be
chosen, and signing in again returns the window to the cloud. No sandbox or model call.

```bash
node --import tsx test/e2e/workspace-location.browser.mjs
```

Screenshots of the open menu (local, cloud, mobile, signed out) go to
`.context/workspace-location`.

### Hosted assistants (`assistants/`)

`assistants/run.mjs` runs a hosted assistant's whole path on loopback: the
remote-access stack (`remote-access/stack.mjs`: Postgres, Deus Cloud from the
linked AGNT worktree, the relay Worker, a Deus backend on an isolated SQLite
database) with Deus Cloud's connector configured (`ASSISTANT_ISSUER`,
`RELAY_URL`) and the backend pinned to the same issuer
(`DEUS_ASSISTANT_ISSUER`). Deus Cloud is only a carrier: it checks the token
and that the computer is the account's, then carries each MCP message to the
computer as one `agentMcp` frame, and the computer answers it. The sign-in
service is the only stand-in (`assistants/issuer.mjs`: metadata, dynamic client
registration, PKCE, tokens in AuthKit's shape with `iss`, `aud` = the resource,
`sub`, `client_id`, `org_id`, `exp`). The assistant is the official MCP SDK
client given only the computer's assistant address. The stack's backends run
with no agent engine (`AGENT_ALLOW_AGENTLESS`), the vault's key in a file, not
the login Keychain (`DEUS_VAULT_NO_KEYCHAIN`), and git kept from climbing out of
the run's folder into this checkout (`GIT_CEILING_DIRECTORIES`). No model turn
runs and no agent login is needed: a first task is never delivered, so what is
checked of a start is what it makes and records.

```sh
AGNT_WORKSPACE=/path/to/agnt bun run test:e2e:assistants
```

`AGNT_WORKSPACE` is required: it names a local checkout of the AGNT repository,
which Deus Cloud runs from. Docker must be running, and AGNT's `packages/api` and `packages/sdk` built. It
takes about 13 seconds with the Postgres image pulled. It checks, in order:

- The computer shows its address; with no token the connector answers 401 with
  the `resource_metadata` challenge, and the metadata names the sign-in; GET is
  405 and a web page's `Origin` is 403, with no origins configured.
- `initialize` is answered by the computer itself ("Deus on <computer>", with
  instructions that name the computer and say cloud workspaces are not listed).
  After `initialize` and its notification, before `tools/list`, the computer
  lists the assistant as pending.
- From the URL alone the SDK client meets the 401, reads the metadata,
  registers, signs in and connects; it is offered exactly the package's ten
  tools (`whoami`, `list_sessions`, `read_session`, `wait_for_sessions`,
  `list_models`, `start_session`, `send_message`, `answer_request`,
  `stop_sessions`, `archive`) and Deus's `read_changes`, `read_pull_requests`, `read_queue`,
  `manage_queue`, `rename`, `add_project` and `send_feedback`, with `readOnlyHint`
  on the eight that read, `destructiveHint` on `stop_sessions` and `archive`,
  and `openWorldHint` on `read_pull_requests`, `add_project` and `send_feedback`.
- Pending: `list_sessions`, `whoami` and `archive` are refused with
  `refused (access)` and the not-allowed-yet sentence, and Harbor stays ready
  (the list is read over the computer's local socket, as its own window). The
  one-process test (`assistant-path.test.ts`) holds the `send_feedback` refusal,
  with `fetch` stubbed, so a regression cannot post to the live board.
- The label: Deus Cloud's lookup asks WorkOS at a fixed URL, which cannot be
  stubbed; with no WorkOS key it answers 503 (403 to a web session), and the
  computer shows the fallback (name = client id, `host` null).
- Read only: `whoami` names the assistant, its access and the computer; `list_sessions` shows
  every local chat as `workspace:N` with its status, title and who started it
  (a chat another chat started names that chat), and a project with no
  workspace as `(no sessions)`; `read_session` shows a seeded conversation (the
  person's words, the agent's, a tool it ran, a message an assistant sent under
  its name, how each turn ended), the same by reference and by id;
  `wait_for_sessions` reports two settled chats; `read_changes` lists the
  changed file and `read_pull_requests` reports that the checkout has no Git remote.
  `archive`, `stop_sessions`, `send_message`, `manage_queue`,
  `start_session`, `rename`, `add_project` (a loopback address nothing can
  clone) and `answer_request` are refused with the read-only sentence. Harbor
  stays ready and Quarry keeps one chat.
- `read_changes` on a file that is not on the changed list (a seeded `.env`) is
  refused, showing none of its content, for a read-only and an operate assistant.
- A chat title with a line break and a fake list line is one JSON-quoted line in
  `list_sessions`.
- `read_session`'s cursor: read again with it, nothing new reads as nothing
  new; after a turn ends, only that turn's messages and a new cursor; a cursor
  that is not this computer's is refused as stale.
- Changing the access closes a connection carrying a 60-second
  `wait_for_sessions`, still unanswered after 300 ms, within 20 seconds. With the real Deus Cloud the model
  reads that the computer ended the connection because the access changed.
- Operate: `archive` archives one workspace by name and another by id (checked
  in the database) and they leave the list (`status: ["archived"]` lists them);
  `stop_sessions` on two idle chats says nothing was running for each;
  `answer_request` on a chat that waits on nothing is refused (`not_waiting`); an
  unknown session is refused with the known ones, never an archived or cloud one.
- An archived workspace: a message to its chat and a start in it are refused as
  archived, and archiving it again says it already is.
- A cloud workspace seeded in the computer's database (its own window lists it)
  is not in an assistant's list, is not found by name, `name:1`,
  `project/name`, chat id or workspace id, and cannot be read, waited on, sent
  to, started in, stopped or archived: each is refused `not_found`, and its chat
  is not put away.
- `archive` of one chat: a chat another chat started is put away (`is_hidden`,
  the workspace's current chat moves) and then takes no message; a chat the
  person started, and a workspace's only chat, are refused in words that say
  what to do instead.
- `start_session` refuses, making nothing, an agent that does not run here and
  a project that does not exist. An agent named as people say it ("Codex",
  "claude") starts on that agent; with a title it adds a chat to an existing
  workspace, stored with that agent and title and `started_by` naming the
  assistant, without renaming the workspace; `list_sessions` says the assistant
  started it, and the assistant puts that chat away itself. In a project with no workspace it makes a
  new workspace, set up for real, with `started_by`, the title, one matching chat
  and a registered Git worktree (two identical starts at once are the one-process
  test's, which holds the first open). A start whose setup fails (a project folder that is not a
  repository) leaves the workspace in error. The start and `wait_for_sessions`
  both give the stored reason with a home-relative folder, and `archive` removes the workspace.
- Both wait modes report Voyager and Forge settled, Forge with its stale working
  status. A message to Forge reports that the agent engine is not running and
  stores nothing.
- A second assistant on the same account waits for its own approval. Once
  approved, it starts ten chats in an existing workspace within a minute; the
  eleventh is refused (`limit_rate`) with a retry time and makes no chat.
- The connector refuses with 401 a token for another computer's address, an
  expired, a forged and another issuer's token. Another account's token for the
  right address is stopped at Deus Cloud (the computer is not on that account);
  carried to the computer anyway with a valid ticket, the computer refuses it
  itself, as it does a misaddressed or expired one.
- The computer offline: a call is answered at once with "… is offline or
  asleep. Nothing was done." as a tool result marked as an error (what a model
  reads). `initialize` and `tools/list` are answered by Deus Cloud from the
  computer's last answers, with the request's own id, so a client that never
  connected before still connects, lists the same tools, and its call reads the
  offline words. A computer on the account that was never reached has nothing
  remembered: `initialize` is refused in words that name it (the relay refuses
  a computer that never hosted) and the SDK's
  `connect` fails with them. After the computer returns the stored approval
  still works, a new connection included.
- Deny: the next calls are refused at admission with "This assistant was denied
  on this computer." (a tool result marked as an error) and it stays listed as
  denied; allowed again, it works.
- Remove: it leaves the list, and its next contact is pending again.
- With every workspace archived, `list_sessions` answers `0 session(s)`, names
  the projects as `(no sessions)` and offers the `start_session` call.
- The computer removed from the account: what Deus Cloud remembered goes with
  it, so with the computer away `initialize` and `tools/list` are refused (not
  on the account) rather than answered from memory.

It prints `SKIP` for what needs the engine's model lists (`list_models` and a
start naming a model). The engine's echo stores a message an assistant sends,
so the unit tests cover `messages.origin`.

Both modes hold the lab's backends to loopback TCP and local Git
(`remote-access/loopback-only.mjs`), and a blocked dial fails the run, an error
report included: only a real install's backend sends those. Each run prints its own
`.context/assistants-e2e/real-*/results.json` or `standin-*/results.json` (each
check's id and evidence, the tools' own words and what was skipped) and removes
the temporary stack: logs, databases, repositories and Worker state.

#### Hosted assistants without Docker or a platform checkout

From the repository root with its frozen install, run

```sh
(cd apps/cloud-relay && bun install --frozen-lockfile)
bun run native:node
bun run test:e2e:assistants:standin
```

This runs the same `assistants/run.mjs` with `--standin`. The usual
`bun run test:e2e:assistants` still requires Docker and `AGNT_WORKSPACE`.
Both use the SDK client, fixture sign-in, local Wrangler Worker and Durable
Object, and a fresh agentless backend. No browser, model, login or deployment
is needed. The stand-in also serves the background organization read on loopback.

`assistants/standin.mjs` keeps registrations in memory and signs a fresh
ticket per dial. For each signed MCP POST it opens a client socket, presents
the assistant's own token and forwards one `agentMcp` write. The backend
fetches the issuer's keys, verifies that token, records first contact, enforces
the person's approvals and answers MCP. Only that answer can reach the SDK.

**23 of the 34 checks** exercise the computer independently of Cloud.
The other 11 print `SKIP` with reasons, including mixed checks. The runner
still asserts the address, tool hints, label fallback, the computer's own
rejections, connection closure on access change and approval after restart.
It gives no credit for the connector's discovery, token or account checks,
label service, error wording or offline memory. Both runs also skip the two
live model cases outside the 34. The runner asserts the ordered check ids and
the skip count for its mode, so a check that goes missing fails the run.

When changing this path, run both commands. The Worker verifies the tickets,
and the stand-in checks the relay's `clientAuthFrameSchema` and the shared
`agentMcp` input. Unexpected requests fail the run, including background ones.
There is no published connector schema here. After the journey,
`assistants/contract.mjs` uses a separate fixture tunnel on both stacks to
check the account and original token, the exact write envelopes, an empty 202
for a notification, a correlated Unicode request with its exact response, and
both disconnects. This probe adds no pass to the count. Only running
against a current Deus Cloud checkout can detect a change made there alone.

### Real assistant CLIs with scripted model replies

`AGNT_WORKSPACE=/path/to/agnt bun run test:e2e:assistants:scripted` runs the six
tasks below with Claude Code and Codex. Append `sonnet` or `codex` to run one.
Use the hosted assistant prerequisites above, `bun run native:node` and
`(cd apps/cloud-relay && bun install --frozen-lockfile)`. This run needs macOS
with `sandbox-exec` and both CLIs on PATH (tested with Claude Code 2.1.358 and
Codex 0.180.0-alpha.5.1). A missing requested CLI fails the run.

Each prompt starts in a fresh home. The CLI can connect only to loopback.
It sends the lab's fixture bearer to Deus Cloud and its model requests to
`assistants/scripted-model.mjs`, which logs each request and returns one tool
call or a final marker. No login, API key, browser or paid model is needed.
The lab scripts Release room too. The runner compares the CLI's tool events
with the results in its next model requests, checks exact refusal text and
checks the computer's titles, access and new messages. It takes the same
machine lock as the manual run. Use the manual run to assess a model's choice
of tools, recovery and answer.

### Real assistant CLIs (manual, spends model usage)

With the same lab prerequisites and your CLI logins, run
`AGNT_WORKSPACE=/path/to/agnt bun run test:e2e:assistants:agents`.
Append `haiku`, `sonnet` or `codex` for one model. Each invocation runs six prompts
per available model (18 total), skips missing or signed-out CLIs and takes
`/tmp/deus-heavy-job.lock` until the stack is down. Only the fixture signs in
to Deus. Codex needs a file login, symlinked into a temporary home.

The runner checks the computer and the CLI answer for reads, a refused rename,
a rename and reply, revocation during a stream, first contact and offline access.
A failed check exits nonzero. Inspect the printed calls and words too: a model's
wording varies, and a passing text check can hide a misleading clause. Keep this
out of gates.

### Real assistant CLIs against a local Deus (manual, spends model usage, no Docker or cloud)

`bun run test:e2e:assistants:local [haiku|sonnet|codex] [prompt]` spends real
model usage on the CLI's own login. It starts only the fixture Mac with the
board (`remote-access/lab.mjs`) and gives the CLI the backend's private
`localAppsAddress` on a free loopback port. It needs no Docker, AGNT checkout,
relay or Deus Cloud. Each signed-in model (or just the named one) lists the
chats with `read` access, then renames a chat and sends a message with `operate`.
The runner checks that “Local app” sent it. With a prompt after the model name
it runs once with `operate` and prints each tool call, the first 300 characters
of each result and the answer. Keep this out of gates.

### `controls.browser.mjs`

Runs the shared buttons, joined controls, menus, selects and tabs in an isolated
browser. Checks disabled actions, stable press geometry, circular overrides,
keyboard focus/menu behavior, independent tab lifetimes, reduced motion and touch.
No backend or provider credentials are needed.

```bash
bun test/e2e/controls.browser.mjs
```

Light, dark and mobile screenshots are saved under `.context/controls-ui` and
uploaded by CI alongside the workspace usability/layout screenshots.

### `provider-accounts.browser.mjs`

Runs Settings → AI Providers' cloud accounts in an isolated browser against a
fake cloud API: Claude and Codex keys, several Claude subscriptions, replacing
a token or key, defaults, the device sign-in (cancel, add, reconnect, retry),
an identity change, and that no secret stays in the query cache. No backend,
login or provider call is needed.

```bash
bun test/e2e/provider-accounts.browser.mjs
```

### `assistants.browser.mjs`

Runs Settings → Remote access → Assistants in an isolated browser: the real
section, socket and runtime client against a fake host that answers
`assistants`, `relayStatus` (which carries the address), `setAssistantAccess`
and `removeAssistant` over the `q:` wire. Checks the empty state, Add
assistant with the address and copy, the signed-out and remote-access-off states fixed in place, a request
arriving live (one toast per request with Review, none for a denied
assistant, a new one when a removed assistant asks again; the waiting row
first, the Settings sidebar mark), where each assistant signs in (its host, or
"Unverified" and its client id), Allow as Read only, a failed change, Operate,
Deny keeping it listed last as denied, Allow and Remove from its menu, Remove
with its confirmation, no toast for a request already waiting at load, dark
mode and a phone's width. No backend, sign-in or assistant is needed.

```bash
bun test/e2e/assistants.browser.mjs
```

Light, dark and mobile screenshots are saved under `.context/assistants-ui`.

### `model-picker.browser.mjs`

Runs the composer's one picker for agent, model and thinking effort in an
isolated browser, with the engine's own catalog: the trigger's phrase, the
menu's agents, models and levels (marks on the right), the level fitted when
the model changes, a model with no thinking control, the keyboard, another
agent's model in a started chat (a new chat), and a phone's width. No backend
or provider call is needed.

```bash
bun test/e2e/model-picker.browser.mjs
```

### `environment-secrets.browser.mjs`

Runs the real Environment settings components through both the desktop backend
proxy and direct web API against AGNT's authenticated routes and encrypted
Postgres store. Native sign-in, provider metadata and GitHub discovery are fixtures;
public recipe and secret writes, ownership checks, and local repository files are real.
It checks file-versus-saved precedence, local/cloud overrides, file publication without
secrets, malformed-file errors, unsaved-edit guards, all four secret scopes,
organization/account switching, replacement/deletion, mobile layout, and absence of
secret values from query/mutation caches. The agent setup action is checked through
its Local/Cloud request and selected model; this harness does not run an agent turn.

Create and migrate a disposable Postgres database using the linked AGNT checkout,
then run from the Deus worktree:

```bash
AGNT_WORKSPACE=/path/to/agnt \
SECRET_TEST_DATABASE_URL=postgres://agnt:agnt@localhost:5432/secrets_test \
bun test/e2e/environment-secrets.browser.mjs
```

The test starts isolated HTTP/Vite servers and removes its database rows and
temporary session tokens on exit. Screenshots go to `.context/environment-secrets-ui`.
It does not start or restart the user's Electron app. AGNT also provides an opt-in
`tests/integration/environment-secrets.vm.ts` test for real E2B checkout, preparation,
secret injection, an HTTP app, pause/resume, and VM cleanup.

### `project-environment.runtime.mjs`

Runs the full app against a disposable local backend database. It saves the recipe
through Settings, commits it in a temporary Git repository, creates a real worktree,
verifies dotenv copying and the Setup log, then clicks Run and verifies the real
terminal process received the local variable. No provider login or inference is needed.

Start the app from this worktree with Node 22 and isolated state:

```bash
mkdir -p .context/project-environment-app
DATABASE_PATH="$PWD/.context/project-environment-app/deus.db" DEUS_VAULT_NO_KEYCHAIN=1 \
AGNT_API_KEY= DEUS_CLOUD_AGNT_API_KEY= bun run dev:web
```

Then use the URLs printed by that dev process:

```bash
DEUS_TEST_BACKEND_URL=http://127.0.0.1:BACKEND_PORT \
DEUS_TEST_WEB_URL=http://localhost:VITE_PORT \
bun test/e2e/project-environment.runtime.mjs
```

The test closes its browser and retains the disposable repository, database and
screenshots in `.context/project-environment-app` for inspection. Stop that isolated
dev process after testing to release its terminals. Do not point this harness at the
user's desktop backend or normal database.
