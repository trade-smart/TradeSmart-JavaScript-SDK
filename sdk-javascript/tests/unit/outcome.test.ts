import { describe, expect, it } from "vitest";
import { outcomeId } from "../../src/lib/outcome.js";

describe("outcomeId", () => {
  it("cleans control and bidi characters out of an acknowledged id", () => {
    expect(outcomeId("PlaceOrder", [], " 2611\r\nFAKE\u202ELOG ")).toBe("2611  FAKE LOG");
    expect(outcomeId("PlaceOCOOrder", [], "al\u001b[31m1")).toBe("al [31m1");
  });

  it("cleans the payload's id when the acknowledgement has none", () => {
    expect(outcomeId("ModifyOrder", [["norenordno", "26\n11"]], null)).toBe("26 11");
    expect(outcomeId("ModifyOCOOrder", [["al_id", "a\rb"]], "")).toBe("a b");
  });

  it("cuts a very long id", () => {
    expect(outcomeId("PlaceOrder", [], "9".repeat(600))).toBe(`${"9".repeat(500)}…`);
  });
});
