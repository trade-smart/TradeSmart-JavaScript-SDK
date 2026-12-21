# The TradeSmart sandbox

The sandbox is a test environment run by TradeSmart. It is TradeSmart's UAT (test) server; orders you
place there stay in the sandbox and never touch your live account or money. It has its own login page,
its own API addresses and its own user id. The `tradesmart` package reaches it
with one switch: you do not set any address by hand. Code blocks are _illustrative_.

Contents: [What the sandbox is for](#what-the-sandbox-is-for) · [Get sandbox access](#get-sandbox-access) ·
[Log in](#log-in) · [Switch your code](#switch-your-code) · [Go live](#go-live) · [Production and the sandbox together](#production-and-the-sandbox-together) ·
[How the sandbox differs](#how-the-sandbox-differs) · [Sandbox or offline broker](#sandbox-or-offline-broker) ·
[Versions](#versions)

## What the sandbox is for

Use it to check, end to end and against TradeSmart's own systems, that your program logs in, reads
data, places, modifies and cancels orders and receives updates, before it touches your live account. It
is not for predicting fills or judging a strategy's results: an order fills only against a matching
opposite order (see [How the sandbox differs](#how-the-sandbox-differs)).

## Get sandbox access

Sandbox access is enabled by TradeSmart for each client; the SDK cannot do it for you.

1. **Ask for access.** Email `support@tradesmartonline.in` or call `022 6120 8000`. TradeSmart enables
   sandbox access and sends you the details: your **sandbox user id** and a login for the sandbox web
   terminal. The sandbox user id is **different from your production Client ID**.
2. **Log in to the sandbox web terminal** at <https://webuat.tradesmartonline.in/> and create an
   **App Key** and **Secret Key** there. Production keys do not work in the sandbox, and sandbox keys do
   not work in production.
3. **Register the Redirect URL** `http://127.0.0.1:8080/callback` on that App Key.
4. **Register your static IP** on it, as for production.

TradeSmart sets the sandbox account's limits to ₹10 lakh when it enables access.

## Log in

```bash
npx tradesmart login --sandbox
```

The command asks for your sandbox user id and the sandbox App Key and Secret Key (or reads
`TRADESMART_SANDBOX_CLIENT_ID`, `TRADESMART_SANDBOX_APP_KEY` and `TRADESMART_SANDBOX_SECRET_KEY`), opens
the sandbox login page, receives the code on `http://127.0.0.1:8080/callback` and saves the token. Its
first line is `SANDBOX: logging in to the TradeSmart sandbox (UAT), not your live account.` and it prints
`Logged in to the SANDBOX as <NAME> (<ID>).`, so you always see which account you logged in to. Its prompts
start with `Sandbox` (`Sandbox client id:`), and a production variable it ignores is named right before that
value is asked for (`TRADESMART_CLIENT_ID is ignored in the sandbox; set TRADESMART_SANDBOX_CLIENT_ID`). When
`TRADESMART_ENVIRONMENT=sandbox` rather than `--sandbox` chose the sandbox, the commands add the line
`(selected by TRADESMART_ENVIRONMENT=sandbox; unset it, or set it to production, for your live account)`. The
line after a sandbox login, `Saved to <path>; TradeSmart.fromEnv() uses it when the config sets environment
sandbox or TRADESMART_ENVIRONMENT=sandbox.`, says when your code uses that login.

The sandbox login is kept apart from your production login:

| Item       | Production                                                                                                                | Sandbox                                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token file | `token.json`                                                                                                              | `sandbox-token.json` (in the same per-user folder as the default `token.json`, even when `TRADESMART_TOKEN_FILE` moves the production file; holds `"environment": "sandbox"`) |
| Saved keys | `credentials.json`                                                                                                        | `sandbox-credentials.json`                                                                                                                                                    |
| Variables  | `TRADESMART_CLIENT_ID`, `TRADESMART_ACCESS_TOKEN`, `TRADESMART_APP_KEY`, `TRADESMART_SECRET_KEY`, `TRADESMART_TOKEN_FILE` | `TRADESMART_SANDBOX_CLIENT_ID`, `TRADESMART_SANDBOX_ACCESS_TOKEN`, `TRADESMART_SANDBOX_APP_KEY`, `TRADESMART_SANDBOX_SECRET_KEY`, `TRADESMART_SANDBOX_TOKEN_FILE`             |

When you choose the environment with the switch (below), neither environment reads the other's
variables or files, so a production token is never sent to the sandbox and a sandbox token never to production. `npx tradesmart token-path --sandbox` shows the
sandbox file and `npx tradesmart logout --sandbox` removes it. The login command refuses to save over,
or remove, a file that holds the other environment's login, so copying `token.json` to
`sandbox-token.json` does not work: a sandbox client refuses the copy with a message naming
`npx tradesmart login --sandbox`; `login --sandbox` refuses to save over it and `logout --sandbox` refuses to
remove it, both naming the command that removes it. Remove the copy with the
production logout, `npx tradesmart logout --token-file <path of the copy>` (or delete the file), then
run `npx tradesmart login --sandbox` (run both with `TRADESMART_ENVIRONMENT` unset: while it says `sandbox`, the
commands without `--sandbox` act on the sandbox too). Like production, the sandbox token is valid until 06:00
IST.

Every TradeSmart SDK's login command reads and writes the same `sandbox-token.json`, so one sandbox login
serves all six SDKs on the machine, as `token.json` does for production (`python -m tradesmart login --sandbox`,
`npx tradesmart login --sandbox`, `java -jar tradesmart-<version>.jar login --sandbox`,
`dnx TradeSmart.Tool login --sandbox`, and the Go and Rust SDKs' `tradesmart login --sandbox`).

## Switch your code

Ask for the sandbox in the configuration, then build the client with `fromEnv()` (_illustrative_):

```ts
import { TradeSmart } from "tradesmart";

await using client = TradeSmart.fromEnv({ config: { environment: "sandbox" } });
console.log(client.environment); // "sandbox"
console.log((await client.profile()).uname);
```

Or leave the code unchanged and set the variable in the shell that runs it:

```bash
export TRADESMART_ENVIRONMENT=sandbox        # PowerShell: $env:TRADESMART_ENVIRONMENT = "sandbox"
node my-script.js                            # TradeSmart.fromEnv() is now a sandbox client
```

The variable takes `production` or `sandbox` (spaces and letter case are ignored); anything else, such
as `uat` or `prod`, throws `ConfigurationError`, never a silent fall-back to production. When the config
sets `environment` and the variable names the other one, that is a `ConfigurationError` too ("remove
one"). Only `fromEnv()` reads `TRADESMART_ENVIRONMENT`: a plain `new TradeSmart(...)` does not.

The variable applies only where it is set: a new terminal, an IDE run configuration, a scheduled job or a CI
job without it gives a production client, and a misspelled name (such as `TRADESMART_ENVIROMENT`) is not
noticed. So a program that places orders should name the environment in its config, and check it once at
start-up, before any order (_illustrative_):

```ts
import { TradeSmart } from "tradesmart";

const client = TradeSmart.fromEnv({ config: { environment: "sandbox" } });
if (client.environment !== "sandbox") throw new Error(`not the sandbox: ${String(client)}`);
```

Versions before 2.4.0 know neither the `environment` setting nor `TRADESMART_ENVIRONMENT` and the
`TRADESMART_SANDBOX_*` variables: they ignore the variables and run in production. A start-up check of
`client.environment` stops such a program too (the property does not exist there), so keep it in every program
that places orders.

**Streams.** A stream built with `TradeSmartStream.fromEnv()` takes its environment from its own config or the
variable, never from a client you built: a client made with `{ config: { environment: "sandbox" } }` next to a
bare `TradeSmartStream.fromEnv()` (for example in a second terminal) gives a production stream. Build the
stream with `TradeSmartStream.fromClient(client)`, which uses the client's environment and login, or pass it the
same config, and print `stream.environment` before relying on its updates.

In the sandbox the SDK uses these addresses, which are also exported as the frozen object
`SANDBOX_URLS`:

| Name                               | Value                                                                             |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `SANDBOX_URLS.baseUrl`             | `https://kambala-uat.tradesmartonline.in/NorenWClientAPIV2`                       |
| `SANDBOX_URLS.wsUrl`               | `wss://kambala-uat.tradesmartonline.in/NorenWSAPIExtra/`                          |
| `SANDBOX_URLS.authorizeUrl`        | `https://kambala-uat.tradesmartonline.in/OAuthlogin/authorize/oauth`              |
| `SANDBOX_URLS.scriptMasterBaseUrl` | `https://v2api.tradesmartonline.in` (the sandbox uses production's script master) |

Use the switch; never type these addresses into `ClientConfig` yourself. If you do, without
`environment: "sandbox"`, the client is a production client: it reads your production login (`TRADESMART_*`,
`token.json`), sends it to those addresses and reports `production`. A sandbox client refuses the production
host in `baseUrl`, `wsUrl` or `authorizeUrl` with a `ConfigurationError`, and also a host there holding a
non-ASCII character or a `%` or `\` (an encoded host, which a browser could decode to the production host).

`String(client)` (`TradeSmart(client_id=X, environment=sandbox)`), `client.environment` and `stream.environment`
always report the environment. A sandbox client or stream also logs one `info` line,
`sandbox environment: REST host <host>`, on the `tradesmart` logger when it is built; you see it only if you
supply a logger, for example `{ config: { environment: "sandbox", logger: console } }` (the default logger drops
everything; see [Logging](logging.md)). Production logs no such line. A stream made with
`TradeSmartStream.fromClient(client)` uses the client's environment; `TradeSmartStream.fromEnv()` follows the same
rules as the client (see **Streams** above).

A ready-to-run check is in
[`examples/sandbox-check.ts`](https://github.com/trade-smart/TradeSmart-JavaScript-SDK/blob/main/sdk-javascript/examples/sandbox-check.ts):
it prints the environment, your profile name and cash, one quote and up to three live ticks (it waits
up to 30 s; a quiet sandbox is not a failure), and places no order.

## Go live

1. In the code, change `environment: "sandbox"` to `environment: "production"` (do not just delete it): a
   `TRADESMART_ENVIRONMENT=sandbox` left in a profile, `.env` file or job is then refused at start-up ("remove
   one") instead of quietly keeping the program in the sandbox. Unset `TRADESMART_ENVIRONMENT` (or set it to
   `production`), and remove any `baseUrl`, `wsUrl` or `authorizeUrl` you set by hand. Build the production
   client from a default config (`{}`), not from a sandbox client's `config`: a sandbox client's config holds the
   sandbox addresses, and reusing it keeps them even if you change its `environment` to `"production"` (or clear
   it). Such a client logs the `warn` line `environment 'production' uses the sandbox host in base_url; for the
sandbox set environment sandbox; for production build the client from a default config, not from a sandbox
client's config` on the `tradesmart` logger.
2. Log in to production with `npx tradesmart login`: your production Client ID and your production App Key and
   Secret Key, from the API dashboard (see [Getting started](getting-started.md), step 1). The first line must
   not say `SANDBOX` (if it does, `TRADESMART_ENVIRONMENT` is still set to `sandbox`), and the line
   `Logged in as <NAME> (<ID>).` (not `Logged in to the SANDBOX ...`) shows your production Client ID.
3. Check `client.environment` is `"production"` and `client.config.baseUrl` is the production address (the
   default, on the host `v2api.tradesmartonline.in`).

Nothing else changes: the same calls and the same rules apply. Your sandbox login stays in
`sandbox-token.json` and is never used by a production client; the `TRADESMART_SANDBOX_*` variables may stay
set, since production never reads them. `npx tradesmart logout --sandbox --forget-keys` removes the sandbox
login and the saved sandbox keys if you no longer need them. Run a live program on a small quantity first: the
sandbox cannot tell you everything a real market does.

## Production and the sandbox together

One program can hold a production client and a sandbox client at the same time (so can two programs).
The environment belongs to the client, not to the process:

- **Hosts.** Each client sends its requests to its own host: the production client to the production
  address, the sandbox client to `SANDBOX_URLS.baseUrl`.
- **Login.** Each reads its own saved login (`token.json` and `sandbox-token.json`) and its own
  variables (`TRADESMART_*` and `TRADESMART_SANDBOX_*`); a token of one is never sent to the other, as long as
  neither client has addresses set by hand or copied from the other's config.
- **Rate limits.** Each client has its own limiters, so calls on one never use up the other's
  allowance.
- **Instruments.** Both read the same instrument list: the sandbox uses production's script master, so
  trading symbols and instrument tokens are the same in both.

Name the environment in each client's config, not with `TRADESMART_ENVIRONMENT`. That variable applies to
every `fromEnv()` call in the process, so on a client that does not name its environment it would turn
production into the sandbox (_illustrative_):

```ts
import { TradeSmart } from "tradesmart";

await using production = TradeSmart.fromEnv({ config: { environment: "production" } });
await using sandbox = TradeSmart.fromEnv({ config: { environment: "sandbox" } });
console.log(production.environment, sandbox.environment); // production sandbox
```

With both environments named, a stray `TRADESMART_ENVIRONMENT=sandbox` cannot move the production client: it is
refused with a `ConfigurationError` ("remove one"), so the program stops before anything is sent instead of
trading in the wrong place. Unset the variable to run it. Build each client from its own fresh config, never
from the other client's `config`, which holds the other environment's addresses (a production client built from
the sandbox client's config logs a `warn` line naming each sandbox address).

## How the sandbox differs

- **Fills.** Orders are accepted, but an order fills only against a matching opposite order on the sandbox, so
  fills are not guaranteed and can differ from the live market: an order may stay unfilled, and a LIMIT order far
  from the market may fill.
- **Modifies.** An `Ok` on `modifyOrder()` acknowledges the request; it does not prove the change was applied.
  Confirm a modify with `orderHistory()` or the order's row in `orders()`.
- **Hours.** The sandbox is not available from 05:00 to 07:30 IST every day. Run tests and
  scheduled jobs outside that window.
- **Market feeds.** The NSE and BSE feeds are available during each exchange's market hours.
- **Positions.** Carry-forward positions are not kept: the end-of-day and beginning-of-day
  processes clear them, so the next day's positions do not include them.
- **Order types.** `MARKET` and `SL-MKT` orders are refused for API orders. Use `LIMIT` and `SL-LMT`.
- **Quote limit.** The sandbox may refuse quote calls above 120 a minute. The SDK does not keep you under that:
  its own limit allows up to 1000 quotes a minute, and the sandbox's refusal arrives as a plain `APIError` saying
  the limit is exceeded. `optionChainSnapshot()` makes 1 + 4 × `count` requests (one option-chain call, then one
  quote per contract) and lists every contract whose quote was refused in `missing`, so in the sandbox use a
  small `count`, call it at most once a minute, and check `missing` before trusting the PCR or max pain.
- **Data.** Prices, quotes, market depth and candles may differ from production. Trading symbols and instrument
  tokens are the same (both use production's script master), but some contracts in that list may be unknown to
  the sandbox or have no prices there.
- **Account.** Your sandbox user id differs from your production Client ID, and the account limits are ₹10 lakh.
  The account's risk limits (for example a daily turnover limit) can refuse orders.
- **The SDK's own rules are the same.** The SDK treats the sandbox like production: it never retries a
  state-changing call (an unclear outcome is `OrderStatusUnknownError`), applies the same rate limits,
  validation, success rules and log redaction.

## Sandbox or offline broker

The two answer different questions.

| Item         | Offline broker                                       | Sandbox                                               |
| ------------ | ---------------------------------------------------- | ----------------------------------------------------- |
| What answers | `OfflineBroker`, a local server inside your test     | TradeSmart's sandbox systems                          |
| Needs        | nothing: no account, keys or network                 | sandbox access, keys, a static IP, a network          |
| Fills        | whenever your test says                              | only against an opposite order                        |
| Failures     | on demand: lost replies, rejections, dropped streams | whatever really happens                               |
| Use it for   | fast unit tests, failure drills, CI                  | an end-to-end check against TradeSmart's real systems |

Keep both: the offline broker for the many fast tests and the drills a real server cannot produce on
cue, the sandbox for a final end-to-end run. See [Testing your code](testing.md).

## Versions

The sandbox switch needs `tradesmart` **2.4.0** or later (`npm install tradesmart@latest`). Earlier
versions have no `environment` setting and no `login --sandbox`, and they ignore `TRADESMART_ENVIRONMENT` and
the `TRADESMART_SANDBOX_*` variables: with an earlier version, setting the variable leaves the program in
production. A sandbox login made with a newer SDK's command does not change that. Check the installed version
(`npm ls tradesmart`) and keep the start-up check of `client.environment` in programs that place orders (see
[Switch your code](#switch-your-code)).
