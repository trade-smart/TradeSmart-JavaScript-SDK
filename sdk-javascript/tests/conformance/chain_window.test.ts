// chain_window.json: the live option chain window around the pivot (`cases`) and the auto-recentre
// distance rule (`recenter_cases`), and the BFO common names (`name_cases`, `symbol_cases`),
// sdk-behaviour.md §9.9. Its cases have their own shape (no
// `input` / `expected` pair). Strikes compare as decimal values.
import { describe, expect, it } from "vitest";
import { buildContractIndex } from "../../src/instruments/cache.js";
import type { ScriptMasterRow } from "../../src/instruments/parse.js";
import {
  commonName,
  recenterTarget,
  selectWindow,
  seriesContracts,
} from "../../src/lib/chain-window.js";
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

interface NameCase {
  name: string;
  row: ScriptMasterRow;
  expect: string | null;
}

interface SymbolCase {
  name: string;
  exchange: string;
  symbol: string;
  expiry: string | null;
  now: string;
  rows: ScriptMasterRow[];
  expect_tokens: string[] | null;
  expect_error: string | null;
}

const vector = loadVector("chain_window.json") as unknown as {
  cases: WindowCase[];
  recenter_cases: RecenterCase[];
  name_cases: NameCase[];
  symbol_cases: SymbolCase[];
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

describe("chain_window.json name_cases", () => {
  it("has cases", () => {
    expect(vector.name_cases.length).toBeGreaterThan(0);
  });
  for (const c of vector.name_cases) {
    it(c.name, () => {
      expect(commonName(c.row)).toBe(c.expect);
    });
  }
});

describe("chain_window.json symbol_cases", () => {
  it("has cases", () => {
    expect(vector.symbol_cases.length).toBeGreaterThan(0);
  });
  for (const c of vector.symbol_cases) {
    it(c.name, () => {
      const find = () =>
        seriesContracts(
          buildContractIndex(c.rows),
          c.exchange,
          c.symbol,
          c.expiry === null ? null : new Date(`${c.expiry}T00:00:00Z`),
          new Date(c.now),
        );
      if (c.expect_error === null) {
        expect(find().contracts.map((contract) => contract.token)).toEqual(c.expect_tokens);
      } else {
        expect(find).toThrow(new RangeError(c.expect_error));
      }
    });
  }
});
