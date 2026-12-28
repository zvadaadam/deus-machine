// What the window says about an agent's tab. Every surface that names the agent takes its words
// here.

/** An agent whose chat is not read yet is "the agent", also at the start of a sentence. */
const starting = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Whose tab it is, for its tooltip. The person may have opened it from one of the agent's. */
export function ownerWords({ name, chatTitle }: { name: string; chatTitle: string | null }) {
  return `${starting(name)}'s tab${chatTitle ? ` in “${chatTitle}”` : ""}`;
}

export function emptyWords(name: string): string {
  return `${starting(name)} has not opened a page here yet`;
}
