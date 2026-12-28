// What an agent's tab shows before its agent has opened a page in it.
// The person's own empty tab offers local servers instead (BrowserEmptyState).

import { useTabOwner } from "./useTabOwner";
import { emptyWords } from "./words";

export function AgentTabEmpty({ sessionId }: { sessionId: string | undefined }) {
  const owner = useTabOwner(sessionId);
  return (
    <div className="absolute inset-0 grid place-items-center px-6">
      <p className="text-muted-foreground text-sm">{owner && emptyWords(owner.name)}</p>
    </div>
  );
}
