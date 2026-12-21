// The public WebSocket stream (sdk-behaviour.md §2.6, §9; design §7.6): one class with callbacks
// in the constructor options and `for await (const msg of stream)`. The connection (Task 16)
// reads, authenticates, reconnects and keeps snapshots; delivery to user code runs in its own
// dispatch loop (delivery.ts) so a slow callback never delays reading, heartbeats or reconnects.
import { inspect } from "node:util";
import type { Dispatcher } from "undici";
import { AccessToken } from "../auth.js";
import type { TradeSmart } from "../client.js";
import { ClientConfig, configInit, type ClientConfigInit, type Environment } from "../config.js";
import type { Exchange } from "../enums.js";
import { resolveFromEnv } from "../env.js";
import { announce, effective, resolve, sourceOf } from "../environments.js";
import { ConfigurationError, RequestTimeoutError, TradeSmartError } from "../errors.js";
import { getContractIndex, type ContractIndex } from "../instruments/cache.js";
import { createInstrumentsContext, type InstrumentsContext } from "../instruments/download.js";
import { callContext } from "../lib/call.js";
import { seriesContracts } from "../lib/chain-window.js";
import { JsonNumber } from "../lib/json.js";
import { makeLog } from "../lib/log.js";
import { systemClock, type Clock } from "../lib/ratelimit.js";
import type { OpenEnum } from "../models/base.js";
import { HttpTransport } from "../transport/http.js";
import { StreamConnection, type ChainFeed, type StreamSink } from "./connection.js";
import {
  Delivery,
  insideCallbackOf,
  type InboundStreamMessage,
  type StreamCallbacks,
} from "./delivery.js";
import {
  abandonLiveOptionChain,
  checkChainArguments,
  createLiveOptionChain,
  startLiveOptionChain,
  type LiveOptionChain,
  type ChainHost,
  type OptionChainOptions,
} from "./live-chain.js";
import type { InstrumentKey, InstrumentsArg, ParsedMessage } from "./protocol.js";
import { StreamState, type SubscriptionRegistry } from "./state.js";

export type {
  InboundStreamMessage,
  StreamCallback,
  StreamCallbacks,
  StreamEventCallback,
} from "./delivery.js";
export type { InstrumentKey, InstrumentsArg } from "./protocol.js";
export type { LiveOptionChain, OnUpdate, OptionChainOptions } from "./live-chain.js";
export { StreamState };

/**
 * Internal (the offline broker and tests): a stream's holder calls and seams. Not public API.
 * `chainClock` and `scriptMasterDispatcher` may be replaced; the dispatcher only before the
 * first script-master read.
 */
export interface StreamHooks {
  readonly registry: SubscriptionRegistry;
  readonly feeds: Map<object, ChainFeed>;
  readonly chains: ReadonlySet<LiveOptionChain>;
  chainAcquire(holder: object, keys: readonly string[]): void;
  chainRelease(holder: object, keys: Iterable<string>): void;
  /** Sees every parsed inbound message first; `false` drops it. */
  tap: ((parsed: ParsedMessage) => unknown) | null;
  /** The live chains' cooldown and close-timeout clock (default: the stream's clock). */
  chainClock: Clock;
  /** The dispatcher of the stream's script-master downloads (default: its own pool). */
  scriptMasterDispatcher: Dispatcher | undefined;
  /** The script-master transport, once created (null before and after the stream ends). */
  readonly scriptMasterTransport: HttpTransport | null;
  /** Called with the script-master file after each download, before it is read. */
  scriptMasterAfterDownload: ((file: string) => void | Promise<void>) | undefined;
}

const hooksOf = new WeakMap<TradeSmartStream, StreamHooks>();

/** Internal: the hooks of `stream`. */
export function streamHooks(stream: TradeSmartStream): StreamHooks {
  const hooks = hooksOf.get(stream);
  if (hooks === undefined) throw new TypeError("not a TradeSmartStream");
  return hooks;
}

/** Options of `new TradeSmartStream(clientId, accessToken, options)`. */
export interface StreamOptions extends StreamCallbacks {
  /** Default: `new ClientConfig()`; `fromClient` uses the client's. */
  config?: ClientConfig | ClientConfigInit | undefined;
}

/** Options of `TradeSmartStream.fromEnv()`. */
export interface StreamFromEnvOptions extends StreamOptions {
  /** Default `process.env`. */
  env?: NodeJS.ProcessEnv | undefined;
}

/** Options of `connect()`. */
export interface StreamConnectOptions {
  /** Milliseconds until `RequestTimeoutError`; default `(2 × wsAuthTimeout + 5) × 1000`. */
  timeoutMs?: number | undefined;
}

/** A snapshot value: wire text (a JSON number as its exact text), never a float. */
export type SnapshotValue =
  string | boolean | null | readonly SnapshotValue[] | { readonly [key: string]: SnapshotValue };

/** Internal: injected time and randomness (tests). Not part of the public API. */
export interface StreamInternals {
  clock?: Clock;
  random?: () => number;
  now?: () => Date;
}

const STREAM_INTERNALS: unique symbol = Symbol("tradesmart.streamInternals");

/** Internal (tests): `options` carrying injected time and randomness for the stream. */
export function withStreamInternals<T extends StreamOptions>(
  options: T,
  internals: StreamInternals,
): T {
  const copy = { ...options };
  Object.defineProperty(copy, STREAM_INTERNALS, { value: internals, enumerable: false });
  return copy;
}

function toConfig(config: ClientConfig | ClientConfigInit | undefined): ClientConfig {
  return config instanceof ClientConfig ? config : ClientConfig.create(config ?? {});
}

/**
 * The config of a stream made from `client` (sdk-behaviour 6.8): the client's resolved config when
 * none is passed; a passed config whose environment is not set takes the client's; one that sets
 * the other environment is a `ConfigurationError`. The passed config is validated first, so an
 * invalid `environment` value is the bad-value error, never the comparison's.
 */
function clientConfig(
  client: TradeSmart,
  config: ClientConfig | ClientConfigInit | undefined,
): ClientConfig {
  if (config === undefined) return client.config;
  // A raw `null` (plain JavaScript) is "not set", as `ClientConfig.create` reads it.
  const checked = toConfig(config);
  if (checked.environment === undefined) {
    return ClientConfig.create({ ...configInit(checked), environment: client.environment });
  }
  if (checked.environment !== client.environment) {
    throw new ConfigurationError(
      `the config's environment '${checked.environment}' differs from the client's ` +
        `'${client.environment}'; leave environment unset in the stream's config (or pass no ` +
        "config) and the stream takes the client's",
    );
  }
  return checked;
}

/** A wire value as snapshot text: a `JsonNumber` becomes its exact source text. */
function toSnapshotValue(value: unknown): SnapshotValue {
  if (value instanceof JsonNumber) return value.text;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map(toSnapshotValue);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toSnapshotValue(v)]),
    );
  }
  return null; // a JSON value is never anything else
}

/**
 * The TradeSmart WebSocket stream. Single-use: `connect()` once, `close()` when done.
 *
 * Callbacks (`onMessage`, `onTouchline`, `onDepth`, `onOrderUpdate`, `onPosition`, `onConnect`,
 * `onDisconnect`, `onReconnect`, `onError`) run one at a time in arrival order in one dispatch
 * loop; a returned Promise is awaited before the next. `onStateChange` runs out of band. A
 * callback that throws or rejects is logged and passed to `onError`; it never stops the stream.
 * `for await (const msg of stream)` yields the same messages (start iterating before
 * subscribing: messages are buffered only for an active consumer). `await stream.closed` waits
 * for the end: it resolves (never rejects) with null after `close()`, or with the terminal error.
 */
export class TradeSmartStream {
  readonly clientId: string;
  readonly config: ClientConfig;
  readonly #connection: StreamConnection;
  readonly #delivery: Delivery;
  readonly #clock: Clock;
  readonly #closed: Promise<Error | null>;
  #settleClosed: (value: Error | null) => void = () => undefined;
  #connectCalled = false;
  #afterClose: Promise<void> | null = null;
  /** `close()` was called: no new live chain. */
  #userClosed = false;
  readonly #now: () => Date;
  readonly #chains = new Set<LiveOptionChain>();
  readonly #chainHost: ChainHost;
  #chainClock: Clock;
  #scriptMasterDispatcher: Dispatcher | undefined = undefined;
  #scriptMaster: { transport: HttpTransport; ctx: InstrumentsContext } | null = null;
  /** The closing of the script-master pool, once begun (every caller waits for the same one). */
  #scriptMasterClosing: Promise<void> | null = null;
  #scriptMasterAfterDownload: ((file: string) => void | Promise<void>) | undefined = undefined;

  constructor(clientId: string, accessToken: string | AccessToken, options: StreamOptions = {}) {
    this.clientId = clientId;
    this.config = resolve(toConfig(options.config), { fromEnv: false });
    const internals = (options as { [STREAM_INTERNALS]?: StreamInternals })[STREAM_INTERNALS] ?? {};
    this.#clock = internals.clock ?? systemClock;
    this.#chainClock = this.#clock;
    this.#now = internals.now ?? ((): Date => new Date());
    this.#closed = new Promise<Error | null>((resolve) => {
      this.#settleClosed = resolve;
    });
    const log = makeLog(this.config.logger, "tradesmart.stream");
    announce(this.config);
    this.#delivery = new Delivery(this, options, this.config.streamBacklogLimit, log, this.#clock);
    const delivery = this.#delivery;
    const sink: StreamSink = {
      message: (parsed) => {
        delivery.message(parsed);
      },
      stateChange: (state) => {
        delivery.stateChange(state);
      },
      closed: (error) => {
        // A stream that ended drops its chains (no u needed) and its script-master pool.
        void this.#dropChains();
        void this.#closeScriptMaster().catch((closeError: unknown) => {
          log.error("stream script-master pool close failed", {
            logger: "tradesmart.stream",
            error: closeError instanceof Error ? closeError.name : typeof closeError,
          });
        });
        delivery.ended(error);
        // A terminal error: `closed` resolves once its messages and `onError` were delivered.
        if (error !== null) {
          void delivery.loopDone.then(() => {
            this.#settleClosed(error);
          });
        }
      },
    };
    this.#connection = new StreamConnection({
      clientId,
      accessToken,
      config: this.config,
      sink,
      clock: this.#clock,
      ...(internals.random === undefined ? {} : { random: internals.random }),
      ...(internals.now === undefined ? {} : { now: internals.now }),
    });
    const connection = this.#connection;
    const registry = connection.registry;
    this.#chainHost = {
      log,
      reportError: (error, name) => {
        delivery.callbackError(error, name);
      },
      acquire: (holder, keys) => {
        connection.chainAcquire(holder, keys);
      },
      release: (holder, keys) => {
        connection.chainRelease(holder, keys);
      },
      drop: (holder) => {
        connection.chainDrop(holder);
      },
      heldBy: (holder) => registry.heldBy(holder),
      isHeld: (key) => registry.clientHolds(key) || registry.chainHolders.has(key),
      snapshot: (key) => connection.snapshot(key),
      contractIndex: (exchange) => this.#contractIndex(exchange),
      now: () => this.#now(),
      clock: () => this.#chainClock,
      register: (chain, feed) => {
        this.#chains.add(chain);
        connection.chainFeeds.set(chain, feed);
      },
      unregister: (chain) => {
        this.#chains.delete(chain);
        connection.chainFeeds.delete(chain);
      },
    };
    const getClock = (): Clock => this.#chainClock;
    const setClock = (clock: Clock): void => {
      this.#chainClock = clock;
    };
    const getDispatcher = (): Dispatcher | undefined => this.#scriptMasterDispatcher;
    const setDispatcher = (dispatcher: Dispatcher | undefined): void => {
      this.#scriptMasterDispatcher = dispatcher;
    };
    const transport = (): HttpTransport | null => this.#scriptMaster?.transport ?? null;
    const getAfterDownload = (): ((file: string) => void | Promise<void>) | undefined =>
      this.#scriptMasterAfterDownload;
    const setAfterDownload = (hook: ((file: string) => void | Promise<void>) | undefined): void => {
      this.#scriptMasterAfterDownload = hook;
    };
    const chains = this.#chains;
    hooksOf.set(this, {
      registry,
      feeds: connection.chainFeeds,
      chains,
      chainAcquire: (holder, keys) => {
        connection.chainAcquire(holder, keys);
      },
      chainRelease: (holder, keys) => {
        connection.chainRelease(holder, keys);
      },
      get tap() {
        return connection.tap;
      },
      set tap(tap) {
        connection.tap = tap;
      },
      get chainClock() {
        return getClock();
      },
      set chainClock(clock) {
        setClock(clock);
      },
      get scriptMasterDispatcher() {
        return getDispatcher();
      },
      set scriptMasterDispatcher(dispatcher) {
        setDispatcher(dispatcher);
      },
      get scriptMasterTransport() {
        return transport();
      },
      get scriptMasterAfterDownload() {
        return getAfterDownload();
      },
      set scriptMasterAfterDownload(hook) {
        setAfterDownload(hook);
      },
    });
  }

  /**
   * Build a stream from the `TRADESMART_*` variables or the saved login, like
   * `TradeSmart.fromEnv()` (§6.4) but ignoring `TRADESMART_APP_KEY`: a stream cannot log in.
   */
  static fromEnv(options: StreamFromEnvOptions = {}): TradeSmartStream {
    const { env, ...rest } = options;
    // `TRADESMART_ENVIRONMENT` is read here only; the stream reads its environment's variables.
    const unresolved = toConfig(options.config);
    const config = resolve(unresolved, { fromEnv: true, env: env ?? process.env });
    const resolved = resolveFromEnv(env ?? process.env, {
      kind: "stream",
      environment: effective(config),
      source: sourceOf(unresolved, env ?? process.env),
      checkTokenExpiry: config.checkTokenExpiry,
    });
    if (resolved.token === null) {
      throw new ConfigurationError("No access token for the stream");
    }
    return new TradeSmartStream(resolved.clientId, resolved.token, { ...rest, config });
  }

  /**
   * Build a stream with a REST client's id, held token (an `AccessToken` keeps its expiry check)
   * and config (unless `options.config` is given). Nothing is sent; a client without a token or
   * with an expired `AccessToken` throws `AuthenticationError`.
   */
  static fromClient(client: TradeSmart, options: StreamOptions = {}): TradeSmartStream {
    callContext(client).bearer(); // AuthenticationError when missing or expired
    const token = client.accessToken;
    if (token === null) throw new TradeSmartError("the client has no access token");
    return new TradeSmartStream(client.clientId, token, {
      ...options,
      config: clientConfig(client, options.config),
    });
  }

  /** `"production"` or `"sandbox"`: where this stream connects. */
  get environment(): Environment {
    return effective(this.config);
  }

  get state(): StreamState {
    return this.#connection.state;
  }

  /** Successful reconnects; already incremented when the CONNECTED that follows is reported. */
  get reconnectCount(): number {
    return this.#connection.reconnectCount;
  }

  /** Heartbeat replies (`hk`) received over all connections. */
  get heartbeatAcks(): number {
    return this.#connection.heartbeatAcks;
  }

  /**
   * Resolves once the stream has ended: null after `close()`, else the terminal error (after its
   * messages and `onError` were delivered), or the error a failed `connect()` rejected with.
   * Never rejects.
   */
  get closed(): Promise<Error | null> {
    return this.#closed;
  }

  /**
   * The latest merged wire fields of one instrument (§9.3), JSON numbers as their exact text, or
   * null when unseen. The key is normalised like a subscription (`"nse|22"` finds `"NSE|22"`); a
   * list or an invalid key throws `RequestValidationError`.
   */
  snapshot(instrument: InstrumentKey): Readonly<Record<string, SnapshotValue>> | null {
    const fields = this.#connection.snapshot(instrument);
    if (fields === null) return null;
    return Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [key, toSnapshotValue(value)]),
    );
  }

  // --- lifecycle -------------------------------------------------------------------------------

  /**
   * Open the socket and authenticate (§9.1); resolves once CONNECTED. Rejects with the connect
   * error (never retried; the stream is then CLOSED and `closed` resolves with that error), or
   * with `RequestTimeoutError` after `timeoutMs` (the stream is then closed). Once per stream.
   */
  async connect(options: StreamConnectOptions = {}): Promise<void> {
    if (this.#connectCalled) {
      throw new TradeSmartError("connect() can only be called once per stream");
    }
    const ms = options.timeoutMs ?? (2 * this.config.wsAuthTimeout + 5) * 1000;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      throw new TypeError("timeoutMs must be a finite number >= 0");
    }
    this.#connectCalled = true;
    const attempt = this.#connection.connect();
    const timer = new AbortController();
    const timedOut = this.#clock.sleep(ms, timer.signal).then(
      () => true,
      () => false,
    );
    let late: boolean;
    try {
      late = await Promise.race([attempt.then(() => false), timedOut]);
    } catch (error) {
      if (error instanceof Error) this.#settleClosed(error); // not a user close (ruling 2)
      throw error;
    } finally {
      timer.abort();
    }
    if (late) {
      const error = new RequestTimeoutError(`Stream did not connect within ${String(ms / 1000)}s`);
      this.#settleClosed(error);
      await this.close();
      throw error;
    }
    if (this.state !== StreamState.CONNECTED) {
      throw new TradeSmartError("stream was closed before it connected");
    }
  }

  /**
   * Stop the stream; idempotent. From now on no message reaches a callback (the skipped ones are
   * counted in one DEBUG line; `onDisconnect` still pairs an earlier `onConnect`); an iterator
   * still yields the messages already received, then ends. The socket closes with a bounded
   * handshake; the dispatch loop and running async `onStateChange` calls get `CLOSE_TIMEOUT`
   * (2 s) to finish, then are abandoned with a WARNING. Called from inside a callback (or work it
   * started), it returns without waiting for the callbacks (it would wait for itself).
   */
  async close(): Promise<void> {
    this.#userClosed = true;
    // Live chains are dropped at once, without sending u (the socket is closing anyway).
    const chains = this.#dropChains();
    this.#delivery.stop();
    await this.#connection.close();
    await this.#closeScriptMaster();
    await chains; // their async onUpdate calls get at most CLOSE_TIMEOUT
    this.#afterClose ??= this.#delivery.afterClose().then(() => {
      this.#settleClosed(this.#connection.terminalError);
    });
    if (insideCallbackOf(this)) return;
    await this.#afterClose;
  }

  /** `await using stream = ...` closes the stream at the end of the block. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** Iterate the delivered messages; a terminal error is thrown after the messages before it. */
  [Symbol.asyncIterator](): AsyncIterator<InboundStreamMessage, undefined> {
    return this.#delivery.iterator();
  }

  // --- subscriptions (§9.4) --------------------------------------------------------------------

  subscribeTouchline(instruments: InstrumentsArg): Promise<void> {
    return this.#connection.subscribeTouchline(instruments);
  }

  unsubscribeTouchline(instruments: InstrumentsArg): Promise<void> {
    return this.#connection.unsubscribeTouchline(instruments);
  }

  subscribeDepth(instruments: InstrumentsArg): Promise<void> {
    return this.#connection.subscribeDepth(instruments);
  }

  unsubscribeDepth(instruments: InstrumentsArg): Promise<void> {
    return this.#connection.unsubscribeDepth(instruments);
  }

  subscribeOrders(): Promise<void> {
    return this.#connection.subscribeOrders();
  }

  unsubscribeOrders(): Promise<void> {
    return this.#connection.unsubscribeOrders();
  }

  subscribePositions(): Promise<void> {
    return this.#connection.subscribePositions();
  }

  unsubscribePositions(): Promise<void> {
    return this.#connection.unsubscribePositions();
  }

  // --- live option chain (§9.9) ------------------------------------------------------------------

  /**
   * Watch one option series live: a chain fed by touchline ticks, with no REST calls.
   *
   * The contracts come from the script master of `exchange` (`NFO`, `BFO`, `MCX`, `CDS`, `BCD`):
   * the option rows whose `Symbol` is `symbol` as filed (`NIFTY`, `BANKNIFTY`; on BFO the common
   * name, `SENSEX`, or the code in the file, `BSXOPT`) and whose expiry is `options.expiry` (a `Date`, read by its IST
   * calendar day; default: the nearest one not yet past its close). The window is `count` (1 to
   * 50, default 25) listed strikes at or below the centre and `count` above it, each with CE and
   * PE. The centre is `strike`, or without one the `underlying`'s price (an instrument key such
   * as `"NSE|26000"`): its known price when the client or another chain already holds the
   * underlying (the first window is then in place when this resolves), else the price of its
   * first acknowledgement or tick; until then the chain is empty. `autoRecenter` follows the
   * underlying (2 listed strikes away, at most once per 5 s). A chain created with `underlying`
   * holds that key until it is closed.
   *
   * Rejects with `RangeError` for bad arguments (before anything is downloaded) or when no
   * contract matches (before anything is subscribed), `TypeError` for an `onUpdate` that is not a
   * function, the script-master download error, `SubscriptionLimitError` (nothing subscribed)
   * over the 1000-subscription limit, and `TradeSmartError` once the stream is closed (or
   * `close()` was called). `onUpdate` runs in the receive path; its throws and rejections, and a
   * first window or automatic recentre refused by the limit (the chain keeps its old window), are
   * logged and passed to `onError`. Closing the stream closes its chains.
   */
  async optionChain(
    exchange: OpenEnum<Exchange>,
    symbol: string,
    options: OptionChainOptions = {},
  ): Promise<LiveOptionChain> {
    const args = checkChainArguments(exchange, symbol, options);
    let index: ContractIndex;
    try {
      index = await this.#contractIndex(args.exchange);
    } catch (error) {
      this.#ensureChainsAllowed(); // closed meanwhile: that is the error to report
      throw error;
    }
    this.#ensureChainsAllowed();
    const { expiry, contracts } = seriesContracts(
      index,
      args.exchange,
      args.symbol,
      args.expiry,
      this.#now(),
    );
    const chain = createLiveOptionChain(this.#chainHost, {
      exchange: args.exchange,
      symbol: args.symbol,
      expiry,
      contracts,
      count: args.count,
      underlying: args.underlying,
      autoRecenter: args.autoRecenter,
      onUpdate: args.onUpdate,
    });
    await startLiveOptionChain(chain, args.strike);
    return chain;
  }

  #ensureChainsAllowed(): void {
    if (this.#userClosed || this.state === StreamState.CLOSED) {
      throw new TradeSmartError("stream is closed; create a new stream");
    }
  }

  /**
   * The script master of `exchange` through the shared download, refresh and cache (§8), with the
   * stream's own HTTP pool (created on first use, closed with the stream) and the same
   * instruments folder as a client.
   */
  #contractIndex(exchange: string): Promise<ContractIndex> {
    this.#ensureChainsAllowed();
    if (this.#scriptMaster === null) {
      const transport = new HttpTransport(this.config, this.#scriptMasterDispatcher);
      const ctx: InstrumentsContext = {
        ...createInstrumentsContext(
          this.config,
          transport,
          makeLog(this.config.logger, "tradesmart.instruments"),
          () => this.#userClosed || this.state === StreamState.CLOSED || transport.isClosed(),
        ),
        now: this.#now,
        afterDownload: async (file: string): Promise<void> => {
          await this.#scriptMasterAfterDownload?.(file);
        },
      };
      this.#scriptMaster = { transport, ctx };
    }
    return getContractIndex(this.#scriptMaster.ctx, exchange);
  }

  /** Drop every live chain without sending `u`; resolves once their callbacks settled (bounded). */
  #dropChains(): Promise<void> {
    const chains = [...this.#chains];
    return Promise.all(chains.map((chain) => abandonLiveOptionChain(chain))).then(() => undefined);
  }

  /** Close the script-master pool; every caller gets the same closing (settled once it is closed). */
  #closeScriptMaster(): Promise<void> {
    const scriptMaster = this.#scriptMaster;
    this.#scriptMaster = null;
    if (scriptMaster !== null) this.#scriptMasterClosing = scriptMaster.transport.close();
    return this.#scriptMasterClosing ?? Promise.resolve();
  }

  toString(): string {
    return `TradeSmartStream(client_id=${this.clientId}, environment=${this.environment}, state=${this.state})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
