// agent-server/agents/deus-tools/artifacts.ts
// The artifact tools: PublishArtifact and the template library. An agent writes
// `.context/artifacts/<directory>/index.html` (with `data.json`, `theme.css` and
// `tokens.css` beside it if it wants), publishes it, and puts the returned
// `embed` tag in its reply, where Deus shows the page.

import { z } from "zod";
import { ARTIFACT_DIRECTORY_REGEX, ARTIFACT_TEMPLATE_ID_REGEX } from "@shared/artifacts/types";
import { getErrorMessage } from "@shared/lib/errors";
import { type DeusTool, tool } from "@shared/host-tool";
import { HostRpc } from "../../host-link";
import type { ArtifactRpcRequest } from "../../rpc-schemas";

const NAME_RULE = "Use lowercase letters, digits and hyphens.";
const templateId = z.string().regex(ARTIFACT_TEMPLATE_ID_REGEX, NAME_RULE);

/** The backend's answer as the tool's text; a failure is an error result, so its card says so. */
async function ask(request: ArtifactRpcRequest) {
  try {
    const response = await HostRpc.requestArtifact(request);
    return { content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }] };
  } catch (err) {
    return { content: [{ type: "text" as const, text: getErrorMessage(err) }], isError: true };
  }
}

export function createArtifactTools(sessionId: string): DeusTool[] {
  return [
    tool(
      "PublishArtifact",
      "Publish `.context/artifacts/<directory>/index.html` from this workspace as the next version of its artifact; " +
        "`data.json`, `theme.css` and `tokens.css` beside it go in too. Returns " +
        "`{ id, version, embed, embedAspect, warnings, unchanged }`. Put `embed` on its own line in your reply or " +
        "board post to show the page. Fix any `warnings` and publish again. Unchanged files make no new version. " +
        "From a template, pass its id as `template` and the version GetArtifactTemplate returned as `templateVersion`.",
      {
        directory: z
          .string()
          .regex(ARTIFACT_DIRECTORY_REGEX, NAME_RULE)
          .describe(
            "The folder under `.context/artifacts/` that holds `index.html`, such as `auth-flow`."
          ),
        template: templateId.optional().describe("The template the page was built from."),
        templateVersion: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("The template's version, as GetArtifactTemplate returned it."),
      },
      (args) => ask({ sessionId, mode: "publish", ...args }),
      // Read-only to the agent's harness, so it runs in Plan mode and without a
      // prompt: it changes nothing in the project, only Deus's copy of the page
      // and its mirror in `.context/`, which Git ignores.
      { readOnly: true }
    ),

    tool(
      "ListArtifactTemplates",
      "List the artifact templates, built-in and the person's own, with each one's id, description and version.",
      {
        includeDisabled: z
          .boolean()
          .optional()
          .describe("Include the templates turned off in Settings."),
      },
      (args) => ask({ sessionId, mode: "list_templates", ...args }),
      { readOnly: true }
    ),

    tool(
      "GetArtifactTemplate",
      "Get one artifact template: its `instructions`, `version`, and the absolute `htmlPath` of its example page, " +
        "to copy to `.context/artifacts/<directory>/index.html` and adapt.",
      {
        id: templateId.describe("The template's id, such as `diagram`."),
        version: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("An older version, only when one is asked for."),
      },
      (args) => ask({ sessionId, mode: "get_template", ...args }),
      { readOnly: true }
    ),

    tool(
      "SaveArtifactTemplate",
      "Save a page design as a template in the person's library, or update one of theirs. A new template needs " +
        "`description`, `instructions` and its example page, as `htmlPath` (a file in this workspace) or `html`. " +
        "An update changes only what you pass.",
      {
        id: templateId.describe("The template's id, such as `release-notes`."),
        description: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe("One line on what the template makes."),
        instructions: z
          .string()
          .min(1)
          .max(20_000)
          .optional()
          .describe("How a future agent should use the template."),
        htmlPath: z.string().optional().describe("The example page: a file in this workspace."),
        html: z.string().optional().describe("The example page itself, instead of `htmlPath`."),
      },
      (args) => ask({ sessionId, mode: "save_template", ...args })
    ),

    tool(
      "DeleteArtifactTemplate",
      "Delete one of the person's own templates. Built-in templates can't be deleted; the person can turn them off " +
        "in Settings → Artifacts.",
      { id: templateId.describe("The template's id.") },
      (args) => ask({ sessionId, mode: "delete_template", ...args })
    ),
  ];
}
