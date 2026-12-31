import { z } from "zod";

const lineBreak = /[\n\r\v\f\u0085\u2028\u2029]/u;
const invalidCharacters = /[\p{Cc}\p{Cs}]/gu;
export const TITLE_MAX_LENGTH = 120;

export const TitleSchema = z
  .string()
  .refine((text) => !lineBreak.test(text), "Use one line")
  .refine(
    (text) => text.search(invalidCharacters) === -1,
    "Remove control characters and lone surrogates"
  )
  .trim()
  .min(1, "Give the chat or workspace a name")
  .refine(
    (text) => [...text].length <= TITLE_MAX_LENGTH,
    `Use at most ${TITLE_MAX_LENGTH} characters`
  );

export function firstTitleLine(text: string) {
  return text.split(lineBreak, 1)[0]!.replace(invalidCharacters, " ").trim();
}

export function toTitle(text: string): string | null {
  return [...firstTitleLine(text)].slice(0, TITLE_MAX_LENGTH).join("").trimEnd() || null;
}
