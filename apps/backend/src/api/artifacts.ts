import * as api from "@shared/api/artifacts";
import {
  addArtifactComment,
  deleteArtifactTemplate,
  deleteWorkspaceArtifact,
  duplicateArtifactTemplate,
  getArtifactDetail,
  getArtifactShare,
  getArtifactTemplateDetail,
  listArtifactComments,
  listArtifactTemplatesSync,
  listWorkspaceArtifacts,
  readArtifactVersionHtml,
  removeArtifactComment,
  resetArtifactTemplateToBuiltin,
  restoreArtifactTemplateVersion,
  saveArtifactCommentsForVersion,
  saveArtifactTemplate,
  setArtifactTemplateEnabled,
  shareArtifactVersion,
  unpublishArtifactShare,
} from "../services/artifacts";
import { handle } from "./registry";

export default [
  handle(api.artifacts, ({ workspaceId }) => listWorkspaceArtifacts(workspaceId)),
  handle(api.artifactDetail, ({ artifactId }) => getArtifactDetail(artifactId)),
  handle(api.artifactVersionHtml, ({ artifactId, version }) =>
    readArtifactVersionHtml(artifactId, version)
  ),
  handle(api.artifactComments, ({ artifactId }) => listArtifactComments(artifactId)),
  handle(api.addArtifactComment, ({ artifactId, version, comment, mark }) =>
    addArtifactComment({ artifactId, version, comment, mark })
  ),
  handle(api.saveArtifactComments, ({ artifactId, version, comments }) =>
    saveArtifactCommentsForVersion(artifactId, version, comments)
  ),
  handle(api.deleteArtifactComment, ({ artifactId, commentId }) =>
    removeArtifactComment(artifactId, commentId)
  ),
  handle(api.artifactShare, ({ artifactId }) => getArtifactShare(artifactId)),
  handle(api.shareArtifactVersion, ({ artifactId, version, title, html, colorScheme }) =>
    shareArtifactVersion({ artifactId, version, title, html, colorScheme })
  ),
  handle(api.unpublishArtifactShare, ({ artifactId }) => unpublishArtifactShare(artifactId)),
  handle(api.deleteArtifact, ({ artifactId }) => deleteWorkspaceArtifact(artifactId)),
  handle(api.artifactTemplates, () => listArtifactTemplatesSync()),
  handle(api.artifactTemplateDetail, ({ id, version }) => getArtifactTemplateDetail(id, version)),
  handle(api.setArtifactTemplateEnabled, ({ id, enabled }) =>
    setArtifactTemplateEnabled(id, enabled)
  ),
  handle(api.saveArtifactTemplate, (params) => saveArtifactTemplate(params)),
  handle(api.duplicateArtifactTemplate, ({ id, newId }) => duplicateArtifactTemplate(id, newId)),
  handle(api.restoreArtifactTemplateVersion, ({ id, version }) =>
    restoreArtifactTemplateVersion(id, version)
  ),
  handle(api.resetArtifactTemplate, ({ id }) => resetArtifactTemplateToBuiltin(id)),
  handle(api.deleteArtifactTemplate, ({ id }) => deleteArtifactTemplate(id)),
];
