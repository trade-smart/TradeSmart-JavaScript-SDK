# Changelog

All notable changes to the `tradesmart` JavaScript and TypeScript SDK are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [2.4.0] — 2026-12-21

Default `User-Agent`: `tradesmart-javascript/2.4.0`. A minor release: the sandbox switch, which lets the
same program run against TradeSmart's sandbox (its test environment) and against your live account.

### Added

- **`ClientConfig.environment`** (`"production"` or `"sandbox"`; not set means production), the
  `Environment` type, the frozen `SANDBOX_URLS` (the four sandbox addresses) and the getters
  `client.environment` and `stream.environment`. In the sandbox every address left at its production
  default is replaced when the client or stream is built, and the production host, a non-ASCII host and
  a `%` or `\` in the host part (an encoded host) are refused in `baseUrl`, `wsUrl` and `authorizeUrl`. `String(client)` and `String(stream)` show the environment, and
  a sandbox client or stream logs one INFO line (`sandbox environment: REST host <host>`). Any other value is a
  `ConfigurationError`.
- **`TRADESMART_ENVIRONMENT`**, read by `TradeSmart.fromEnv()`, `TradeSmartStream.fromEnv()` and the `login`, `token-path`
  and `logout` commands, nowhere else
  (`production` or `sandbox`; a bad value, or one that contradicts the config, is a
  `ConfigurationError`). The sandbox reads its own variables (`TRADESMART_SANDBOX_CLIENT_ID`,
  `TRADESMART_SANDBOX_ACCESS_TOKEN`, `TRADESMART_SANDBOX_APP_KEY`, `TRADESMART_SANDBOX_SECRET_KEY`,
  `TRADESMART_SANDBOX_TOKEN_FILE`) and its own saved login; neither environment reads the other's.
- **`npx tradesmart login --sandbox`**, also `token-path --sandbox` and `logout --sandbox` (or
  `TRADESMART_ENVIRONMENT=sandbox`): the sandbox login page, `sandbox-token.json` (it holds
  `"environment": "sandbox"`) and `sandbox-credentials.json`. The command never saves over or removes a
  login of the other environment, and a client refuses a saved login of the other environment.
- The guide [The sandbox](docs/sandbox.md), the example `examples/sandbox-check.ts` and the conformance
  vectors `environment.json`.
- **Telling the environments apart.** When `TRADESMART_ENVIRONMENT` (not `--sandbox` or the config) chose
  the sandbox, the login command prints
  `(selected by TRADESMART_ENVIRONMENT=sandbox; unset it, or set it to production, for your live account)`
  after its first line (`logout` and `token-path` print it first, on stderr), and `fromEnv()` adds it to its
  errors (also to the error of the first call when an app key let `fromEnv()` build a client without a
  token). A production `fromEnv()` that finds no saved login but a sandbox one in the default folder says so:
  `(a sandbox login exists at <path>; for the sandbox set environment sandbox or TRADESMART_ENVIRONMENT=sandbox)`.
  The sandbox login asks `Sandbox client id:`, `Sandbox app key:` and `Sandbox secret key:`, and names a
  production variable it ignores right before asking for that value
  (`TRADESMART_CLIENT_ID is ignored in the sandbox; set TRADESMART_SANDBOX_CLIENT_ID`); its saved line says
  when `TradeSmart.fromEnv()` uses the file.
- A production client or stream with an address on the sandbox host (for example built from a sandbox
  client's `config`, or with the sandbox URLs typed by hand) logs one `warn` line per address on the
  `tradesmart` logger: `environment 'production' uses the sandbox host in base_url; for the sandbox set
environment sandbox; for production build the client from a default config, not from a sandbox client's
config`. Setting `environment: "sandbox"` (and removing the URLs) ends it.
- The `login` service of `compose.yaml` passes `TRADESMART_ENVIRONMENT` and the sandbox client id, App Key,
  Secret Key and access token variables (not a token-file variable: a host path means nothing in the
  container).

### Changed

- **One stream per login is now documented, and the log says when it is the likely problem.** TradeSmart
  keeps only the newest stream connection of a login, so two streams of one login close each other in a
  loop. When the server closes a stream normally (code 1000), the warning now reads `WebSocket connection
closed by the server (code 1000); reconnecting. If this repeats, another stream is probably using this
login: ...` instead of `WebSocket connection lost; reconnecting`. Reconnecting itself is unchanged.
- **The live option chain takes common names on BFO.** `stream.optionChain("BFO", "SENSEX")` now opens
  the options the exchange files under `BSXOPT`; so do `BANKEX`, `SENSEX50` and the BSE stock names.
  The codes work as before. When nothing matches on BFO, the error lists the closest names with their
  codes (`SENSEX (BSXOPT)`).
- `TradeSmart.config` and `TradeSmartStream.config` hold the resolved configuration (its `environment`
  set); `ClientConfig.create()` itself leaves `environment` unset.
- For production users:
  - `String(client)`, `inspect(client)` and `String(stream)` now show the environment
    (`TradeSmart(client_id=X, environment=production)`), and `client.toJSON()` (so
    `JSON.stringify(client)`) carries `environment` beside `clientId`.
  - For a config that leaves `environment` unset, `client.config` is a new `ClientConfig` with
    `environment: "production"`, not the object you passed.
  - `TradeSmart.fromEnv()` and `TradeSmartStream.fromEnv()` throw `ConfigurationError` when
    `TRADESMART_ENVIRONMENT` holds anything but `production` or `sandbox` (blank is unset), instead of
    ignoring it.
  - `npx tradesmart login` and `logout` first read the existing token file's environment: they refuse to
    save over, or remove, a sandbox login, naming the logout command that removes it (followed by
    `(unset TRADESMART_ENVIRONMENT first)` while that variable is set). On Windows a printed command whose
    path is quoted for PowerShell only is followed by `(PowerShell)`, in these refusals and in the
    forget-keys hints too.
  - An `AuthenticationError` from the server (and a refused `generateSession()`) ends with the client's
    environment and REST host, for example `(this client: production, v2api.tradesmartonline.in)`; a
    stream's authentication reject with `(this stream: <environment>, <WebSocket host>)`.
- `TradeSmartStream.fromClient(client, { config })` checks the passed config first (an invalid
  `environment` value is the usual `environment must be 'production' or 'sandbox'`), and its refusal of the
  other environment now ends `leave environment unset in the stream's config (or pass no config) and the
stream takes the client's`.
- `historicalData` (`TPSeries`) calls are now limited client-side to 500 per minute (was 1000). The
  per-second limit (100) and the quote limits (100 per second, 1000 per minute) are unchanged.

## [2.3.0] — 2026-12-08

Default `User-Agent`: `tradesmart-javascript/2.3.0`. A minor release: the client-side order rate
limit follows TradeSmart's new limit of 600 order calls per user per minute, modifications and
cancellations included; and typed price-band refusals (`PriceBandError`, `rejectionKind`).

### Added

- **`PriceBandError` and `rejectionKind()`.** A `placeOrder`, `modifyOrder` or `exitOrder` (and
  `PlaceMultiOrder` through `request()`) refused with an observed price-band text now throws
  `PriceBandError`, a subclass of `OrderRejectedError` with the same fields, so existing
  `instanceof OrderRejectedError` code still catches it: the exchange's LPP band (`... out of the
current LPP range`, `... IS BEYOND LPP LIMIT`) or a circuit limit (`RED:RULE:{Check circuit
limit ...}`, `... BEYOND CIRCUIT LIMITS ...`), ASCII letter case ignored. A `placeSlicedOrder`
  slice refused this way records it as the result's `error`. GTT, OCO, iceberg and cancel refusals
  stay `OrderRejectedError`; nothing is retried. Match rejections with `instanceof OrderRejectedError`,
  not `error.name`: a price-band refusal's `name` is `"PriceBandError"`. `rejectionKind(text)` returns `"price_band"` for
  such a text, else `null`, for an order-book `rejectReason` or any message.

### Changed

- **`orderRateLimitPerMinute` defaults to 600** (was 200). TradeSmart now allows 600 order calls
  per user per minute (the documented figure; production enforced 200 until 5 Dec 2026). The range
  is unchanged (1 to 600, never below `orderRateLimitPerSecond`); an account still on a lower limit
  can lower it, for example `ClientConfig.create({ orderRateLimitPerMinute: 200 })`.
- **`modifyOrder`, `cancelOrder` and `exitOrder` now count toward the order rate limit**, with
  `placeOrder` (every `placeSlicedOrder` slice) and `PlaceMultiOrder`, in both windows: 10 per
  second by default (`orderRateLimitPerSecond`) and 600 per minute. TradeSmart counts modifications
  and cancellations in its limit too. `request()` with `ModifyOrder`, `CancelOrder` or
  `ExitSNOOrder` (any letter case) counts the same way. GTT, OCO and iceberg calls are still not
  counted.
- **A cancel can now wait or reject with `RateLimitError`.** In a heavy burst a `cancelOrder` (or
  `modifyOrder`, `exitOrder`) waits up to `orderRateLimitMaxWait` (1 s) for a free slot, or rejects
  with `RateLimitError` (with `retryAfter`) in `"raise"` mode or when the wait would be longer;
  nothing is sent then, so sending it again later is safe. Code that cancels in a hurry should
  catch it.
- `placeSlicedOrder`'s up-front check of the minute's room counts the modifies, cancels and exits
  already sent in the rolling 60 s.
- The rate limit message names the group `orders` instead of `place_order`, whatever the call:
  `client-side rate limit for orders (600 per minute)` or `(10 per second)`. Only the message text
  changes; the error type and its fields (`endpoint`, `retryAfter`, `httpStatus`) do not. When both
  windows are full, the message names the window with the longer wait (the per-second one on a tie).

## [2.2.0] — 2026-11-30

### Added

- **Live option chain** on the stream:
  `stream.optionChain(exchange, symbol, { expiry, strike, count, underlying, autoRecenter, onUpdate })`
  resolves to a `LiveOptionChain` (types `LiveOptionChain`, `OptionChainOptions`, `OnUpdate`).
  Contracts come from the script master, values from touchline ticks: building, reading, recentring
  and closing a chain make no REST call. `rows()`, `snapshot()` (an
  `OptionChainSnapshot`, so `pcr()` and `maxPain()` work), `recenter(strike)`, `close()` and
  `await using`; `autoRecenter: true` follows the underlying (2 listed strikes away, at most once per
  5 s). The window is 4 × `count` contracts (at most 200) plus the underlying. Chains and your own
  subscriptions share keys as holders: your unsubscribe never cuts a chain's key, and a chain's keys
  never reach your handlers unless you subscribed them. Bad arguments reject with `RangeError`. A
  throwing or rejecting `onUpdate`, and a first window or automatic recentre refused by the
  subscription limit, are logged and passed to the stream's `onError`. A row's values and
  `updatedAt` always come from the same touchline tick, also when read in another chain's
  `onUpdate`; depth updates refresh the values they carry (`bid`, `ask` and any other field)
  without changing it. Guide:
  `docs/analytics.md` ("Live option chain") and `docs/stream.md`; example
  `examples/live-option-chain.ts` (runs on the offline broker). The guide also shows live Greeks,
  buildup, PCR and max pain from a chain ("Live Greeks, buildup, PCR and max pain from the stream").
- `ChainRow` has four new optional fields: `bid`, `ask`, `previousOpenInterest` and `updatedAt`
  (filled by live chains; `optionChainSnapshot()` sets them to `null`).
- Streams built by `OfflineBroker` can open live chains on the broker's script master.
- `Quote.ulpp` / `Quote.llpp` and `DepthAck` / `DepthFeed` `ue` / `le`: the LPP (limit price
  protection) band, upper and lower. F&O contracts only; not in TradeSmart's API docs (observed
  live 2026-11-28); `null` when absent. They are required (not optional) TypeScript properties, so
  objects of these types that you build by hand (for example test mocks) need them.

### Changed

- **`GetOptionChain` has a fixed client-side rate limit of 5 calls per second and 60 per minute**
  (group `option_chain`), set by TradeSmart to protect the service. It covers `optionChain()`, the chain
  lookup of `optionChainSnapshot()` and `request("GetOptionChain", ...)`, follows `rateLimitMode`, and
  is not a `ClientConfig` setting.
- **`count` above 50 is now refused client-side**: `optionChain()` and `optionChainSnapshot()` reject
  with `RequestValidationError` for a `count` outside 1 to 50 and send nothing (before, a `count` above
  50 was sent to the server).

## [2.1.2] — 2026-11-29

### Fixed

- A write (`placeOrder`, `modifyOrder`, `cancelOrder`, `exitOrder`, the GTT and OCO writes) aborted by
  your `AbortSignal` after the request was handed over now rejects with `OrderStatusUnknownError`
  (the order may have been executed), with the signal's reason in the new `abortReason` attribute and
  the message `aborted after the request was sent; check orders() before retrying` (GTT and OCO:
  `pending_gtts()`). It logs `unknown` with a WARNING and is never resent. `request()` rejects the same
  way for every state-changing call (a known write endpoint, or any endpoint with
  `stateChanging: true`), but writes the `unknown` WARNING line only for the order endpoints, as for
  every outcome line. `placeSlicedOrder` rejects the same way when a slice was handed over: its
  `OrderStatusUnknownError` carries `slicedResult` as well as `abortReason`. An abort before the
  hand-over, including during the rate-limit or connection-pool wait, and an abort of a read still
  reject with the signal's own reason, unchanged.
- `generateSession` aborted after the request was sent now rejects with `AuthenticationError`
  (`GenAcsTok outcome unknown: the authorisation code is single-use; restart the login`), as a read
  timeout on it does, instead of the signal's own reason as in 2.1.1 (for example a `TimeoutError` or
  `AbortError`).
- `instruments()` and `downloadInstruments()` no longer block the event loop while unpacking: the
  script-master zip is unpacked asynchronously (large members in a worker thread), and
  `instruments()` parses the file in slices of 10,000 rows (`downloadInstruments()` only unpacks and
  saves it). Where a worker thread cannot run (for example under Node's permission model without
  `--allow-worker`), the member is unpacked inline, as in 2.1.1. The rows are the same as in 2.1.1.
- Login command: the Secret Key and the other answers are no longer kept in a line history; the auth
  code is handed over even when the browser drops the connection right after the redirect; when
  another program already listens on the callback port, the command says so and does not open the
  browser itself.
- `logout` now removes only files it recognises (a TradeSmart token file, or a saved-keys file: a
  JSON object with a numeric `version` and a `clients` object, as the SDK writes it). Any other file
  at those paths, for example another program's `credentials.json`, even one with a `version` key,
  is left as it is; `logout` says so and exits `1`.

### Security

- Response limits: every REST response (headers and body) must arrive within 6 × `readTimeout`
  (60 s at the default; script-master download 5 minutes), and a REST body may be at most 32 MiB.
  Past the deadline a read fails with `RequestTimeoutError` (retried like any read timeout); past the
  size cap with `NetworkError`, never retried (a repeat would be as large). On a write either is an
  `OrderStatusUnknownError`, never resent. The script-master download is capped at 256 MiB and its
  unpacked file at 512 MiB (`ResponseParseError`). A WebSocket message larger than 1 MiB closes the
  connection (code 1009), which reconnects as for any lost connection.
- Secret keys (`secretKey`, `secret_key`, `SECRET-KEY` and the like) are redacted in logs and errors
  in any letter case and with or without `_` or `-`.
- Control characters (CR, LF, escape sequences) and bidi controls in log messages, their text values
  and the server's text inside error messages are replaced by spaces, so a server cannot forge a log
  line; a long server message is cut without splitting a character. The `emsg` attribute of an error
  keeps the server's text redacted, as in 2.1.1, but not cleaned; only the message is cleaned.
- Login command: the local callback accepts only the browser's own page load. A request with a
  foreign `Host`, or that the browser marks as part of another page (`Sec-Fetch-Mode` other than
  `navigate`, `Sec-Fetch-Dest` other than `document`), gets HTTP 400 and does not use up the login;
  the command prints one line per kind of refused request. A browser that sends no `Sec-Fetch-*`
  headers is still accepted.

### Changed

- An injected `httpDispatcher` must return undici's streaming response body (the SDK reads it chunk
  by chunk to enforce the size cap). A hand-written dispatcher whose body offers only `arrayBuffer()`
  now fails: a read with `NetworkError`, a write with `OrderStatusUnknownError`.
- The package no longer ships source maps, and `sideEffects` lists only `dist/testing/**` (it was
  `false`). Publishing runs a clean build and the package checks first.
- The public repository has a root `docs/` folder (API access guide), and the exported repository
  passes its own lint, typecheck and tests; CI checks out without stored credentials and installs
  with `npm ci --ignore-scripts`, and Dependabot waits 7 days before proposing an update.

## [2.1.1] — 2026-11-28

### Fixed

- The Node.js floor is now 22.19 (undici 8 requires it); 2.1.0 declared 22.12 and could fail to import on
  Node 22.12-22.18.

## [2.1.0] — 2026-11-26

### Added

- OCO (one-cancels-other) orders: `placeOco`, `modifyOco` and `cancelOco` (`PlaceOCOOrder`,
  `ModifyOCOOrder`, `CancelOCOOrder`), with the `OcoLeg`, `PlaceOcoParams` and `ModifyOcoParams`
  types. The stop-loss is always sent as slot `x` and the target as slot `y`; a side check runs before
  anything is sent (BUY: stop-loss trigger above the target trigger; SELL: below). The calls are never
  retried and an ambiguous outcome is `OrderStatusUnknownError`.
- OCO helpers and types: `isOco(gtt)`, `ocoSides(gtt)` (`null` when ambiguous, including a repeated
  slot), `OcoLegRow`, `OcoTrigger`, `OcoSide`, and `GttAlertType.OCO_BUY` / `OCO_SELL`. A leg, or the
  trigger list, of a row that fails to parse is `null` as a whole; the row itself still parses.
- `OfflineBroker` supports OCO orders (place, modify, cancel, listing). An OCO is never triggered
  offline: `triggerGtt` on an OCO throws.
- `request()` accepts nested plain objects and arrays as values.
- Guide ("OCO orders" in `docs/orders.md`) and the example `examples/oco-exit.ts`.

### Changed

- `cancelGtt` now succeeds on the reply `OI deleted`, the word the server answers. The documented
  `Oi delete success` now throws `OrderStatusUnknownError` (check `pendingGtts()`).
- `Invalid Oi` on `modifyGtt` and `cancelGtt` is now an `OrderRejectedError` (it was an unknown outcome).
- `ValidationIssue.loc` is now `readonly (string | number)[]`: an array index in a nested path is a
  number. TypeScript code that reads `loc[0]` as a `string` must widen the type.

## [2.0.0] — 2026-11-18

**The first release**, on npm as `tradesmart`. **TradeSmart SDK behaviour 2.0 — full:** every item the
behaviour contract marks as required or recommended is implemented and passes the shared conformance
vectors (option Greeks and analytics, the login command with saved keys, and the offline broker
included). The saved login files are shared with the Python SDK. Default `User-Agent`:
`tradesmart-javascript/2.0.0`. Node.js 22.12 or newer; ESM-only (loadable from CommonJS with
`require("tradesmart")`, except `tradesmart/testing`).

### Added

- Entry points `tradesmart`, `tradesmart/greeks`, `tradesmart/analytics` and `tradesmart/testing`, and the
  `tradesmart` command (`npx tradesmart login`, `token-path`, `logout`).
- Option Greeks: `black76`, `blackScholes`, `impliedVolatility` and `greeksFromPrice` in
  `tradesmart/greeks`, and `TradeSmart.optionGreeks()` (Black-76 on the underlying future or
  Black-Scholes-Merton on spot). An absurd but finite `rate` or `dividendYield` whose discount or carry
  factor overflows a double is a `RangeError` (the reference's `ValueError`), never an infinite or empty
  result.
- Analytics: `pcr`, `maxPain`, `classifyBuildup` and `buildupFromSnapshot` in `tradesmart/analytics`;
  `TradeSmart.optionChainSnapshot()` (the result has `pcr()` and `maxPain()`) and `TradeSmart.buildup()`.
- The login command with saved keys (`credentials.json`, owner-only, not encrypted) and a `login` service in
  `compose.yaml`.
- `OfflineBroker` in `tradesmart/testing`: a local TradeSmart (REST, orders, GTT, streams) with failure
  drills, for testing a strategy with the real client and stream.
- `TradeSmart`: `loginUrl`, `generateSession`, `profile`, `margins`, `positions`, `holdings`,
  `orders`, `orderHistory`, `trades`, `placeOrder`, `placeSlicedOrder`, `modifyOrder`, `cancelOrder`,
  `exitOrder`, `orderMargin`, `placeGtt`, `modifyGtt`, `cancelGtt`, `pendingGtts`, `triggeredGtts`,
  `gttAlertTypes`, `searchInstruments`, `quote`, `securityInfo`, `optionChain`, `historicalData`,
  `dailyHistory`, `instruments`, `downloadInstruments` and the low-level `request`. Every method
  returns a `Promise` and accepts an `AbortSignal`.
- `TradeSmartStream`: touchline, depth, order and position subscriptions, callbacks and
  `for await`, reconnect with back-off and resubscription, snapshots, ordered delivery with a slow-
  consumer merge.
- `ClientConfig`, a pluggable `Logger` (no-op by default), the error tree rooted at `TradeSmartError`,
  `AccessToken`, the shared saved-login token file and `fromEnv()` on the client and the stream.
- Response models generated from `specifications/models.json`; prices, money and volumes are
  `Decimal` values, and JSON is parsed without ever reading a number through a float.
- A user guide, runnable examples and type-checked documentation.

### Safety

- Orders, GTT and iceberg writes and `GenAcsTok` are never retried; an ambiguous outcome is
  `OrderStatusUnknownError`. Redirects are never followed. Secrets are masked everywhere.

### Differences from the Python SDK

Stated in the guide: a `number` price is sent as its shortest text and a `Decimal` loses trailing
zeros; `quantity` must be a number; unknown option names throw `TypeError`; `APIError.raw` keeps JSON
numbers as exact text; one iterator at a time on a stream; script-master parsing on the main thread; decimal text in analytics
has no `_` digit separators; saved-key client ids match with `toLowerCase`/`trim`; the chain snapshot
is a class (spreading it loses `pcr()` and `maxPain()`); `tradesmart/testing` is ESM-only and binds one
loopback port at import; Greeks take JavaScript numbers only.
