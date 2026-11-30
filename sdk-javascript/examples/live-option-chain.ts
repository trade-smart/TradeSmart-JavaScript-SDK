// Watch an option chain live on the stream, offline: no account, no keys, no network.
//
//   node examples/live-option-chain.ts
//
// `stream.optionChain()` takes the series' contracts from the script master and their prices, open
// interest, bid and ask from touchline ticks: building, reading, recentring and closing a chain
// send no REST request. Use it instead of calling `optionChainSnapshot()` in a loop (that one-off
// read costs 1 + 4 x `count` requests, 101 at `count: 25`).
//
// The chain here has `count: 2` strikes either side of 25000 (8 contracts) plus the index as its
// underlying; it reads `rows()` and `snapshot()` (with `pcr()`), moves with `recenter()`, and with
// `autoRecenter: true` follows the underlying (2 listed strikes away, at most once per 5 s).
//
// It runs against the offline broker (`tradesmart/testing`), whose ticks the example pushes itself
// with `broker.tick()`. On your account, build the stream with `TradeSmartStream.fromEnv()`
// (`npx tradesmart login` first), `await stream.connect()`, and open the chain the same way; then
// read `rows()` / `snapshot()` as the exchange's ticks arrive (no `broker.tick()` and none of the
// `waitFor` checks). The script exits non-zero when a check fails.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { type ChainRow, type Decimal, type LiveOptionChain } from "tradesmart";
import { OfflineBroker } from "tradesmart/testing";

const EXCHANGE = "NFO";
const SYMBOL = "NIFTY";
const UNDERLYING = "NSE|26000"; // the index: instrument key "EXCHANGE|TOKEN"
const STRIKES = Array.from({ length: 11 }, (_, i) => 24500 + 100 * i); // 24500 to 25500
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** Wait for something the stream delivers (ticks arrive on their own). */
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the stream");
    await sleep(10);
  }
}

/** `25000` -> `25000`, `119.50` -> `119.5` (`-` when unknown). */
const plain = (value: Decimal | null): string => (value === null ? "-" : value.toString());

const show = (row: ChainRow): string =>
  `${plain(row.strike)} ${row.optionType} last=${plain(row.lastPrice)} ` +
  `oi=${plain(row.openInterest)} bid=${plain(row.bid ?? null)} ask=${plain(row.ask ?? null)}`;

function rowOf(chain: LiveOptionChain, strike: number, optionType: "CE" | "PE"): ChainRow {
  const row = chain.rows().find((r) => r.strike.eq(strike) && r.optionType === optionType);
  assert.ok(row, `no row ${String(strike)} ${optionType}`);
  return row;
}

const tokenOf = (strike: number, optionType: "CE" | "PE"): string =>
  String(50000 + ((strike - 24500) / 100) * 2 + (optionType === "PE" ? 1 : 0));

/** The NIFTY options of one expiry (`YYYY-MM-DD`) and the index, in the broker's script master. */
function addSeries(broker: OfflineBroker, expiry: string): void {
  const [year, month, day] = expiry.split("-");
  for (const strike of STRIKES) {
    for (const optionType of ["CE", "PE"] as const) {
      const symbol = `${SYMBOL}${day ?? ""}${MONTHS[Number(month) - 1] ?? ""}${(year ?? "").slice(2)}`;
      broker.addInstrument(
        EXCHANGE,
        tokenOf(strike, optionType),
        `${symbol}${optionType[0] ?? ""}${String(strike)}`,
        {
          instrument: "OPTIDX",
          expiry: { date: expiry },
          strike,
          optionType,
          underlying: SYMBOL,
          lotSize: 75,
        },
      );
    }
  }
  broker.addInstrument("NSE", "26000", "Nifty 50", { instrument: "INDEX" });
}

await using broker = new OfflineBroker();
// An expiry a week ahead (as an IST calendar day).
addSeries(broker, new Date(Date.now() + (7 * 24 * 60 + 330) * 60_000).toISOString().slice(0, 10));
/** Stands in for the market: one touchline tick of the contract or index. */
const push = (key: string, fields: Record<string, string>): void => {
  const [exchange = "", token = ""] = key.split("|");
  broker.tick(exchange, token, fields);
};
const contractKey = (strike: number, optionType: "CE" | "PE"): string =>
  `${EXCHANGE}|${tokenOf(strike, optionType)}`;

await using stream = broker.stream();
await stream.connect();

let updates = 0;
const chain = await stream.optionChain(EXCHANGE, SYMBOL, {
  strike: 25000, // or leave it out: centre on the underlying's first price
  count: 2, // 2 listed strikes at or below the centre, 2 above; CE and PE: 8 contracts
  underlying: UNDERLYING,
  autoRecenter: true,
  onUpdate: () => {
    updates += 1; // runs inline in the receive path: keep it short
  },
});
{
  await using live = chain; // close() at the end of the block releases every key the chain holds
  const first = live.strikes[0] ?? null;
  const last = live.strikes.at(-1) ?? null;
  console.log(
    `${live.symbol} ${live.expiry.toISOString().slice(0, 10)}: window ${plain(first)}..${plain(last)}`,
  );
  // Each contract is acknowledged with its current values; ticks follow.
  await waitFor(() => live.rows().every((row) => row.updatedAt != null));

  const before = updates;
  push(contractKey(25000, "CE"), { lastPrice: "120", oi: "150000", bid: "119.5", ask: "120.5" });
  push(contractKey(25000, "PE"), { lastPrice: "95", oi: "210000", bid: "94.5", ask: "95.5" });
  await waitFor(() => rowOf(live, 25000, "PE").lastPrice?.eq(95) === true);
  for (const row of live.rows()) {
    if (row.openInterest?.gt(0) === true) console.log(show(row)); // the rows these ticks filled
  }
  const snap = live.snapshot(); // an OptionChainSnapshot: the analytics work unchanged
  console.log(
    `pcr=${plain(snap.pcr())} rows=${String(snap.rows.length)} missing=${String(snap.missing.length)}`,
  );
  assert.ok(updates - before >= 2, "onUpdate ran for the two ticks");

  await live.recenter(25300); // new contracts subscribed first, dropped ones after
  console.log(`recentred on ${plain(live.centre)}: ${live.strikes.map(plain).join(", ")}`);

  push(UNDERLYING, { lastPrice: "24790" }); // 5 listed strikes from the centre: it follows
  await waitFor(() => live.centre?.eq(24800) === true);
  console.log(`followed the underlying to ${plain(live.centre)}`);
}
console.log(`chain closed: ${String(chain.closed)}`);
console.log(`REST requests: ${String(broker.requests.length)}`); // 0: a live chain never calls REST
assert.equal(broker.requests.length, 0);
