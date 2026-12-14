// The Node CLI ships one backend file. The recorder can re-enter it as a worker.
import { runRecordingWorker } from "./recording-worker";

if (process.argv[2] === "__render") {
  void runRecordingWorker(process.argv.slice(2));
} else {
  void import("./src/server");
}
