import {
  BUILTIN_ARTIFACT_SKILL_MD,
  BUILTIN_ARTIFACT_TEMPLATES,
} from "./builtin-templates/manifest.generated";

export interface BuiltinArtifactTemplate {
  id: string;
  name: string;
  description: string;
  builtinVersion: number;
  instructions: string;
  html: string;
}

export { BUILTIN_ARTIFACT_SKILL_MD, BUILTIN_ARTIFACT_TEMPLATES };
