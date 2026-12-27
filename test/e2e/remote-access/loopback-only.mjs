// Loaded before the host. Record and block every non-loopback TCP dial,
// including error reports, even when the caller ignores failures.
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  // net.connect passes a normalized [options, callback] pair.
  const [target, second] = Array.isArray(args[0]) ? args[0] : args;
  const host = target?.host ?? (typeof second === "string" ? second : undefined);
  if (host && !["127.0.0.1", "::1", "localhost"].includes(host)) {
    const message = `Blocked non-loopback connection to ${host}`;
    appendFileSync(path.join(process.env.TMPDIR, "outbound.log"), message + "\n");
    throw new Error(message);
  }
  return connect.apply(this, args);
};
