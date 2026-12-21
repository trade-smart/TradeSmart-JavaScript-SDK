# Option analytics

Read-only helpers for option traders. None of them places or changes an order. To watch a chain,
use the stream; the client's methods are one-off reads.

| Method                                                                                 | What you get                                                                                                                     |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `stream.optionChain(exchange, symbol, options)`                                        | A [live option chain](#live-option-chain-streamoptionchain): rows, PCR and max pain kept current by ticks, with no REST requests |
| `client.optionChainSnapshot(exchange, tradingsymbol, strikePrice, { count })`          | Quotes for the contracts around a strike, with PCR and max pain (1 + 4 × `count` requests)                                       |
| `client.buildup(exchange, token)`                                                      | Long or short buildup, unwinding or covering, from price and open-interest changes                                               |
| `pcr`, `maxPain`, `classifyBuildup`, `buildupFromSnapshot` from `tradesmart/analytics` | The same arithmetic as pure functions, on data you already hold                                                                  |

Every value is exact: put-call ratio, payouts and strikes are `Decimal` values, never floats.

> Max pain, PCR and buildup are indicators, not signals to trade.

## Live option chain: `stream.optionChain()`

To **watch** an option chain, open it on the stream. Its contracts come from the script master and its
prices, open interest, bid and ask from touchline ticks, so building, reading, recentring, reconnecting
and closing a chain **make no REST call** (the script-master download is its only HTTP traffic).
`optionChainSnapshot()` (below) is the one-off read.

_`NIFTY` is the script master's `Symbol` of the series and `NSE|26000` a placeholder key for its
underlying index:_

```ts
import { TradeSmartStream } from "tradesmart";

const stream = TradeSmartStream.fromEnv();
try {
  await stream.connect();
  const chain = await stream.optionChain("NFO", "NIFTY", {
    count: 10, // listed strikes on each side (1 to 50); no strike: centre on the underlying's price
    underlying: "NSE|26000",
    autoRecenter: true, // follow the underlying
    onUpdate: (_chain, row) => {
      console.log(row.strike.toFixed(), row.optionType, row.lastPrice?.toFixed(2));
    },
  });
  {
    await using live = chain; // close() at the end of the block
    await new Promise((resolve) => setTimeout(resolve, 5000));
    for (const row of live.rows()) {
      // sorted by strike, then CE before PE
      console.log(
        row.tradingsymbol,
        row.lastPrice?.toFixed(2),
        row.bid?.toFixed(2),
        row.ask?.toFixed(2),
      );
    }
    const snapshot = live.snapshot(); // an OptionChainSnapshot: pcr(), maxPain() as below
    console.log(snapshot.pcr()?.toFixed(2), live.centre?.toFixed(), live.strikes.length);
    await live.recenter(25000);
  }
} finally {
  await stream.close();
}
```

`stream.optionChain(exchange, symbol, { expiry, strike, count, underlying, autoRecenter, onUpdate })`:

- **Series.** `exchange` is one with options in the script master (`NFO`, `BFO`, `MCX`, `CDS`, `BCD`).
  `symbol` is the script master's `Symbol` as filed (`NIFTY`, `BANKNIFTY`; on BFO the common name, `SENSEX`,
  or the code in the file, `BSXOPT`). `expiry` is a `Date`, read by its IST calendar day; without it the chain takes the nearest
  expiry not yet past its close.
- **Argument errors.** Bad arguments reject with `RangeError` before anything is downloaded: an exchange
  without options, an empty symbol, `count` outside 1 to 50, `autoRecenter` without `underlying`,
  neither `strike` nor `underlying`, an invalid `expiry` or `underlying`. No matching contract is a
  `RangeError` too, before anything is subscribed. An `onUpdate` that is not a function is a `TypeError`.
- **Window.** The centre is `strike`, or without one the underlying's price: its known price when you or
  another chain already hold the underlying (the first window is then in place when `optionChain()`
  resolves), else the price of its first acknowledgement or tick (until then `rows()` is empty and no
  contract is subscribed). The window is the `count` listed strikes at or below
  the centre's nearest listed strike and the `count` above it, each with CE and PE: **4 × `count`
  contracts, at most 200 keys**, plus the underlying key. Strikes are counted in listed steps, and the
  window is shorter at the edge of the listed range.
- **Rows.** `rows()` returns `ChainRow`s with `lastPrice`, `openInterest`, `volume`, `close`, `bid`,
  `ask`, `previousOpenInterest` and `updatedAt` (when the last touchline message, acknowledgement or
  tick, for that contract arrived while the chain held it; null until the first), from the stream's latest merged values: a row starts with the
  subscription acknowledgement's values and changes with every tick. `snapshot()` returns an `OptionChainSnapshot` of the current values (contracts with no
  value yet are in `missing`), so PCR and max pain work as for `optionChainSnapshot()`. `centre`,
  `strikes`, `expiry`, `exchange`, `symbol` and `closed` are read-only; a closed chain still reads its
  last values.
- **Recentre.** `recenter(strike)` subscribes the new contracts first and releases the dropped ones
  after; contracts in both windows keep their values. It first re-reads the script master, so strikes
  listed since the chain was opened are used. With `autoRecenter: true` the chain recentres on its own
  when the strike nearest the underlying's price is **2 listed strikes or more** from the centre, **at
  most once every 5 seconds**; automatic recentres never download the script master. Window changes
  (the first window, `recenter()`, automatic recentres) and the release on `close()` run one at a time.
- **Updates.** `onUpdate(chain, row)` runs in the stream's receive path after every touchline message of
  one of the window's contracts: a plain function inline (keep it short). An `async` function's Promise
  is **not awaited**. A throw or a rejection is logged at `error` on the `tradesmart.stream` logger and
  passed to the stream's `onError` (in order with the other callbacks; a throwing `onError` is only
  logged). While one such error still waits for `onError` (your callbacks are behind), later ones
  are only logged, so an `onUpdate` that throws on every tick cannot make the stream's backlog grow.
  `onUpdate` itself keeps running in the receive path.
- **Subscriptions.** A chain shares the stream's connection and its 1,000-subscription limit with your
  own subscriptions; see [Live option chains on the stream](stream.md#live-option-chains-on-the-stream)
  for how the keys are shared. Opening a chain or calling `recenter()` beyond the limit rejects with
  `SubscriptionLimitError` and changes nothing. When the first window of a chain without `strike` or an
  automatic recentre would go beyond it, nothing is thrown into the stream: the chain keeps its old
  window, a warning is logged on the `tradesmart.stream` logger and the `SubscriptionLimitError` is
  passed to the stream's `onError`; the next try waits 5 seconds.
- **Close.** `close()` (or the end of an `await using` block) releases every key the chain holds and
  stops its callbacks; running `async` `onUpdate` calls get at most 2 s to settle. Closing the stream
  drops its chains. After that, `optionChain()` and `recenter()` reject with `TradeSmartError`.
- **Known limitation.** A chain created without `strike`, whose underlying key you (or another chain)
  already hold but whose subscription TradeSmart has not acknowledged yet, can centre on an older cached
  price of that key. The next automatic recentre (with `autoRecenter: true`) corrects it, or call
  `recenter()`.

A runnable example that needs no account is `examples/live-option-chain.ts` (it runs on the offline
broker).

### Live Greeks, buildup, PCR and max pain from the stream

A live chain carries prices, not Greeks: compute them yourself with `greeksFromPrice()` from
`tradesmart/greeks` ([Option Greeks](greeks.md#pure-functions-tradesmartgreeks)) from the chain's rows
and the stream's price of the underlying future. The same loop can classify each row's buildup with
`classifyBuildup()` and read the chain-wide PCR and max pain from `chain.snapshot()`. Nothing here
makes a REST call. `optionGreeks()` makes these choices for you on each call; here they are yours:

- **Underlying.** Black-76 needs the **future with the chain's expiry** (for a weekly series without
  one, bring a later future to the chain's expiry with the carry formula in
  [Which model and which underlying](greeks.md#which-model-and-which-underlying)). Subscribe it on the
  stream; the index or spot price is not the forward.
- **Expiry instant.** The exchange's close on the expiry date in IST (NFO and BFO 15:30, CDS and BCD
  12:30, MCX 23:30; [Expiry time and units](greeks.md#expiry-time-and-units)), not midnight.
  `chain.expiry` is a `Date` at 00:00 UTC of the IST expiry day, so 15:30 IST is that instant plus
  10 hours (15:30 minus the 5:30 offset).
- **Option price.** The last price can be old in a quiet strike; the mid of bid and ask (when both are
  known) is often the better input. Pass `tickSize` (the script master's `TickSize`) so a price within
  half a tick of intrinsic gives `price_at_or_below_intrinsic`.
- **Numbers.** A row's prices and strike are `Decimal` values and `stream.snapshot(key)` holds wire
  text (`"lp"` is a string such as `"24012.50"`); the Greeks functions take JavaScript `number` values,
  so convert with `.toNumber()` and `Number(...)`.
- **Rate.** `0.065` below; use your own (the default is in
  [Rate and dividend yield](greeks.md#rate-and-dividend-yield)).
- **Statuses.** Check `status` as for `optionGreeks()`: `no_price` and `price_at_or_below_intrinsic`
  (no IV) are normal for deep in-the-money or stale strikes.
- **Cost.** Each call solves for the IV. A chain of `count: 25` is 100 contracts and a busy one ticks
  many times a second, so recompute on a timer (below) rather than in `onUpdate` for every tick.
- **Buildup.** From the row's own fields: price change `lastPrice − close` and open-interest change
  `openInterest − previousOpenInterest`, both against the previous day (as `buildupFromSnapshot()`),
  skipped while either side is `null`. It is an indicator, not a signal to trade.
- **PCR and max pain** cover only the chain's window (4 × `count` contracts), not the whole series.

_Illustrative — `NFO|YOUR_FUTURE_TOKEN` stands for the future of the chain's expiry (its token from the
script master), `NSE|26000` for the index:_

```ts
import { type Buildup, type ChainRow, TradeSmartStream } from "tradesmart";
import { classifyBuildup } from "tradesmart/analytics";
import { greeksFromPrice, type OptionSide } from "tradesmart/greeks";

const FUTURE = "NFO|YOUR_FUTURE_TOKEN"; // the future with the chain's expiry
const RATE = 0.065; // your rate
const TICK_SIZE = 0.05; // the options' TickSize from the script master
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** Mid of bid and ask when both are known, else the last price (null when neither). */
function optionPrice(row: ChainRow): number | null {
  if (row.bid?.gt(0) === true && row.ask?.gt(0) === true) {
    return row.bid.plus(row.ask).div(2).toNumber();
  }
  return row.lastPrice?.toNumber() ?? null;
}

/** Against the previous day: lastPrice − close and openInterest − previousOpenInterest. */
function buildupOf(row: ChainRow): Buildup | null {
  const { lastPrice, close, openInterest, previousOpenInterest } = row;
  if (lastPrice == null || close == null || openInterest == null || previousOpenInterest == null) {
    return null; // not known yet: skip
  }
  return classifyBuildup(lastPrice.minus(close), openInterest.minus(previousOpenInterest));
}

const stream = TradeSmartStream.fromEnv();
try {
  await stream.connect();
  await stream.subscribeTouchline(FUTURE);
  const chain = await stream.optionChain("NFO", "NIFTY", { count: 10, underlying: "NSE|26000" });
  const close = chain.expiry.getTime() + 10 * 60 * 60 * 1000; // NFO close: 15:30 IST = 10:00 UTC
  {
    await using live = chain; // close() at the end of the block
    while (!live.closed) {
      const lp = stream.snapshot(FUTURE)?.["lp"]; // wire text; undefined until the first tick
      const future = typeof lp === "string" ? Number(lp) : null; // null gives "no_price"
      const years = (close - Date.now()) / YEAR_MS;
      for (const row of live.rows()) {
        const g = greeksFromPrice(
          optionPrice(row),
          future,
          row.strike.toNumber(),
          years,
          RATE,
          row.optionType as OptionSide,
          { tickSize: TICK_SIZE },
        );
        const buildup = buildupOf(row) ?? "-";
        console.log(
          row.strike.toFixed(),
          row.optionType,
          g.status,
          g.iv,
          g.delta,
          g.theta,
          buildup,
        );
      }
      const snapshot = live.snapshot(); // the window only, not the whole series
      const pain = snapshot.maxPain();
      console.log(
        "PCR",
        snapshot.pcr()?.toFixed(2) ?? "n/a",
        "max pain",
        pain?.strike.toFixed() ?? "n/a",
      );
      await new Promise((resolve) => setTimeout(resolve, 1000)); // once a second, not every tick
    }
  }
} finally {
  await stream.close();
}
```

To react to a tick instead, read the row in `onUpdate(chain, row)` and recompute only that row, at most
every so often per contract (`onUpdate` runs in the stream's receive path, so keep it short).

## Chain snapshot, PCR and max pain

`optionChainSnapshot` calls `optionChain()` and then one `quote()` per contract (at most 10 in flight).
`count` is the number of strikes either side of the strike price (default 25). **That is 1 + 4 ×
`count` requests**: one `GetOptionChain` and up to 4 × `count` `GetQuotes` (**101 requests at the
default `count` of 25**). `GetOptionChain` is limited to 5 calls a second and 60 a minute, quotes to 100
a second and 1,000 a minute, and `count` must be 1 to 50 (`RequestValidationError` otherwise, nothing
sent). It is a one-off read: keep `count` small and never poll it in a loop; to watch a chain use the
[live option chain](#live-option-chain-streamoptionchain). Symbols below are placeholders.

```ts
import { Exchange, TradeSmart } from "tradesmart";

const client = TradeSmart.fromEnv();
try {
  const snapshot = await client.optionChainSnapshot(
    Exchange.NFO,
    "YOUR_NFO_OPTION_SYMBOL",
    "24000",
    {
      count: 10,
    },
  );
  console.log(snapshot.rows.length, "contracts; unquoted:", snapshot.missing);

  console.log("PCR by open interest:", snapshot.pcr()?.toFixed(2) ?? "n/a");
  console.log("PCR by volume:", snapshot.pcr({ by: "volume" })?.toFixed(2) ?? "n/a");

  const pain = snapshot.maxPain();
  if (pain !== null) {
    console.log("max pain strike:", pain.strike.toFixed());
    for (const [strike, payout] of pain.payouts) console.log(strike, payout.toFixed());
  }
} finally {
  await client.close();
}
```

- `rows` are sorted by strike, then CE before PE. Each row has `strike`, `optionType`,
  `tradingsymbol`, `token`, and `lastPrice`, `openInterest`, `volume`, `close` (all `Decimal` or `null`).
  The optional fields `bid`, `ask`, `previousOpenInterest` and `updatedAt` are filled by live chains
  only; `optionChainSnapshot()` sets them to `null`.
- A contract whose quote fails for that contract alone is listed in `missing`, not in `rows`; any other
  error (a rate limit, a lost session) is raised.
- **PCR** is the sum of put over the sum of call open interest (or volume); `null` when the call
  total is zero. Only the exact upper-case option types `"CE"` and `"PE"` count.
- **Max pain** is the strike that minimises the total payout to option buyers; a tie goes to the lowest
  strike. `payouts` maps each candidate strike's decimal text to its total. `null` when no row has an
  open-interest value.

> **The snapshot is a class instance.** `pcr()` and `maxPain()` are its methods. Spreading it
> (`{ ...snapshot }`) or `structuredClone(snapshot)` keeps the data fields but loses the methods; call
> them first, or use the functions below, which take anything with a `rows` array.

## Pure functions: `tradesmart/analytics`

```ts
import { Buildup, buildupFromSnapshot, classifyBuildup, maxPain, pcr } from "tradesmart/analytics";
import { Decimal } from "tradesmart";

const rows = [
  {
    strike: new Decimal("100"),
    optionType: "CE",
    tradingsymbol: "X100CE",
    token: "1",
    lastPrice: null,
    openInterest: new Decimal("200"),
    volume: new Decimal("5"),
    close: null,
  },
  {
    strike: new Decimal("100"),
    optionType: "PE",
    tradingsymbol: "X100PE",
    token: "2",
    lastPrice: null,
    openInterest: new Decimal("300"),
    volume: new Decimal("7"),
    close: null,
  },
] as const;

console.log(pcr({ rows })?.toFixed(2)); // 1.50
console.log(maxPain({ rows })?.strike.toFixed()); // 100

console.log(classifyBuildup(1.5, 200) === Buildup.LONG_BUILDUP); // price up, open interest up

// From a stream snapshot() (wire keys lp, c, oi, poi)
const reading = buildupFromSnapshot({ lp: "101.5", c: "100", oi: "1200", poi: "1000" });
console.log(reading.state, reading.priceChange?.toFixed(), reading.oiChange?.toFixed());
```

## Buildup

`client.buildup(exchange, token)` makes two calls, `quote()` and `historicalData()` for today in IST, and classifies the move:

| Price change                         | Open-interest change | `state`          |
| ------------------------------------ | -------------------- | ---------------- |
| up                                   | up                   | `LONG_BUILDUP`   |
| up                                   | down                 | `SHORT_COVERING` |
| down                                 | up                   | `SHORT_BUILDUP`  |
| down                                 | down                 | `LONG_UNWINDING` |
| zero, missing or not a finite number | any                  | `NEUTRAL`        |

The result is a `BuildupReading` with `state`, `priceChange` (the last price minus the previous close, `lp − c`), `oiChange` (the sum of the day's minute-candle `intoi` values, the change since the open) and `basis` (`"since_open"`; `buildupFromSnapshot` reports `"previous_close_and_previous_oi"`).

```ts
import { Exchange, TradeSmart } from "tradesmart";

const client = TradeSmart.fromEnv();
try {
  const reading = await client.buildup(Exchange.NFO, "YOUR_TOKEN");
  console.log(reading.state, reading.priceChange?.toFixed(2), reading.oiChange?.toFixed());
} finally {
  await client.close();
}
```

## Decimal inputs

Analytics read decimal text with the same strict grammar as prices ([Reference](reference.md#prices-and-quantities)):
no `_` digit separators and no non-ASCII digits. A value that does not parse counts as missing.
