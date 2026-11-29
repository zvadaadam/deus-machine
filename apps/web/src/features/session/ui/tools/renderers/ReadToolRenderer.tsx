import { BaseToolRenderer, CodeBlock, ToolFileLink, ToolFileTypeIcon } from "../components";
import type { ToolRendererProps } from "../../chat-types";
import { detectLanguageFromPath } from "../utils/detectLanguage";
import { normalizeReadResult } from "../utils/normalizeReadResult";
import { extractImage, renderToolImage } from "./shared";

export function ReadToolRenderer({ toolUse, toolResult, isLoading }: ToolRendererProps) {
  const { file_path, offset } = toolUse.input ?? {};
  const safeFilePath = typeof file_path === "string" ? file_path : "";
  const language = safeFilePath ? detectLanguageFromPath(safeFilePath) : undefined;

  const content = toolResult && !toolResult.is_error ? toolResult.content : "";
  const image = extractImage(content);
  const fileContent = image ? "" : content;
  const normalizedRead = normalizeReadResult(
    typeof fileContent === "string" ? fileContent : JSON.stringify(fileContent, null, 2),
    typeof offset === "number" ? offset : 0
  );
  const lineCount = normalizedRead.lineCount > 0 ? normalizedRead.lineCount : null;

  return (
    <BaseToolRenderer
      toolName="Read"
      icon={<ToolFileTypeIcon path={safeFilePath} />}
      toolUse={toolUse}
      toolResult={toolResult}
      isLoading={isLoading}
      defaultExpanded={!!image}
      renderSummary={() => (
        <>
          <ToolFileLink path={safeFilePath} target="files" />
          {lineCount && (
            <span className="text-muted-foreground text-sm font-normal">
              {` • ${lineCount} ${lineCount === 1 ? "line" : "lines"}`}
            </span>
          )}
        </>
      )}
      renderContent={() => {
        if (image) return renderToolImage(image, safeFilePath || "Read image");
        if (!normalizedRead.code) return null;

        return (
          <CodeBlock
            code={normalizedRead.code}
            language={language}
            showLineNumbers={true}
            startingLineNumber={normalizedRead.lineNumberStart}
            maxHeight="400px"
          />
        );
      }}
    />
  );
}
