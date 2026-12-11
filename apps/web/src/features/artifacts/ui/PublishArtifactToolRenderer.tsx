import { useState } from "react";
import { AlertTriangle, ExternalLink, Layers, Loader2, Sparkles } from "lucide-react";
import type { ToolRendererProps } from "@/features/session/ui/chat-types";
import { extractText } from "@/features/session/ui/tools/renderers/shared";
import { DefaultToolRenderer } from "@/features/session/ui/tools/renderers/DefaultToolRenderer";
import { ArtifactViewerModal } from "./ArtifactViewerModal";

interface ParsedPublishResult {
  id: string;
  version: number;
  title?: string;
  directory?: string;
  warnings?: string[];
}

function parsePublishResult(text: string): ParsedPublishResult | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.id === "string" && typeof parsed.version === "number") {
      return {
        id: parsed.id,
        version: parsed.version,
        title: typeof parsed.title === "string" ? parsed.title : undefined,
        directory: typeof parsed.directory === "string" ? parsed.directory : undefined,
        warnings: Array.isArray(parsed.warnings)
          ? parsed.warnings.filter((w): w is string => typeof w === "string")
          : undefined,
      };
    }
  } catch {
    // Plain-text error or legacy output
  }
  return null;
}

export function PublishArtifactToolRenderer(props: ToolRendererProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const { toolResult, toolUse } = props;
  const directory = typeof toolUse.input?.directory === "string" ? toolUse.input.directory : "";

  if (!toolResult) {
    return (
      <div className="text-muted-foreground inline-flex items-center gap-1.5 py-1 text-xs">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>Publishing artifact{directory ? ` (${directory})` : ""}…</span>
      </div>
    );
  }

  if (toolResult.is_error) {
    return <DefaultToolRenderer {...props} />;
  }

  const parsed = parsePublishResult(extractText(toolResult.content));
  if (!parsed) {
    return <DefaultToolRenderer {...props} />;
  }

  const label = parsed.title || parsed.directory || directory || "Artifact";
  const warningCount = parsed.warnings?.length ?? 0;

  return (
    <>
      <div className="inline-flex flex-wrap items-center gap-2 py-1">
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          className="border-border bg-bg-surface hover:border-foreground/25 inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors"
        >
          <Sparkles className="text-primary h-3.5 w-3.5" />
          <span className="text-foreground font-medium">{label}</span>
          <span className="bg-muted text-muted-foreground rounded px-1 py-0.5 font-mono text-[10px]">
            v{parsed.version}
          </span>
          <ExternalLink className="text-muted-foreground h-3 w-3" />
        </button>

        {warningCount > 0 && (
          <span
            className="text-warning inline-flex items-center gap-1 text-[11px]"
            title={parsed.warnings!.join("\n")}
          >
            <AlertTriangle className="h-3 w-3" />
            <span>
              {warningCount} {warningCount === 1 ? "warning" : "warnings"}
            </span>
          </span>
        )}
      </div>

      <ArtifactViewerModal
        artifactId={parsed.id}
        initialVersion={parsed.version}
        open={modalOpen}
        onOpenChange={setModalOpen}
      />
    </>
  );
}

export function ArtifactTemplateToolRenderer(props: ToolRendererProps) {
  const { toolResult, toolUse } = props;
  const { name, input } = toolUse;
  // Calls made before v0.3.35 named the template `name` (Save, Delete) or `ids` (Get).
  const target =
    typeof input?.id === "string"
      ? input.id
      : typeof input?.name === "string"
        ? input.name
        : Array.isArray(input?.ids)
          ? (input.ids as unknown[]).join(", ")
          : "";

  if (toolResult?.is_error) {
    return <DefaultToolRenderer {...props} />;
  }

  const verb =
    name === "ListArtifactTemplates"
      ? "Listed artifact templates"
      : name === "GetArtifactTemplate"
        ? `Loaded template${target ? ` @${target}` : ""}`
        : name === "SaveArtifactTemplate"
          ? `Saved template${target ? ` @${target}` : ""}`
          : `Deleted template${target ? ` @${target}` : ""}`;

  return (
    <div className="text-muted-foreground inline-flex items-center gap-1.5 py-0.5 text-xs">
      {!toolResult ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <Layers className="h-3 w-3 opacity-70" />
      )}
      <span>{verb}</span>
    </div>
  );
}
