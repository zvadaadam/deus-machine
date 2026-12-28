#!/usr/bin/env node
// Stands in for Xcode's simctl. Each simulator is a JSON file in one folder.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
  if (args[0] === "-j" && existsSync(path.join(folder, "catalog-unavailable"))) process.exit(1);
  const devices = {};
  for (const { runtime, ...device } of rows) (devices[runtime] ??= []).push(device);
  const runtimes = Object.keys(devices).map((identifier) => ({
    identifier,
    isAvailable: true,
    version: identifier.split("iOS-").at(-1).replaceAll("-", "."),
    supportedDeviceTypes: ["iPhone 17 Pro", "iPhone 17e", "iPad Air 11-inch (M4)"].map((name) => ({
      name,
      productFamily: name.split(" ")[0],
      identifier: "com.apple.CoreSimulator.SimDeviceType." + name.replaceAll(" ", "-"),
    })),
  }));
  console.log(JSON.stringify({ devices, runtimes }));
} else if (command === "create") {
  const hold = path.join(folder, "hold-create");
  if (existsSync(hold)) {
    writeFileSync(path.join(folder, "creating"), "");
    const until = Date.now() + 30_000;
    while (existsSync(hold) && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 50));
    process.exit(1);
  }
  const [name, deviceTypeIdentifier, runtime] = args;
  const udid = randomUUID().toUpperCase();
  const made = Date.now();
  save({ udid, name, deviceTypeIdentifier, runtime, made, state: "Shutdown", isAvailable: true });
  if (path.dirname(folder) === process.env.HOME)
    mkdirSync(path.join(process.env.HOME, "Library/Developer/CoreSimulator/Devices", udid), {
      recursive: true,
    });
  console.log(udid);
} else if (command === "boot") {
  if (row.state !== "Shutdown") refuse("boot");
  save({ ...row, state: "Booted", boots: (row.boots ?? 0) + 1 });
} else if (command === "shutdown") {
  if (row.state !== "Booted") refuse("shutdown");
  save({ ...row, state: "Shutdown" });
} else if (command === "erase") {
  if (row?.state !== "Shutdown") refuse("erase");
  save({ ...row, look: undefined, erases: (row.erases ?? 0) + 1 });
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
