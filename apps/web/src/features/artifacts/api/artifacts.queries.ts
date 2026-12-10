import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/api";
import type { InputOf } from "@shared/api/op";
import { call } from "@/platform/ws";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";

export const artifactQueryKeys = {
  workspace: (workspaceId: string) => ["artifacts", "workspace", workspaceId] as const,
  detail: (artifactId: string) => ["artifacts", "detail", artifactId] as const,
  versionHtml: (artifactId: string, version?: number) =>
    ["artifacts", "version-html", artifactId, version ?? "latest"] as const,
  comments: (artifactId: string) => ["artifacts", "comments", artifactId] as const,
  share: (artifactId: string) => ["artifacts", "share", artifactId] as const,
  templates: ["artifacts", "templates"] as const,
  templateDetail: (id: string, version?: number) =>
    ["artifacts", "template-detail", id, version ?? "latest"] as const,
};

export function useWorkspaceArtifacts(workspaceId: string | null | undefined) {
  const enabled = Boolean(workspaceId);
  const params = workspaceId ? { workspaceId } : undefined;
  const queryKey = workspaceId ? artifactQueryKeys.workspace(workspaceId) : ["artifacts", "none"];
  useQuerySubscription(api.artifacts, { queryKey, params, enabled });
  return useQuery({
    queryKey,
    enabled,
    queryFn: () => call(api.artifacts, { workspaceId: workspaceId! }),
    staleTime: Infinity,
  });
}

export function useArtifactDetail(artifactId: string | null | undefined) {
  const enabled = Boolean(artifactId);
  const params = artifactId ? { artifactId } : undefined;
  const queryKey = artifactId
    ? artifactQueryKeys.detail(artifactId)
    : ["artifacts", "detail", "none"];
  useQuerySubscription(api.artifactDetail, { queryKey, params, enabled });
  return useQuery({
    queryKey,
    enabled,
    queryFn: () => call(api.artifactDetail, { artifactId: artifactId! }),
    staleTime: Infinity,
  });
}

export function useArtifactVersionHtml(artifactId: string | null | undefined, version?: number) {
  const enabled = Boolean(artifactId);
  return useQuery({
    queryKey: artifactId
      ? artifactQueryKeys.versionHtml(artifactId, version)
      : ["artifacts", "version-html", "none"],
    enabled,
    queryFn: () =>
      call(api.artifactVersionHtml, {
        artifactId: artifactId!,
        ...(version !== undefined ? { version } : {}),
      }),
    staleTime: version !== undefined ? Infinity : 30_000,
  });
}

export function useArtifactComments(
  artifactId: string | null | undefined,
  version?: number | null
) {
  const enabled = Boolean(artifactId);
  const params = artifactId ? { artifactId } : undefined;
  const queryKey = artifactId
    ? artifactQueryKeys.comments(artifactId)
    : ["artifacts", "comments", "none"];
  useQuerySubscription(api.artifactComments, { queryKey, params, enabled });
  return useQuery({
    queryKey,
    enabled,
    queryFn: () => call(api.artifactComments, { artifactId: artifactId! }),
    select: (all) => (version ? all.filter((c) => c.version === version) : all),
    staleTime: Infinity,
  });
}

export function useArtifactShare(artifactId: string | null | undefined) {
  const enabled = Boolean(artifactId);
  const params = artifactId ? { artifactId } : undefined;
  const queryKey = artifactId
    ? artifactQueryKeys.share(artifactId)
    : ["artifacts", "share", "none"];
  useQuerySubscription(api.artifactShare, { queryKey, params, enabled });
  return useQuery({
    queryKey,
    enabled,
    queryFn: () => call(api.artifactShare, { artifactId: artifactId! }),
    staleTime: Infinity,
  });
}

export function useArtifactTemplates(enabledOnly = false, enabled = true) {
  useQuerySubscription(api.artifactTemplates, {
    queryKey: artifactQueryKeys.templates,
    enabled,
  });
  return useQuery({
    queryKey: artifactQueryKeys.templates,
    enabled,
    queryFn: () => call(api.artifactTemplates),
    select: (all) => (enabledOnly ? all.filter((t) => t.enabled) : all),
    staleTime: Infinity,
  });
}

export function useArtifactTemplateDetail(id: string | null | undefined, version?: number) {
  return useQuery({
    queryKey: id
      ? artifactQueryKeys.templateDetail(id, version)
      : ["artifacts", "template-detail", "none"],
    enabled: Boolean(id),
    queryFn: () =>
      call(api.artifactTemplateDetail, {
        id: id!,
        ...(version !== undefined ? { version } : {}),
      }),
  });
}

export function useAddArtifactComment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.addArtifactComment>) =>
      call(api.addArtifactComment, input),
    onSuccess: (result, vars) => {
      qc.setQueryData(artifactQueryKeys.comments(vars.artifactId), result.comments);
    },
  });
}

export function useSaveArtifactComments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.saveArtifactComments>) =>
      call(api.saveArtifactComments, input),
    onSuccess: (comments, vars) => {
      qc.setQueryData(artifactQueryKeys.comments(vars.artifactId), comments);
    },
  });
}

export function useDeleteArtifactComment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.deleteArtifactComment>) =>
      call(api.deleteArtifactComment, input),
    onSuccess: (comments, vars) => {
      qc.setQueryData(artifactQueryKeys.comments(vars.artifactId), comments);
    },
  });
}

export function useShareArtifactVersion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.shareArtifactVersion>) =>
      call(api.shareArtifactVersion, input),
    onSuccess: (share, vars) => {
      qc.setQueryData(artifactQueryKeys.share(vars.artifactId), share);
    },
  });
}

export function useUnpublishArtifactShare() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.unpublishArtifactShare>) =>
      call(api.unpublishArtifactShare, input),
    onSuccess: (_data, vars) => {
      qc.setQueryData(artifactQueryKeys.share(vars.artifactId), null);
    },
  });
}

export function useDeleteArtifact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.deleteArtifact>) => call(api.deleteArtifact, input),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: ["artifacts", "workspace"] });
      qc.removeQueries({ queryKey: artifactQueryKeys.detail(vars.artifactId) });
      qc.removeQueries({ queryKey: artifactQueryKeys.share(vars.artifactId) });
    },
  });
}

export function useSetArtifactTemplateEnabled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.setArtifactTemplateEnabled>) =>
      call(api.setArtifactTemplateEnabled, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: artifactQueryKeys.templates });
    },
  });
}

export function useSaveArtifactTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.saveArtifactTemplate>) =>
      call(api.saveArtifactTemplate, input),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: artifactQueryKeys.templates });
      void qc.invalidateQueries({ queryKey: ["artifacts", "template-detail", vars.id] });
    },
  });
}

export function useDuplicateArtifactTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.duplicateArtifactTemplate>) =>
      call(api.duplicateArtifactTemplate, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: artifactQueryKeys.templates });
    },
  });
}

export function useRestoreArtifactTemplateVersion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.restoreArtifactTemplateVersion>) =>
      call(api.restoreArtifactTemplateVersion, input),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: artifactQueryKeys.templates });
      void qc.invalidateQueries({ queryKey: ["artifacts", "template-detail", vars.id] });
    },
  });
}

export function useResetArtifactTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.resetArtifactTemplate>) =>
      call(api.resetArtifactTemplate, input),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: artifactQueryKeys.templates });
      void qc.invalidateQueries({ queryKey: ["artifacts", "template-detail", vars.id] });
    },
  });
}

export function useDeleteArtifactTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InputOf<typeof api.deleteArtifactTemplate>) =>
      call(api.deleteArtifactTemplate, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: artifactQueryKeys.templates });
    },
  });
}
