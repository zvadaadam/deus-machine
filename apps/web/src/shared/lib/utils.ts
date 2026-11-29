import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const CLONE_URL_MAX_LENGTH = 500;
const CLONE_FOLDER_MAX_NAME = 100;
const CLONE_HOST = "[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?";
const CLONE_SEGMENT = "[A-Za-z0-9_.][A-Za-z0-9_.-]*";
const CLONE_PATH = `${CLONE_SEGMENT}(?:/${CLONE_SEGMENT})*`;
const CLONE_USER = "[A-Za-z0-9_][A-Za-z0-9_.-]*";

const CLONE_OWNER_NAME = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.][A-Za-z0-9_.-]*)$/;
const CLONE_HTTPS = new RegExp(`^https://${CLONE_HOST}(?::\\d{1,5})?/(${CLONE_PATH})/?$`);
const CLONE_SCP = new RegExp(`^${CLONE_USER}@${CLONE_HOST}:(${CLONE_PATH})/?$`);
const CLONE_SSH = new RegExp(
  `^ssh://(?:${CLONE_USER}@)?${CLONE_HOST}(?::\\d{1,5})?/(${CLONE_PATH})/?$`
);
const CLONE_USERINFO = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)@/;

/**
 * Extracts the sanitized repository folder name from a cloneable Git address.
 * Mirrors backend `parseCloneAddress` rules:
 * - owner/repo (GitHub shorthand) -> repo
 * - https://github.com/user/repo.git -> repo
 * - git@github.com:user/repo.git -> repo
 * - ssh://git@github.com/user/repo.git -> repo
 */
export function extractRepoNameFromUrl(url: string): string | null {
  const input = url.trim();
  if (!input || input.length > CLONE_URL_MAX_LENGTH) return null;
  if (/[^\x21-\x7E]/.test(input) || input.startsWith("-")) return null;

  const userinfo = CLONE_USERINFO.exec(input);
  if (userinfo) {
    const scheme = userinfo[1]!.toLowerCase();
    if (scheme === "https" || scheme === "http" || userinfo[2]!.includes(":")) {
      return null;
    }
  }

  let repoPath: string;
  const ownerName = CLONE_OWNER_NAME.exec(input);
  if (ownerName) {
    repoPath = `${ownerName[1]}/${ownerName[2]}`;
  } else {
    const match = CLONE_HTTPS.exec(input) ?? CLONE_SCP.exec(input) ?? CLONE_SSH.exec(input);
    if (!match) return null;
    repoPath = match[1]!;
  }

  const segments = repoPath.split("/");
  if (!segments.every((segment) => !/^\.+$/.test(segment))) return null;

  const last = segments.at(-1);
  if (!last) return null;

  const name = last
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9_.-]/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/\.+$/, "")
    .slice(0, CLONE_FOLDER_MAX_NAME);

  return name && !/^\.+$/.test(name) ? name : null;
}
