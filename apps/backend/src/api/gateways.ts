import * as api from "@shared/api/gateways";
import * as gateways from "../services/gateways/connections";
import { fromThisComputer, handle } from "./registry";

const windowOnly = fromThisComputer("Manage gateways on this computer.");

export default [
  handle(api.gateways, gateways.gatewayStatuses),
  handle(api.connectGateway, windowOnly(gateways.connectGateway)),
  handle(
    api.disconnectGateway,
    windowOnly(({ revision }) => gateways.disconnectGateway(revision))
  ),
  handle(
    api.refreshGateway,
    windowOnly(({ revision }) => gateways.refreshGateway(revision))
  ),
];
