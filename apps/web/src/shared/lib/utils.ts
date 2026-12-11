import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { parseCloneAddress } from "@shared/clone-address";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Extracts the sanitized repository folder name from a cloneable Git address
 * (`owner/repo`, `https://...`, `git@host:owner/repo`, or `ssh://...`).
 */
export function extractRepoNameFromUrl(url: string): string | null {
  const parsed = parseCloneAddress(url.trim());
  return parsed.ok ? parsed.address.name : null;
}
