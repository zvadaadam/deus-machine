import { BaseToolRenderer, CodeBlock, ToolFileLink, ToolFileTypeIcon } from "../components";
import type { ToolRendererProps } from "../../chat-types";
import { detectLanguageFromPath } from "../utils/detectLanguage";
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
  const lineCount = normalizedRead.code ? normalizedRead.code.split("\n").length : null;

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

function normalizeReadResult(rawContent: string, offset: number) {
  if (!rawContent) {
    return { code: "", lineNumberStart: offset + 1 };
  }

  const lines = rawContent.replace(/\r\n?/g, "\n").split("\n");
  const candidateLines = lines.at(-1) === "" ? lines.slice(0, -1) : lines;
  const matches = candidateLines.map((line) => line.match(/^\s*(\d+)(?:\s+(.*))?$/));

  const numberedPrefixCount = matches.filter(Boolean).length;
  const expectedStart = offset + 1;
  const startsAtOffset = matches[0] ? Number(matches[0][1]) === expectedStart : false;
  const isSequential =
    candidateLines.length > 0 &&
    matches.length === candidateLines.length &&
    matches.every((match, index) => match && Number(match[1]) === expectedStart + index);

  if (numberedPrefixCount >= 3 && startsAtOffset && isSequential) {
    const stripped = candidateLines
      .map((line) => {
        const match = line.match(/^\s*\d+(?:\s+(.*))?$/);
        return match?.[1] ?? "";
      })
      .join("\n");

    return { code: stripped, lineNumberStart: expectedStart };
  }

  return { code: rawContent, lineNumberStart: expectedStart };
}
