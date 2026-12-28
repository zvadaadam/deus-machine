// Local chats get a signed loopback CDP link to Deus's Browser when the
// desktop bridge is configured; cloud chats, unknown chats, and non-desktop
// backends keep a private headless browser.

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "@shared/schema";
import { chatOfBrowserPath } from "@shared/lib/agent-browser-link";

const state = vi.hoisted(() => ({
  db: null as unknown,
  setBrowserLink: vi.fn(),
}));

vi.mock("../../../src/lib/database", () => ({ getDatabase: () => state.db }));
vi.mock("../../../../agent-server", () => ({
  setBrowserLink: state.setBrowserLink,
}));

import {
  browserLinkFor,
  configureBrowserLink,
  initBrowserLink,
  usesWindowBrowser,
} from "../../../src/services/agent-browser";

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`
    INSERT INTO repositories (id, name, root_path) VALUES ('r', 'repo', '/tmp/repo');
    INSERT INTO repositories (id, name, root_path) VALUES ('r-no-path', 'remote-only', NULL);
    INSERT INTO workspaces (id, repository_id, slug) VALUES ('w', 'r', 'voyager');
    INSERT INTO workspaces (id, repository_id, slug) VALUES ('w-no-path', 'r-no-path', 'orphan');
    INSERT INTO workspaces (id, repository_id, slug, kind) VALUES ('wc', 'r', 'cloud-ws', 'cloud');
    INSERT INTO sessions (id, workspace_id, status) VALUES ('chat', 'w', 'idle');
    INSERT INTO sessions (id, workspace_id, status) VALUES ('no-path-chat', 'w-no-path', 'idle');
    INSERT INTO sessions (id, workspace_id, status) VALUES ('cloud-chat', 'wc', 'idle');
  `);
  state.db = db;
  state.setBrowserLink.mockClear();
});

afterEach(() => {
  configureBrowserLink(null);
  db.close();
});

describe("the chat browser link address", () => {
  it("gives a local chat a signed loopback address carrying its download folder, and omits it when no folder is known", async () => {
    await initBrowserLink({ DEUS_AGENT_BROWSER_PORT: "47890" }, Promise.resolve("my-token"));
    expect(state.setBrowserLink).toHaveBeenCalledWith(browserLinkFor);

    const url = browserLinkFor("chat");
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:47890\/w\/chat\/.+\?downloads=/);
    expect(usesWindowBrowser("chat")).toBe(true);
    const parsed = new URL(url!);
    expect(chatOfBrowserPath("my-token", `${parsed.pathname}${parsed.search}`)).toEqual({
      workspaceId: "w",
      sessionId: "chat",
      downloadDir: "/tmp/repo/.deus/voyager/.context/downloads",
    });

    // Local chat with no workspace folder gets today's 3-arg address without ?downloads=.
    const noFolderUrl = browserLinkFor("no-path-chat");
    expect(noFolderUrl).toMatch(/^ws:\/\/127\.0\.0\.1:47890\/w-no-path\/no-path-chat\/[^?]+$/);
    const noFolderParsed = new URL(noFolderUrl!);
    expect(noFolderParsed.search).toBe("");
    expect(chatOfBrowserPath("my-token", noFolderParsed.pathname)).toEqual({
      workspaceId: "w-no-path",
      sessionId: "no-path-chat",
    });

    // Cloud and missing chats stay headless.
    expect(browserLinkFor("cloud-chat")).toBeNull();
    expect(usesWindowBrowser("cloud-chat")).toBe(false);
    expect(browserLinkFor("missing")).toBeNull();
  });

  it("leaves the browser link null without DEUS_AGENT_BROWSER_PORT or spawn token", async () => {
    await initBrowserLink({}, Promise.resolve("my-token"));
    expect(state.setBrowserLink).toHaveBeenLastCalledWith(null);
    expect(browserLinkFor("chat")).toBeNull();
    expect(usesWindowBrowser("chat")).toBe(false);

    await initBrowserLink({ DEUS_AGENT_BROWSER_PORT: "not-a-port" }, Promise.resolve("my-token"));
    expect(browserLinkFor("chat")).toBeNull();

    await initBrowserLink({ DEUS_AGENT_BROWSER_PORT: "47890" }, Promise.resolve(null));
    expect(browserLinkFor("chat")).toBeNull();
  });
});
