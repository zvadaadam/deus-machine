import { describe, expect, it } from "vitest";
import {
  AGENT_BROWSER_CLOSE_TAB,
  AGENT_BROWSER_LINK_CLOSED,
  AGENT_BROWSER_OPEN_TAB,
  AGENT_BROWSER_PERSON_IN,
  AGENT_BROWSER_POINTER,
  AGENT_BROWSER_TAB_USED,
  BACKEND_PORT_CHANGED,
  BROWSER_NEW_TAB_REQUESTED,
  WORKSPACE_LINK_AVAILABLE,
  AppEventSchemaMap,
} from "@shared/events";

describe("shared/events", () => {
  it("has a schema for every desktop event, and no others", () => {
    expect(Object.keys(AppEventSchemaMap).sort()).toEqual(
      [
        AGENT_BROWSER_CLOSE_TAB,
        AGENT_BROWSER_LINK_CLOSED,
        AGENT_BROWSER_OPEN_TAB,
        AGENT_BROWSER_PERSON_IN,
        AGENT_BROWSER_POINTER,
        AGENT_BROWSER_TAB_USED,
        BACKEND_PORT_CHANGED,
        BROWSER_NEW_TAB_REQUESTED,
        WORKSPACE_LINK_AVAILABLE,
      ].sort()
    );
  });
});
