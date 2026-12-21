# Errors and troubleshooting

Every error the SDK throws is a `TradeSmartError` (a subclass of `Error`). The fields are camelCase.
Match on the class with `instanceof`; the `name` property is the class name.

```
TradeSmartError
├── ConfigurationError            bad settings, no token, a closed client, a bad request() name
├── RequestValidationError        a parameter failed a client-side check (`errors`)
├── SubscriptionLimitError        more than 1,000 stream subscriptions
├── TransportError
│   ├── NetworkError              the connection could not be opened or was lost
│   └── RequestTimeoutError       a timeout
├── OrderStatusUnknownError       a write may or may not have been executed
├── ResponseParseError            the body was not the expected JSON, or a record would not parse
└── APIError                      the API answered with an error
    ├── AuthenticationError       missing, invalid or expired credentials
    ├── RateLimitError            server 429 or the SDK's own limiter (`retryAfter`)
    ├── NotFoundError             HTTP 404
    ├── ServerError               HTTP 5xx on a read
    └── OrderRejectedError        Not_Ok on a write: the request was not accepted
        └── PriceBandError        the refusal text is an observed price-band one (LPP band, circuit limit)
```

A bad argument that is a programming error rather than a data problem, such as an option name the
SDK does not know, is a plain `TypeError`, and nothing is sent. An abort before the request was handed
over, or on a read, rejects with the signal's own reason (usually an `AbortError`), never an SDK
error; an abort after the hand-over on a write is an `OrderStatusUnknownError` (see
[below](#what-counts-as-unknown-on-a-write)). One exception: `generateSession` aborted after the
hand-over rejects with `AuthenticationError` (`GenAcsTok outcome unknown: the authorisation code is
single-use; restart the login`), as a read timeout on it does.

## Handling errors

```ts
import {
  APIError,
  AuthenticationError,
  OrderRejectedError,
  OrderStatusUnknownError,
  PriceBandError,
  RateLimitError,
  RequestValidationError,
  TradeSmart,
  TradeSmartError,
  TransportError,
} from "tradesmart";

const client = TradeSmart.fromEnv();
try {
  console.log((await client.margins()).cash?.toFixed(2));
} catch (error) {
  if (error instanceof RequestValidationError) {
    for (const issue of error.errors) console.error(issue.loc.join("."), issue.type, issue.msg);
  } else if (error instanceof AuthenticationError) {
    console.error("Log in again"); // checked before RateLimitError and APIError: it is a subclass
  } else if (error instanceof RateLimitError) {
    console.error(`Wait ${String(error.retryAfter ?? "a moment")} seconds`);
  } else if (error instanceof PriceBandError) {
    console.error("price band:", error.emsg); // LPP band or circuit limit: re-price (checked before its parent)
  } else if (error instanceof OrderRejectedError) {
    console.error(error.emsg); // a definite refusal of a write
  } else if (error instanceof OrderStatusUnknownError) {
    console.error(error.endpoint, error.httpStatus); // do not resend: see Orders
  } else if (error instanceof APIError) {
    console.error(error.endpoint, error.httpStatus, error.emsg);
  } else if (error instanceof TransportError) {
    console.error("Network problem:", error.message);
  } else if (error instanceof TradeSmartError) {
    console.error(error.message);
  } else {
    throw error;
  }
} finally {
  await client.close();
}
```

Match with `instanceof OrderRejectedError`, not `error.name`: a price-band refusal's `name` is `"PriceBandError"`.

## What each error carries

| Error                     | Fields                                                                                                                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RequestValidationError`  | `errors`: a list of `{ type, loc, msg }`; `loc` is the wire key (`["qty"]`); a nested path (OCO) keeps array positions as numbers (`["oivariable", 0, "d"]`, `["place_order_params", "prc"]`; the index is a number, so `loc` is `readonly (string | number)[]`); `msg` never holds the value |
| `APIError` and subclasses | `endpoint`, `httpStatus` (`null` for the SDK's own checks), `emsg`, `requestTime`, `raw`                                                                                                                                                           |
| `RateLimitError`          | the `APIError` fields and `retryAfter` (seconds, or `null`)                                                                                                                                                                                        |
| `OrderStatusUnknownError` | `endpoint`, `httpStatus`, `body` (redacted, at most 2,000 characters), `slicedResult`, `abortReason`                                                                                                                                               |
| `ResponseParseError`      | `endpoint`, `httpStatus`, `body`, `model`, `fields` (wire keys, never values), `protectedKey`                                                                                                                                                      |

Errors on the REST path chain no `cause`: a cause could hold raw values or request headers.

### Reading `APIError.raw`

`raw` is the response body as received, redacted. **JSON numbers inside it are kept losslessly as
exact text values, not floats**: a quantity of `9007199254740993` or a price of `101.10` keeps every
digit. Each such value is an object whose `String(value)` is the number's exact text. Convert with
`Decimal` when you need arithmetic.

```ts
import { APIError, Decimal } from "tradesmart";

function numberFrom(error: APIError, key: string): Decimal | null {
  const raw = error.raw;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value: unknown = (raw as Record<string, unknown>)[key];
  return value === undefined || value === null ? null : new Decimal(String(value));
}

export { numberFrom };
```

### `emsg` is redacted

The `emsg` attribute, like `raw`, `body` and every log line, has secrets masked (tokens, secret keys,
checksums, codes): a server message that echoes one shows `***` instead. Masking is by key name and
pattern; values you put into your own messages under other names are not masked. In the error
`message`, control characters (CR, LF, escape sequences) and bidi controls of the server's text are
replaced by spaces; the `emsg` attribute keeps them.

## What counts as "unknown" on a write

A state-changing call rejects with `OrderStatusUnknownError` when the request may have reached
TradeSmart and no definitive answer came back: a timeout after sending, a dropped or reset
connection, a gateway error page, a response that misses the total deadline (6 × `readTimeout` from
the send), a body above the 32 MiB cap ([limits](reference.md#limits)), a body that cannot be read, a
body that is not JSON (including one
containing `NaN` or `Infinity`, which JSON does not allow), a success that lacks the documented
`stat` word, and **a non-certificate TLS error after the connection opened**. An **abort after the
request was handed over** on a write rejects with `OrderStatusUnknownError`; its `abortReason` holds
the signal's reason (`undefined` for every other cause). The call logs `unknown` with a WARNING and
never resends: check `orders()` (a GTT or OCO: `pendingGtts()`) before sending anything again. An
abort before the hand-over sent nothing and rejects with the signal's reason. A certificate failure,
a refused connection, a connect timeout or no free connection provably sent nothing and reject with
`NetworkError` or `RequestTimeoutError` instead.
For a **read**, a body with `NaN` or `Infinity` is a `ResponseParseError`.

The SDK never retries a write, whatever the failure. See
[Orders: recovery](orders.md#recovery-tag-every-order-never-resend-blindly).

## `request()` values

The low-level `request()` converts payload values to wire text. A `null` or `undefined` value, or a
non-finite number (`NaN`, `Infinity`), throws a `TypeError` before anything is sent. A string is sent
as is, a boolean as `Yes` or `No`, a finite number or `Decimal` as plain decimal text, a `bigint` as
its digits; a plain object or array of such values is sent nested (as the OCO bodies need), keys and
items in order.

## Troubleshooting

### Login and access

| Symptom                                                                              | Cause and fix                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigurationError` naming a login, from `fromEnv()`                                | No usable saved login: never logged in, a login for another client id, or an unsafe token file (on Linux and macOS it must be readable only by you). The message says which. Log in again                                                                                 |
| `ConfigurationError: TRADESMART_ACCESS_TOKEN is set but TRADESMART_CLIENT_ID is not` | A token from the environment is never paired with the saved login's client id. Set both, or unset the token to use the saved login                                                                                                                                        |
| `ConfigurationError` about a closed client                                           | The client was closed; nothing was sent. Create a new client                                                                                                                                                                                                              |
| `AuthenticationError: No usable access token` or `Access token expired`              | TradeSmart tokens end at the next 06:00 IST. Log in again and create a new client. If the machine's clock is wrong, fix it (`checkTokenExpiry: false` lets the server decide)                                                                                             |
| `AuthenticationError` on every call although the token is fresh                      | Compare the machine's public IP with the **Primary** and **Secondary Static IP** of your app on the API Dashboard. The registered IP can be changed at most 2 times per day. In the sandbox, register the IP on the sandbox App Key (created in the sandbox web terminal) |
| `GenAcsTok` failed, "authorisation code is single-use"                               | The one-time code was used, expired, or its outcome is unknown. Restart the login: a code never works twice                                                                                                                                                               |
| `AuthenticationError: GenAcsTok outcome unknown` after aborting `generateSession`    | The abort came after the request was sent, so the code may be used up (since 2.1.2; before, the signal's own reason). Restart the login                                                                                                                                   |

### Sandbox

See [The sandbox](sandbox.md) for the switch, the login and the files.

| Symptom                                                                                                                                                                                                                                                 | Cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigurationError: TRADESMART_ENVIRONMENT must be 'production' or 'sandbox'`                                                                                                                                                                          | The variable holds another value (`uat`, `prod`, a typo). Set it to `sandbox` or `production`, or unset it (unset means production)                                                                                                                                                                                                                                                                                                                             |
| `ConfigurationError: TRADESMART_ENVIRONMENT=... conflicts with the config's environment '...'; remove one`                                                                                                                                              | The config names one environment and the variable the other; nothing was sent. Usually a leftover `TRADESMART_ENVIRONMENT` in a profile, `.env` file or job: unset it, or remove `environment` from the config                                                                                                                                                                                                                                                  |
| `ConfigurationError: environment must be 'production' or 'sandbox'`                                                                                                                                                                                     | The config's `environment` takes exactly `"production"` or `"sandbox"` (lower case, no spaces)                                                                                                                                                                                                                                                                                                                                                                  |
| `ConfigurationError: environment 'sandbox' cannot use the production host in base_url` (or `ws_url`, `authorize_url`; also "a non-ASCII host" or "an encoded host")                                                                                     | A sandbox config holds an address set by hand. Remove `baseUrl`, `wsUrl` and `authorizeUrl` from the config: the switch fills in the sandbox addresses                                                                                                                                                                                                                                                                                                          |
| `... the saved login at PATH is for production; log in with: npx tradesmart login --sandbox` (or `is for the sandbox`)                                                                                                                                  | The token file holds the other environment's login, for example `token.json` copied to `sandbox-token.json`, or a token-file variable pointing at the other file. Remove it with the logout of its own environment (`npx tradesmart logout --token-file PATH` for a production login, add `--sandbox` for a sandbox one, with `TRADESMART_ENVIRONMENT` unset), or point the variable at the right file, then log in again                                       |
| `PATH holds a production login; use another --token-file, or remove it with: npx tradesmart logout --token-file PATH` (exit 2) or `PATH holds a sandbox login; not removed; remove it with: npx tradesmart logout --sandbox --token-file PATH` (exit 1) | The login or logout command refused to overwrite or remove the other environment's login. Run the command it names (that environment's own logout removes the file), or use another `--token-file`. A command marked `(PowerShell)` works only in PowerShell (its path is quoted for PowerShell). When the message ends with `(unset TRADESMART_ENVIRONMENT first)`, the variable is set in this shell and keeps the named command from running: unset it first |
| A line `(selected by TRADESMART_ENVIRONMENT=sandbox; unset it, or set it to production, for your live account)` from the login, logout or token-path command, or at the end of a `fromEnv()` error                                                      | `TRADESMART_ENVIRONMENT=sandbox` is set where the command or program runs, so it uses the sandbox. Unset it (or set it to `production`) for your live account                                                                                                                                                                                                                                                                                                   |
| `TRADESMART_CLIENT_ID is ignored in the sandbox; set TRADESMART_SANDBOX_CLIENT_ID` (also the App Key and Secret Key, each right before it is asked for)                                                                                                 | A sandbox login reads only the `TRADESMART_SANDBOX_*` variables (and the saved sandbox keys), so it asks for the value. Set the sandbox variable, or pass `--client-id` / `--app-key`; after a login that saves the sandbox keys, the key lines do not come back                                                                                                                                                                                                |
| `... (a sandbox login exists at PATH; for the sandbox set environment sandbox or TRADESMART_ENVIRONMENT=sandbox)` (or `... set environment sandbox in the config)` when the config says `production`)                                                   | The program built a production client and the only saved login is the sandbox one. Build it with `{ config: { environment: "sandbox" } }`, or (when the config does not name the environment) set `TRADESMART_ENVIRONMENT=sandbox` where it runs; for production, run `npx tradesmart login`                                                                                                                                                                    |
| `AuthenticationError: ... (this client: sandbox, HOST)` or `... (this stream: production, HOST)`                                                                                                                                                        | The server refused the login; the note names the environment and host the client or stream used. If they are not the ones you meant, check `environment` and `TRADESMART_ENVIRONMENT`; otherwise log in again for that environment                                                                                                                                                                                                                              |
| Logger `warn` line `environment 'production' uses the sandbox host in base_url; for the sandbox set environment sandbox; for production build the client from a default config, not from a sandbox client's config` (or `ws_url`, `authorize_url`)      | A production client or stream has a sandbox address: built from a sandbox client's `config`, or with sandbox addresses typed by hand. It sends your production login to the sandbox. For the sandbox, remove the addresses and set `environment: "sandbox"`; for production, build it from a default config (`{}`)                                                                                                                                              |
| `--sandbox conflicts with TRADESMART_ENVIRONMENT=production; remove one` (exit 2)                                                                                                                                                                       | Drop `--sandbox` or unset the variable                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The login prints `SANDBOX: logging in to the TradeSmart sandbox (UAT)...` without `--sandbox`                                                                                                                                                           | `TRADESMART_ENVIRONMENT=sandbox` is set in this shell; the login, logout and token-path commands follow it. Unset it (or set it to `production`) for your live account                                                                                                                                                                                                                                                                                          |
| `ConfigurationError` naming `TRADESMART_SANDBOX_CLIENT_ID` although `TRADESMART_CLIENT_ID` is set                                                                                                                                                       | The client is a sandbox client, which reads only the `TRADESMART_SANDBOX_*` variables and `sandbox-token.json`. Run `npx tradesmart login --sandbox`, or, if you meant production, unset `TRADESMART_ENVIRONMENT`                                                                                                                                                                                                                                               |
| `ConfigurationError` naming `TRADESMART_CLIENT_ID` and `token.json` right after `npx tradesmart login --sandbox`                                                                                                                                        | The program built a production client (the message then ends with `(a sandbox login exists at ...)`). Build it with `{ config: { environment: "sandbox" } }`, or set `TRADESMART_ENVIRONMENT=sandbox` where it runs                                                                                                                                                                                                                                             |
| A program reports `production` although you set `TRADESMART_ENVIRONMENT=sandbox`                                                                                                                                                                        | The variable is not set where the program runs (another terminal, an IDE, a scheduled job), its name is misspelled, or the installed version is older than 2.4.0. Name the environment in the config instead                                                                                                                                                                                                                                                    |
| `APIError` on quotes in the sandbox saying a limit of 120 is exceeded                                                                                                                                                                                   | The sandbox allows fewer quote calls a minute than the SDK's own limiter. Slow down; see [How the sandbox differs](sandbox.md#how-the-sandbox-differs)                                                                                                                                                                                                                                                                                                          |

### Orders

| Symptom                                                                                   | Cause and fix                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RequestValidationError`                                                                  | The order broke a rule; nothing was sent. `error.errors` lists the wire keys. See [validation](orders.md#validation-before-sending)                                                                                                                                                                                |
| `TypeError` about an unknown option                                                       | A property name the SDK does not know (a typo). Nothing was sent                                                                                                                                                                                                                                                   |
| `OrderRejectedError`                                                                      | TradeSmart or the exchange refused the request; read `error.emsg` (insufficient funds, price outside the band, market closed, MARKET not allowed for API orders). Retrying will not help                                                                                                                           |
| `PriceBandError` (an `OrderRejectedError`)                                                | `placeOrder`, `modifyOrder` or `exitOrder` (and `PlaceMultiOrder` through `request()`) was refused with an observed price-band text: the exchange's LPP band or a circuit limit (`rejectionKind`, ASCII letter case ignored). Re-price before sending again. Never raised by the GTT, OCO, iceberg or cancel calls |
| `OrderStatusUnknownError`                                                                 | The request may or may not have reached the exchange. **Do not resend.** Find the order by its tag in `orders()` (a GTT or OCO write: in `pendingGtts()`)                                                                                                                                                          |
| `OrderRejectedError` `Invalid Oi` on `modifyGtt`, `cancelGtt`, `modifyOco` or `cancelOco` | Seen on the sandbox (TradeSmart's test environment) when the alert was already cancelled (or no longer exists). The SDK treats it as a refusal (`OrderRejectedError`) on a modify or cancel. Read `pendingGtts()` and `triggeredGtts()` for its current state                                                      |
| `RateLimitError` with `httpStatus` `null`                                                 | The SDK's own limiter: an order call (a cancel too) would have waited more than 1 s, or `rateLimitMode` is `"raise"`. Nothing was sent; wait `retryAfter` seconds                                                                                                                                                  |
| The order is `REJECTED` although `placeOrder()` returned an id                            | `placeOrder()` only confirms that TradeSmart accepted the request; the exchange or risk checks can still reject it. Read `rejectReason`                                                                                                                                                                            |
| A symbol such as `M&M-EQ`                                                                 | Pass it unescaped; the SDK encodes `&`, `+` and `%`                                                                                                                                                                                                                                                                |

### Market data

| Symptom                                       | Cause and fix                                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Candles miss today                            | `istDate(...)` means 00:00 IST, so a date ends at midnight. Pass `new Date()` to include today             |
| `RequestValidationError` for the field `time` | Use a `Date`, integer epoch seconds or `istDate("YYYY-MM-DD")`                                             |
| `RangeError` about an exchange                | Use `NSE`, `BSE`, `NFO`, `BFO`, `CDS`, `BCD` or `MCX`                                                      |
| `ResponseParseError` about the script master  | The cached instrument file is damaged. Delete the file named in the message and call `instruments()` again |

### Streaming

| Symptom                                                                                                              | Cause and fix                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthenticationError: WebSocket authentication rejected (s=Not_Ok) (this stream: production, HOST)` from `connect()` | Wrong client id or an expired token. Terminal: log in again and create a new stream                                                                                                          |
| `NetworkError: reconnect attempts exhausted`                                                                         | The connection kept failing. Check connectivity and the static IP; raise `reconnectMaxAttempts`. Also check that no other stream uses the same login                                         |
| Warning `WebSocket connection closed by the server (code 1000) ...`, again and again                                 | Another stream is probably using the same login, in this program or another one: TradeSmart keeps only the newest, so the two close each other. Keep one stream per login and share its data |
| Warning "falling behind"                                                                                             | Your callbacks are slower than the feed; price updates are being merged (order updates never are)                                                                                            |
| `SubscriptionLimitError`                                                                                             | More than 1,000 touchline and depth subscriptions on one stream. Unsubscribe some                                                                                                            |
| `TradeSmartError: connect() can only be called once`                                                                 | Streams are single-use. Create a new one                                                                                                                                                     |

### Unexpected data

A `ResponseParseError` means TradeSmart sent something the SDK would not guess at: `error.body` holds
the redacted response, `error.fields` the wire keys that failed. Please report it with the body.
