import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ARTIFACT_TEMPLATES_SUFFIX, SCHEMA_SQL } from "@shared/schema";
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
import { withTurnContext } from "../../../src/services/agent/turn-context";
import { noteText } from "../../fixtures/turn-input";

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
  getArtifactTemplateDetail,
  handleArtifactToolRequest,
  listArtifactComments,
  listArtifactTemplates,
  listWorkspaceArtifacts,
  publishWorkspaceArtifact,
  readArtifactVersionHtml,
  removeArtifactComment,
  resetArtifactTemplateToBuiltin,
  restoreArtifactTemplateVersion,
  saveArtifactCommentsForVersion,
  saveArtifactTemplate,
  setArtifactTemplateEnabled,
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

    // Delete artifact removes DB rows, snapshots, and workspace mirror directory
    const del = await deleteWorkspaceArtifact(v1.id);
    expect(del.deleted).toBe(true);
    expect(getArtifactDetail(v1.id)).toBeNull();
    expect(listWorkspaceArtifacts(WS_ID)).toHaveLength(0);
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
      id: "dashboard",
    })) as { id: string; htmlPath: string };
    expect(rpcGet.id).toBe("dashboard");
    expect(fs.existsSync(rpcGet.htmlPath)).toBe(true);
    await expect(
      handleArtifactToolRequest({ sessionId: SESSION_ID, mode: "get_template", id: "nope" })
    ).rejects.toThrow(/not found/i);

    // A new template needs its example page: no blank page is made up for it
    await expect(
      handleArtifactToolRequest({
        sessionId: SESSION_ID,
        mode: "save_template",
        id: "no-page",
        description: "Has no page",
        instructions: "None",
      })
    ).rejects.toThrow(/htmlPath or html/);

    // Agent RPC create -> update (including htmlPath & path traversal guard) -> get -> delete custom template lifecycle
    const rpcCreate = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "save_template",
      id: "release-notes",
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
      id: "release-notes",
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
        id: "release-notes",
        htmlPath: outsideFile,
      })
    ).rejects.toThrow(/inside the workspace/i);

    const rpcGetCustom = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "get_template",
      id: "release-notes",
    })) as { id: string; version: number; htmlPath: string };
    expect(rpcGetCustom.version).toBe(2);
    expect(fs.readFileSync(rpcGetCustom.htmlPath, "utf8")).toContain("Release Notes v2");

    const rpcDelete = (await handleArtifactToolRequest({
      sessionId: SESSION_ID,
      mode: "delete_template",
      id: "release-notes",
    })) as { deleted: boolean; id: string };
    expect(rpcDelete).toEqual({ deleted: true, id: "release-notes" });

    await expect(
      handleArtifactToolRequest({
        sessionId: SESSION_ID,
        mode: "get_template",
        id: "release-notes",
      })
    ).rejects.toThrow(/not found/i);

    // Built-in templates cannot be deleted via agent RPC
    await expect(
      handleArtifactToolRequest({
        sessionId: SESSION_ID,
        mode: "delete_template",
        id: "diagram",
      })
    ).rejects.toThrow(/built-in/i);
  });

  it("keeps an existing custom template when an update introduces the same id", async () => {
    const id = "timeline";
    const version = {
      version: 1,
      description: "My history",
      instructions: "List releases.",
      html: "<h1>My releases</h1>",
      createdAtMs: 1,
    };
    const dir = mocks.dbFile + ARTIFACT_TEMPLATES_SUFFIX;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        overrides: { [id]: { id, source: "custom", versions: [version], updatedAtMs: 1 } },
      })
    );
    expect(await getArtifactTemplateDetail(id)).toMatchObject({
      source: "custom",
      html: version.html,
      builtinVersion: null,
    });
    const turn = { sessionId: "s", turnId: "t", resumed: false };
    expect(noteText(withTurnContext(turn, "Hello", {}))).toContain("timeline: My history");
    await expect(resetArtifactTemplateToBuiltin(id)).rejects.toThrow(/not a built-in/);
    const edited = await saveArtifactTemplate({ ...version, id, html: "<h1>New release</h1>" });
    expect(edited).toMatchObject({ source: "custom", version: 2 });
    await deleteArtifactTemplate(id);
    expect(await getArtifactTemplateDetail(id)).toMatchObject({ source: "builtin" });
  });

  it("keeps built-in template folders & the artifacts guide in sync with manifest.generated.ts and free of lint warnings", () => {
    const templatesRoot = path.resolve(
      __dirname,
      "../../../src/services/artifacts/builtin-templates"
    );
    const fromDisk = readBuiltinTemplatesFromDisk(templatesRoot);
    expect(BUILTIN_ARTIFACT_TEMPLATES).toEqual(fromDisk);

    const skillFromDisk = readBuiltinArtifactSkillFromDisk(templatesRoot);
    expect(BUILTIN_ARTIFACT_SKILL_MD).toBe(skillFromDisk);

    // System prompt for an arbitrary external user repo materializes and references the real absolute SKILL.md path
    const prompt = buildSystemPromptAppend(false, "/tmp/unrelated-user-project");
    const expectedSkillPath = path.join(mocks.dbFile + ARTIFACT_TEMPLATES_SUFFIX, "SKILL.md");
    expect(fs.existsSync(expectedSkillPath)).toBe(true);
    expect(prompt).toContain(expectedSkillPath);
    const guide = fs.readFileSync(expectedSkillPath, "utf8");
    expect(guide).toContain("const { data } = await artifact.data();");
    expect(guide).toContain("--card");
    expect(guide).not.toContain("--surface");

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
        "before-after",
        "catalog",
        "timeline",
        "walkthrough",
      ])
    );

    for (const template of BUILTIN_ARTIFACT_TEMPLATES) {
      const compiled = compileArtifactSource({ directory: template.id, html: template.html });
      expect(compiled.warnings, `lint warnings for ${template.id}`).toEqual([]);
    }
  });

  it("serializes concurrent first publishes and numbers comments atomically", async () => {
    writeWorkspaceArtifact("concurrent", { indexHtml: "<!doctype html><h1>v1</h1>" });
    // Two simultaneous PublishArtifact calls on the same folder serialize cleanly without corrupting snapshots
    const [pub, pubDup] = await Promise.all([
      publishWorkspaceArtifact({ workspaceId: WS_ID, directory: "concurrent" }),
      publishWorkspaceArtifact({ workspaceId: WS_ID, directory: "concurrent" }),
    ]);
    expect(pub.id).toBe(pubDup.id);
    expect(pub.version).toBe(1);
    expect(pubDup.version).toBe(1);
    expect(pub.unchanged).toBe(false);
    expect(pubDup.unchanged).toBe(true);
    const readBack = await readArtifactVersionHtml(pub.id, 1);
    expect(readBack.html).toContain("<h1>v1</h1>");

    // Atomic addArtifactComment assigns sequential numbers without replacing existing comments
    const [added1, added2] = await Promise.all([
      addArtifactComment({
        artifactId: pub.id,
        version: 1,
        comment: "First mobile comment",
        mark: { kind: "element", selectors: ["h1"] },
      }),
      addArtifactComment({
        artifactId: pub.id,
        version: 1,
        comment: "Second desktop comment",
        mark: { kind: "element", selectors: ["body"] },
      }),
    ]);
    expect([added1.comment.number, added2.comment.number].sort()).toEqual([1, 2]);
    expect(listArtifactComments(pub.id).filter((c) => c.version === 1)).toHaveLength(2);

    expect(await deleteWorkspaceArtifact(pub.id)).toEqual({ deleted: true });
  });
});
