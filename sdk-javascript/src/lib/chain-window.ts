// The live option chain's pure parts (sdk-behaviour.md §9.9; Python: _chain_window.py): the series
// contracts from the script master, the window of listed strikes around the pivot and the
// auto-recentre distance rule. Internal: no I/O, no public export.
import type { Decimal } from "decimal.js";
import { futureKey, splitFutureKey, type ContractIndex } from "../instruments/cache.js";
import type { ScriptMasterRow } from "../instruments/parse.js";
import { decimalFromText } from "./decimal.js";
import { expiryInstant, parseScriptExpiry } from "./option-contracts.js";
import { cleanServerText } from "./redact.js";

const IST_OFFSET_MS = 330 * 60_000;
/** How many similar `Symbol`s a no-match error lists. */
const SIMILAR_LIMIT = 5;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
/** The month in a weekly contract's trading symbol, January to December. */
const WEEKLY_MONTHS = "123456789OND";

/** One option contract of a live chain's series. */
export interface ChainContract {
  readonly exchange: string;
  readonly strike: Decimal;
  readonly optionType: "CE" | "PE";
  readonly tradingsymbol: string;
  readonly token: string;
  /** The stream instrument key, `EXCHANGE|token`. */
  readonly key: string;
}

/** The distinct strikes, ascending; the first one seen stands for equal values (`24000.00`). */
export function listedStrikes(strikes: readonly Decimal[]): Decimal[] {
  const sorted = [...strikes].sort((a, b) => a.comparedTo(b));
  const out: Decimal[] = [];
  for (const strike of sorted) {
    const last = out[out.length - 1];
    if (last === undefined || !last.eq(strike)) out.push(strike);
  }
  return out;
}

/** Index of the listed strike nearest `price` (equally near: the lower); `-1` for none. */
export function nearestIndex(strikes: readonly Decimal[], price: Decimal): number {
  let best = -1;
  let bestDistance: Decimal | null = null;
  strikes.forEach((strike, i) => {
    const distance = strike.minus(price).abs();
    // Ascending order and a strict comparison keep the lower of two equally near strikes.
    if (bestDistance === null || distance.lt(bestDistance)) {
      best = i;
      bestDistance = distance;
    }
  });
  return best;
}

/**
 * The window around `centre`: the pivot is the listed strike nearest to it (equally near: the
 * lower); the window is the `count` listed strikes at or below the pivot (pivot included) and the
 * `count` listed strikes above it, fewer at the edges, ascending. Strikes may be unsorted and
 * repeated; a gap in the listed strikes is one step.
 */
export function selectWindow(
  strikes: readonly Decimal[],
  centre: Decimal,
  count: number,
): readonly Decimal[] {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`count must be a whole number of at least 1, got ${String(count)}`);
  }
  const values = listedStrikes(strikes);
  const pivot = nearestIndex(values, centre);
  if (pivot < 0) return [];
  return values.slice(Math.max(0, pivot - count + 1), pivot + count + 1);
}

/**
 * The new pivot for an automatic recentre: the listed strike nearest to `price` (equally near: the
 * lower) when it is at least 2 listed strikes from `centre` (the current pivot), else `null`.
 */
export function recenterTarget(
  strikes: readonly Decimal[],
  centre: Decimal,
  price: Decimal,
): Decimal | null {
  const values = listedStrikes(strikes);
  const from = nearestIndex(values, centre);
  const to = nearestIndex(values, price);
  if (from < 0 || Math.abs(to - from) < 2) return null;
  return values[to] ?? null;
}

const cell = (row: ScriptMasterRow, key: string): string => (row[key] ?? "").trim();

/** `YYYY-MM-DD` of `date`'s calendar day in IST. */
function istIsoDate(date: Date): string {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** A row as a contract with its expiry, or `null` when the row cannot be used. */
function rowContract(
  row: ScriptMasterRow,
  exchange: string,
): { expiry: string; contract: ChainContract } | null {
  const expiry = parseScriptExpiry(cell(row, "Expiry"));
  const optionType = cell(row, "OptionType").toUpperCase();
  const column = ["StrikePrice", "Strike"].find((c) => Object.hasOwn(row, c));
  const strike = column === undefined ? null : decimalFromText(cell(row, column));
  const token = cell(row, "Token");
  if (expiry === null || strike === null || token === "") return null;
  if (optionType !== "CE" && optionType !== "PE") return null;
  return {
    expiry,
    contract: Object.freeze({
      exchange,
      strike,
      optionType,
      tradingsymbol: cell(row, "TradingSymbol"),
      token,
      key: `${exchange}|${token}`,
    }),
  };
}

/**
 * The underlying's common name (`SENSEX`) read from a BFO option row, or `null`. BFO files options
 * under a code (`Symbol` `BSXOPT`); the name is the `TradingSymbol` without its ending, built from
 * the row's own expiry, strike (as filed, or without the zeros that end its decimals: `84000.00`)
 * and type: `26DEC84000CE` (monthly) or `26D2483700CE` (weekly: month `1`-`9`, `O`, `N`, `D` and a
 * two-digit day).
 */
export function commonName(row: ScriptMasterRow): string | null {
  const tradingsymbol = cell(row, "TradingSymbol").toUpperCase();
  const optionType = cell(row, "OptionType").toUpperCase();
  const column = ["StrikePrice", "Strike"].find((c) => Object.hasOwn(row, c));
  const strike = column === undefined ? "" : cell(row, column).toUpperCase();
  const expiry = parseScriptExpiry(cell(row, "Expiry"));
  if (expiry === null || optionType === "" || strike === "") return null;
  const strikes = strike.includes(".") ? [strike, strike.replace(/\.?0*$/, "")] : [strike];
  const [year, month, day] = expiry.split("-") as [string, string, string];
  const at = Number(month) - 1;
  for (const date of [MONTHS[at] ?? "", `${WEEKLY_MONTHS.charAt(at)}${day}`]) {
    for (const text of strikes) {
      const ending = `${year.slice(2)}${date}${text}${optionType}`;
      if (tradingsymbol.endsWith(ending)) return tradingsymbol.slice(0, -ending.length) || null;
    }
  }
  return null;
}

/** BFO's option `Symbol`s, each with the common name of its first row that has one. */
function bfoSymbols(
  index: Pick<ContractIndex, "optionSeries">,
): { code: string; name: string | null }[] {
  const out: { code: string; name: string | null }[] = [];
  for (const [key, rows] of index.optionSeries) {
    const { symbol: code, exchange } = splitFutureKey(key);
    if (exchange !== "BFO") continue;
    let name: string | null = null;
    for (const row of rows) {
      name = commonName(row);
      if (name !== null) break;
    }
    out.push({ code, name });
  }
  return out;
}

/**
 * The option `Symbol` filed on `exchange` for `symbol` (both trimmed, upper case): `symbol` itself
 * when option rows are filed under it, when `exchange` is not BFO or when nothing matches; on BFO
 * else the one `Symbol` whose common name it is. A name shared by several throws a `RangeError`.
 */
export function resolveSymbol(
  index: Pick<ContractIndex, "optionSeries">,
  exchange: string,
  symbol: string,
): string {
  if (exchange !== "BFO" || index.optionSeries.has(futureKey(symbol, exchange))) return symbol;
  const codes = bfoSymbols(index)
    .filter((s) => s.name === symbol)
    .map((s) => s.code)
    .sort();
  if (codes.length > 1) {
    throw new RangeError(
      `symbol ${JSON.stringify(symbol)} on ${exchange} is the name of more than one underlying: ${codes
        .map((code) => cleanServerText(code))
        .join(", ")}; pass one of these instead`,
    );
  }
  return codes[0] ?? symbol;
}

/** How many characters `a` and `b` share at their beginning. */
function sharedPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

/**
 * BFO's option `Symbol`s as `NAME (CODE)` (`CODE` without a name) whose name or code shares a
 * beginning with `symbol`: the longest shared beginning first, then by text.
 */
function similarOnBfo(index: Pick<ContractIndex, "optionSeries">, symbol: string): string[] {
  return bfoSymbols(index)
    .map(({ code, name }) => ({
      shared: Math.max(sharedPrefix(symbol, code), sharedPrefix(symbol, name ?? "")),
      label: name === null ? code : `${name} (${code})`,
    }))
    .filter((s) => s.shared > 0)
    .sort((a, b) => b.shared - a.shared || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
    .map((s) => s.label);
}

/**
 * The option contracts of one series (§9.9): the option rows of `exchange` whose `Symbol` equals
 * `symbol` (trimmed, any case), or on BFO whose common name does (`resolveSymbol`), and whose
 * `Expiry` is `expiry`, sorted by strike, CE before PE.
 * `expiry` is taken by its calendar date in IST; `null` takes the nearest listed expiry whose
 * expiry instant (§10.2) is after `now`. The returned `expiry` is that date at 00:00 UTC. Rows
 * without a usable expiry, strike, option type or token are left out. No matching contract throws
 * a `RangeError` (the contract's `ValueError`) naming the symbol, exchange and expiry and listing
 * up to five similar option `Symbol`s of that exchange.
 */
export function seriesContracts(
  index: Pick<ContractIndex, "optionSeries">,
  exchange: string,
  symbol: string,
  expiry: Date | null,
  now: Date,
): { expiry: Date; contracts: readonly ChainContract[] } {
  const exch = exchange.trim().toUpperCase();
  const sym = symbol.trim().toUpperCase();
  const filedUnder = resolveSymbol(index, exch, sym);
  const series = (index.optionSeries.get(futureKey(filedUnder, exch)) ?? [])
    .map((row) => rowContract(row, exch))
    .filter((c) => c !== null);
  let chosen: string | null;
  if (expiry !== null) {
    chosen = istIsoDate(expiry);
  } else {
    const open = [...new Set(series.map((c) => c.expiry))]
      .filter((e) => expiryInstant(exch, e).getTime() > now.getTime())
      .sort();
    chosen = open[0] ?? null;
  }
  const contracts = series
    .filter((c) => c.expiry === chosen)
    .map((c) => c.contract)
    .sort(
      (a, b) =>
        a.strike.comparedTo(b.strike) ||
        (a.optionType === b.optionType ? 0 : a.optionType === "CE" ? -1 : 1),
    );
  if (chosen === null || contracts.length === 0) {
    throw new RangeError(
      noMatchMessage(index, exch, sym, chosen ?? "the nearest unexpired expiry"),
    );
  }
  return { expiry: new Date(`${chosen}T00:00:00Z`), contracts: Object.freeze(contracts) };
}

function noMatchMessage(
  index: Pick<ContractIndex, "optionSeries">,
  exchange: string,
  symbol: string,
  expiry: string,
): string {
  const first = symbol.slice(0, 1);
  let similar: string[] = [];
  if (exchange === "BFO") {
    similar = similarOnBfo(index, symbol);
  } else {
    for (const key of index.optionSeries.keys()) {
      const { symbol: name, exchange: keyExchange } = splitFutureKey(key);
      if (keyExchange === exchange && first !== "" && name.startsWith(first)) similar.push(name);
    }
    similar.sort();
  }
  // The Symbols are server text (the script master): cleaned before they reach the message.
  const listedSymbols = similar.slice(0, SIMILAR_LIMIT).map((label) => cleanServerText(label));
  const hint =
    listedSymbols.length > 0
      ? `; option symbols of ${exchange} starting with ${JSON.stringify(first)}: ${listedSymbols.join(", ")}`
      : `; no option symbol of ${exchange} starts with ${JSON.stringify(first)}`;
  return `no option contracts for symbol ${JSON.stringify(symbol)} on ${exchange} expiring ${expiry}${hint}`;
}
