#!/usr/bin/env node
// Stands in for Xcode's simctl. Each simulator is a JSON file in one folder.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const folder = process.env.DEVICE_TAB_SIMULATORS;
const [tool, command, ...args] = process.argv.slice(2);
if (tool === "--find") {
  console.log(path.join(process.env.DEVELOPER_DIR, "usr/bin", command));
  process.exit();
}

const rows = readdirSync(folder)
  .filter((name) => name.endsWith(".json"))
  .map((name) => JSON.parse(readFileSync(path.join(folder, name), "utf8")))
  .sort((a, b) => a.made - b.made);
const row = rows.find(({ udid }) => udid === args[0]);
/** Whoever reads it meanwhile gets a whole file. */
function save(row) {
  const file = path.join(folder, `${row.udid}.json`);
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(row, null, 2));
  renameSync(`${file}.${process.pid}`, file);
}
/** simctl's own code and words for a command that a simulator's state rules out. */
function refuse(what) {
  console.error(`Unable to ${what} device in current state: ${row?.state}`);
  process.exit(149);
}

if (command === "list") {
  const devices = {};
  for (const { runtime, ...device } of rows) (devices[runtime] ??= []).push(device);
  console.log(JSON.stringify({ devices }));
} else if (command === "create") {
  const [name, deviceTypeIdentifier, runtime] = args;
  const udid = randomUUID().toUpperCase();
  const made = Date.now();
  save({ udid, name, deviceTypeIdentifier, runtime, made, state: "Shutdown", isAvailable: true });
  console.log(udid);
} else if (command === "boot") {
  if (row.state !== "Shutdown") refuse("boot");
  save({ ...row, state: "Booted", boots: (row.boots ?? 0) + 1 });
} else if (command === "shutdown") {
  if (row.state !== "Booted") refuse("shutdown");
  save({ ...row, state: "Shutdown" });
} else if (command === "delete") {
  if (row?.state !== "Shutdown") refuse("delete");
  unlinkSync(path.join(folder, `${row.udid}.json`));
} else if (row.state !== "Booted") {
  refuse(command);
} else if (command === "spawn") {
  // The device service tells one boot from the next by this number.
  writeFileSync(path.join(folder, `${row.udid}.looked`), String(row.boots));
  console.log(1000 + row.boots);
} else if (command === "ui") {
  const [, option, value] = args;
  const look = { appearance: "light", content_size: "large", ...row.look };
  if (value) save({ ...row, look: { ...look, [option]: value } });
  else console.log(look[option]);
}
