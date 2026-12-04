import { describe, expect, it } from "vitest";
import { clip } from "../../../src/services/assistants/closing-words";

describe("clip", () => {
  it("leaves a text within the limit as written", () => {
    expect(clip("Short.")).toBe("Short.");
  });

  it("cuts at the limit with an ellipsis, and never through an emoji", () => {
    expect(clip("a".repeat(900))).toBe("a".repeat(799) + "…");
    // The emoji's two code units straddle the cut: both go, not one.
    expect(clip("a".repeat(798) + "😀" + "b".repeat(10))).toBe("a".repeat(798) + "…");
    expect(clip("a".repeat(797) + "😀" + "b".repeat(10))).toBe("a".repeat(797) + "😀…");
  });
});
