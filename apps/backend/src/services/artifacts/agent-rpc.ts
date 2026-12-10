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

function readStringArray(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

const DEFAULT_BLANK_TEMPLATE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="deus-embed-aspect" content="16:9" />
    <title>Artifact</title>
  </head>
  <body>
    <main style="padding: 24px">
      <h1>Artifact</h1>
    </main>
  </body>
</html>
`;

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
      const title = readStringParam(params, "title");
      const template = readStringParam(params, "template");
      const templateVersion = readOptionalNumber(params, "templateVersion");
      return publishWorkspaceArtifact({
        workspaceId,
        directory,
        title,
        template,
        templateVersion,
      });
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
      const singleId = readStringParam(params, "id");
      const listIds = readStringArray(params, "ids");
      const ids = listIds && listIds.length > 0 ? listIds : singleId ? [singleId] : [];
      if (ids.length === 0) {
        throw new Error("GetArtifactTemplate requires id or ids.");
      }
      const singleVersion = readOptionalNumber(params, "version");
      const versionsMap =
        params.versions && typeof params.versions === "object" && !Array.isArray(params.versions)
          ? (params.versions as Record<string, unknown>)
          : undefined;

      const templates: Array<{
        id: string;
        name: string;
        description: string;
        instructions: string;
        htmlPath: string | null;
        source: string;
        version: number;
        enabled: boolean;
      }> = [];
      const missingIds: string[] = [];

      for (const id of ids) {
        const mappedVersion = versionsMap?.[id];
        const requestedVersion =
          typeof mappedVersion === "number" && Number.isFinite(mappedVersion)
            ? mappedVersion
            : ids.length === 1
              ? singleVersion
              : undefined;
        try {
          const detail = await getArtifactTemplateDetail(id, requestedVersion);
          templates.push({
            id: detail.id,
            name: detail.name,
            description: detail.description,
            instructions: detail.instructions,
            htmlPath: detail.htmlPath,
            source: detail.source,
            version: detail.version,
            enabled: detail.enabled,
          });
        } catch {
          missingIds.push(id);
        }
      }

      return { templates, missingIds };
    })
    .with("save_template", async () => {
      const id = requireParam(params, "name", "SaveArtifactTemplate");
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
      const finalHtml = html ?? existingDetail?.html ?? DEFAULT_BLANK_TEMPLATE_HTML;

      if (!finalDescription) {
        throw new Error("description is required when creating a new template.");
      }
      if (!finalInstructions) {
        throw new Error("instructions is required when creating a new template.");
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
      const id = requireParam(params, "name", "DeleteArtifactTemplate");
      await deleteArtifactTemplate(id);
      return { deleted: true, name: id };
    })
    .exhaustive();
}
