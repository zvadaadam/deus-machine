export function normalizeReadResult(rawContent: string, offset: number) {
  if (!rawContent) {
    return { code: "", lineCount: 0, lineNumberStart: offset + 1 };
  }

  const normalized = rawContent.replace(/\r\n?/g, "\n");
  const withoutTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const candidateLines = withoutTrailingNewline.split("\n");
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

    return { code: stripped, lineCount: candidateLines.length, lineNumberStart: expectedStart };
  }

  return {
    code: withoutTrailingNewline,
    lineCount: candidateLines.length,
    lineNumberStart: expectedStart,
  };
}
