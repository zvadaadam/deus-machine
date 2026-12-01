/** A workspace as the person reads its name everywhere: its title, else its slug, else its branch. */
export function getWorkspaceDisplayName(workspace: {
  title: string | null;
  slug: string;
  git_branch: string | null;
}): string {
  if (workspace.title) return workspace.title;
  if (workspace.slug) return workspace.slug;
  return workspace.git_branch || "New workspace";
}
