import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { SCHEMA_SQL } from "@shared/schema";
import { compileArtifactSource } from "@shared/artifacts";
import {
  BUILTIN_ARTIFACT_SKILL_MD,
  BUILTIN_ARTIFACT_TEMPLATES,
} from "../../../src/services/artifacts/builtin-templates";
import {
  readBuiltinArtifactSkillFromDisk,
  readBuiltinTemplatesFromDisk,
} from "../../../src/services/artifacts/builtin-templates/loader";
import { buildSystemPromptAppend } from "../../../src/services/agent/system-prompt";

const mocks = vi.hoisted(() => ({
  db: undefined as Database.Database | undefined,
  dbFile: ":memory:",
  invalidate: vi.fn(),
}));

vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => mocks.db,
  canonicalDatabaseFile: () => mocks.dbFile,
}));
vi.mock("../../../src/services/query-engine", () => ({
  invalidate: mocks.invalidate,
}));

import {
  addArtifactComment,
  deleteArtifactTemplate,
  deleteWorkspaceArtifact,
  duplicateArtifactTemplate,
  getArtifactDetail,
  getArtifactShare,
  getArtifactTemplateDetail,
  handleArtifactToolRequest,
  listArtifactComments,
  listArtifactTemplates,
  listWorkspaceArtifacts,
  publishWorkspaceArtifact,
  readArtifactVersionHtml,
  readLocalSharedArtifactHtml,
  removeArtifactComment,
  resetArtifactTemplateToBuiltin,
  restoreArtifactTemplateVersion,
  saveArtifactCommentsForVersion,
  saveArtifactTemplate,
  setArtifactShareLocalPort,
  setArtifactTemplateEnabled,
  shareArtifactVersion,
  unpublishArtifactShare,
} from "../../../src/services/artifacts";

let tmpRoot: string;
let repoDir: string;
let workspaceDir: string;
const REPO_ID = "repo-1";
const WS_ID = "ws-1";
const WS_SLUG = "feat-art";
const SESSION_ID = "sess-1";

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "deus-artifacts-test-"));
  repoDir = path.join(tmpRoot, "repo");
  workspaceDir = path.join(repoDir, ".deus", WS_SLUG);
  fs.mkdirSync(workspaceDir, { recursive: true });
  mocks.dbFile = path.join(tmpRoot, "deus.db");
  mocks.db = new Database(":memory:");
  mocks.db.exec(SCHEMA_SQL);
  mocks.invalidate.mockReset();

  mocks.db
    .prepare(
      "INSERT INTO repositories (id, name, root_path, git_default_branch) VALUES (?, 'demo', ?, 'main')"
    )
    .run(REPO_ID, repoDir);
  mocks.db
    .prepare(
      "INSERT INTO workspaces (id, repository_id, slug, git_branch, state, kind) VALUES (?, ?, ?, 'feat/art', 'ready', 'worktree')"
    )
    .run(WS_ID, REPO_ID, WS_SLUG);
  mocks.db
    .prepare(
      "INSERT INTO sessions (id, workspace_id, agent_harness, status) VALUES (?, ?, 'claude-code', 'working')"
    )
    .run(SESSION_ID, WS_ID);
});

afterEach(() => {
  mocks.db?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeWorkspaceArtifact(
  dir: string,
  files: { indexHtml: string; dataJson?: string; themeCss?: string }
) {
  const folder = path.join(workspaceDir, ".context", "artifacts", dir);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "index.html"), files.indexHtml, "utf8");
  if (files.dataJson !== undefined) {
    fs.writeFileSync(path.join(folder, "data.json"), files.dataJson, "utf8");
  }
  if (files.themeCss !== undefined) {
    fs.writeFileSync(path.join(folder, "theme.css"), files.themeCss, "utf8");
  }
}

describe("backend artifacts store, comments, local share, templates & agent RPC", () => {
  it("publishes immutable versions, deduplicates identical content, and supports comments & local sharing", async () => {
    writeWorkspaceArtifact("arch-flow", {
      indexHtml:
        '<!doctype html><html><head><meta name="deus-embed-aspect" content="2:1"><title>Auth Architecture</title></head><body><h1>v1</h1></body></html>',
      dataJson: JSON.stringify({ nodes: 5 }),
    });

    const v1 = await publishWorkspaceArtifact({
      workspaceId: WS_ID,
      directory: "arch-flow",
    });
    expect(v1.version).toBe(1);
    expect(v1.title).toBe("Auth Architecture");
    expect(v1.embedAspect).toBe("2:1");
    expect(v1.unchanged).toBe(false);
    expect(v1.embed).toBe(`<artifact id="${v1.id}" version="1"></artifact>`);

    // Republishing identical bytes deduplicates without bumping version
    const dup = await publishWorkspaceArtifact({
      workspaceId: WS_ID,
      directory: "arch-flow",
    });
    expect(dup.version).toBe(1);
    expect(dup.unchanged).toBe(true);

    // Updating HTML creates immutable v2
    writeWorkspaceArtifact("arch-flow", {
      indexHtml:
        '<!doctype html><html><head><meta name="deus-embed-aspect" content="4:3"><title>Auth Architecture v2</title></head><body><h1>v2</h1></body></html>',
      dataJson: JSON.stringify({ nodes: 8 }),
    });
    const v2 = await publishWorkspaceArtifact({
      workspaceId: WS_ID,
      directory: "arch-flow",
    });
    expect(v2.id).toBe(v1.id);
    expect(v2.version).toBe(2);
    expect(v2.embedAspect).toBe("4:3");

    // Workspace list & detail & immutable version HTML reads
    const list = listWorkspaceArtifacts(WS_ID);
    expect(list).toHaveLength(1);
    expect(list[0]!.latestVersion).toBe(2);

    const detail = getArtifactDetail(v1.id);
    expect(detail?.versions.map((v) => v.version)).toEqual([2, 1]);

    const html1 = await readArtifactVersionHtml(v1.id, 1);
    const html2 = await readArtifactVersionHtml(v1.id, 2);
    expect(html1.html).toContain('"nodes":5');
    expect(html2.html).toContain('"nodes":8');

    // Comments persistence & delete
    const commentId = crypto.randomUUID();
    const savedComments = await saveArtifactCommentsForVersion(v1.id, 2, [
      {
        id: commentId,
        version: 2,
        number: 1,
        comment: "Make heading bolder",
        mark: { kind: "element", selectors: ["h1:nth-of-type(1)"] },
      },
    ]);
    expect(savedComments).toHaveLength(1);
    expect(listArtifactComments(v1.id)).toHaveLength(1);

    const afterDelete = await removeArtifactComment(v1.id, commentId);
    expect(afterDelete).toHaveLength(0);

    // Local static web sharing fallback (no DEUS_ARTIFACT_SHARE_URL configured)
    setArtifactShareLocalPort(4123);
    const share = await shareArtifactVersion({
      artifactId: v1.id,
      version: 2,
      title: "Auth Architecture v2",
      html: html2.html,
    });
    expect(share.shareUrl).toMatch(/^http:\/\/127\.0\.0\.1:4123\/s\/arch-flow-[0-9a-f]{10}$/);
    expect(share.latestPublishedVersion).toBe(2);

    const served = await readLocalSharedArtifactHtml(share.shareId);
    expect(served?.version).toBe(2);
    expect(served?.html).toContain('"nodes":8');

    await unpublishArtifactShare(v1.id);
    expect(await readLocalSharedArtifactHtml(share.shareId)).toBeNull();

    // Re-share and verify deleteWorkspaceArtifact cleans up active share files + rows too
    const reShared = await shareArtifactVersion({
      artifactId: v1.id,
      version: 2,
      title: "Auth Architecture v2",
      html: html2.html,
    });
    expect(await readLocalSharedArtifactHtml(reShared.shareId)).not.toBeNull();

    // Delete artifact removes DB rows, active shares, snapshots, and workspace mirror directory
    const del = await deleteWorkspaceArtifact(v1.id);
    expect(del.deleted).toBe(true);
    expect(getArtifactDetail(v1.id)).toBeNull();
    expect(listWorkspaceArtifacts(WS_ID)).toHaveLength(0);
    expect(await readLocalSharedArtifactHtml(reShared.shareId)).toBeNull();
  });

  it("manages built-in and custom artifact templates with versioning, restore, reset & agent RPC", async () => {
    const builtins = await listArtifactTemplates();
    expect(builtins.length).toBeGreaterThanOrEqual(6);
    expect(builtins.some((t) => t.id === "diagram")).toBe(true);
    expect(builtins.some((t) => t.id === "slideshow")).toBe(true);

    // Disable & re-enable a built-in template
    await setArtifactTemplateEnabled("diagram", false);
    const enabledOnly = await listArtifactTemplates({ enabledOnly: true });
    expect(enabledOnly.some((t) => t.id === "diagram")).toBe(false);
    await setArtifactTemplateEnabled("diagram", true);

    // Edit built-in -> creates versioned override -> restore -> reset back to built-in
    const edited1 = await saveArtifactTemplate({
      id: "diagram",
      description: "Custom diagram v1",
      instructions: "Use custom palette",
      html: "<!doctype html><html><body>Custom 1</body></html>",
    });
    expect(edited1.hasHistory).toBe(true);

    const edited2 = await saveArtifactTemplate({
      id: "diagram",
      description: "Custom diagram v2",
      instructions: "Use custom palette 2",
      html: "<!doctype html><html><body>Custom 2</body></html>",
    });
    expect(edited2.version).toBeGreaterThan(edited1.version);

    await restoreArtifactTemplateVersion("diagram", edited1.version);
    const restoredDetail = await getArtifactTemplateDetail("diagram");
    expect(restoredDetail.html).toContain("Custom 1");

    await resetArtifactTemplateToBuiltin("diagram");
    const resetDetail = await getArtifactTemplateDetail("diagram");
    expect(resetDetail.hasHistory).toBe(false);

    // Duplicate & delete custom template
    const dup = await duplicateArtifactTemplate("slideshow", "my-deck");
    expect(dup.source).toBe("custom");
    await deleteArtifactTemplate("my-deck");

    // Agent RPC round-trip
    writeWorkspaceArtifact("rpc-demo", {
      indexHtml: "<!doctype html><html><head><title>RPC Demo</title></head><body>OK</body></html>",
    });
    const rpcPub = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "publish",
      directory: "rpc-demo",
    })) as { id: string; version: number; embed: string };
    expect(rpcPub.version).toBe(1);
    expect(rpcPub.embed).toContain(rpcPub.id);

    const rpcList = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "list_templates",
    })) as { templates: Array<{ id: string }> };
    expect(rpcList.templates.some((t) => t.id === "dashboard")).toBe(true);

    const rpcGet = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "get_template",
      ids: ["dashboard", "does-not-exist"],
    })) as { templates: Array<{ id: string; htmlPath: string }>; missingIds: string[] };
    expect(rpcGet.templates).toHaveLength(1);
    expect(fs.existsSync(rpcGet.templates[0]!.htmlPath)).toBe(true);
    expect(rpcGet.missingIds).toEqual(["does-not-exist"]);

    // Agent RPC create -> update (including htmlPath & path traversal guard) -> get -> delete custom template lifecycle
    const rpcCreate = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "save_template",
      name: "release-notes",
      description: "Weekly release notes card",
      instructions: "# Release Notes\nList shipped items concisely.",
      html: "<!doctype html><html><head><title>Release Notes</title></head><body><h1>v1</h1></body></html>",
    })) as { id: string; version: number; source: string };
    expect(rpcCreate.id).toBe("release-notes");
    expect(rpcCreate.version).toBe(1);
    expect(rpcCreate.source).toBe("custom");

    writeWorkspaceArtifact("template-src", {
      indexHtml:
        "<!doctype html><html><head><title>Release Notes v2</title></head><body><h1>v2</h1></body></html>",
    });
    const rpcUpdate = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "save_template",
      name: "release-notes",
      description: "Weekly release notes card (updated)",
      instructions: "# Release Notes\nInclude breaking changes first.",
      htmlPath: ".context/artifacts/template-src/index.html",
    })) as { id: string; version: number };
    expect(rpcUpdate.version).toBe(2);

    // Rejects htmlPath outside workspace root
    const outsideFile = path.join(tmpRoot, "outside.html");
    fs.writeFileSync(outsideFile, "<html>outside</html>", "utf8");
    await expect(
      handleArtifactToolRequest({
        sessionId: SESSION_ID,
        mode: "save_template",
        name: "release-notes",
        htmlPath: outsideFile,
      })
    ).rejects.toThrow(/inside the workspace/i);

    const rpcGetCustom = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "get_template",
      ids: ["release-notes"],
    })) as { templates: Array<{ id: string; version: number; htmlPath: string }> };
    expect(rpcGetCustom.templates).toHaveLength(1);
    expect(rpcGetCustom.templates[0]!.version).toBe(2);
    expect(fs.readFileSync(rpcGetCustom.templates[0]!.htmlPath, "utf8")).toContain(
      "Release Notes v2"
    );

    const rpcDelete = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "delete_template",
      name: "release-notes",
    })) as { deleted: boolean; name: string };
    expect(rpcDelete).toEqual({ deleted: true, name: "release-notes" });

    const rpcAfterDelete = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "get_template",
      ids: ["release-notes"],
    })) as { templates: unknown[]; missingIds: string[] };
    expect(rpcAfterDelete.templates).toHaveLength(0);
    expect(rpcAfterDelete.missingIds).toEqual(["release-notes"]);

    // Built-in templates cannot be deleted via agent RPC
    await expect(
      handleArtifactToolRequest({
        sessionId: SESSION_ID,
        mode: "delete_template",
        name: "diagram",
      })
    ).rejects.toThrow(/built-in/i);
  });

  it("keeps built-in template folders & bundled skill in sync with manifest.generated.ts and free of lint warnings", () => {
    const templatesRoot = path.resolve(
      __dirname,
      "../../../src/services/artifacts/builtin-templates"
    );
    const fromDisk = readBuiltinTemplatesFromDisk(templatesRoot);
    expect(BUILTIN_ARTIFACT_TEMPLATES).toEqual(fromDisk);

    const skillFromDisk = readBuiltinArtifactSkillFromDisk(templatesRoot);
    expect(BUILTIN_ARTIFACT_SKILL_MD).toBe(skillFromDisk);
    const repoSkill = fs
      .readFileSync(
        path.resolve(__dirname, "../../../../../.agents/skills/deus-artifacts/SKILL.md"),
        "utf8"
      )
      .trimEnd();
    expect(BUILTIN_ARTIFACT_SKILL_MD).toBe(repoSkill);

    // System prompt for an arbitrary external user repo materializes and references the real absolute SKILL.md path
    const prompt = buildSystemPromptAppend(false, "/tmp/unrelated-user-project");
    const expectedSkillPath = path.join(mocks.dbFile + ".artifact-templates", "SKILL.md");
    expect(fs.existsSync(expectedSkillPath)).toBe(true);
    expect(prompt).toContain(expectedSkillPath);
    expect(prompt).not.toContain("--surface");
    expect(prompt).toContain("--card");

    const ids = BUILTIN_ARTIFACT_TEMPLATES.map((t) => t.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "diagram",
        "sequence-diagram",
        "performance",
        "ui-prototype",
        "dashboard",
        "comparison",
        "audit",
        "slideshow",
      ])
    );

    for (const template of BUILTIN_ARTIFACT_TEMPLATES) {
      const compiled = compileArtifactSource({ directory: template.id, html: template.html });
      expect(compiled.warnings, `lint warnings for ${template.id}`).toEqual([]);
    }
  });

  it("serializes concurrent first-publish requests and preserves retry state if remote revocation fails", async () => {
    writeWorkspaceArtifact("concurrent-share", { indexHtml: "<!doctype html><h1>v1</h1>" });
    // Two simultaneous PublishArtifact calls on the same folder serialize cleanly without corrupting snapshots
    const [pub, pubDup] = await Promise.all([
      publishWorkspaceArtifact({ workspaceId: WS_ID, directory: "concurrent-share" }),
      publishWorkspaceArtifact({ workspaceId: WS_ID, directory: "concurrent-share" }),
    ]);
    expect(pub.id).toBe(pubDup.id);
    expect(pub.version).toBe(1);
    expect(pubDup.version).toBe(1);
    expect(pub.unchanged).toBe(false);
    expect(pubDup.unchanged).toBe(true);
    const readBack = await readArtifactVersionHtml(pub.id, 1);
    expect(readBack.html).toContain("<h1>v1</h1>");

    const prevUrl = process.env.DEUS_ARTIFACT_SHARE_URL;
    const prevToken = process.env.DEUS_ARTIFACT_SHARE_TOKEN;
    const origFetch = globalThis.fetch;
    process.env.DEUS_ARTIFACT_SHARE_URL = "https://artifacts.test.invalid";
    process.env.DEUS_ARTIFACT_SHARE_TOKEN = "test-upload-token";

    const putShareIds: string[] = [];
    let deleteStatus = 500;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") {
        // Yield slightly so concurrent callers overlap if unlocked
        await new Promise((r) => setTimeout(r, 15));
        const match = /\/api\/shares\/([^/]+)\/v\/(\d+)/.exec(url);
        const sid = match?.[1] ?? "unknown";
        putShareIds.push(sid);
        return new Response(
          JSON.stringify({
            shareId: sid,
            url: `https://artifacts.test.invalid/${sid}`,
            versions: [Number(match?.[2] ?? 1)],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (init?.method === "DELETE") {
        return new Response(deleteStatus === 200 ? '{"deleted":true}' : "upstream error", {
          status: deleteStatus,
        });
      }
      return new Response("not found", { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      const [first, second] = await Promise.all([
        shareArtifactVersion({
          artifactId: pub.id,
          version: 1,
          title: "Concurrent Share",
          html: "<!doctype html><h1>v1</h1>",
        }),
        shareArtifactVersion({
          artifactId: pub.id,
          version: 1,
          title: "Concurrent Share",
          html: "<!doctype html><h1>v1</h1>",
        }),
      ]);

      // Serialized execution ensures only one shareId is minted and reused, and
      // the second call for an already-published version short-circuits with zero extra PUTs
      expect(first.shareId).toBe(second.shareId);
      expect(putShareIds).toHaveLength(1);
      expect(new Set(putShareIds).size).toBe(1);

      // Server-side canonical bake when `html` is omitted (e.g. mobile client)
      writeWorkspaceArtifact("concurrent-share", { indexHtml: "<!doctype html><h1>v2</h1>" });
      const pub2 = await publishWorkspaceArtifact({
        workspaceId: WS_ID,
        directory: "concurrent-share",
      });
      expect(pub2.version).toBe(2);
      const sharedV2 = await shareArtifactVersion({
        artifactId: pub.id,
        version: 2,
        title: "Concurrent Share v2",
        colorScheme: "light",
      });
      expect(sharedV2.shareId).toBe(first.shareId);
      expect(sharedV2.latestPublishedVersion).toBe(2);
      const putCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");
      const lastPutCall = putCalls[putCalls.length - 1];
      const putPayload = JSON.parse(String(lastPutCall?.[1]?.body ?? "{}")) as { html?: string };
      expect(putPayload.html).toContain('data-theme="light"');
      expect(putPayload.html).toContain('"deus":"data:text/javascript;charset=utf-8,');

      // Atomic addArtifactComment assigns sequential numbers without replacing existing comments
      const added1 = await addArtifactComment({
        artifactId: pub.id,
        version: 2,
        comment: "First mobile comment",
        mark: { kind: "element", selectors: ["h1"] },
      });
      const added2 = await addArtifactComment({
        artifactId: pub.id,
        version: 2,
        comment: "Second desktop comment",
        mark: { kind: "element", selectors: ["body"] },
      });
      expect(added1.comment.number).toBe(1);
      expect(added2.comment.number).toBe(2);
      expect(added2.comments.filter((c) => c.version === 2)).toHaveLength(2);

      // Failed remote DELETE keeps the share record & delete token intact so revocation is retryable
      await expect(unpublishArtifactShare(pub.id)).rejects.toThrow(/Could not revoke/i);
      expect(getArtifactShare(pub.id)?.shareId).toBe(first.shareId);

      // Deleting the artifact also stops instead of stranding the live remote share
      await expect(deleteWorkspaceArtifact(pub.id)).rejects.toThrow(/Could not revoke/i);
      expect(getArtifactShare(pub.id)?.shareId).toBe(first.shareId);

      // Once the remote service recovers, retry succeeds and deletes cleanly
      deleteStatus = 200;
      const deleted = await deleteWorkspaceArtifact(pub.id);
      expect(deleted).toEqual({ deleted: true });
      expect(getArtifactShare(pub.id)).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
      if (prevUrl === undefined) delete process.env.DEUS_ARTIFACT_SHARE_URL;
      else process.env.DEUS_ARTIFACT_SHARE_URL = prevUrl;
      if (prevToken === undefined) delete process.env.DEUS_ARTIFACT_SHARE_TOKEN;
      else process.env.DEUS_ARTIFACT_SHARE_TOKEN = prevToken;
    }
  });
});
