// Stream state without I/O (sdk-behaviour.md §9.3, §9.4, §9.6): the state machine, the
// subscription registry and the snapshot cache.
import { SubscriptionLimitError } from "../errors.js";
import { JsonNumber } from "../lib/json.js";
import { StreamState } from "../models/generated/enums.js";
import {
  depthMessage,
  orderUpdatesMessage,
  positionUpdatesMessage,
  touchlineMessage,
  type OutboundMessage,
} from "./protocol.js";

export { StreamState };

/** Subscriptions per connection: distinct touchline keys plus distinct depth keys (§9.4). */
export const MAX_SUBSCRIPTIONS = 1000;

/**
 * The connection state (§9.6): `DISCONNECTED → CONNECTING → AUTHENTICATING → CONNECTED`, on loss
 * `CONNECTED → RECONNECTING → CONNECTED`, and `CLOSED`, which is terminal. Each transition is
 * reported once to `onChange`; a repeat of the current state and anything after CLOSED are ignored.
 */
export class StateMachine {
  #state: StreamState = StreamState.DISCONNECTED;

  constructor(private readonly onChange: (state: StreamState) => void) {}

  get state(): StreamState {
    return this.#state;
  }

  /** Move to `next`; true when that was a transition (and it was reported). */
  transition(next: StreamState): boolean {
    if (this.#state === next || this.#state === StreamState.CLOSED) return false;
    this.#state = next;
    this.onChange(next);
    return true;
  }
}

/**
 * What is subscribed, so a (re)connect can restore it (§9.4).
 *
 * Touchline keys have holders: the client itself (`clientTouchline`, one holder however often it
 * subscribes) and each live option chain (`chainHolders`: key → the chains holding it; a key no
 * chain holds has no entry). The replay and the limit use `touchline`, the union of every
 * holder's keys, each key counted once (§9.4, §9.9).
 */
export class SubscriptionRegistry {
  readonly clientTouchline = new Set<string>();
  readonly chainHolders = new Map<string, Set<object>>();
  readonly depth = new Set<string>();
  orders = false;
  positions = false;

  /** Every held touchline key (a new set: the client's keys and every chain's). */
  get touchline(): Set<string> {
    return new Set([...this.clientTouchline, ...this.chainHolders.keys()]);
  }

  /** The client itself holds `key` (subscribed and not unsubscribed since). */
  clientHolds(key: string): boolean {
    return this.clientTouchline.has(key);
  }

  /**
   * A tick of `key` reaches the client's handlers: withheld only when a chain holds the key and
   * the client does not, so keys no one holds (late ticks after a `u`) are delivered and a
   * stream without chains is unchanged.
   */
  deliversToClient(key: string): boolean {
    return this.clientTouchline.has(key) || !this.chainHolders.has(key);
  }

  /** Make `holder` (a chain) hold `keys`; returns the keys that had no holder (send `t`). */
  acquire(holder: object, keys: readonly string[]): string[] {
    const first: string[] = [];
    for (const key of new Set(keys)) {
      let holders = this.chainHolders.get(key);
      if (holders === undefined) {
        if (!this.clientTouchline.has(key)) first.push(key);
        holders = new Set();
        this.chainHolders.set(key, holders);
      }
      holders.add(holder);
    }
    return first;
  }

  /** `holder` lets go of `keys`; returns the keys it held last (send `u`). Others are ignored. */
  release(holder: object, keys: Iterable<string>): string[] {
    const last: string[] = [];
    for (const key of new Set(keys)) {
      const holders = this.chainHolders.get(key);
      if (holders?.delete(holder) !== true) continue;
      if (holders.size > 0) continue;
      this.chainHolders.delete(key);
      if (!this.clientTouchline.has(key)) last.push(key);
    }
    return last;
  }

  /** The touchline keys `holder` (a chain) holds (a new set). */
  heldBy(holder: object): Set<string> {
    const keys = new Set<string>();
    for (const [key, holders] of this.chainHolders) if (holders.has(holder)) keys.add(key);
    return keys;
  }

  /** Throw `SubscriptionLimitError` when adding these keys would exceed `MAX_SUBSCRIPTIONS`. */
  ensureCapacity(add: { touchline?: readonly string[]; depth?: readonly string[] }): void {
    const total =
      new Set([...this.clientTouchline, ...this.chainHolders.keys(), ...(add.touchline ?? [])])
        .size + new Set([...this.depth, ...(add.depth ?? [])]).size;
    if (total > MAX_SUBSCRIPTIONS) {
      throw new SubscriptionLimitError(
        `Subscription limit exceeded: ${String(total)} > ${String(MAX_SUBSCRIPTIONS)} per connection`,
      );
    }
  }

  /** The client subscribes `keys` (it always sends `t` for every one of them). */
  addTouchline(keys: readonly string[]): void {
    for (const key of keys) this.clientTouchline.add(key);
  }

  /**
   * The client unsubscribes `keys`: it stops holding all of them; returns those no chain holds
   * (send `u`), in the order given.
   */
  removeClientTouchline(keys: readonly string[]): string[] {
    for (const key of keys) this.clientTouchline.delete(key);
    return keys.filter((key) => !this.chainHolders.has(key));
  }

  addDepth(keys: readonly string[]): void {
    for (const key of keys) this.depth.add(key);
  }

  removeDepth(keys: readonly string[]): void {
    for (const key of keys) this.depth.delete(key);
  }

  /** The requests that restore every subscription: touchline (sorted), depth (sorted), orders, positions. */
  restoreMessages(uid: string): OutboundMessage[] {
    const messages: OutboundMessage[] = [];
    const touchline = this.touchline;
    if (touchline.size > 0) messages.push(touchlineMessage([...touchline].sort()));
    if (this.depth.size > 0) messages.push(depthMessage([...this.depth].sort()));
    if (this.orders) messages.push(orderUpdatesMessage(uid));
    if (this.positions) messages.push(positionUpdatesMessage(uid));
    return messages;
  }
}

/** A non-empty `e` / `tk` value as text (a JSON number by its exact text), else null. */
function keyPart(value: unknown): string | null {
  const text = typeof value === "string" ? value : value instanceof JsonNumber ? value.text : "";
  return text === "" ? null : text;
}

/** The `EXCH|TOKEN` key of a stream message, or null without both `e` and `tk`. */
export function messageKey(raw: Readonly<Record<string, unknown>>): string | null {
  const exchange = keyPart(raw["e"]);
  const token = keyPart(raw["tk"]);
  return exchange === null || token === null ? null : `${exchange}|${token}`;
}

/** The latest merged fields per `e|tk`, from `tk`, `tf`, `dk` and `df` (§9.3). */
export class SnapshotCache {
  readonly #data = new Map<string, Record<string, unknown>>();

  /** Merge every key of `raw` except `t` into the entry of its `e|tk` (ignored without both). */
  update(raw: Readonly<Record<string, unknown>>): void {
    const key = messageKey(raw);
    if (key === null) return;
    let entry = this.#data.get(key);
    if (entry === undefined) {
      entry = Object.create(null) as Record<string, unknown>;
      this.#data.set(key, entry);
    }
    for (const [name, value] of Object.entries(raw)) {
      if (name !== "t") entry[name] = value;
    }
  }

  /** A copy of the entry of `key`, or null when it was never seen. */
  get(key: string): Record<string, unknown> | null {
    const entry = this.#data.get(key);
    return entry === undefined ? null : { ...entry };
  }
}
