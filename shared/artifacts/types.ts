import { z } from "zod";

export const ARTIFACT_SCHEME = "deus-artifact";
export const ARTIFACT_PAGE_PATH_SUFFIX = "/page";
export const ARTIFACT_SNAPSHOT_ELEMENT_ID = "deus-artifact-snapshot";

export const ARTIFACT_HTML_MAX_BYTES = 8 * 1024 * 1024;
export const ARTIFACT_DATA_MAX_BYTES = 1 * 1024 * 1024;
export const ARTIFACT_STYLE_MAX_BYTES = 256 * 1024;

export const ARTIFACT_ASPECTS = ["2:1", "16:9", "4:3", "1:1"] as const;
export type ArtifactEmbedAspect = (typeof ARTIFACT_ASPECTS)[number];
export const DEFAULT_ARTIFACT_ASPECT: ArtifactEmbedAspect = "16:9";

export const ARTIFACT_DIRECTORY_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ARTIFACT_TEMPLATE_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

const artifactCommentPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});
export type ArtifactCommentPoint = z.infer<typeof artifactCommentPointSchema>;

const artifactCommentSpotSchema = z.object({
  targetIndex: z.number().int().nonnegative(),
  relativeX: z.number().finite(),
  relativeY: z.number().finite(),
});

export const artifactCommentMarkSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("element"),
    selectors: z.array(z.string().min(1)).min(1).max(64),
    clickedAt: artifactCommentSpotSchema.optional(),
  }),
  z.object({
    kind: z.literal("stroke"),
    pagePoints: z.array(artifactCommentPointSchema).min(1).max(5000),
  }),
]);
export type ArtifactCommentMark = z.infer<typeof artifactCommentMarkSchema>;

export const artifactCommentSchema = z.object({
  id: z.string().uuid(),
  version: z.number().int().positive(),
  number: z.number().int().positive(),
  comment: z.string().max(10_000).optional(),
  mark: artifactCommentMarkSchema,
  createdAtMs: z.number().optional(),
});
export type ArtifactComment = z.infer<typeof artifactCommentSchema>;

export interface ArtifactVersionSummary {
  version: number;
  title: string;
  embedAspect: ArtifactEmbedAspect;
  sizeBytes: number;
  templateId: string | null;
  templateVersion: number | null;
  createdAtMs: number;
}

export interface ArtifactSummary {
  id: string;
  workspaceId: string;
  directory: string;
  title: string;
  latestVersion: number;
  embedAspect: ArtifactEmbedAspect;
  publishedAtMs: number;
  shareUrl: string | null;
}

export interface ArtifactDetail {
  id: string;
  workspaceId: string;
  directory: string;
  title: string;
  latestVersion: number;
  embedAspect: ArtifactEmbedAspect;
  versions: ArtifactVersionSummary[];
  share: ArtifactShareRecord | null;
}

export interface ArtifactVersionHtml {
  id: string;
  workspaceId: string;
  directory: string;
  version: number;
  title: string;
  embedAspect: ArtifactEmbedAspect;
  html: string;
  sizeBytes: number;
}

export interface ArtifactShareRecord {
  artifactId: string;
  shareId: string;
  shareUrl: string;
  visibility: "link";
  publishedVersions: number[];
  latestPublishedVersion: number;
  updatedAtMs: number;
}

export interface PublishArtifactResult {
  id: string;
  directory: string;
  version: number;
  title: string;
  embedAspect: ArtifactEmbedAspect;
  embed: string;
  warnings: string[];
  unchanged: boolean;
}

export interface ArtifactTemplateVersionInfo {
  version: number;
  description: string;
  createdAtMs: number;
}

export interface ArtifactTemplateSummary {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "custom";
  enabled: boolean;
  version: number;
  builtinVersion: number | null;
  hasBuiltinUpdate: boolean;
  hasHistory: boolean;
  updatedAtMs: number;
}

export interface ArtifactTemplateDetail extends ArtifactTemplateSummary {
  instructions: string;
  html: string;
  htmlPath: string | null;
  versions: ArtifactTemplateVersionInfo[];
}

export function formatArtifactEmbed(id: string, version?: number): string {
  return version !== undefined
    ? `<artifact id="${id}" version="${version}"></artifact>`
    : `<artifact id="${id}"></artifact>`;
}
