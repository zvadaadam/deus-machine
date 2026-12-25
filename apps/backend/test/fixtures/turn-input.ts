// A turn's input as a stand-in agent sees it: Deus's note first when there is one, then the person's
// parts. The unit tests and the journeys under test/e2e read inputs through these.
import { inputToText, type AgentInput } from "@zvada/agent-server/protocol";

const isNote = (part: Exclude<AgentInput, string>[number]) =>
  part.type === "text" && !!part.elements && part.text.startsWith("<deus-context>\n");

/**
 * The input without the note. Only text is one string: the engine puts an agent sender's line in a
 * part of its own before a list, and before the text of a string.
 */
export function personInput(input: AgentInput): AgentInput {
  if (typeof input === "string") return input;
  const parts = input.filter((part) => !isNote(part));
  return parts.every((part) => part.type === "text") ? inputToText(parts) : parts;
}

/** Its text. */
export const personText = (input: AgentInput) => inputToText(personInput(input));

/** Deus's note, empty when the turn has none. */
export const noteText = (input: AgentInput) =>
  typeof input === "string" ? "" : inputToText(input.filter(isNote));
