// The live option chain's pure parts (sdk-behaviour.md §9.9): the series contracts from the script
// master, the window around the pivot and the auto-recentre distance rule. The window and distance
// vectors run in tests/conformance/chain_window.test.ts; these are the cases around them.
import { describe, expect, it } from "vitest";
import { buildContractIndex, futureKey, splitFutureKey } from "../../src/instruments/cache.js";
import type { ScriptMasterRow } from "../../src/instruments/parse.js";
import { recenterTarget, selectWindow, seriesContracts } from "../../src/lib/chain-window.js";
import { D } from "../../src/lib/decimal.js";

const strikes = (...values: string[]) => values.map((v) => new D(v));
const texts = (values: readonly { toString(): string }[]) => values.map((v) => v.toString());

function nfo(
  tradingsymbol: string,
  expiry: string,
  strike: string,
  type: string,
  token: string,
  symbol = "NIFTY",
): ScriptMasterRow {
  return {
    Exchange: "NFO",
    Token: token,
    LotSize: "75",
    Symbol: symbol,
    TradingSymbol: tradingsymbol,
    Expiry: expiry,
    Instrument: "OPTIDX",
    OptionType: type,
    StrikePrice: strike,
    TickSize: "0.05",
  };
}

const NIFTY_ROWS: ScriptMasterRow[] = [
  nfo("NIFTY02DEC25100PE", "02-DEC-2026", "25100", "PE", "11"),
  nfo("NIFTY02DEC25000CE", "02-DEC-2026", "25000", "CE", "12"),
  nfo("NIFTY02DEC25000PE", "02-DEC-2026", "25000", "PE", "13"),
  nfo("NIFTY02DEC25100CE", "02-DEC-2026", "25100", "CE", "14"),
  nfo("NIFTY09DEC25000CE", "09-DEC-2026", "25000", "CE", "21"),
  nfo("NIFTY09DEC25000PE", "09-DEC-2026", "25000", "PE", "22"),
  nfo("NIFTY24NOV25000CE", "24-Nov-2026", "25000", "CE", "31"),
  {
    Exchange: "NFO",
    Token: "41",
    Symbol: "NIFTY",
    TradingSymbol: "NIFTY30DECFUT",
    Expiry: "30-DEC-2026",
    Instrument: "FUTIDX",
  },
  nfo("NIFTYNXT02DEC70000CE", "02-DEC-2026", "70000", "CE", "51", "NIFTYNXT50"),
  nfo("BANKNIFTY02DEC50000CE", "02-DEC-2026", "50000", "CE", "61", "BANKNIFTY"),
];

/** 2026-12-02 15:30 IST. */
const DEC2_CLOSE = new Date("2026-12-02T10:00:00Z");
const NOV28 = new Date("2026-11-28T00:00:00Z");

describe("selectWindow", () => {
  it("returns an empty window for no listed strikes", () => {
    expect(selectWindow([], new D("100"), 3)).toEqual([]);
  });

  it("refuses a count that is not a whole number of at least 1", () => {
    for (const count of [0, -1, 1.5, Number.NaN]) {
      expect(() => selectWindow(strikes("100"), new D("100"), count)).toThrow(RangeError);
    }
  });

  it("does not modify its input", () => {
    const input = strikes("120", "100", "110");
    selectWindow(input, new D("110"), 1);
    expect(texts(input)).toEqual(["120", "100", "110"]);
  });
});

describe("recenterTarget", () => {
  it("returns null for no listed strikes", () => {
    expect(recenterTarget([], new D("100"), new D("150"))).toBeNull();
  });

  it("measures from the listed strike nearest the centre when the centre is not listed", () => {
    const listed = strikes("100", "110", "120", "130");
    expect(recenterTarget(listed, new D("101"), new D("119"))?.toString()).toBe("120");
    expect(recenterTarget(listed, new D("101"), new D("109"))).toBeNull();
  });
});

describe("seriesContracts", () => {
  const index = buildContractIndex(NIFTY_ROWS);

  it("takes the nearest expiry whose close is after now", () => {
    const before = seriesContracts(index, "NFO", "NIFTY", null, new Date(DEC2_CLOSE.getTime() - 1));
    expect(before.expiry.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    const after = seriesContracts(index, "NFO", "NIFTY", null, DEC2_CLOSE);
    expect(after.expiry.toISOString()).toBe("2026-12-09T00:00:00.000Z");
    expect(after.contracts.map((c) => c.token)).toEqual(["21", "22"]);
  });

  it("returns the series' option rows sorted by strike, CE before PE", () => {
    const { contracts } = seriesContracts(index, "nfo", " nifty ", null, NOV28);
    expect(
      contracts.map((c) => [c.strike.toString(), c.optionType, c.tradingsymbol, c.token, c.key]),
    ).toEqual([
      ["25000", "CE", "NIFTY02DEC25000CE", "12", "NFO|12"],
      ["25000", "PE", "NIFTY02DEC25000PE", "13", "NFO|13"],
      ["25100", "CE", "NIFTY02DEC25100CE", "14", "NFO|14"],
      ["25100", "PE", "NIFTY02DEC25100PE", "11", "NFO|11"],
    ]);
    expect(contracts.every((c) => c.exchange === "NFO")).toBe(true);
  });

  it("takes a given expiry by its calendar date in IST, even one already past", () => {
    // 2026-11-24 00:00 IST is 2026-11-23 18:30 UTC.
    const past = seriesContracts(
      index,
      "NFO",
      "NIFTY",
      new Date("2026-11-23T18:30:00Z"),
      new Date("2026-11-28T00:00:00Z"),
    );
    expect(past.expiry.toISOString()).toBe("2026-11-24T00:00:00.000Z");
    expect(past.contracts.map((c) => c.token)).toEqual(["31"]);
    const dec9 = seriesContracts(index, "NFO", "NIFTY", new Date("2026-12-09"), DEC2_CLOSE);
    expect(dec9.contracts.map((c) => c.token)).toEqual(["21", "22"]);
  });

  it("raises a RangeError naming the symbol, exchange and expiry when the expiry has no rows", () => {
    expect(() =>
      seriesContracts(index, "NFO", "NIFTY", new Date("2026-12-16"), DEC2_CLOSE),
    ).toThrow(/NIFTY.*NFO.*2026-12-16/);
  });

  it("raises when every expiry of the series is past", () => {
    expect(() =>
      seriesContracts(index, "NFO", "NIFTY", null, new Date("2027-01-01T00:00:00Z")),
    ).toThrow(Error);
  });

  it("an unknown symbol lists up to five similar option Symbols, sorted", () => {
    const rows = ["NAUKRI", "NESTLEIND", "NHPC", "NMDC", "NTPC", "NIFTY", "BANKNIFTY"].map((s, i) =>
      nfo(`${s}02DEC100CE`, "02-DEC-2026", "100", "CE", String(100 + i), s),
    );
    const err = (() => {
      try {
        seriesContracts(buildContractIndex(rows), "NFO", "NIFTI", null, DEC2_CLOSE);
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(RangeError);
    expect(err?.message).toContain("NIFTI");
    expect(err?.message).toContain("NFO");
    expect(err?.message).toContain("NAUKRI, NESTLEIND, NHPC, NIFTY, NMDC");
    expect(err?.message).not.toContain("NTPC");
    expect(err?.message).not.toContain("BANKNIFTY");
  });

  it("cleans control and bidi characters out of the script-master Symbols it lists", () => {
    // Symbols come from TradeSmart's file: server text, cleaned like emsg before it reaches a message.
    const odd = "N\u202EIFTX\u0085\u001B[2J\u2066";
    const rows = [nfo("ODD02DEC100CE", "02-DEC-2026", "100", "CE", "101", odd)];
    let message = "";
    try {
      seriesContracts(buildContractIndex(rows), "NFO", "NIFTI", null, DEC2_CLOSE);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("N IFTX  [2J ");
    // eslint-disable-next-line no-control-regex -- the point of the check
    expect(message).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/);
  });

  it("BFO files SENSEX options under BSXOPT, with the strike in the Strike column", () => {
    const bfo: ScriptMasterRow[] = [
      {
        Exchange: "BFO",
        Token: "800",
        Symbol: "BSXOPT",
        TradingSymbol: "SENSEX26D0385000CE",
        Expiry: "03-DEC-2026",
        Instrument: "OPTIDX",
        OptionType: "CE",
        Strike: "85000",
      },
      {
        Exchange: "BFO",
        Token: "801",
        Symbol: "BSXOPT",
        TradingSymbol: "SENSEX26D0385000PE",
        Expiry: "03-DEC-2026",
        Instrument: "OPTIDX",
        OptionType: "PE",
        Strike: "85000",
      },
      {
        Exchange: "BFO",
        Token: "900",
        Symbol: "BSXFUT",
        TradingSymbol: "SENSEX26DECFUT",
        Expiry: "31-DEC-2026",
        Instrument: "FUTIDX",
      },
    ];
    const idx = buildContractIndex(bfo);
    const { contracts } = seriesContracts(idx, "BFO", "BSXOPT", null, DEC2_CLOSE);
    expect(contracts.map((c) => [c.strike.toString(), c.optionType, c.key])).toEqual([
      ["85000", "CE", "BFO|800"],
      ["85000", "PE", "BFO|801"],
    ]);
  });

  it("cleans the common names and codes a BFO error lists", () => {
    const rows = [
      {
        ...nfo("S\u202EX26DEC100CE", "31-DEC-2026", "100", "CE", "101", "S\u0085OPT"),
        Exchange: "BFO",
      },
    ];
    expect(() => seriesContracts(buildContractIndex(rows), "BFO", "SENSEX", null, NOV28)).toThrow(
      /starting with "S": S X \(S OPT\)$/,
    );
  });

  it("does not take another exchange's rows of the same Symbol", () => {
    const rows = [
      nfo("NIFTY02DEC25000CE", "02-DEC-2026", "25000", "CE", "12"),
      { ...nfo("X", "02-DEC-2026", "25000", "CE", "99"), Exchange: "BFO" },
    ];
    const { contracts } = seriesContracts(buildContractIndex(rows), "NFO", "NIFTY", null, NOV28);
    expect(contracts.map((c) => c.token)).toEqual(["12"]);
  });

  it("skips rows it cannot use (bad expiry, strike or option type, blank token)", () => {
    const rows = [
      nfo("NIFTY02DEC25000CE", "02-DEC-2026", "25000", "CE", "12"),
      nfo("BADEXP", "2026-12-02", "25000", "PE", "13"),
      nfo("BADSTRIKE", "02-DEC-2026", "abc", "PE", "14"),
      nfo("BADTYPE", "02-DEC-2026", "25000", "XX", "15"),
      nfo("NOTOKEN", "02-DEC-2026", "25000", "PE", " "),
    ];
    const { contracts } = seriesContracts(buildContractIndex(rows), "NFO", "NIFTY", null, NOV28);
    expect(contracts.map((c) => c.token)).toEqual(["12"]);
  });
});

describe("splitFutureKey", () => {
  it("gives back the trimmed, upper-cased symbol and exchange of futureKey", () => {
    expect(splitFutureKey(futureKey(" bsxopt ", "bfo"))).toEqual({
      symbol: "BSXOPT",
      exchange: "BFO",
    });
    expect(splitFutureKey("NOSEPARATOR")).toEqual({ symbol: "NOSEPARATOR", exchange: "" });
  });
});
