import Database from "better-sqlite3";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SCHEMA_SQL } from "@shared/schema";
import {
  isIgnoredCommandLine,
  matchWorkspaceForCwd,
  parseLinuxSsListeners,
  parseMacLsofCwds,
  parseMacLsofListeners,
  parsePsCommandLines,
  resolveMacLsofCwds,
} from "../../../src/services/local-port-scanner";
import { readActiveWorkspaces } from "../../../src/services/local-servers.service";

describe("OS local port scanner parsers", () => {
  it("parses macOS lsof -nP -iTCP -sTCP:LISTEN -F pcn output cleanly", () => {
    const sample = [
      "p860",
      "cControlCenter",
      "f9",
      "n*:7000",
      "f11",
      "n*:5000",
      "p1026",
      "cnode",
      "f139",
      "n127.0.0.1:5199",
      "f140",
      "n[::1]:5199",
      "p2044",
      "cAdobe\\x20Desktop\\x20Service",
      "f25",
      "n127.0.0.1:15292",
      "p3001",
      "cpython3",
      "f8",
      "n192.168.1.99:8000", // non-loopback LAN-only binding ignored
      "f9",
      "n*:8001",
    ].join("\n");

    const parsed = parseMacLsofListeners(sample);
    expect(parsed).toEqual([
      { port: 7000, pid: 860, processName: "ControlCenter", address: "*" },
      { port: 5000, pid: 860, processName: "ControlCenter", address: "*" },
      { port: 5199, pid: 1026, processName: "node", address: "127.0.0.1" },
      { port: 5199, pid: 1026, processName: "node", address: "[::1]" },
      { port: 15292, pid: 2044, processName: "Adobe Desktop Service", address: "127.0.0.1" },
      { port: 8001, pid: 3001, processName: "python3", address: "*" },
    ]);
  });

  it("parses macOS lsof cwd output into a PID -> path map", () => {
    const sample = [
      "p1026",
      "fcwd",
      "n/Users/dev/workspaces/app/web",
      "p3001",
      "fcwd",
      "n/Users/dev/workspaces/api",
    ].join("\n");

    const map = parseMacLsofCwds(sample);
    expect(map.get(1026)).toBe("/Users/dev/workspaces/app/web");
    expect(map.get(3001)).toBe("/Users/dev/workspaces/api");
  });

  it("passes -w to lsof and recovers partial stdout when a PID exits mid-batch (exit 1)", async () => {
    let receivedArgs: string[] = [];
    const partialStdout = ["p1026", "fcwd", "n/Users/dev/workspaces/app/web"].join("\n");
    const map = await resolveMacLsofCwds([1026, 99999], async (_file, args) => {
      receivedArgs = args;
      const err = Object.assign(new Error("lsof exited 1"), {
        code: 1,
        stdout: partialStdout,
      });
      throw err;
    });

    expect(receivedArgs).toContain("-w");
    expect(map.get(1026)).toBe("/Users/dev/workspaces/app/web");
    expect(map.has(99999)).toBe(false);
  });

  it("propagates macOS lsof cwd timeout errors instead of returning an empty attribution map", async () => {
    await expect(
      resolveMacLsofCwds([1026], async () => {
        const err = Object.assign(new Error("lsof timed out"), {
          killed: true,
          signal: "SIGTERM",
          stdout: "",
          stderr: "",
        });
        throw err;
      })
    ).rejects.toThrow("lsof timed out");
  });

  it("parses Linux ss -tlnpH output cleanly", () => {
    const sample = [
      'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=4102,fd=21))',
      'LISTEN 0 511 [::1]:4200 [::]:* users:(("bun",pid=5100,fd=18))',
      'LISTEN 0 128 0.0.0.0:8000 0.0.0.0:* users:(("uvicorn",pid=6200,fd=7))',
    ].join("\n");

    expect(parseLinuxSsListeners(sample)).toEqual([
      { port: 5173, pid: 4102, processName: "node", address: "127.0.0.1" },
      { port: 4200, pid: 5100, processName: "bun", address: "[::1]" },
      { port: 8000, pid: 6200, processName: "uvicorn", address: "0.0.0.0" },
    ]);
  });

  it("attributes a process cwd to the longest matching workspace path with separator boundaries", () => {
    const workspaces = [
      { id: "ws-root", path: "/Users/dev/repo" },
      { id: "ws-sub", path: "/Users/dev/repo/packages/web" },
      { id: "ws-other", path: "/Users/dev/repo-two" },
    ];

    expect(matchWorkspaceForCwd("/Users/dev/repo/packages/web/src", workspaces)).toBe("ws-sub");
    expect(matchWorkspaceForCwd("/Users/dev/repo", workspaces)).toBe("ws-root");
    expect(matchWorkspaceForCwd("/Users/dev/repo-two/app", workspaces)).toBe("ws-other");
    expect(matchWorkspaceForCwd("/Users/dev/unrelated", workspaces)).toBeUndefined();
  });

  it("parses ps command lines and filters out DevTools, Node inspect, and language servers", () => {
    const sample = [
      " 1026 /opt/homebrew/bin/node /Users/dev/app/node_modules/.bin/vite --port 5173",
      " 2044 /Applications/Chromium.app/Contents/MacOS/Chromium --remote-debugging-port=9222",
      " 3099 node --inspect=9229 server.js",
      " 4110 node /Users/dev/node_modules/typescript/lib/tsserver.js",
    ].join("\n");

    const map = parsePsCommandLines(sample);
    expect(isIgnoredCommandLine(map.get(1026))).toBe(false);
    expect(isIgnoredCommandLine(map.get(2044))).toBe(true);
    expect(isIgnoredCommandLine(map.get(3099))).toBe(true);
    expect(isIgnoredCommandLine(map.get(4110))).toBe(true);
  });

  it("derives active local workspace paths from the real SQLite schema (excluding cloud and archived)", () => {
    const db = new Database(":memory:");
    db.exec(SCHEMA_SQL);
    db.prepare("INSERT INTO repositories (id, name, root_path) VALUES (?, ?, ?)").run(
      "repo-1",
      "demo",
      "/Users/dev/demo"
    );
    db.prepare(
      "INSERT INTO workspaces (id, repository_id, slug, state, kind) VALUES (?, ?, ?, ?, ?)"
    ).run("ws-live", "repo-1", "rabat", "ready", "worktree");
    db.prepare(
      "INSERT INTO workspaces (id, repository_id, slug, state, kind) VALUES (?, ?, ?, ?, ?)"
    ).run("ws-archived", "repo-1", "old", "archived", "worktree");
    db.prepare(
      "INSERT INTO workspaces (id, repository_id, slug, state, kind) VALUES (?, ?, ?, ?, ?)"
    ).run("ws-cloud", "repo-1", "cloud-1", "ready", "cloud");

    try {
      expect(readActiveWorkspaces(db)).toEqual([
        { id: "ws-live", path: path.join("/Users/dev/demo", ".deus", "rabat") },
      ]);
    } finally {
      db.close();
    }
  });
});
