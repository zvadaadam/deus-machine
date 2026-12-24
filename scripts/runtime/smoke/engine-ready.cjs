// The backend runs the agent engine in its own process and, once its client
// has initialized the engine, says which harnesses it registered:
//   [AgentService] Engine started, agents: [claude-code, codex-app-server, gemini]
// (before it prints [BACKEND_PORT]).

const DEFAULT_REQUIRED_HARNESSES = ["claude-code", "codex-app-server", "gemini"];
const ENGINE_STARTED = /\[AgentService\] Engine started, agents: \[([^\]\n]*)\]/;

function assertEngineStarted(output, requiredHarnesses = DEFAULT_REQUIRED_HARNESSES) {
  const match = output.match(ENGINE_STARTED);
  if (!match) throw new Error("Backend output did not say the agent engine started");
  const harnesses = match[1]
    .split(",")
    .map((harness) => harness.trim())
    .filter(Boolean);
  const missing = requiredHarnesses.filter((harness) => !harnesses.includes(harness));
  if (missing.length > 0) {
    throw new Error(
      `The agent engine did not register: missing=${missing.join(", ")} registered=${harnesses.join(", ")}`
    );
  }
  return harnesses;
}

async function assertFirstUseClis(clis) {
  const { DEFAULT_PINS, toolForHarness } = await import("@zvada/agent-server/core");
  for (const harness of DEFAULT_REQUIRED_HARNESSES) {
    const tool = toolForHarness(harness);
    const cli = clis.find((row) => row.harness === harness);
    if (cli?.state !== "missing" || !tool || cli.version !== DEFAULT_PINS[tool]) {
      throw new Error(
        `Expected ${harness} to install on first use at its pin, got ${JSON.stringify(cli)}`
      );
    }
    console.log(`[runtime-smoke] ${harness} ${cli.version} installs on first use`);
  }
}

module.exports = { ENGINE_STARTED, assertEngineStarted, assertFirstUseClis };
