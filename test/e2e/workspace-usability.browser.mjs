/* global window, document, innerWidth */
// Actual React components and HTTP client; local API/WS boundaries simulate failures.
// Run: bun test/e2e/workspace-usability.browser.mjs
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "vite";
import tailwindcss from "@tailwindcss/vite";
import svgr from "vite-plugin-svgr";
import { chromium } from "playwright";
import { WebSocketServer } from "ws";
import { freePort } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const artifacts = path.join(root, ".context/workspace-usability-ui");
await mkdir(artifacts, { recursive: true });
await writeFile(
  path.join(artifacts, "entry.tsx"),
  `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GithubCloudAccess } from "@/features/settings/ui/sections/GithubCloudAccess";
import { CloudSection } from "@/features/settings/ui/sections/CloudSection";
import { OnboardingOverlay } from "@/features/onboarding/ui/OnboardingOverlay";
import { AssistantTurn } from "@/features/session/ui/AssistantTurn";
import { MessageItem } from "@/features/session/ui/MessageItem";
import { TurnFooterSlot } from "@/features/session/ui/TurnFooter";
import { SessionComposer } from "@/features/session/ui/SessionComposer";
import { SessionPanel } from "@/features/session/ui/SessionPanel";
import { composerStore, emptyComposer, sessionComposerActions } from "@/features/session/store/sessionComposerStore";
import { useFirstMessageDelivery } from "@/features/session/hooks/useFirstMessageDelivery";
import { pendingFirstMessages } from "@/features/workspace/store/workspaceStartStore";
import { makeCloudFrameHandler } from "@/features/session/cloud/cloudFrameHandler";
import { SessionProvider } from "@/features/session/context";
import { FilesView } from "@/features/workspace/ui/FilesView";
import type { Workspace } from "@/shared/types";
import { useChatTabs } from "@/app/layouts/useChatTabs";
import { chatTabLabel } from "@/features/session/ui/tabs/types";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { queryKeys } from "@/shared/api/queryKeys";
import { useUIStore } from "@/shared/stores/uiStore";
import { call, selectRuntime } from "@/platform/ws";
import { Toaster } from "@/components/ui/sonner";
import "@/global.css";
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
window.welcomeCommands = [];
if (location.search === "?onboarding") {
  selectRuntime().call = call;
  window.requestedClone = () => useUIStore.getState().pendingClone;
}
window.composerForSession = sessionId => composerStore().getState().composers[sessionId];
window.deliverWelcomeHistory = () => client.setQueryData(queryKeys.sessions.messages("history-session"), {
  messages: [{id: "saved-message", session_id: "history-session", turn_id: "saved-turn", role: "user", seq: 1, parts: [{type: "text", id: "saved-text", text: "Earlier recorded prompt", state: "done"}]}],
  compactions: [], has_older: false, has_newer: false,
  turns: [{turnId: "saved-turn", startedAt: 1, execution: {harness: "codex-app-server", model: "gpt-5.6-sol"}}],
});
// The message typed on Home waits for its workspace, and is sent to the first
// chat once the workspace is ready (MainLayout mounts the same hook).
const welcomeWorkspace = {id: "welcome-workspace", state: "ready", current_session_id: "history-session", latest_message_sent_at: null, session_status: "idle"};
const welcomeGroups = [{repo_id: "repo", repo_name: "repo", sort_order: 0, git_origin_url: null, workspaces: [welcomeWorkspace]}];
if (location.search.startsWith("?welcome")) {
  selectRuntime();
  pendingFirstMessages.set("welcome-workspace", {
    message: "Start from home",
    model: "codex-app-server:gpt-6-astra",
    // "?welcome-picked": Home's picker chose a thinking level too. "?welcome-existing":
    // it was sent from the start page's composer, in plan mode.
    thinkingLevel: location.search === "?welcome-picked" ? "low" : location.search === "?welcome-existing" ? "medium" : undefined,
    planMode: location.search === "?welcome-existing" || undefined,
  });
}
if (location.search === "?welcome-existing") {
  // What was typed on the start page after it moves to the chat when it opens.
  sessionComposerActions.seedIfAbsent("welcome-workspace", {
    ...emptyComposer("codex-app-server:gpt-6-astra", "medium"), planModeEnabled: true,
  });
  sessionComposerActions.setDraft("welcome-workspace", "Then add tests");
}
window.firstMessageWaiting = () => !!pendingFirstMessages.get("welcome-workspace");
function WelcomeSendJourney() {
  useFirstMessageDelivery(welcomeGroups, true);
  return <SessionPanel sessionId="history-session" workspacePath="" embedded />;
}
window.containsCredential = value => JSON.stringify([client.getQueryCache().getAll().map(q => q.state), client.getMutationCache().getAll().map(m => m.state)]).includes(value);
window.deliverEmptyCloudSnapshot = () => makeCloudFrameHandler({
  queryClient: client, activeSessionId: "history-session", folds: new Map(),
  scheduleFlush: () => {}, requestRefetch: () => {},
}, "history-session")({
  type: "session.snapshot", messages: [], events: [],
  state: {sessionId: "provider-session", status: "ready", currentTurnId: null, turns: []},
});
const tabSessions = ["a", "b", "c", "d"].map(id => ({id, agent_harness: "claude-code", message_count: id === "b" ? 1 : 0}));
workspaceLayoutActions.setChatTabState("tab-workspace", ["a", "b", "c", "d"], "a");
client.setQueryData(queryKeys.sessions.byWorkspace("tab-workspace"), tabSessions);
function TabJourney() {
  const tabs = useChatTabs({workspaceId: "tab-workspace", activeSessionId: "a"});
  return <>
    <output data-model={tabs.activeTab?.initialModel ?? ""} data-harness={tabs.activeTab?.agentHarness} data-session={tabs.activeTab?.sessionId}>{tabs.tabs.map(chatTabLabel).join(" | ")}</output>
    <button onClick={() => client.setQueryData(queryKeys.sessions.byWorkspace("tab-workspace"), tabSessions.map(s => s.id === "a" ? {...s, message_count: 2} : s))}>Discover earlier chat</button>
    <button onClick={() => tabs.markChatTabStarted("tab-c")}>Start third chat</button>
    <button onClick={() => tabs.handleTabClose("tab-b")}>Close original chat</button>
    <button onClick={() => tabs.markChatTabStarted("tab-d")}>Start fourth chat</button>
    <button onClick={() => tabs.handleTabRestore(tabs.closedTabs[0])}>Restore original chat</button>
    <button onClick={() => tabs.handleTabAdd("codex-app-server:gpt-6-astra")}>Open Codex chat</button>
    {["gpt-5.6-sol", "gpt-6-astra"].map(model => <button key={model} onClick={() => {
      const sessionId = tabs.activeTab.sessionId;
      sessionComposerActions.seedIfAbsent(sessionId, emptyComposer(tabs.activeTab.initialModel, "high"));
      sessionComposerActions.setModel(sessionId, "codex-app-server:" + model, ["low", "medium", "high"], "high");
      client.setQueryData(queryKeys.sessions.messages(sessionId), {messages: [], turns: [], compactions: [], has_older: false, has_newer: false});
    }}>Choose {model} in composer</button>)}
    <button onClick={() => tabs.updateChatTabAgentHarness(tabs.activeTab.id, "claude-code")}>Choose Claude</button>
    <button onClick={() => tabs.markChatTabStarted(tabs.activeTab.id)}>Start active chat</button>
    <button onClick={() => client.setQueryData(queryKeys.sessions.byWorkspace("tab-workspace"), sessions => sessions.map(s => s.id === tabs.activeTab.sessionId ? {...s, message_count: 1, agent_harness: "claude-code"} : s))}>Discover active chat</button>
    <button onClick={() => tabs.handleTabClose(tabs.activeTab.id)}>Close active chat</button>
  </>;
}
function App() {
  const [view, setView] = useState(location.search.startsWith("?welcome") ? "Welcome" : location.search.startsWith("?direct") ? "Direct" : location.search === "?history" ? "History" : location.search ? "Onboarding" : "GitHub");
  const [phase, setPhase] = useState(0);
  const [laterTool, setLaterTool] = useState(false);
  const messages: any[] = [{ id: "m", session_id: "s", turn_id: "turn", role: "assistant", seq: 1, parts: [
    { type: "reasoning", id: "r", text: "Check the project before changing it.", state: "done" },
    { type: "tool", id: "t", toolCallId: "t", toolName: "Bash", kind: "execute", state: { status: "completed", input: {command: "bun test"}, output: "All checks passed", title: "Run tests" } },
    { type: "text", id: "a", text: "The useful answer stays visible.", state: phase ? "done" : "streaming" },
    { type: "tool", id: "image", toolCallId: "image", toolName: "Read", kind: "read", state: {
      status: "completed", input: {file_path: "pixel.png"}, output: "",
      content: [{type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"}],
    } },
    ...(laterTool ? [{ type: "tool", id: "t2", toolCallId: "t2", toolName: "Bash", kind: "execute", state: {status: phase ? "completed" : "in_progress", input: {command: "bun run build"}, title: "Build project", output: ""} }] : []),
  ] }];
  return <QueryClientProvider client={client}><TooltipProvider>
    <div className="bg-background text-foreground min-h-screen p-4 sm:p-8">
      <nav className="mb-6 flex gap-4">{["GitHub", "Cloud", "Chat", "Files", "Tabs"].map(name => <button key={name} onClick={() => setView(name)}>{name}</button>)}</nav>
      <main className="mx-auto max-w-3xl">
        {view === "Onboarding" && <OnboardingOverlay />}
        {view === "History" && <SessionComposer sessionId="history-session" />}
        {view === "Welcome" && <WelcomeSendJourney />}
        {view === "Direct" && <SessionPanel sessionId="history-session" workspacePath="" workspaceKind="cloud" embedded={location.search !== "?direct-modal"} />}
        {view === "GitHub" && <GithubCloudAccess />}
        {view === "Cloud" && <CloudSection />}
        {view === "Files" && <div className="h-[650px]"><FilesView workspace={{id: "workspace", kind: "cloud", state: "ready"} as Workspace} /></div>}
        {view === "Tabs" && <TabJourney />}
        {view === "Chat" && <>
          <button onClick={() => setPhase(p => p + 1)}>Advance turn</button>
          <button onClick={() => setLaterTool(true)}>Run another tool</button>
          <SessionProvider sessionId="s" sessionStatus={phase === 1 ? "idle" : "working"} workspaceId="workspace" subagentMessages={new Map()}>
            <MessageItem message={{id: "joined-prompt", session_id: "s", turn_id: "turn", role: "user", seq: 0, parts: [
              {type: "text", id: "joined-prompt-text", text: "First in a pair of user messages.", state: "done"},
            ]}} next />
            <MessageItem message={{id: "medium-prompt", session_id: "s", turn_id: "turn", role: "user", seq: 0, parts: [
              {type: "text", id: "medium-prompt-text", text: Array.from({length: 8}, (_, i) => \`Line \${i + 1} of a message that only overflows by a line.\`).join("\\n"), state: "done"},
            ]}} previous />
            <MessageItem message={{id: "prompt", session_id: "s", turn_id: "turn", role: "user", seq: 0, parts: [
              {type: "text", id: "prompt-text", text: "Please check this change. ".repeat(100), state: "done"},
            ]}} />
            <AssistantTurn rowId="turn:turn" view="bubbles" messages={messages} ended={phase > 0} streaming={phase === 0} footerGroups={phase ? [messages] : undefined} progressSlot={phase === 0 ? <TurnFooterSlot>Working</TurnFooterSlot> : undefined} turn={phase ? {turnId: "turn", stopReason: "end_turn", endedAt: 1} : undefined} />
          </SessionProvider>
        </>}
      </main>
      <Toaster />
    </div>
  </TooltipProvider></QueryClientProvider>;
}
createRoot(document.getElementById("root")!).render(<App />);
`
);
let filesOnline = false;
let fileRequests = 0;
let failGithub = false;
let failRecentProjects = true;
let failFinishSetup = true;
let failHistory = true;
let historyRequests = 0;
let delayWelcomeHistory = false;
const pendingWelcomeHistory = [];
let directHistory = false;
let failDirectToken = true;
let directTokenRequests = 0;
let directSocketOnline = true;
let directSocketAttempts = 0;
const directCommands = [];
let failAgentAuth = true;
const createdSessions = [];
const savedTokens = [];
const server = await createServer({
  configFile: false,
  root,
  cacheDir: path.join(artifacts, "vite-cache"),
  logLevel: "error",
  esbuild: { jsx: "automatic" },
  optimizeDeps: { entries: [path.join(artifacts, "entry.tsx")], force: true },
  define: {
    __APP_VERSION__: JSON.stringify("test"),
    "import.meta.env.VITE_CLOUD_DIRECT": JSON.stringify("0"),
  },
  resolve: {
    alias: { "@": path.join(root, "apps/web/src"), "@shared": path.join(root, "shared") },
  },
  plugins: [
    tailwindcss(),
    svgr(),
    {
      name: "usability-boundaries",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("platform/native/deus-cloud")) return "\0native";
        if (id.endsWith("/platform/ws")) return "\0ws";
        if (id.endsWith("config/api.config")) return "\0api-config";
      },
      load(id) {
        if (id === "\0api-config")
          return `export const getBaseURL = async () => location.origin + "/api"; export const getBaseURLSync = () => location.origin + "/api"; export const getBackendUrl = async () => location.origin;`;
        if (id === "\0native")
          return `
        export * from ${JSON.stringify(path.join(root, "apps/web/src/platform/native/deus-cloud.ts"))};
        export const getSession = async () => window.electronAPI?.getDeusCloudSession ? window.electronAPI.getDeusCloudSession() : ({signedIn: true, accountId: "fixture-user"});
        export const onAuthChanged = () => () => {};
        export const getGithubAppStatus = async () => { const r = await fetch("/api/github-status"); return r.json(); };
        export const installGithubApp = async () => ({ok: true});
      `;
        if (id === "\0ws")
          return `
        export * from ${JSON.stringify(path.join(root, "apps/web/src/platform/ws/index.ts"))};
        const listeners = new Set();
        window.reconnectFiles = () => { for (const fn of listeners) fn(true); };
        export const onConnectionChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };
        const sendRequest = async name => { const r = await fetch("/api/query/" + name); if (!r.ok) throw new Error("Cloud computer is reconnecting"); return r.json(); };
        const sendMutate = async (name, params) => { const r = await fetch("/api/mutate/" + name, {method: "POST", body: JSON.stringify(params)}); return r.json(); };
        export const isConnected = () => location.search.startsWith("?welcome");
        // Writes this fixture answers are fetched; every other write is recorded for the test to inspect.
        const answered = new Set(["createSession", "addRepo", "saveSetting"]);
        export const call = async (op, input) => {
          if (op.kind === "read") return sendRequest(op.name);
          if (!answered.has(op.name)) { window.welcomeCommands.push({name: op.name, params: input}); return {}; }
          const result = await sendMutate(op.name, input);
          if (!result.success) throw new Error(result.error || op.name + " failed");
          return result.data;
        };
      `;
      },
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url?.split("?")[0] === "/") {
            res.setHeader("content-type", "text/html");
            res.end(
              '<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div><script type="module" src="/.context/workspace-usability-ui/entry.tsx"></script></body></html>'
            );
            return;
          }
          const json = (data, status = 200) => {
            res.statusCode = status;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(data));
          };
          if (req.url === "/api/settings/cloud")
            return json({ enabled: true, hasGithubToken: savedTokens.length > 0 });
          if (req.url === "/api/github-status")
            return failGithub
              ? json({
                  configured: false,
                  signedIn: true,
                  error: "offline",
                  installations: [],
                  appSlug: null,
                  accessibleRepos: null,
                })
              : json({
                  signedIn: true,
                  configured: true,
                  appSlug: "deus-bot",
                  installations: [{ accountLogin: "fixture-user" }],
                  accessibleRepos: ["deus/app"],
                });
          if (req.url === "/api/query/settings") return json({ onboarding_completed: false });
          if (req.url === "/api/query/ghStatus")
            return json({ isInstalled: true, isAuthenticated: true, login: "fixture-user" });
          if (req.url === "/api/query/agentAuth")
            return failAgentAuth
              ? json({}, 503)
              : json({
                  auth: [
                    {
                      harness: "claude-code",
                      state: "signed_out",
                      methods: [
                        {
                          id: "claudeai",
                          kind: "browser",
                          label: "Claude subscription",
                          credential: "subscription",
                        },
                      ],
                    },
                    {
                      harness: "codex-app-server",
                      state: "signed_in",
                      credential: "subscription",
                      source: "login",
                      label: "ChatGPT Pro",
                      email: "fixture@example.com",
                      methods: [],
                    },
                  ],
                  clis: [
                    { harness: "claude-code", state: "ready", version: "0.3.288", source: "cache" },
                    {
                      harness: "codex-app-server",
                      state: "ready",
                      version: "0.160.0",
                      source: "cache",
                    },
                  ],
                  logins: [],
                });
          if (req.url === "/api/query/session") {
            const respond = () =>
              json({
                id: "history-session",
                agent_harness: "codex-app-server",
                status: "idle",
                workspace_kind: directHistory ? "cloud" : "local",
                provider_session_id: directHistory ? "provider-session" : null,
              });
            if (delayWelcomeHistory) pendingWelcomeHistory.push(respond);
            else respond();
            return;
          }
          if (req.url === "/api/query/cloudDirectToken") {
            directTokenRequests++;
            return failDirectToken
              ? json({}, 503)
              : json({
                  token: "same-fixture-token",
                  base_url: `http://${req.headers.host}`,
                  provider_session_id: "provider-session",
                  expires_in: 3600,
                });
          }
          if (req.url === "/api/query/sessions")
            return json([
              ...["a", "b", "c", "d"].map((id) => ({
                id,
                agent_harness: "claude-code",
                message_count: id === "b" ? 1 : 0,
              })),
              ...createdSessions,
            ]);
          if (req.url === "/api/mutate/createSession") {
            const session = {
              id: `new-${createdSessions.length}`,
              agent_harness: "claude-code",
              message_count: 0,
            };
            createdSessions.push(session);
            return json({ success: true, data: session });
          }
          if (req.url === "/api/query/queuedMessages") return json({ paused: null, items: [] });
          if (req.url === "/api/query/messages") {
            historyRequests++;
            const respond = () =>
              failHistory
                ? json({}, 503)
                : json({
                    messages: [],
                    compactions: [],
                    has_older: false,
                    has_newer: false,
                    turns: [
                      {
                        turnId: "saved-turn",
                        startedAt: 1,
                        execution: { harness: "codex-app-server", model: "gpt-5.6-sol" },
                      },
                    ],
                  });
            if (delayWelcomeHistory) pendingWelcomeHistory.push(respond);
            else respond();
            return;
          }
          if (req.url === "/api/query/recentProjects")
            return failRecentProjects
              ? json({}, 503)
              : json({
                  projects: [{ name: "test-project", path: "/fixture/project", source: "cursor" }],
                });
          if (req.url === "/api/mutate/addRepo") {
            // The Deus source, cloned at the end of onboarding, registers; any other folder is not a repository.
            let body = "";
            for await (const chunk of req) body += chunk;
            const { root_path } = JSON.parse(body);
            return root_path.endsWith("/deus-machine")
              ? json({ success: true, data: { id: "deus-repo", root_path } })
              : json({ success: false, error: "not a git repository" });
          }
          if (req.url === "/api/mutate/saveSetting")
            return json({
              success: !failFinishSetup,
              error: failFinishSetup ? "Disk is full" : undefined,
            });
          if (req.url === "/api/query/repos")
            return json([
              { git_origin_url: "https://github.com/deus/app.git" },
              { git_origin_url: "https://github.com/deus/other.git" },
            ]);
          if (req.url === "/api/query/diffFiles") return json({ files: [] });
          if (req.url === "/api/query/workspaceFiles") {
            fileRequests++;
            return filesOnline
              ? json({
                  files: [{ name: "README.md", path: "README.md", type: "file" }],
                  totalFiles: 1,
                  totalSize: 50,
                })
              : json({}, 503);
          }
          if (req.url === "/api/settings/cloud/github-token") {
            let body = "";
            for await (const chunk of req) body += chunk;
            savedTokens.push(JSON.parse(body).token);
            return json({ ok: true });
          }
          next();
        });
      },
    },
  ],
  server: { host: "127.0.0.1", port: await freePort(), strictPort: true, watch: null, hmr: false },
});
// Real browser socket and reconnect loop, with failures at the server boundary.
const directServer = new WebSocketServer({ noServer: true });
server.httpServer.on("upgrade", (req, socket, head) => {
  if (!req.url?.startsWith("/sessions/provider-session/ws?")) return;
  directSocketAttempts++;
  if (!directSocketOnline) {
    socket.destroy();
    return;
  }
  directServer.handleUpgrade(req, socket, head, (ws) => {
    ws.on("message", (raw) => {
      if (raw.toString() === "ping") ws.send("pong");
      else directCommands.push(JSON.parse(raw.toString()));
    });
    ws.send(
      JSON.stringify({
        type: "session.snapshot",
        messages: [],
        events: [],
        state: {
          sessionId: "provider-session",
          status: "ready",
          currentTurnId: null,
          turns: [
            {
              turnId: "saved-turn",
              startedAt: 1,
              endedAt: 2,
              stopReason: "end_turn",
              execution: { harness: "codex-app-server", model: "gpt-5.6-sol" },
            },
          ],
        },
      })
    );
  });
});
let browser;
let page;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  page = await context.newPage();
  const errors = [];
  context.on("weberror", (event) => {
    const err = event.error();
    errors.push(err.message);
    console.error(err.stack);
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByText("Installed for fixture-user").waitFor();
  assert.equal(
    await page.getByRole("link", { name: "Manage repositories" }).getAttribute("href"),
    "https://github.com/apps/deus-bot/installations/new"
  );
  await page.getByText("deus/other", { exact: true }).waitFor();
  await page.locator("summary").click();
  const token = page.getByLabel("GitHub token", { exact: true });
  await token.pressSequentially("fixture-token-not-a-secret", { delay: 15 });
  assert.equal(await token.inputValue(), "fixture-token-not-a-secret");
  assert(
    await token.evaluate((el) => el === document.activeElement),
    "Typing must not remount the form"
  );
  await token.press("Enter");
  await page.waitForFunction(() => document.querySelector("#cloud-github-token")?.value === "");
  assert.deepEqual(savedTokens, ["fixture-token-not-a-secret"]);
  assert.equal(
    await page.evaluate(() => window.containsCredential("fixture-token-not-a-secret")),
    false
  );
  await page.screenshot({ path: path.join(artifacts, "github-desktop.png") });

  await page.getByRole("button", { name: "Cloud", exact: true }).click();
  await page.getByText("Connected to Deus Cloud", { exact: true }).waitFor();
  assert.equal(await page.locator("input[type=password]").count(), 0, "Credentials have one owner");
  await page.screenshot({ path: path.join(artifacts, "cloud-desktop.png") });

  await page.getByRole("button", { name: "Chat", exact: true }).click();
  const answer = page.getByText("The useful answer stays visible.", { exact: true });
  const disclosure = page.getByRole("button", { name: /activity, Activity · 1 tool call/ });
  await disclosure.waitFor();
  await answer.waitFor();
  await disclosure.click();
  const bash = page.getByRole("button", { name: /Bash tool details$/ });
  const read = page.getByRole("button", { name: /Read tool details$/ });
  const mediumHeight = await page
    .locator("#message-content-medium-prompt")
    .evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  assert(
    mediumHeight.scrollHeight > 144 && mediumHeight.clientHeight === mediumHeight.scrollHeight,
    "A message that only overflows by a line or two stays expanded"
  );
  assert.equal(
    await page.locator('button[aria-controls="message-content-medium-prompt"]').count(),
    0,
    "No Show more toggle appears inside the overflow buffer"
  );
  const copyBelowBubble = await page
    .locator("#message-content-medium-prompt")
    .evaluate((content) => {
      const bubble = content.closest(".user-bubble");
      const copy = bubble?.closest(".group")?.querySelector('button[aria-label="Copy"]');
      return (
        !!bubble &&
        !!copy &&
        !bubble.contains(copy) &&
        copy.getBoundingClientRect().top >= bubble.getBoundingClientRect().bottom
      );
    });
  assert(copyBelowBubble, "User message Copy button sits in a footer below the bubble");
  const joinedCopyBesideBubble = await page
    .locator("#message-content-joined-prompt")
    .evaluate((content) => {
      const bubble = content.closest(".user-bubble");
      const copy = bubble?.closest(".group")?.querySelector('button[aria-label="Copy"]');
      if (!bubble || !copy || bubble.contains(copy)) return false;
      const b = bubble.getBoundingClientRect();
      const c = copy.getBoundingClientRect();
      return c.right <= b.left && c.top >= b.top && c.bottom <= b.bottom;
    });
  assert(
    joinedCopyBesideBubble,
    "A consecutive user message keeps Copy inside its row beside the bubble"
  );
  const longMessage = page.getByRole("button", { name: /^Show (more|less)$/ });
  await longMessage.click();
  await bash.click();
  assert.equal(await read.getAttribute("aria-expanded"), "true", "An image Read opens by default");
  await read.click();
  assert.equal(await read.getAttribute("aria-expanded"), "false", "Its first click closes it");
  await page.getByRole("button", { name: "Cloud", exact: true }).click();
  await bash.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  assert.equal(await longMessage.getAttribute("aria-expanded"), "true", "The message stays open");
  await longMessage.click();
  assert.equal(await bash.getAttribute("aria-expanded"), "true", "Bash stays open after remount");
  assert.equal(
    await read.getAttribute("aria-expanded"),
    "false",
    "Read stays closed after remount"
  );
  const activityId = await disclosure.getAttribute("aria-controls");
  const details = page.locator(`[id="${activityId}"]`);
  const node = await details.elementHandle();
  await page.getByRole("button", { name: "Toggle thinking details" }).waitFor();
  await page.getByRole("button", { name: "Run another tool" }).click();
  await page.getByText("Build project · 1 tool call", { exact: true }).waitFor();
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Advance turn" }).click();
    await page.getByRole("button", { name: "Copy response" }).waitFor();
    assert(
      await node.evaluate((el) => el.isConnected),
      "The open fold survives the end of the turn"
    );
  }
  const worked = page.getByRole("button", { name: /^Expand activity, Worked/ });
  await page.keyboard.press("Tab");
  await worked.focus();
  assert(
    await worked.evaluate((button) => {
      const rows = document.getElementById(button.getAttribute("aria-controls"));
      return (
        rows &&
        !rows.contains(button) &&
        button.matches(":focus-visible") &&
        globalThis.getComputedStyle(button).boxShadow.includes("2px inset")
      );
    }),
    "Worked has visible keyboard focus outside its controlled rows"
  );
  await worked.press("Enter");
  await page.locator(`button[aria-controls="${activityId}"]`).click();
  await answer.waitFor();
  await page.screenshot({ path: path.join(artifacts, "chat-desktop.png") });

  await page.getByRole("button", { name: "Files", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Cloud computer is reconnecting" }).waitFor();
  filesOnline = true;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md", exact: true }).waitFor();
  const before = fileRequests;
  const reconnectResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/query/workspaceFiles")
  );
  await page.evaluate(() => window.reconnectFiles());
  await reconnectResponse;
  assert.equal(fileRequests, before + 1, "A reconnect refreshes Files without a polling loop");

  await page.getByRole("button", { name: "Tabs", exact: true }).click();
  const labels = page.locator("output");
  await page
    .getByText("New chat | Claude Code #1 | New chat | New chat", { exact: true })
    .waitFor();
  for (const [action, expected] of [
    ["Discover earlier chat", "Claude Code #2 | Claude Code #1 | New chat | New chat"],
    ["Start third chat", "Claude Code #2 | Claude Code #1 | Claude Code #3 | New chat"],
    ["Close original chat", "Claude Code #2 | Claude Code #3 | New chat"],
    ["Start fourth chat", "Claude Code #2 | Claude Code #3 | Claude Code #1"],
    ["Restore original chat", "Claude Code #2 | Claude Code #3 | Claude Code #1 | Claude Code #4"],
  ]) {
    await page.getByRole("button", { name: action, exact: true }).click();
    await page.getByText(expected, { exact: true }).waitFor();
    assert.equal(await labels.textContent(), expected);
  }
  for (const start of ["Start active chat", "Discover active chat"]) {
    await page.getByRole("button", { name: "Open Codex chat", exact: true }).click();
    await page.locator('output[data-model="codex-app-server:gpt-6-astra"]').waitFor();
    await page.getByRole("button", { name: "Choose Claude", exact: true }).click();
    await page.locator('output[data-harness="claude-code"]').waitFor();
    await page.getByRole("button", { name: start, exact: true }).click();
    await page.locator('output[data-model=""]').waitFor();
    await page.getByRole("button", { name: "Close active chat", exact: true }).click();
    await page.getByRole("button", { name: "Restore original chat", exact: true }).click();
    assert.equal(await labels.getAttribute("data-model"), "", "Started chats restore from history");
    assert.equal(await labels.getAttribute("data-harness"), "claude-code");
  }
  // A send ACK can precede history. The kept composer still owns its model while the tab is closed.
  await page.getByRole("button", { name: "Open Codex chat", exact: true }).click();
  await page.locator('output[data-model="codex-app-server:gpt-6-astra"]').waitFor();
  for (const model of ["gpt-5.6-sol", "gpt-6-astra"]) {
    const sessionId = await labels.getAttribute("data-session");
    await page.getByRole("button", { name: `Choose ${model} in composer`, exact: true }).click();
    assert.equal(
      await page.evaluate((sid) => window.composerForSession(sid).model, sessionId),
      `codex-app-server:${model}`
    );
    if (model === "gpt-5.6-sol") {
      await page.getByRole("button", { name: "Start active chat", exact: true }).click();
      await page.locator('output[data-model=""]').waitFor();
    }
    await page.getByRole("button", { name: "Close active chat", exact: true }).click();
    assert.equal(
      await page.evaluate((sid) => window.composerForSession(sid).model, sessionId),
      `codex-app-server:${model}`
    );
    await page.getByRole("button", { name: "Restore original chat", exact: true }).click();
    assert.equal(await labels.getAttribute("data-session"), sessionId);
    assert.equal(
      await labels.getAttribute("data-model"),
      "",
      "A restored started tab needs no model seed"
    );
    assert.equal(
      await page.evaluate((sid) => window.composerForSession(sid).model, sessionId),
      `codex-app-server:${model}`
    );
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.getByText("Installed for fixture-user").waitFor();
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Settings must fit mobile width"
  );
  await page.screenshot({ path: path.join(artifacts, "github-mobile.png") });
  failGithub = true;
  await page.reload();
  await page.getByText("Couldn't check GitHub access.").waitFor();
  failGithub = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByText("Installed for fixture-user").waitFor();
  // The first message goes to the workspace's first chat once it is ready, with
  // what it was typed with, before the chat's session or history arrives.
  failHistory = false;
  for (const [query, level] of [
    ["?welcome", "high"],
    ["?welcome-existing", "medium"],
    ["?welcome-picked", "low"],
  ]) {
    // Each start reuses the fixture chat id and needs its own draft storage.
    const welcome = await context.newPage();
    const existing = query === "?welcome-existing";
    delayWelcomeHistory = true;
    await welcome.goto(server.resolvedUrls.local[0] + query);
    // Still held: the session and its history cannot have arrived.
    await welcome.waitForFunction(() => window.welcomeCommands.length > 0);
    await welcome.waitForFunction(() => !window.firstMessageWaiting());
    const commands = await welcome.evaluate(() => window.welcomeCommands);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, "sendMessage");
    assert.equal(commands[0].params.content, "Start from home");
    assert.equal(commands[0].params.model, "gpt-6-astra");
    assert.equal(commands[0].params.agentHarness, "codex-app-server");
    assert.equal(commands[0].params.thinkingLevel, level);
    assert.equal(commands[0].params.permissionMode, existing ? "plan" : undefined);
    delayWelcomeHistory = false;
    for (const respond of pendingWelcomeHistory.splice(0)) respond();
    await welcome.getByRole("textbox").waitFor();
    await welcome.evaluate(() => window.deliverWelcomeHistory());
    await welcome.getByText("Earlier recorded prompt", { exact: true }).waitFor();
    await welcome.getByRole("button", { name: /^Select model, currently GPT-6-Astra\b/ }).waitFor();
    assert.equal(
      await welcome.evaluate(() => window.welcomeCommands.length),
      1,
      "Resolving history must not send the first message again"
    );
    const composer = await welcome.evaluate(() => window.composerForSession("history-session"));
    assert.equal(composer.model, "codex-app-server:gpt-6-astra");
    assert.equal(composer.thinkingLevel, level);
    assert.equal(composer.planModeEnabled, existing);
    assert.equal(composer.draft, existing ? "Then add tests" : "");
    assert.equal(
      await welcome.evaluate(() => window.composerForSession("welcome-workspace")),
      undefined,
      "What was typed on the start page lives in the chat's composer now"
    );
    await welcome.close();
  }
  // Exercise the real query retry: failed history must not seed the default model.
  failHistory = true;
  await page.goto(server.resolvedUrls.local[0] + "?history");
  await page.getByRole("alert").filter({ hasText: "Couldn’t load this conversation." }).waitFor();
  assert.equal(await page.getByRole("textbox").count(), 0);
  const failedHistoryRequests = historyRequests;
  failHistory = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("button", { name: /^Select model, currently GPT-5\.6-Sol\b/ }).waitFor();
  await page.getByRole("textbox").waitFor();
  assert.equal(historyRequests, failedHistoryRequests + 1, "Try again must refetch history");
  // Direct cloud history arrives only through the socket. An empty snapshot
  // must unlock the first prompt without an HTTP fallback or preseeded cache.
  directHistory = true;
  const beforeDirectHistory = historyRequests;
  await page.evaluate(() => localStorage.setItem("deus.cloudDirect", "1"));
  await page.reload();
  await page.getByText("Loading conversation…", { exact: true }).waitFor();
  assert.equal(await page.getByRole("textbox").count(), 0);
  await page.evaluate(() => window.deliverEmptyCloudSnapshot());
  await page.getByRole("textbox").waitFor();
  assert.equal(historyRequests, beforeDirectHistory, "Direct history never fetches from the Mac");
  // A failed initial token mint must expose the same usable retry in the full panel.
  await page.goto(server.resolvedUrls.local[0] + "?direct");
  const historyError = page
    .getByRole("alert")
    .filter({ hasText: "Couldn’t load this conversation." });
  await historyError.waitFor();
  assert.equal(await page.getByRole("textbox").count(), 0);
  assert.equal(directSocketAttempts, 0, "No socket is opened without a token");
  failDirectToken = false;
  await historyError.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("button", { name: /^Select model, currently GPT-5\.6-Sol\b/ }).waitFor();
  await page.getByRole("textbox").waitFor();
  // Exhaust connection attempts before a snapshot, this time using the modal composer.
  directSocketOnline = false;
  await page.goto(server.resolvedUrls.local[0] + "?direct-modal");
  await historyError.waitFor({ timeout: 90_000 });
  assert.equal(await page.getByRole("textbox").count(), 0);
  const exhaustedAttempts = directSocketAttempts;
  failDirectToken = true;
  await historyError.getByRole("button", { name: "Try again", exact: true }).click();
  const retryButton = historyError.getByRole("button", { name: "Try again", exact: true });
  await historyError.locator("button:disabled").waitFor();
  await historyError.locator("button:enabled").waitFor();
  assert.equal(directSocketAttempts, exhaustedAttempts, "A failed mint cannot reopen the socket");
  const beforeRetryTokens = directTokenRequests;
  failDirectToken = false;
  directSocketOnline = true;
  await retryButton.click();
  await page.getByRole("button", { name: /^Select model, currently GPT-5\.6-Sol\b/ }).waitFor();
  await page.getByRole("textbox").waitFor();
  assert.equal(directTokenRequests, beforeRetryTokens + 1, "Retry refreshes the token once");
  assert.equal(
    directSocketAttempts,
    exhaustedAttempts + 1,
    "An identical token reopens the dead socket once"
  );
  assert.equal(historyRequests, beforeDirectHistory, "Cloud retries never fetch Mac history");
  assert.deepEqual(directCommands, [], "Loading history never sends a prompt or cancels a turn");
  await page.screenshot({ path: path.join(artifacts, "cloud-history-retry.png") });
  await page.evaluate(() => localStorage.removeItem("deus.cloudDirect"));
  directHistory = false;
  // First-run UI with native/transport boundaries, including recoverable failures.
  // The normal-profile credentials and filesystem are never used by this test.
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.addInitScript(() => {
    let signedIn = false;
    let loginUrlListener = null;
    let cancelPending = null;
    let attempt = 0;
    const signedOutSession = {
      signedIn: false,
      accountId: null,
      expiresAt: null,
      tokenType: null,
      cloudUrl: "https://cloud.deusmachine.ai",
      hasPlatformKey: false,
    };
    const signedInSession = {
      signedIn: true,
      accountId: "user_fixture",
      accountName: "Fixture User",
      accountEmail: "fixture@example.com",
      expiresAt: "2030-01-01T00:00:00Z",
      tokenType: "Bearer",
      cloudUrl: "https://cloud.deusmachine.ai",
      hasPlatformKey: true,
    };
    window.electronAPI = {
      invoke: async (command) => (command === "native:pickFolder" ? "/fixture/not-git" : undefined),
      getDeusCloudSession: async () => (signedIn ? signedInSession : signedOutSession),
      onDeusCloudAuthChanged: () => () => {},
      onDeusCloudLoginUrl: (cb) => {
        loginUrlListener = cb;
        return () => {
          if (loginUrlListener === cb) loginUrlListener = null;
        };
      },
      startDeusCloudLogin: () => {
        attempt += 1;
        if (attempt === 1) {
          setTimeout(() => loginUrlListener?.("https://cloud.deusmachine.ai/auth/fixture"), 10);
          return new Promise((resolve) => {
            cancelPending = () => {
              loginUrlListener?.(null);
              resolve({ success: false, cancelled: true, session: signedOutSession });
            };
          });
        }
        signedIn = true;
        return Promise.resolve({ success: true, session: signedInSession });
      },
      cancelDeusCloudLogin: async () => {
        cancelPending?.();
        cancelPending = null;
      },
    };
  });
  await page.goto(server.resolvedUrls.local[0] + "?onboarding");
  await page.getByRole("button", { name: "Run Deus", exact: true }).click();
  await page.getByRole("heading", { name: "Sign in to Deus", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Skip", exact: true }).count(), 0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByText("Continue signing in with your browser", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Copy sign-in link", exact: true }).waitFor();
  await page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  assert.equal(await page.locator('[data-sonner-toast][data-type="error"]').count(), 0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("heading", { name: "Connect your tools", exact: true }).waitFor();
  await page.getByText("fixture-user", { exact: true }).waitFor();
  const signIns = page.getByRole("button", { name: "Sign in", exact: true });
  await page.getByText("Couldn’t check account", { exact: true }).first().waitFor();
  assert.equal(await signIns.count(), 0, "A failed login read must offer retry, not sign-in");
  failAgentAuth = false;
  await page.getByRole("button", { name: "Check again", exact: true }).first().click();
  await page.getByText("Sign in on this computer", { exact: true }).waitFor();
  await page.getByText("ChatGPT Pro · fixture@example.com", { exact: true }).waitFor();
  assert.equal(await signIns.count(), 1, "Only the signed-out agent offers a sign-in");
  await page.screenshot({ path: path.join(artifacts, "onboarding-agents.png") });
  await signIns.first().click();
  assert.deepEqual(
    await page.evaluate(() => window.welcomeCommands.filter(({ name }) => name === "agentSignIn")),
    [{ name: "agentSignIn", params: { harness: "claude-code", method: "claudeai" } }]
  );
  assert.equal(await page.getByText("/bundled/cli", { exact: false }).count(), 0);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("heading", { name: "Pick or clone a project", exact: true }).waitFor();
  await page.getByRole("alert").filter({ hasText: "Couldn’t load recent projects" }).waitFor();
  failRecentProjects = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  const project = page.getByRole("button", { name: /test-project/ });
  await project.waitFor();
  await project.click();
  assert.equal(await project.getAttribute("aria-pressed"), "true");
  await project.click();
  assert.equal(await project.getAttribute("aria-pressed"), "false");
  await page.getByRole("button", { name: "Browse Folder", exact: true }).click();
  await page
    .locator('[data-sonner-toast][data-type="error"]')
    .filter({ hasText: "git repository" })
    .waitFor();
  await page.getByRole("heading", { name: "Pick or clone a project", exact: true }).waitFor();
  await page.getByRole("button", { name: "Skip for now", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Couldn’t finish setup. Disk is full" })
    .waitFor();
  await page.screenshot({ path: path.join(artifacts, "onboarding-error.png") });
  failFinishSetup = false;
  // Invalid clone URL is caught synchronously without finishing onboarding.
  const cloneInput = page.getByLabel("Clone a repository");
  await cloneInput.fill("http://github.com/zvadaadam/deus-machine");
  await page.getByRole("button", { name: "Clone & finish", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "https://" }).waitFor();
  assert.equal(await page.evaluate(() => window.requestedClone()), null);
  // Valid repo address saves onboarding_completed and hands off to the shared clone flow.
  await cloneInput.fill("zvadaadam/deus-machine");
  await page.getByText("Clones into ~/Developer/deus-machine", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Clone & finish", exact: true }).click();
  await page.waitForFunction(
    () => window.requestedClone()?.url === "zvadaadam/deus-machine"
  );
  const onboardingWrites = await page.evaluate(() =>
    window.welcomeCommands.map(({ name }) => name)
  );
  assert(!onboardingWrites.includes("createWorkspace"), "no workspace is created behind the user");
  assert.deepEqual(errors, []);
  console.log(
    "PASS: GitHub form focus/Enter/cache hygiene, Cloud ownership, stable chat grouping/dimming, unique tab labels and model restoration, Files retry/reconnect/refresh failures, mobile layout/error recovery, conversation history retry, direct snapshot/token/socket recovery, and onboarding auth/login/project/finish recovery"
  );
} catch (err) {
  console.error("UI state:", await page?.locator("body").innerText());
  await page?.screenshot({ path: path.join(artifacts, "failure.png") });
  throw err;
} finally {
  await browser?.close();
  directServer.close();
  await server.close();
}
