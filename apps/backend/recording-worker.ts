// Both packaged backends run detached video jobs in the executable they already
// ship. A worker must never open the database or start a second agent engine.
export async function runRecordingWorker(args: string[]): Promise<never> {
  const [action, dir, name, id] = args;
  if (action !== "__render" || !dir || !name || !id || args.length !== 4) {
    throw new Error("Invalid recorder worker arguments");
  }
  const { runRenderWorker } = await import("@deus/screen-studio");
  process.exit(await runRenderWorker(dir, name, id));
}
