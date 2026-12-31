/** Every handler, collected. `registry` is what the query engine dispatches through. */

import artifacts from "./artifacts";
import assistants from "./assistants";
import automations from "./automations";
import boards from "./boards";
import bots from "./bots";
import browser from "./browser";
import deviceControls from "./device-controls";
import deviceHub from "./device-hub";
import gateways from "./gateways";
import devices from "./devices";
import files from "./files";
import integrations from "./integrations";
import repos from "./repos";
import sessions from "./sessions";
import settings from "./settings";
import subscriptions from "./subscriptions";
import cloudDevice from "./cloud-device";
import terminal from "./terminal";
import workspaces from "./workspaces";
import { Registry } from "./registry";

export const registry = new Registry([
  ...artifacts,
  ...assistants,
  ...automations,
  ...boards,
  ...bots,
  ...browser,
  ...deviceControls,
  ...deviceHub,
  ...gateways,
  ...devices,
  ...files,
  ...integrations,
  ...repos,
  ...sessions,
  ...settings,
  ...subscriptions,
  ...cloudDevice,
  ...terminal,
  ...workspaces,
]);
