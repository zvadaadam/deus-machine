/**
 * What a person gives an assistant (or an agent that can add a connector
 * itself) so it connects to this computer. The dialog shows it as the first
 * step and copies it. Plain text: it is read by a model, and shown as typed.
 */
export function assistantPrompt(address: string, computerName?: string | null): string {
  const name = computerName?.trim();
  const computer = name ? `my Deus computer "${name}"` : "my Deus computer";
  return [
    `Connect to ${computer} so you can work with my coding sessions.`,
    `Add this address as a custom connector named "Deus Machine" (a remote MCP server with OAuth sign-in): ${address}`,
    "I will sign in with my Deus account when it asks, then allow you on the computer. After that you can add a project from a git address, list, read and start sessions, send them messages, wait for results and answer their questions. Start by listing my sessions.",
  ].join("\n\n");
}

/**
 * What a person pastes into an agent on this computer (Claude Code, Codex) so
 * it adds Deus itself. The address holds a private key: never log it.
 */
export function localAppPrompt(address: string): string {
  return [
    "Add Deus as an MCP server so you can work with my coding sessions.",
    `Name it "deus" and use this address (Streamable HTTP, no sign-in): ${address}`,
    "It is Deus on this computer. The address contains a private key, so keep it in your own user settings and never in a repository. Once it is added, start with whoami and list_sessions. If its tools only appear after a restart, tell me.",
  ].join("\n\n");
}
