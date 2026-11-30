// The live option chain on the stream (sdk-behaviour.md §9.9; Python: stream/live_chain.py). Its
// contracts come from the script master (lib/chain-window.ts), its values from the stream's merged
// touchline snapshots; building, reading, recentring, ticking and closing a chain make no REST
// request. The chain is a holder of its keys on the stream (§9.4): it subscribes only keys no one
// held and unsubscribes only keys it held last.
//
// Concurrency (one thread; as Python's `_op_lock`): the connection calls the chain's feed
// synchronously for every touchline message of a key the chain holds; the feed never waits. Window
// changes (the first window, an explicit `recenter()` with its script-master read, an automatic
// recentre) and `close()`'s release run one at a time in the chain's operation queue. Each move
// itself is one synchronous step: hold the new keys (throws, changing nothing, over the limit),
// commit the window, release the rest. Queued operations re-check that the chain is open; closing
// the stream drops the chain at once, without the queue. What the chain holds is always read back
// from the stream's registry.
import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";
import type { Decimal } from "decimal.js";
import { ChainSnapshot, type OptionChainSnapshot } from "../endpoints/derived.js";
import { MAX_OPTION_CHAIN_COUNT } from "../endpoints/market.js";
import type { PriceInput } from "../endpoints/orders.js";
import type { Exchange } from "../enums.js";
import { SubscriptionLimitError, TradeSmartError } from "../errors.js";
import type { ContractIndex } from "../instruments/cache.js";
import {
  listedStrikes,
  nearestIndex,
  recenterTarget,
  selectWindow,
  seriesContracts,
  type ChainContract,
} from "../lib/chain-window.js";
import { D, Decimal as DecimalClass, decimalFromText } from "../lib/decimal.js";
import { parsePrice, parseStreamPrice } from "../lib/fieldtypes.js";
import type { Logger } from "../lib/log.js";
import { EXPIRY_CLOSE } from "../lib/option-contracts.js";
import type { Clock } from "../lib/ratelimit.js";
import type { ChainRow } from "../models/generated/analytics.js";
import type { OpenEnum } from "../models/base.js";
import { CLOSE_TIMEOUT_MS, type ChainFeed } from "./connection.js";
import { toScripKey, type InstrumentKey } from "./protocol.js";

/** Milliseconds between two automatic window changes, from the start of the previous try. */
export const RECENTER_COOLDOWN_MS = 5000;

/** The default `count` of `optionChain()`. */
const DEFAULT_COUNT = 25;

/** `onUpdate(chain, row)`: a plain function runs inline; a returned Promise is not awaited. */
export type OnUpdate = (chain: LiveOptionChain, row: ChainRow) => void | Promise<void>;

/** Options of `stream.optionChain(exchange, symbol, options)` (§9.9). */
export interface OptionChainOptions {
  /** The series; read by its IST calendar day. Default: the nearest expiry not yet past its close. */
  expiry?: Date | null | undefined;
  /** The centre; default: the underlying's price once known (needs `underlying`). */
  strike?: PriceInput | null | undefined;
  /** Listed strikes on each side of the centre, 1 to 50; default 25. */
  count?: number | undefined;
  /** The underlying's instrument key, e.g. `"NSE|26000"`; held for the chain's whole life. */
  underlying?: InstrumentKey | null | undefined;
  /** Follow the underlying (2 listed strikes away, at most once per 5 s); needs `underlying`. */
  autoRecenter?: boolean | undefined;
  /** Called after a touchline message of one of the window's contracts. */
  onUpdate?: OnUpdate | null | undefined;
}

/** What a chain needs from its stream; not part of the public API. */
export interface ChainHost {
  readonly log: Logger;
  /** Pass an error of the receive path (already logged) to the stream's `onError`, in order. */
  reportError(error: unknown, name: string): void;
  /** Hold `keys` for `holder` (`t` for unheld keys); throws, changing nothing, over the limit. */
  acquire(holder: object, keys: readonly string[]): void;
  /** Let go of `keys` (`u` for keys held last). */
  release(holder: object, keys: Iterable<string>): void;
  /** The stream is ending: drop the holder's keys without sending anything. */
  drop(holder: object): void;
  heldBy(holder: object): Set<string>;
  /** Some holder (the client or a chain) holds `key`. */
  isHeld(key: string): boolean;
  /** The merged wire fields of `key`, or null when unseen. */
  snapshot(key: string): Readonly<Record<string, unknown>> | null;
  /** The script master of `exchange` (shared download, refresh and cache); rejects once closed. */
  contractIndex(exchange: string): Promise<ContractIndex>;
  now(): Date;
  /** The cooldown and close-timeout clock. */
  clock(): Clock;
  register(chain: LiveOptionChain, feed: ChainFeed): void;
  unregister(chain: LiveOptionChain): void;
}

/** The checked arguments of `optionChain()`. */
export interface ChainArguments {
  readonly exchange: string;
  readonly symbol: string;
  readonly expiry: Date | null;
  readonly strike: Decimal | null;
  readonly count: number;
  readonly underlying: string | null;
  readonly autoRecenter: boolean;
  readonly onUpdate: OnUpdate | null;
}

/** One key's merged values and the receive time (ms) of its last touchline message, if any. */
interface Fed {
  readonly values: Readonly<Record<string, unknown>>;
  readonly at: number | null;
}

/** A key nothing was fed for: no values, no time. */
const NOT_FED: Fed = Object.freeze({ values: Object.freeze({}), at: null });

/** Code running inside a chain's `onUpdate` (or work it started): which chain. */
const callbackOwner = new AsyncLocalStorage<LiveOptionChain>();

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** A stream price field (the ATO placeholder is null); unusable text is null. */
function streamPrice(value: unknown): Decimal | null {
  try {
    return parseStreamPrice(value);
  } catch {
    return null;
  }
}

/** A stream volume / open-interest field; unusable text is null. */
function amount(value: unknown): Decimal | null {
  try {
    return parsePrice(value);
  } catch {
    return null;
  }
}

/** A strike as a finite Decimal, else null. */
function strikeOf(value: unknown): Decimal | null {
  if (DecimalClass.isDecimal(value)) return value.isFinite() ? new D(value) : null;
  if (typeof value === "string") return decimalFromText(value);
  if (typeof value === "number")
    return Number.isFinite(value) ? decimalFromText(String(value)) : null;
  return null;
}

function toStrike(value: unknown): Decimal {
  const strike = strikeOf(value);
  if (strike === null) throw new RangeError("strike must be a finite number");
  return strike;
}

/**
 * The factory's checks (§9.9): a `RangeError` (the contract's `ValueError`) or, for `onUpdate`,
 * a `TypeError`, before anything is downloaded or subscribed.
 */
export function checkChainArguments(
  exchange: OpenEnum<Exchange>,
  symbol: string,
  options: OptionChainOptions,
): ChainArguments {
  const code = typeof exchange === "string" ? exchange.trim().toUpperCase() : "";
  if (!Object.hasOwn(EXPIRY_CLOSE, code)) {
    throw new RangeError(
      `exchange has no options in the script master; use one of ${Object.keys(EXPIRY_CLOSE).sort().join(", ")}`,
    );
  }
  if (typeof symbol !== "string" || symbol.trim() === "") {
    throw new RangeError("symbol must be a non-empty string");
  }
  const count: unknown = options.count ?? DEFAULT_COUNT;
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > MAX_OPTION_CHAIN_COUNT
  ) {
    throw new RangeError(
      `count must be a whole number from 1 to ${String(MAX_OPTION_CHAIN_COUNT)}`,
    );
  }
  const autoRecenter = options.autoRecenter === true;
  const given = options.underlying ?? null;
  if (autoRecenter && given === null) throw new RangeError("autoRecenter needs underlying");
  const rawStrike = options.strike ?? null;
  if (rawStrike === null && given === null) {
    throw new RangeError("give strike, underlying or both");
  }
  const rawExpiry: unknown = options.expiry ?? null;
  let expiry: Date | null = null;
  if (rawExpiry !== null) {
    if (!(rawExpiry instanceof Date) || Number.isNaN(rawExpiry.getTime())) {
      throw new RangeError("expiry must be a valid Date or null");
    }
    expiry = new Date(rawExpiry.getTime());
  }
  const strike = rawStrike === null ? null : toStrike(rawStrike);
  let underlying: string | null = null;
  if (given !== null) {
    try {
      underlying = toScripKey(given);
    } catch {
      throw new RangeError("underlying must be one instrument key, e.g. 'NSE|26000'");
    }
  }
  const onUpdate: unknown = options.onUpdate ?? null;
  if (onUpdate !== null && typeof onUpdate !== "function") {
    throw new TypeError("onUpdate must be a function");
  }
  return {
    exchange: code,
    symbol: symbol.trim().toUpperCase(),
    expiry,
    strike,
    count,
    underlying,
    autoRecenter,
    onUpdate: onUpdate as OnUpdate | null,
  };
}

/** What a chain is built from; not part of the public API. */
export interface ChainInit {
  readonly exchange: string;
  readonly symbol: string;
  /** The series' day at 00:00 UTC. */
  readonly expiry: Date;
  /** Sorted by strike, then CE before PE. */
  readonly contracts: readonly ChainContract[];
  readonly count: number;
  readonly underlying: string | null;
  readonly autoRecenter: boolean;
  readonly onUpdate: OnUpdate | null;
}

/**
 * One option series watched live on a `TradeSmartStream` (`await stream.optionChain(...)`).
 *
 * `rows()` and `snapshot()` read the merged values the chain was fed (touchline and depth
 * messages), each row's values and `updatedAt` from the same tick; no REST request is sent, ever. `recenter()` moves the window (new contracts are subscribed before the dropped ones
 * are released), and with `autoRecenter` the chain follows its underlying. `close()` (or the end
 * of an `await using` block) releases every key the chain holds and stops its callbacks; closing
 * the stream closes its chains. A closed chain still reads its last values.
 *
 * `onUpdate(chain, row)` runs in the stream's receive path after a touchline message of one of
 * the window's contracts: a plain function inline (keep it short); a returned Promise is not
 * awaited. A throw or rejection is logged on the `tradesmart.stream` logger and passed to the
 * stream's `onError`, as is a first window or automatic recentre refused by the subscription limit.
 */
// Module-private access to the chain's internals (set in the class's static block), so the
// constructor, the start and the abandon are not part of the public type.
let construct!: (host: ChainHost, init: ChainInit) => LiveOptionChain;
let startChain!: (chain: LiveOptionChain, strike: Decimal | null) => Promise<void>;
let abandonChain!: (chain: LiveOptionChain) => Promise<void>;

/** Internal (the stream's factory): a new chain, not yet started. */
export function createLiveOptionChain(host: ChainHost, init: ChainInit): LiveOptionChain {
  return construct(host, init);
}

/** Internal (the stream's factory): register the chain and hold its first window. */
export function startLiveOptionChain(
  chain: LiveOptionChain,
  strike: Decimal | null,
): Promise<void> {
  return startChain(chain, strike);
}

/** Internal (the stream ending): drop the chain without sending `u`. */
export function abandonLiveOptionChain(chain: LiveOptionChain): Promise<void> {
  return abandonChain(chain);
}

export class LiveOptionChain {
  readonly exchange: string;
  /** The script master's `Symbol` of the series (trimmed, upper case). */
  readonly symbol: string;
  readonly #expiry: number;
  readonly #host: ChainHost;
  readonly #count: number;
  readonly #underlying: string | null;
  readonly #auto: boolean;
  readonly #onUpdate: OnUpdate | null;
  #series: readonly ChainContract[];
  #seriesKeys: ReadonlySet<string>;
  #listed: readonly Decimal[];
  // The window (changed only once its keys are held).
  #centre: Decimal | null = null;
  #strikes: readonly Decimal[] = Object.freeze([]);
  #contracts: readonly ChainContract[] = [];
  #byKey = new Map<string, ChainContract>();
  /**
   * Per series key: its merged values and the receive time (ms) of its last touchline message
   * (null: values the stream had when the chain acquired the key, or from a depth message), set
   * together right after the stream merged them. A row reads only this, never the stream, so a
   * read while a tick is received (another chain's inline `onUpdate`) never pairs one tick's
   * values with another tick's time. Removed when a window move releases the key (acquired again,
   * it starts anew); a closed chain keeps its last ones.
   */
  readonly #fed = new Map<string, Fed>();
  /** Chain clock time when the last automatic window change was tried. */
  #lastTry: number | null = null;
  /** Running async `onUpdate` calls (each settles, never rejects). */
  readonly #callbacks = new Set<Promise<void>>();
  /** The operation queue: window changes and close()'s release, one at a time. */
  #ops: Promise<void> = Promise.resolve();
  /** An automatic window change is queued and has not run yet. */
  #autoQueued = false;
  #closed = false;
  #closing: Promise<void> | null = null;

  static {
    construct = (host, init) => new LiveOptionChain(host, init);
    startChain = (chain, strike) => chain.#start(strike);
    abandonChain = (chain) => chain.#abandon();
  }

  /** Use `stream.optionChain()`. */
  private constructor(host: ChainHost, init: ChainInit) {
    this.#host = host;
    this.exchange = init.exchange;
    this.symbol = init.symbol;
    this.#expiry = init.expiry.getTime();
    this.#count = init.count;
    this.#underlying = init.underlying;
    this.#auto = init.autoRecenter;
    this.#onUpdate = init.onUpdate;
    this.#series = init.contracts;
    this.#seriesKeys = new Set(init.contracts.map((c) => c.key));
    this.#listed = listedStrikes(init.contracts.map((c) => c.strike));
  }

  // --- read-only attributes ----------------------------------------------------------------------

  /** The series' expiry day (00:00 UTC of that IST calendar day). */
  get expiry(): Date {
    return new Date(this.#expiry);
  }

  /** The pivot: the listed strike nearest to the requested centre (null until known). */
  get centre(): Decimal | null {
    return this.#centre;
  }

  /** The window's strikes, ascending (empty until the first window). */
  get strikes(): readonly Decimal[] {
    return this.#strikes;
  }

  get closed(): boolean {
    return this.#closed;
  }

  // --- reading -----------------------------------------------------------------------------------

  /** The window's rows, sorted by strike then CE before PE (values null until known). */
  rows(): readonly ChainRow[] {
    return Object.freeze(this.#contracts.map((contract) => this.#row(contract)));
  }

  /**
   * An `OptionChainSnapshot` of the current values (`fetchedAt`: the read time). Contracts with no
   * stream value yet are named in `missing` (by trading symbol, else token) instead of `rows`.
   */
  snapshot(): OptionChainSnapshot {
    const rows: ChainRow[] = [];
    const missing: string[] = [];
    for (const contract of this.#contracts) {
      const fed = this.#fed.get(contract.key);
      if (fed === undefined) missing.push(contract.tradingsymbol || contract.token);
      else rows.push(this.#row(contract, fed));
    }
    return new ChainSnapshot(this.exchange, this.symbol, this.#host.now(), rows, missing);
  }

  #row(contract: ChainContract, given?: Fed): ChainRow {
    const { values, at } = given ?? this.#fed.get(contract.key) ?? NOT_FED;
    return Object.freeze({
      strike: contract.strike,
      optionType: contract.optionType,
      tradingsymbol: contract.tradingsymbol,
      token: contract.token,
      lastPrice: streamPrice(values["lp"]),
      openInterest: amount(values["oi"]),
      volume: amount(values["v"]),
      close: streamPrice(values["c"]),
      bid: streamPrice(values["bp1"]),
      ask: streamPrice(values["sp1"]),
      previousOpenInterest: amount(values["poi"]),
      updatedAt: at === null ? null : new Date(at),
    });
  }

  // --- recentre ----------------------------------------------------------------------------------

  /**
   * Move the window to `strike` (its nearest listed strike becomes the centre). It first reads the
   * current script master (the same download, refresh and cache as the chain's creation) for the
   * chain's exchange, symbol and expiry, so strikes listed since then are used; automatic
   * recentres never download. New contracts are subscribed first, dropped ones released after;
   * contracts in both windows keep their values. Rejects, leaving the chain unchanged: a
   * `RangeError` for a bad strike or when the expiry is no longer listed, the script-master
   * download error, `SubscriptionLimitError` over the subscription limit, and `TradeSmartError`
   * once the chain (or its stream) is closed.
   */
  async recenter(strike: PriceInput): Promise<void> {
    const centre = toStrike(strike); // a bad strike is refused at once, not queued
    await this.#serial(() => this.#recenter(centre));
  }

  /** Run `op` after every operation queued before it (the chain's lock). */
  #serial<T>(op: () => T | Promise<T>): Promise<T> {
    const run = this.#ops.then(op);
    this.#ops = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #recenter(centre: Decimal): Promise<void> {
    this.#ensureOpen();
    let index: ContractIndex;
    try {
      index = await this.#host.contractIndex(this.exchange);
    } catch (error) {
      this.#ensureOpen(); // closed meanwhile: that is the error to report
      throw error;
    }
    this.#ensureOpen();
    const { contracts } = seriesContracts(
      index,
      this.exchange,
      this.symbol,
      new Date(this.#expiry),
      this.#host.now(),
    );
    this.#moveTo(centre, contracts);
  }

  #ensureOpen(): void {
    if (this.#closed) throw new TradeSmartError("live option chain is closed");
  }

  /**
   * Hold the window around `centre`, commit it, release the rest, in one synchronous step.
   * `series` (a freshly read contract list) replaces the chain's list once the new window's keys
   * are held; until then nothing of the chain changes.
   */
  #moveTo(centre: Decimal, series?: readonly ChainContract[]): void {
    const all = series ?? this.#series;
    const listed = series === undefined ? this.#listed : listedStrikes(all.map((c) => c.strike));
    const strikes = selectWindow(listed, centre, this.#count);
    const pivot = listed[nearestIndex(listed, centre)] ?? null;
    const contracts = all.filter((c) => strikes.some((s) => s.eq(c.strike)));
    const target = new Set(contracts.map((c) => c.key));
    if (this.#underlying !== null) target.add(this.#underlying);
    const held = this.#host.heldBy(this);
    const acquired = [...target].filter((key) => !held.has(key));
    // Throws SubscriptionLimitError (nothing registered or sent) or TradeSmartError.
    this.#host.acquire(this, acquired);
    // The values the stream has for the new keys (a key held before by the client or another
    // chain gets no new acknowledgement); their messages are fed from now on.
    for (const key of acquired) if (key !== this.#underlying) this.#merged(key);
    if (series !== undefined) {
      this.#series = all;
      this.#seriesKeys = new Set(all.map((c) => c.key));
      this.#listed = listed;
    }
    this.#centre = pivot;
    this.#strikes = Object.freeze([...strikes]);
    this.#contracts = contracts;
    this.#byKey = new Map(contracts.map((c) => [c.key, c]));
    const drop = [...this.#host.heldBy(this)].filter((key) => !target.has(key)).sort();
    this.#host.release(this, drop);
    for (const key of drop) this.#fed.delete(key); // their feed has ended: acquired again, anew
  }

  /**
   * The factory: register with the stream and hold the first window, or only the
   * underlying. A `strike`-less chain uses a price the stream already has only when some holder
   * held the underlying before this chain did (it gets no new acknowledgement then); otherwise it
   * waits for the fresh acknowledgement, since the snapshot of a key released earlier can be
   * stale; that first window (if due) is in place when this resolves. Rejects (the chain closed,
   * nothing held) when the first window cannot be held, and with `TradeSmartError` when the chain
   * (or its stream) was closed meanwhile.
   */
  async #start(strike: Decimal | null): Promise<void> {
    this.#host.register(this, (message, key, touchline) => {
      if (touchline) this.#feed(message, key);
      else if (!this.#closed && this.#seriesKeys.has(key)) this.#merged(key);
    });
    try {
      await this.#serial(() => {
        this.#ensureOpen();
        if (strike !== null) {
          this.#moveTo(strike);
        } else if (this.#underlying !== null) {
          const known = this.#host.isHeld(this.#underlying);
          this.#host.acquire(this, [this.#underlying]);
          if (known) this.#underlyingMoved();
        }
      });
      await this.#ops; // the first window from a known price, if one was queued
      this.#ensureOpen();
    } catch (error) {
      this.#stop();
      this.#host.release(this, this.#host.heldBy(this));
      throw error;
    }
  }

  // --- receive path (the socket handler; never waits) ---------------------------------------------

  /** A touchline message (`tk` / `tf`) of a key this chain holds. */
  #feed(_message: unknown, key: string): void {
    if (this.#closed) return;
    try {
      if (this.#seriesKeys.has(key)) {
        const values = this.#host.snapshot(key) ?? {};
        this.#fed.set(key, Object.freeze({ values, at: this.#host.now().getTime() }));
        const contract = this.#byKey.get(key);
        if (contract !== undefined) this.#notify(this.#row(contract));
      }
      if (key === this.#underlying) this.#underlyingMoved();
    } catch (error) {
      this.#host.log.error(`live option chain ${this.exchange} ${this.symbol}: update failed`, {
        logger: "tradesmart.stream",
        error: errorName(error),
      });
    }
  }

  /** The stream's merged values of `key`, with the key's last touchline time (or none). */
  #merged(key: string): void {
    const values = this.#host.snapshot(key);
    if (values === null) return;
    this.#fed.set(key, Object.freeze({ values, at: this.#fed.get(key)?.at ?? null }));
  }

  #notify(row: ChainRow): void {
    const callback = this.#onUpdate;
    if (callback === null) return;
    const host = this.#host;
    const failed = (error: unknown): void => {
      host.log.error("live option chain onUpdate callback raised", {
        logger: "tradesmart.stream",
        error: errorName(error),
      });
      host.reportError(error, "onUpdate"); // to the stream's onError, as a throwing callback's
    };
    let result: unknown;
    try {
      result = callbackOwner.run(this, () => callback(this, row));
    } catch (error) {
      failed(error);
      return;
    }
    if (!isThenable(result)) return;
    const task: Promise<void> = Promise.resolve(result).then(() => undefined, failed);
    this.#callbacks.add(task);
    void task.then(() => this.#callbacks.delete(task));
  }

  /** The underlying's last price; null while unknown or not positive (e.g. `0.00`). */
  #underlyingPrice(): Decimal | null {
    if (this.#underlying === null) return null;
    const values = this.#host.snapshot(this.#underlying);
    const price = values === null ? null : streamPrice(values["lp"]);
    return price !== null && price.gt(0) ? price : null;
  }

  /**
   * Queue the first window or an automatic recentre, if one is due: at most one try per
   * `RECENTER_COOLDOWN_MS` (from the start of the previous try, refused or not), one queued at a
   * time (it reads the latest price itself when it runs).
   */
  #underlyingMoved(): void {
    if (this.#autoQueued) return;
    const price = this.#underlyingPrice();
    if (price === null) return;
    if (
      this.#centre !== null &&
      (!this.#auto || recenterTarget(this.#listed, this.#centre, price) === null)
    ) {
      return; // a window already, and no automatic recentre due
    }
    const now = this.#host.clock().now();
    if (this.#lastTry !== null && now - this.#lastTry < RECENTER_COOLDOWN_MS) return;
    this.#lastTry = now;
    this.#autoQueued = true;
    void this.#serial(() => {
      this.#autoQueued = false;
      this.#automaticMove();
    });
  }

  /**
   * The first window or an automatic recentre, from the price and window as they are now (after
   * any change queued before it). Nothing is raised into the stream: a refusal by the limit is
   * logged at WARNING, passed to the stream's `onError`, and the old window kept.
   */
  #automaticMove(): void {
    if (this.#closed) return;
    const price = this.#underlyingPrice();
    if (price === null) return;
    let target: Decimal | null = price;
    if (this.#centre !== null) {
      target = this.#auto ? recenterTarget(this.#listed, this.#centre, price) : null;
      if (target === null) return;
    }
    const log = this.#host.log;
    try {
      this.#moveTo(target);
    } catch (error) {
      const where = `live option chain ${this.exchange} ${this.symbol}`;
      if (error instanceof SubscriptionLimitError) {
        log.warn(`${where}: window not moved (old window kept): ${error.message}`);
        this.#host.reportError(error, "live option chain");
      } else if (error instanceof TradeSmartError) {
        log.debug(`${where}: ${error.message}`); // the stream closed meanwhile
      } else {
        log.error(`${where}: recentre failed`, {
          logger: "tradesmart.stream",
          error: errorName(error),
        });
      }
    }
  }

  // --- close -------------------------------------------------------------------------------------

  /**
   * Release every key the chain holds and stop its callbacks. Idempotent. The chain stops at once
   * (no more `onUpdate`; queued automatic moves do nothing); the keys are released after the
   * window change in progress, if any (an explicit `recenter()` still reading the script master
   * then rejects with `TradeSmartError`). Running async `onUpdate` calls get at most
   * `CLOSE_TIMEOUT` (2 s) to settle (not waited for when called from inside one).
   */
  close(): Promise<void> {
    if (this.#closing === null) {
      let release: Promise<void> = Promise.resolve();
      if (!this.#closed) {
        this.#stop();
        release = this.#serial(() => {
          this.#host.release(this, [...this.#host.heldBy(this)].sort());
        });
      }
      this.#closing = Promise.all([release, this.#settle()]).then(() => undefined);
    }
    return this.#closing;
  }

  /**
   * The stream is ending. Stop at once and drop the holdings without sending `u` (the
   * socket is closing); resolves once the running async `onUpdate` calls settled (bounded).
   */
  #abandon(): Promise<void> {
    if (!this.#closed) {
      this.#stop();
      this.#host.drop(this);
    }
    this.#closing ??= this.#settle();
    return this.#closing;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** Mark closed and unregister the feed. */
  #stop(): void {
    this.#closed = true;
    this.#host.unregister(this);
  }

  /** Wait for the running async `onUpdate` calls, at most `CLOSE_TIMEOUT_MS`. */
  async #settle(): Promise<void> {
    if (callbackOwner.getStore() === this) return; // it would wait for itself
    const pending = [...this.#callbacks];
    if (pending.length === 0) return;
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled(pending),
        this.#host
          .clock()
          .sleep(CLOSE_TIMEOUT_MS, timer.signal)
          .catch(() => undefined),
      ]);
    } finally {
      timer.abort();
    }
  }

  toString(): string {
    const expiry = new Date(this.#expiry).toISOString().slice(0, 10);
    const centre = this.#centre === null ? "null" : this.#centre.toFixed();
    return `LiveOptionChain(exchange=${this.exchange}, symbol=${this.symbol}, expiry=${expiry}, centre=${centre}, closed=${String(this.#closed)})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
