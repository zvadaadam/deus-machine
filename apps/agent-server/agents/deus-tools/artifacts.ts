// agent-server/agents/deus-tools/artifacts.ts
// Deus interactive HTML artifact tools: PublishArtifact + template library CRUD.
// Mirrors Conductor's artifact workflow: author into `.context/artifacts/<dir>/index.html`
// (optionally with data.json, theme.css, tokens.css), call PublishArtifact, then place
// the returned `embed` tag directly in your Markdown reply.

import { z } from "zod";
import { getErrorMessage } from "@shared/lib/errors";
import { HostRpc } from "../../host-link";
import { type DeusTool, tool } from "@shared/host-tool";

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function createArtifactTools(sessionId: string): DeusTool[] {
  return [
    tool(
      "PublishArtifact",
      "Publish an interactive HTML artifact from `.context/artifacts/<directory>/index.html` in this workspace " +
        "(at most 8 MB). Saves an immutable versioned snapshot (deduplicated if unchanged), embeds sibling `data.json` " +
        '(read via `import { artifact } from "deus"; await artifact.data()`), `theme.css`, and `tokens.css` (if present), ' +
        "and returns `{ id, version, embed, aspect, warnings }`. Put the returned `embed` tag verbatim on its own line in your " +
        "reply to show the interactive artifact inline in chat. Fix any reported `warnings` and republish when needed. " +
        "When built from a template, pass its `id` as `template` and the `version` GetArtifactTemplate returned as `templateVersion`.",
      {
        directory: z
          .string()
          .min(1)
          .max(120)
          .describe(
            "Directory name under `.context/artifacts/` containing `index.html` (e.g. `auth-flow` for `.context/artifacts/auth-flow/index.html`)."
          ),
        title: z
          .string()
          .max(160)
          .optional()
          .describe("Optional human-readable title override. Defaults to the page's <title> tag."),
        template: z
          .string()
          .max(80)
          .optional()
          .describe("Template id used to build this artifact (from GetArtifactTemplate)."),
        templateVersion: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Template version returned by GetArtifactTemplate."),
      },
      async (args) => {
        try {
          const response = await HostRpc.requestArtifact({
            sessionId,
            mode: "publish",
            directory: args.directory,
            title: args.title,
            template: args.template,
            templateVersion: args.templateVersion,
          });
          return textResult(JSON.stringify(response, null, 2));
        } catch (err) {
          return textResult(`PublishArtifact error: ${getErrorMessage(err)}`);
        }
      },
      { readOnly: true }
    ),

    tool(
      "ListArtifactTemplates",
      "List the user's artifact templates (built-in and custom). A template provides authoring instructions plus " +
        "a starting HTML example for building a specific kind of artifact (diagram, sequence-diagram, performance, ui-prototype, dashboard, comparison, audit, slideshow, or custom user templates).",
      {
        includeDisabled: z
          .boolean()
          .optional()
          .describe("Include disabled templates as well (defaults to false)."),
      },
      async (args) => {
        try {
          const response = await HostRpc.requestArtifact({
            sessionId,
            mode: "list_templates",
            includeDisabled: args.includeDisabled,
          });
          return textResult(JSON.stringify(response, null, 2));
        } catch (err) {
          return textResult(`ListArtifactTemplates error: ${getErrorMessage(err)}`);
        }
      },
      { readOnly: true }
    ),

    tool(
      "GetArtifactTemplate",
      "Get one or more artifact templates by id, returning each template's `instructions`, `version`, and the absolute " +
        "`htmlPath` of its starting HTML example (which you can read or copy into `.context/artifacts/<dir>/index.html`).",
      {
        id: z.string().min(1).optional().describe("Single template id to fetch."),
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(20)
          .optional()
          .describe("Multiple template ids to fetch at once."),
        version: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional older version number (only when specifically requested)."),
        versions: z
          .record(z.string(), z.number().int().positive())
          .optional()
          .describe("Optional map of template id → older version number."),
      },
      async (args) => {
        try {
          const response = await HostRpc.requestArtifact({
            sessionId,
            mode: "get_template",
            id: args.id,
            ids: args.ids,
            version: args.version,
            versions: args.versions,
          });
          return textResult(JSON.stringify(response, null, 2));
        } catch (err) {
          return textResult(`GetArtifactTemplate error: ${getErrorMessage(err)}`);
        }
      },
      { readOnly: true }
    ),

    tool(
      "SaveArtifactTemplate",
      "Save a new custom artifact template or update an existing template in the user's library. " +
        "Use this when the user asks to save an artifact layout or page design as a reusable template. " +
        "Pass `htmlPath` (workspace-relative or absolute path inside this workspace) or inline `html`.",
      {
        name: z
          .string()
          .min(1)
          .max(64)
          .describe("Kebab-case template id/name (e.g. `release-notes`, `architecture-card`)."),
        description: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe(
            "Short one-line description of what this template produces (required when creating)."
          ),
        instructions: z
          .string()
          .min(1)
          .max(20_000)
          .optional()
          .describe(
            "Authoring instructions telling future agents how to use this template (required when creating)."
          ),
        htmlPath: z
          .string()
          .optional()
          .describe(
            "Path inside the workspace to the example HTML file (copied into the template library)."
          ),
        html: z
          .string()
          .optional()
          .describe("Inline HTML content for the template (alternative to htmlPath)."),
      },
      async (args) => {
        try {
          const response = await HostRpc.requestArtifact({
            sessionId,
            mode: "save_template",
            name: args.name,
            description: args.description,
            instructions: args.instructions,
            htmlPath: args.htmlPath,
            html: args.html,
          });
          return textResult(JSON.stringify(response, null, 2));
        } catch (err) {
          return textResult(`SaveArtifactTemplate error: ${getErrorMessage(err)}`);
        }
      }
    ),

    tool(
      "DeleteArtifactTemplate",
      "Delete a custom artifact template from the user's library. Built-in templates cannot be deleted (users can disable them in Settings → Artifacts).",
      {
        name: z.string().min(1).max(64).describe("Custom template id/name to delete."),
      },
      async (args) => {
        try {
          const response = await HostRpc.requestArtifact({
            sessionId,
            mode: "delete_template",
            name: args.name,
          });
          return textResult(JSON.stringify(response, null, 2));
        } catch (err) {
          return textResult(`DeleteArtifactTemplate error: ${getErrorMessage(err)}`);
        }
      }
    ),
  ];
}
