// rejection_texts.json (sdk-behaviour.md 4.2.2): `rejectionKind` on every text. A `null` text is
// the language's absent value; `expected_kind` is `"price_band"` or `null`.
import { describe, expect, it } from "vitest";
import { rejectionKind } from "../../src/lib/rejections.js";
import { loadVector } from "./vectors.js";

interface RejectionCase {
  name: string;
  text: string | null;
  expected_kind: string | null;
}

describe("rejection_texts.json", () => {
  const vector = loadVector("rejection_texts.json");
  const cases = vector.cases as unknown as RejectionCase[];
  it("has cases of both kinds", () => {
    expect(cases.some((c) => c.expected_kind === "price_band")).toBe(true);
    expect(cases.some((c) => c.expected_kind === null)).toBe(true);
  });
  for (const c of cases) {
    it(c.name, () => {
      expect(rejectionKind(c.text)).toBe(c.expected_kind);
    });
  }
});
