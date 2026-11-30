// chain_window.json: the live option chain window around the pivot (`cases`) and the auto-recentre
// distance rule (`recenter_cases`), sdk-behaviour.md §9.9. Its cases have their own shape (no
// `input` / `expected` pair). Strikes compare as decimal values.
import { describe, expect, it } from "vitest";
import { recenterTarget, selectWindow } from "../../src/lib/chain-window.js";
import { D } from "../../src/lib/decimal.js";
import { loadVector } from "./vectors.js";

interface WindowCase {
  name: string;
  strikes: string[];
  centre: string;
  count: number | { text: string };
  expect: string[];
}

interface RecenterCase {
  name: string;
  strikes: string[];
  centre: string;
  underlying: string;
  expect_recenter: boolean;
  expect_centre: string | null;
}

const vector = loadVector("chain_window.json") as unknown as {
  cases: WindowCase[];
  recenter_cases: RecenterCase[];
};

/** A JSON number of the vector (`JsonNumber`, exact text) as a JavaScript number. */
const num = (value: number | { text: string }): number =>
  typeof value === "number" ? value : Number(value.text);

describe("chain_window.json cases", () => {
  it("has cases", () => {
    expect(vector.cases.length).toBeGreaterThan(0);
  });
  for (const c of vector.cases) {
    it(c.name, () => {
      const got = selectWindow(
        c.strikes.map((s) => new D(s)),
        new D(c.centre),
        num(c.count),
      );
      expect(got.length, `${c.name}: ${got.join(",")}`).toBe(c.expect.length);
      got.forEach((strike, i) => {
        expect(strike.eq(new D(c.expect[i] as string)), `${c.name}[${String(i)}]`).toBe(true);
      });
    });
  }
});

describe("chain_window.json recenter_cases", () => {
  it("has cases", () => {
    expect(vector.recenter_cases.length).toBeGreaterThan(0);
  });
  for (const c of vector.recenter_cases) {
    it(c.name, () => {
      const target = recenterTarget(
        c.strikes.map((s) => new D(s)),
        new D(c.centre),
        new D(c.underlying),
      );
      expect(target !== null).toBe(c.expect_recenter);
      if (c.expect_centre === null) expect(target).toBeNull();
      else expect(target?.eq(new D(c.expect_centre))).toBe(true);
    });
  }
});
