import { escapeTagValue, parseTagAttributes, unescapeTagValue } from "./messageTagCodec";

export interface ArtifactCommentReference {
  artifactId: string;
  directory: string;
  title: string;
  version: number;
  number: number;
  kind: "element" | "stroke";
  selectors: string[];
  elementText?: string;
  text: string;
}

const SELECTOR_SEPARATOR = " || ";

export function serializeArtifactCommentReference(reference: ArtifactCommentReference): string {
  const attrs = [
    `artifact-id="${escapeTagValue(reference.artifactId)}"`,
    `directory="${escapeTagValue(reference.directory)}"`,
    `title="${escapeTagValue(reference.title)}"`,
    `version="${reference.version}"`,
    `number="${reference.number}"`,
    `kind="${reference.kind}"`,
  ];
  if (reference.selectors.length > 0) {
    attrs.push(`selectors="${escapeTagValue(reference.selectors.join(SELECTOR_SEPARATOR))}"`);
  }
  const excerpt = reference.elementText?.trim().replace(/\s+/g, " ").slice(0, 140);
  if (excerpt) {
    attrs.push(`excerpt="${escapeTagValue(excerpt)}"`);
  }
  return `<artifact-comment ${attrs.join(" ")}>${escapeTagValue(reference.text)}</artifact-comment>`;
}

export function artifactCommentReferenceFromTag(
  attrString: string,
  encodedText: string
): ArtifactCommentReference {
  const attrs = parseTagAttributes(attrString);
  const version = Number.parseInt(attrs.version ?? "", 10);
  const number = Number.parseInt(attrs.number ?? "", 10);
  const rawSelectors = attrs.selectors ?? "";
  const selectors = rawSelectors
    ? rawSelectors
        .split(SELECTOR_SEPARATOR)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return {
    artifactId: attrs["artifact-id"] ?? "",
    directory: attrs.directory ?? "artifact",
    title: attrs.title ?? attrs.directory ?? "Artifact",
    version: Number.isFinite(version) && version > 0 ? version : 1,
    number: Number.isFinite(number) && number > 0 ? number : 1,
    kind: attrs.kind === "stroke" ? "stroke" : "element",
    selectors,
    elementText: attrs.excerpt || undefined,
    text: unescapeTagValue(encodedText),
  };
}
