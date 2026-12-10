// backend/src/services/artifacts/agent-rpc.ts
// Handles the agent's artifact MCP tools (artifact/rpc on the host-link channel).
// Resolves the workspace directly from the calling session so the agent never
// guesses workspace ids, and delegates to the same service layer as the UI.

import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { match } from "ts-pattern";
import { ARTIFACT_HTML_MAX_BYTES, type ArtifactTemplateDetail } from "@shared/artifacts";
import { getDatabase } from "../../lib/database";
import { readStringParam, requireParam } from "../../lib/query-params";
import { getSessionRaw } from "../../db";
import { loadWorkspace } from "../../middleware/workspace-loader";
import { publishWorkspaceArtifact } from "./store";
import {
  deleteArtifactTemplate,
  getArtifactTemplateDetail,
  listArtifactTemplates,
  saveArtifactTemplate,
} from "./templates";

const MODES = [
  "publish",
  "list_templates",
  "get_template",
  "save_template",
  "delete_template",
] as const;
type Mode = (typeof MODES)[number];

interface SessionWorkspace {
  workspaceId: string;
  workspacePath: string;
}

function resolveSessionWorkspace(sessionId: string): SessionWorkspace {
  const db = getDatabase();
  const session = getSessionRaw(db, sessionId);
  if (!session) throw new Error(`artifacts: session not found: ${sessionId}`);
  const { workspace, workspacePath } = loadWorkspace(session.workspace_id);
  if (!workspacePath) {
    throw new Error(`artifacts: workspace ${workspace.id} has no local checkout path.`);
  }
  return {
    workspaceId: workspace.id,
    workspacePath,
  };
}

async function readWorkspaceHtmlFile(workspacePath: string, rawPath: string): Promise<string> {
  const resolvedRoot = await realpath(workspacePath);
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(resolvedRoot, rawPath);
  const resolvedTarget = await realpath(candidate);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`htmlPath must stay inside the workspace (${workspacePath}).`);
  }
  const html = await readFile(resolvedTarget, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > ARTIFACT_HTML_MAX_BYTES) {
    throw new Error(`Template HTML exceeds the ${ARTIFACT_HTML_MAX_BYTES} byte limit.`);
  }
  return html;
}

function readOptionalNumber(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function handleArtifactToolRequest(params: Record<string, unknown>): Promise<unknown> {
  const sessionId = readStringParam(params, "sessionId");
  if (!sessionId) throw new Error("artifacts: sessionId is required");
  const rawMode = readStringParam(params, "mode");
  if (!rawMode || !(MODES as readonly string[]).includes(rawMode)) {
    throw new Error(`artifacts: unknown mode "${rawMode}"`);
  }

  return match(rawMode as Mode)
    .with("publish", async () => {
      const { workspaceId } = resolveSessionWorkspace(sessionId);
      const directory = requireParam(params, "directory", "PublishArtifact");
      const template = readStringParam(params, "template");
      const templateVersion = readOptionalNumber(params, "templateVersion");
      return publishWorkspaceArtifact({ workspaceId, directory, template, templateVersion });
    })
    .with("list_templates", async () => {
      const includeDisabled = params.includeDisabled === true;
      const templates = await listArtifactTemplates({ enabledOnly: !includeDisabled });
      return {
        templates: templates.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          source: t.source,
          version: t.version,
          enabled: t.enabled,
        })),
      };
    })
    .with("get_template", async () => {
      const id = requireParam(params, "id", "GetArtifactTemplate");
      const detail = await getArtifactTemplateDetail(id, readOptionalNumber(params, "version"));
      return {
        id: detail.id,
        name: detail.name,
        description: detail.description,
        instructions: detail.instructions,
        htmlPath: detail.htmlPath,
        source: detail.source,
        version: detail.version,
        enabled: detail.enabled,
      };
    })
    .with("save_template", async () => {
      const id = requireParam(params, "id", "SaveArtifactTemplate");
      const description = readStringParam(params, "description");
      const instructions = readStringParam(params, "instructions");
      const htmlPath = readStringParam(params, "htmlPath");
      const inlineHtml = readStringParam(params, "html");

      let html: string | undefined = inlineHtml;
      if (html === undefined && htmlPath) {
        const { workspacePath } = resolveSessionWorkspace(sessionId);
        html = await readWorkspaceHtmlFile(workspacePath, htmlPath);
      }

      let existingDetail: ArtifactTemplateDetail | null = null;
      try {
        existingDetail = await getArtifactTemplateDetail(id);
      } catch {
        existingDetail = null;
      }

      const finalDescription = description ?? existingDetail?.description;
      const finalInstructions = instructions ?? existingDetail?.instructions;
      const finalHtml = html ?? existingDetail?.html;

      if (!finalDescription) {
        throw new Error("description is required when creating a new template.");
      }
      if (!finalInstructions) {
        throw new Error("instructions is required when creating a new template.");
      }
      if (!finalHtml) {
        throw new Error("A new template needs its example page: pass htmlPath or html.");
      }

      const saved = await saveArtifactTemplate({
        id,
        description: finalDescription,
        instructions: finalInstructions,
        html: finalHtml,
      });

      return {
        id: saved.id,
        name: saved.name,
        description: saved.description,
        source: saved.source,
        version: saved.version,
      };
    })
    .with("delete_template", async () => {
      const id = requireParam(params, "id", "DeleteArtifactTemplate");
      await deleteArtifactTemplate(id);
      return { deleted: true, id };
    })
    .exhaustive();
}
