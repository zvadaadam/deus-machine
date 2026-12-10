import { z } from "zod";
import {
  ARTIFACT_TEMPLATE_ID_REGEX,
  artifactCommentMarkSchema,
  artifactCommentSchema,
  type ArtifactComment,
  type ArtifactDetail,
  type ArtifactShareRecord,
  type ArtifactSummary,
  type ArtifactTemplateDetail,
  type ArtifactTemplateSummary,
  type ArtifactVersionHtml,
} from "../artifacts";
import { live, out, read, write } from "./op";

const workspaceScope = z.object({ workspaceId: z.string().min(1) });
const artifactScope = z.object({ artifactId: z.string().uuid() });
const versionNumber = z.number().int().positive();
const templateId = z
  .string()
  .regex(ARTIFACT_TEMPLATE_ID_REGEX, "Use lowercase letters, digits, and hyphens.");

export const artifacts = live({
  name: "artifacts",
  input: workspaceScope,
  output: out<ArtifactSummary[]>(),
});

export const artifactDetail = live({
  name: "artifactDetail",
  input: artifactScope,
  output: out<ArtifactDetail | null>(),
});

export const artifactVersionHtml = read({
  name: "artifactVersionHtml",
  input: artifactScope.extend({ version: versionNumber.optional() }),
  output: out<ArtifactVersionHtml>(),
});

export const artifactComments = live({
  name: "artifactComments",
  input: artifactScope,
  output: out<ArtifactComment[]>(),
});

export const addArtifactComment = write({
  name: "addArtifactComment",
  input: artifactScope.extend({
    version: versionNumber,
    comment: z.string().max(10_000).optional(),
    mark: artifactCommentMarkSchema,
  }),
  output: out<{ comment: ArtifactComment; comments: ArtifactComment[] }>(),
});

export const saveArtifactComments = write({
  name: "saveArtifactComments",
  input: artifactScope.extend({
    version: versionNumber,
    comments: z.array(artifactCommentSchema).max(200),
  }),
  output: out<ArtifactComment[]>(),
});

export const deleteArtifactComment = write({
  name: "deleteArtifactComment",
  input: artifactScope.extend({ commentId: z.string().uuid() }),
  output: out<ArtifactComment[]>(),
});

export const artifactShare = live({
  name: "artifactShare",
  input: artifactScope,
  output: out<ArtifactShareRecord | null>(),
});

export const shareArtifactVersion = write({
  name: "shareArtifactVersion",
  input: artifactScope.extend({
    version: versionNumber,
    title: z.string().min(1).max(160),
    html: z.string().min(1).optional(),
    colorScheme: z.enum(["dark", "light"]).optional(),
  }),
  output: out<ArtifactShareRecord>(),
});

export const unpublishArtifactShare = write({
  name: "unpublishArtifactShare",
  input: artifactScope,
  output: out<{ unpublished: boolean }>(),
});

export const deleteArtifact = write({
  name: "deleteArtifact",
  input: artifactScope,
  output: out<{ deleted: boolean }>(),
});

export const artifactTemplates = live({
  name: "artifactTemplates",
  output: out<ArtifactTemplateSummary[]>(),
});

export const artifactTemplateDetail = read({
  name: "artifactTemplateDetail",
  input: z.object({
    id: templateId,
    version: versionNumber.optional(),
  }),
  output: out<ArtifactTemplateDetail>(),
});

export const setArtifactTemplateEnabled = write({
  name: "setArtifactTemplateEnabled",
  input: z.object({ id: templateId, enabled: z.boolean() }),
  output: out<ArtifactTemplateSummary>(),
});

export const saveArtifactTemplate = write({
  name: "saveArtifactTemplate",
  input: z.object({
    id: templateId,
    description: z.string().trim().min(1).max(300),
    instructions: z.string().max(50_000),
    html: z.string().min(1),
  }),
  output: out<ArtifactTemplateSummary>(),
});

export const duplicateArtifactTemplate = write({
  name: "duplicateArtifactTemplate",
  input: z.object({ id: templateId, newId: templateId }),
  output: out<ArtifactTemplateSummary>(),
});

export const restoreArtifactTemplateVersion = write({
  name: "restoreArtifactTemplateVersion",
  input: z.object({ id: templateId, version: versionNumber }),
  output: out<ArtifactTemplateSummary>(),
});

export const resetArtifactTemplate = write({
  name: "resetArtifactTemplate",
  input: z.object({ id: templateId }),
  output: out<ArtifactTemplateSummary>(),
});

export const deleteArtifactTemplate = write({
  name: "deleteArtifactTemplate",
  input: z.object({ id: templateId }),
  output: out<{ deleted: boolean }>(),
});
