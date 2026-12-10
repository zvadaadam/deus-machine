import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionContextLostNotice } from "@/features/session/hooks/useSessionContextLostNotice";

const stream = vi.hoisted(() => ({
  handler: null as ((update: unknown) => void) | null,
}));

vi.mock("@/shared/hooks/useStream", () => ({
  useStream: (_stream: unknown, filter: unknown, onEvent: (update: unknown) => void) => {
    stream.handler = filter ? onEvent : null;
  },
}));

describe("useSessionContextLostNotice", () => {
  let root: Root;
  let latest!: ReturnType<typeof useSessionContextLostNotice>;

  function Probe({ sessionId }: { sessionId: string | null }) {
    latest = useSessionContextLostNotice(sessionId);
    return null;
  }

  function emitContextLost(sessionId: string) {
    stream.handler?.({
      type: "event",
      envelope: {
        sessionId,
        seq: 1,
        event: {
          type: "session.created",
          sessionId,
          resumed: false,
          timestamp: Date.now(),
        },
      },
    });
  }

  beforeEach(() => {
    stream.handler = null;
    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("resets on session switch so navigating A -> B -> A never resurrects an old notice", () => {
    act(() => root.render(createElement(Probe, { sessionId: "session-a" })));
    expect(latest.contextLost).toBe(false);

    act(() => emitContextLost("session-a"));
    expect(latest.contextLost).toBe(true);

    // Switch to B and back to A with no events on B: A's previous notice must NOT return.
    act(() => root.render(createElement(Probe, { sessionId: "session-b" })));
    expect(latest.contextLost).toBe(false);

    act(() => root.render(createElement(Probe, { sessionId: "session-a" })));
    expect(latest.contextLost).toBe(false);

    // Dismissing one occurrence still allows a second occurrence to re-surface.
    act(() => emitContextLost("session-a"));
    expect(latest.contextLost).toBe(true);
    act(() => latest.dismissContextLost());
    expect(latest.contextLost).toBe(false);
    act(() => emitContextLost("session-a"));
    expect(latest.contextLost).toBe(true);
  });
});
