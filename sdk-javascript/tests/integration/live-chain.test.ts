// `stream.optionChain()` on a real TradeSmartStream against the offline broker (sdk-behaviour.md
// §9.4, §9.9). The broker serves NFO NIFTY options over two expiries (strikes 24000..26000, step
// 50) in its script master, and touchline ticks for them and for the index `NSE|26000`.
//
// Sync points, no fixed sleeps: the broker answers one connection's requests in order and pushes
// ticks in order, so once a tick of the client's own SENTINEL key reaches `onMessage`, every tick
// pushed before it has been through the reader (and so through the chain's feed). The cooldown
// and the close timeout run on a fake clock (`streamHooks(stream).chainClock`).
import { rmSync } from "node:fs";
import path from "node:path";
import { Dispatcher, MockAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientConfig } from "../../src/config.js";
import {
  NetworkError,
  NotFoundError,
  ResponseParseError,
  SubscriptionLimitError,
  TradeSmartError,
} from "../../src/errors.js";
import type { ChainRow, LiveOptionChain } from "../../src/index.js";
import { Decimal } from "../../src/lib/decimal.js";
import type { Logger } from "../../src/lib/log.js";
import type { ParsedMessage } from "../../src/stream/protocol.js";
import { StreamState } from "../../src/stream/state.js";
import {
  TradeSmartStream,
  streamHooks,
  type InboundStreamMessage,
  type StreamCallbacks,
} from "../../src/stream/stream.js";
import { OfflineBroker } from "../../src/testing/index.js";
import { OFFLINE_SCRIPT_MASTER_URL } from "../../src/testing/rest.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { dispatcherFailure } from "../helpers/scripted-client.js";
import { TestWsServer, type Frame, type ServerConnection } from "./ws-server.js";

const UNDERLYING = "NSE|26000";
const SENTINEL = "NSE|22"; // a key only the client holds: its ticks are the sync points
const STRIKES = Array.from({ length: 41 }, (_, i) => 24000 + 50 * i);
const WAIT = { timeout: 8000, interval: 2 };
const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** `YYYY-MM-DD` of the IST day `days` after today. */
function istDay(days: number): string {
  return new Date(Date.now() + IST_MS + days * DAY_MS).toISOString().slice(0, 10);
}

const EXPIRIES = [istDay(3), istDay(10)] as const;

function token(strike: number, type: "CE" | "PE", expiry = 0): string {
  const index = (strike - 24000) / 50;
  return String(40000 + expiry * 10000 + index * 2 + (type === "PE" ? 1 : 0));
}

const key = (strike: number, type: "CE" | "PE", expiry = 0): string =>
  `NFO|${token(strike, type, expiry)}`;

function tsym(strike: number, type: "CE" | "PE", expiry = 0): string {
  const [y, m, d] = (EXPIRIES[expiry] as string).split("-");
  return `NIFTY${String(d)}${String(MONTHS[Number(m) - 1])}${String(y).slice(2)}${type[0] ?? ""}${String(strike)}`;
}

function windowKeys(strikes: readonly number[], expiry = 0): Set<string> {
  return new Set(strikes.flatMap((s) => [key(s, "CE", expiry), key(s, "PE", expiry)]));
}

function addSeries(broker: OfflineBroker, expiries: readonly number[]): void {
  for (const e of expiries) {
    for (const strike of STRIKES) {
      for (const type of ["CE", "PE"] as const) {
        broker.addInstrument("NFO", token(strike, type, e), tsym(strike, type, e), {
          instrument: "OPTIDX",
          expiry: { date: EXPIRIES[e] as string },
          strike,
          optionType: type,
          underlying: "NIFTY",
          lotSize: 75,
        });
      }
    }
  }
}

const brokers: OfflineBroker[] = [];
const streams: TradeSmartStream[] = [];
const agents: MockAgent[] = [];

afterEach(async () => {
  while (streams.length > 0) await streams.pop()?.close();
  while (brokers.length > 0) await brokers.pop()?.close();
  while (agents.length > 0) await agents.pop()?.close();
});

function niftyBroker(expiries: readonly number[] = [0, 1]): OfflineBroker {
  const broker = new OfflineBroker();
  brokers.push(broker);
  addSeries(broker, expiries);
  broker.addInstrument("NSE", "26000", "Nifty 50", { instrument: "INDEX" });
  broker.addInstrument("NSE", "22", "ACC-EQ");
  return broker;
}

interface Line {
  level: string;
  msg: string;
}

interface Harness {
  stream: TradeSmartStream;
  hooks: ReturnType<typeof streamHooks>;
  /** Every parsed inbound message, before holder routing. */
  wire: ParsedMessage[];
  seen: InboundStreamMessage[];
  lines: Line[];
  /** The broker's script-master dispatcher (what the stream downloads through by default). */
  offline: Dispatcher;
}

/**
 * A stream on the broker with a recording logger: built like `broker.stream()` (its settings and
 * its script-master dispatcher), but with this test's logger and callbacks.
 */
function chainStream(broker: OfflineBroker, callbacks: StreamCallbacks = {}): Harness {
  const probe = broker.stream();
  const offline = streamHooks(probe).scriptMasterDispatcher;
  if (offline === undefined) throw new Error("the broker gave its stream no script master");
  const lines: Line[] = [];
  const at =
    (level: string) =>
    (msg: string): void => {
      lines.push({ level, msg });
    };
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
  const base = probe.config;
  const config = ClientConfig.create({
    wsUrl: base.wsUrl,
    scriptMasterBaseUrl: base.scriptMasterBaseUrl,
    instrumentsDir: base.instrumentsDir,
    reconnectBackoffBase: base.reconnectBackoffBase,
    reconnectBackoffCap: base.reconnectBackoffCap,
    heartbeatInterval: base.heartbeatInterval,
    logger,
  });
  void probe.close();
  const seen: InboundStreamMessage[] = [];
  const stream = new TradeSmartStream(broker.clientId, "offline-synthetic-token", {
    onMessage: (message) => {
      seen.push(message);
    },
    ...callbacks,
    config,
  });
  streams.push(stream);
  const hooks = streamHooks(stream);
  hooks.scriptMasterDispatcher = offline;
  const wire: ParsedMessage[] = [];
  hooks.tap = (parsed) => {
    wire.push(parsed);
  };
  return { stream, hooks, wire, seen, lines, offline };
}

async function connected(broker: OfflineBroker, callbacks: StreamCallbacks = {}): Promise<Harness> {
  const h = chainStream(broker, callbacks);
  await h.stream.connect();
  return h;
}

const acked = (wire: readonly ParsedMessage[]): string[] =>
  wire
    .filter((p) => p.kind === "TouchlineAck")
    .map((p) => `${String(p.message.raw["e"])}|${String(p.message.raw["tk"])}`);

const unsubscribed = (wire: readonly ParsedMessage[]): string[] =>
  wire
    .filter((p) => p.kind === "UnsubscribeAck")
    .flatMap((p) => String(p.message.raw["k"]).split("#"));

function tick(broker: OfflineBroker, at: string, fields: Record<string, string>): void {
  const [exchange, tk] = at.split("|");
  broker.tick(exchange as string, tk as string, fields);
}

/** The client's SENTINEL subscription: `await sync()` waits for every earlier tick. */
function syncer(
  broker: OfflineBroker,
  h: Harness,
): { start: () => Promise<void>; sync: () => Promise<void> } {
  let n = 0;
  return {
    start: async () => {
      await h.stream.subscribeTouchline([SENTINEL]);
      await vi.waitFor(() => {
        expect(h.seen.some((m) => m.raw["t"] === "tk" && m.raw["tk"] === "22")).toBe(true);
      }, WAIT);
    },
    sync: async () => {
      n += 1;
      const price = `${String(n)}.00`;
      tick(broker, SENTINEL, { lp: price });
      await vi.waitFor(() => {
        expect(h.seen.some((m) => m.raw["t"] === "tf" && m.raw["lp"] === price)).toBe(true);
      }, WAIT);
    },
  };
}

const heldBy = (h: Harness, chain: object): Set<string> => h.hooks.registry.heldBy(chain);

function row(chain: LiveOptionChain, strike: number, type: "CE" | "PE"): ChainRow {
  const found = chain.rows().find((r) => r.strike.eq(strike) && r.optionType === type);
  if (found === undefined) throw new Error(`no row ${String(strike)} ${type}`);
  return found;
}

const strikesOf = (chain: LiveOptionChain): number[] => chain.strikes.map((s) => s.toNumber());
const dayOf = (date: Date): string => date.toISOString().slice(0, 10);
const warnings = (h: Harness): string[] =>
  h.lines.filter((l) => l.level === "warn").map((l) => l.msg);

/**
 * A dispatcher whose target can be swapped mid-test (the broker's, another broker's, a mock), and
 * that holds requests while `gate` is set (they go on when it resolves).
 */
class SwitchDispatcher extends Dispatcher {
  gate: Promise<void> | null = null;
  /** Requests received (held or not). */
  requests = 0;

  constructor(public target: Dispatcher) {
    super();
  }

  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    this.requests += 1;
    const gate = this.gate;
    if (gate === null) return this.target.dispatch(options, handler);
    void gate.then(() => this.target.dispatch(options, handler));
    return true;
  }
}

/** A script-master server answering every GET with 404, counting the requests. */
function notFound(): { agent: MockAgent; calls: () => number } {
  let calls = 0;
  const agent = new MockAgent();
  agent.disableNetConnect();
  agents.push(agent);
  agent
    .get(OFFLINE_SCRIPT_MASTER_URL)
    .intercept({ path: () => true, method: "GET" })
    .reply(() => {
      calls += 1;
      return { statusCode: 404, data: "Not Found" };
    })
    .persist();
  return { agent, calls: () => calls };
}

/** A script-master server whose every GET fails with a dispatcher failure of `kind`. */
function failing(kind: string): MockAgent {
  const agent = new MockAgent();
  agent.disableNetConnect();
  agents.push(agent);
  agent
    .get(OFFLINE_SCRIPT_MASTER_URL)
    .intercept({ path: () => true, method: "GET" })
    .reply(() => {
      throw dispatcherFailure(kind) as Error;
    })
    .persist();
  return agent;
}

type ErrorClass = new (...args: never[]) => Error;

/** Drop the cached NFO script master, so the next read downloads it again. */
function forgetNfo(stream: TradeSmartStream): void {
  const file = path.join(stream.config.instrumentsDir ?? "", "NFO_symbols.txt");
  for (const f of [file, `${file}.checked`]) rmSync(f, { force: true });
}

// --- building, reading, no REST calls ------------------------------------------------------------

describe("building and reading", () => {
  it("builds from the script master and makes no REST call", async () => {
    const broker = niftyBroker();
    broker.setQuote("NSE", "26000", { lastPrice: "25010" });
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 2,
      underlying: UNDERLYING,
    });
    expect(chain.exchange).toBe("NFO");
    expect(chain.symbol).toBe("NIFTY");
    expect(dayOf(chain.expiry)).toBe(EXPIRIES[0]); // the nearest unexpired expiry
    expect(chain.centre?.eq(25000)).toBe(true);
    expect(strikesOf(chain)).toEqual([24950, 25000, 25050, 25100]);
    expect(chain.closed).toBe(false);
    await vi.waitFor(() => {
      expect(acked(h.wire)).toHaveLength(9);
    }, WAIT);
    expect(new Set(acked(h.wire))).toEqual(
      new Set([...windowKeys([24950, 25000, 25050, 25100]), UNDERLYING]),
    );
    const rows = chain.rows();
    expect(rows.map((r) => [r.strike.toNumber(), r.optionType])).toEqual(
      [24950, 25000, 25050, 25100].flatMap((s) => [
        [s, "CE"],
        [s, "PE"],
      ]),
    );
    expect(rows[0]?.tradingsymbol).toBe(tsym(24950, "CE"));
    expect(rows[0]?.token).toBe(token(24950, "CE"));

    await chain.recenter(25500);
    tick(broker, key(25500, "CE"), { lp: "12" });
    await vi.waitFor(() => {
      expect(row(chain, 25500, "CE").lastPrice?.eq(12)).toBe(true);
    }, WAIT);
    await chain.close();
    // The script-master download is not a REST call: the broker serves it apart.
    expect(broker.requests).toEqual([]);
  });

  it("opens a BFO chain by its common name and finds it again on a recentre", async () => {
    const broker = new OfflineBroker();
    brokers.push(broker);
    const [y, m] = EXPIRIES[0].split("-") as [string, string];
    [83900, 84000, 84100].forEach((strike, i) => {
      (["CE", "PE"] as const).forEach((type, j) => {
        const ending = `${y.slice(2)}${String(MONTHS[Number(m) - 1])}${String(strike)}${type}`;
        broker.addInstrument("BFO", String(70000 + i * 2 + j), `SENSEX${ending}`, {
          instrument: "OPTIDX",
          expiry: { date: EXPIRIES[0] },
          strike,
          optionType: type,
          underlying: "BSXOPT",
          lotSize: 20,
        });
      });
    });
    const { stream } = chainStream(broker);
    await stream.connect();
    const chain = await stream.optionChain("BFO", " sensex ", { strike: 84000, count: 1 });
    expect(chain.symbol).toBe("SENSEX");
    expect(chain.rows().map((r) => r.token)).toEqual(["70002", "70003", "70004", "70005"]);
    await chain.recenter(83900);
    expect(chain.rows().map((r) => r.token)).toEqual(["70000", "70001", "70002", "70003"]);
    expect(chain.snapshot().tradingsymbol).toBe("SENSEX");
  });

  it("the window is four times count, and asyncDispose closes the chain", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    let kept: LiveOptionChain;
    {
      await using chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 3 });
      kept = chain;
      expect(strikesOf(chain)).toEqual([24900, 24950, 25000, 25050, 25100, 25150]);
      const expected = windowKeys([24900, 24950, 25000, 25050, 25100, 25150]);
      expect(heldBy(h, chain)).toEqual(expected);
      expect(chain.rows()).toHaveLength(12);
      await vi.waitFor(() => {
        expect(new Set(acked(h.wire))).toEqual(expected);
      }, WAIT);
    }
    expect(kept.closed).toBe(true);
    expect(h.hooks.registry.chainHolders.size).toBe(0);
  });

  it("is shorter at the edge; a Date expiry picks the series by its IST day; symbol trimmed", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    // 00:00 IST of the second expiry is the previous day in UTC: still that IST day.
    const expiry = new Date(`${EXPIRIES[1]}T00:00:00+05:30`);
    const chain = await h.stream.optionChain("nfo", " nifty ", { expiry, strike: 24010, count: 3 });
    expect(dayOf(chain.expiry)).toBe(EXPIRIES[1]);
    expect(chain.symbol).toBe("NIFTY");
    expect(chain.exchange).toBe("NFO");
    expect(strikesOf(chain)).toEqual([24000, 24050, 24100, 24150]);
    expect(heldBy(h, chain)).toEqual(windowKeys([24000, 24050, 24100, 24150], 1));
    await chain.close();
  });

  it("rows follow the ticks; the snapshot names the contracts with no value yet", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    // Acknowledgements of the chain's keys dropped: only the ticks below reach the chain.
    h.hooks.tap = (parsed) => parsed.kind !== "TouchlineAck" || parsed.message.raw["tk"] === "22";
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    expect(chain.rows().map((r) => r.lastPrice)).toEqual([null, null, null, null]);
    expect(chain.rows().every((r) => r.updatedAt === null)).toBe(true);
    expect(chain.snapshot().missing).toEqual([
      tsym(25000, "CE"),
      tsym(25000, "PE"),
      tsym(25050, "CE"),
      tsym(25050, "PE"),
    ]);
    await sync();
    const before = Date.now();
    tick(broker, key(25000, "CE"), {
      lp: "101.5",
      bp1: "101",
      sp1: "102",
      oi: "5000",
      poi: "4000",
      v: "300",
      c: "99",
    });
    tick(broker, key(25000, "PE"), { oi: "7500" });
    await sync();

    const ce = row(chain, 25000, "CE");
    expect(ce.lastPrice?.toFixed()).toBe("101.5");
    expect(ce.bid?.eq(101)).toBe(true);
    expect(ce.ask?.eq(102)).toBe(true);
    expect(ce.openInterest?.eq(5000)).toBe(true);
    expect(ce.previousOpenInterest?.eq(4000)).toBe(true);
    expect(ce.volume?.eq(300)).toBe(true);
    expect(ce.close?.eq(99)).toBe(true);
    expect(ce.updatedAt).toBeInstanceOf(Date);
    expect((ce.updatedAt as Date).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row(chain, 25050, "CE").updatedAt).toBeNull();
    expect(Object.isFrozen(ce)).toBe(true);

    const readAt = Date.now();
    const snap = chain.snapshot();
    expect(snap.exchange).toBe("NFO");
    expect(snap.tradingsymbol).toBe("NIFTY");
    expect(snap.fetchedAt.getTime()).toBeGreaterThanOrEqual(readAt); // the read time
    expect(snap.rows.map((r) => [r.strike.toNumber(), r.optionType])).toEqual([
      [25000, "CE"],
      [25000, "PE"],
    ]);
    expect(snap.missing).toEqual([tsym(25050, "CE"), tsym(25050, "PE")]);
    expect(snap.pcr()?.toFixed()).toBe("1.5");
    await chain.close();
  });

  it("rows start with the acknowledgement's values", async () => {
    const broker = niftyBroker();
    broker.setQuote("NFO", token(25000, "PE"), { lastPrice: "88", oi: "1200" });
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    await vi.waitFor(() => {
      expect(chain.rows().every((r) => r.updatedAt !== null)).toBe(true);
    }, WAIT);
    const pe = row(chain, 25000, "PE");
    expect(pe.lastPrice?.eq(88)).toBe(true);
    expect(pe.openInterest?.eq(1200)).toBe(true);
    expect(chain.snapshot().missing).toEqual([]);
    await chain.close();
  });

  it("the REST snapshot's rows have the new fields set to null", async () => {
    const broker = niftyBroker();
    broker.setQuote("NFO", token(25000, "CE"), { lastPrice: "5" });
    const client = broker.client();
    try {
      const snap = await client.optionChainSnapshot("NFO", tsym(25000, "CE"), 25000, { count: 1 });
      const first = snap.rows[0] as ChainRow;
      expect([first.bid, first.ask, first.previousOpenInterest, first.updatedAt]).toEqual([
        null,
        null,
        null,
        null,
      ]);
    } finally {
      await client.close();
    }
  });
});

// --- recentre ---------------------------------------------------------------------------------------

describe("recentre", () => {
  it("subscribes the new contracts before releasing the dropped ones and keeps values", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 2 });
    await vi.waitFor(() => {
      expect(acked(h.wire)).toHaveLength(8);
    }, WAIT);
    tick(broker, key(25050, "CE"), { lp: "77" });
    await vi.waitFor(() => {
      expect(row(chain, 25050, "CE").lastPrice?.eq(77)).toBe(true);
    }, WAIT);
    const keptAt = row(chain, 25050, "CE").updatedAt;
    const mark = h.wire.length;

    await chain.recenter("25110"); // nearest listed strike: 25100
    expect(chain.centre?.eq(25100)).toBe(true);
    expect(strikesOf(chain)).toEqual([25050, 25100, 25150, 25200]);
    await vi.waitFor(() => {
      expect(unsubscribed(h.wire.slice(mark))).toHaveLength(4);
    }, WAIT);
    const after = h.wire.slice(mark);
    const acks = after.flatMap((p, i) => (p.kind === "TouchlineAck" ? [i] : []));
    const unsub = after.flatMap((p, i) => (p.kind === "UnsubscribeAck" ? [i] : []));
    expect(new Set(acked(after))).toEqual(windowKeys([25150, 25200])); // kept keys not re-sent
    expect(unsub).toHaveLength(1);
    expect(Math.max(...acks)).toBeLessThan(unsub[0] as number); // t answered before the u
    expect(new Set(unsubscribed(after))).toEqual(windowKeys([24950, 25000]));
    expect(heldBy(h, chain)).toEqual(windowKeys([25050, 25100, 25150, 25200]));
    const kept = row(chain, 25050, "CE");
    expect(kept.lastPrice?.eq(77)).toBe(true);
    expect(kept.updatedAt).toEqual(keptAt);
    await chain.close();
  });

  it("Review Focus 4: automatic recentre needs 2 listed strikes and waits 5 s", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const clock = new FakeClock(false);
    h.hooks.chainClock = clock;
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 2,
      underlying: UNDERLYING,
      autoRecenter: true,
    });

    tick(broker, UNDERLYING, { lp: "25060" }); // nearest 25050: one strike away
    await sync();
    expect(chain.centre?.eq(25000)).toBe(true);

    tick(broker, UNDERLYING, { lp: "25095" }); // nearest 25100: two strikes
    await sync();
    expect(chain.centre?.eq(25100)).toBe(true);
    expect(heldBy(h, chain)).toEqual(
      new Set([...windowKeys([25050, 25100, 25150, 25200]), UNDERLYING]),
    );

    clock.advance(3000);
    tick(broker, UNDERLYING, { lp: "25200" }); // two strikes, but 3 s later
    await sync();
    expect(chain.centre?.eq(25100)).toBe(true);

    clock.advance(2000); // 5 s after the first recentre
    tick(broker, UNDERLYING, { lp: "25201" });
    await sync();
    expect(chain.centre?.eq(25200)).toBe(true);
    await chain.close();
    expect(h.hooks.registry.chainHolders.size).toBe(0);
  });

  it("without autoRecenter the underlying is held but never moves the chain", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      underlying: ["NSE", "26000"],
    });
    expect(heldBy(h, chain).has(UNDERLYING)).toBe(true);
    tick(broker, UNDERLYING, { lp: "25500" });
    await sync();
    expect(chain.centre?.eq(25000)).toBe(true);
    // The underlying's ticks feed the chain only: the client does not hold the key.
    expect(h.seen.some((m) => m.raw["tk"] === "26000")).toBe(false);
    await chain.close();
    expect(h.hooks.registry.chainHolders.size).toBe(0);
  });

  it("an explicit recenter reads the current script master", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 26000, count: 2 });
    expect(strikesOf(chain)).toEqual([25950, 26000]); // the top of the list
    // A refreshed script master with a new strike (addInstrument drops the cached file).
    for (const [type, tk] of [
      ["CE", "45000"],
      ["PE", "45001"],
    ] as const) {
      broker.addInstrument("NFO", tk, tsym(26050, type), {
        instrument: "OPTIDX",
        expiry: { date: EXPIRIES[0] },
        strike: 26050,
        optionType: type,
        underlying: "NIFTY",
      });
    }
    await chain.recenter(26000);
    expect(strikesOf(chain)).toEqual([25950, 26000, 26050]);
    expect(heldBy(h, chain).has("NFO|45000")).toBe(true);
    expect(heldBy(h, chain).has("NFO|45001")).toBe(true);
    expect(
      chain
        .rows()
        .map((r) => r.token)
        .slice(-2),
    ).toEqual(["45000", "45001"]);
    await chain.close();
    expect(broker.requests).toEqual([]);
  });

  it("an automatic move during an explicit recenter's download commits after it", async () => {
    const broker = niftyBroker();
    const h = chainStream(broker);
    const switcher = new SwitchDispatcher(h.offline);
    h.hooks.scriptMasterDispatcher = switcher;
    const clock = new FakeClock(false);
    h.hooks.chainClock = clock;
    await h.stream.connect();
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 2,
      underlying: UNDERLYING,
      autoRecenter: true,
    });
    let open: () => void = () => undefined;
    switcher.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    forgetNfo(h.stream); // the explicit recenter downloads, and waits at the gate
    const before = switcher.requests;
    const explicit = chain.recenter(24500);
    await vi.waitFor(() => {
      expect(switcher.requests).toBe(before + 1);
    }, WAIT);

    tick(broker, UNDERLYING, { lp: "25300" }); // 25300 is 6 strikes from 25000: an automatic move
    await sync();
    expect(chain.centre?.eq(25000)).toBe(true); // queued behind the explicit recenter

    switcher.gate = null;
    open();
    await explicit;
    await vi.waitFor(() => {
      // The explicit move (24500) first, then the automatic one, computed from 24500.
      expect(chain.centre?.eq(25300)).toBe(true);
    }, WAIT);
    expect(heldBy(h, chain)).toEqual(
      new Set([...windowKeys([25250, 25300, 25350, 25400]), UNDERLYING]),
    );
    await chain.close();
  });

  it("a recenter whose expiry vanished, or whose download fails, throws and changes nothing", async () => {
    const broker = niftyBroker();
    const later = niftyBroker([1]); // the same NFO file without the first expiry
    const laterOffline = streamHooks(later.stream()).scriptMasterDispatcher as Dispatcher;
    const h = chainStream(broker);
    const switcher = new SwitchDispatcher(h.offline);
    h.hooks.scriptMasterDispatcher = switcher;
    await h.stream.connect();
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    await vi.waitFor(() => {
      expect(chain.rows().every((r) => r.updatedAt !== null)).toBe(true);
    }, WAIT);
    const before = () => [chain.centre, chain.strikes, chain.rows(), heldBy(h, chain)];
    const snapshot = before();

    switcher.target = laterOffline;
    forgetNfo(h.stream);
    await expect(chain.recenter(25500)).rejects.toThrow(RangeError);
    expect(before()).toEqual(snapshot);

    const { agent } = notFound();
    switcher.target = agent;
    forgetNfo(h.stream);
    await expect(chain.recenter(25500)).rejects.toThrow(NotFoundError);
    expect(before()).toEqual(snapshot);

    // The old list is still the chain's: a recentre over a working download moves it.
    switcher.target = h.offline;
    forgetNfo(h.stream);
    await chain.recenter(25500);
    expect(chain.centre?.eq(25500)).toBe(true);
    await chain.close();
  });
});

// --- strike unset ------------------------------------------------------------------------------------

describe("a chain without a strike", () => {
  it("takes its centre from the underlying's first tick", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { count: 2, underlying: UNDERLYING });
    expect(chain.centre).toBeNull();
    expect(chain.strikes).toEqual([]);
    expect(chain.rows()).toEqual([]);
    expect(chain.snapshot().rows).toEqual([]);
    expect(heldBy(h, chain)).toEqual(new Set([UNDERLYING])); // no option contract yet
    // The acknowledgement has no price (lp 0.00): no window from it.
    await vi.waitFor(() => {
      expect(acked(h.wire)).toContain(UNDERLYING);
    }, WAIT);
    expect(chain.rows()).toEqual([]);

    tick(broker, UNDERLYING, { lp: "25030" });
    await vi.waitFor(() => {
      expect(chain.rows()).toHaveLength(8);
    }, WAIT);
    expect(chain.centre?.eq(25050)).toBe(true);
    expect(heldBy(h, chain)).toEqual(
      new Set([...windowKeys([25000, 25050, 25100, 25150]), UNDERLYING]),
    );
    await chain.close();
  });

  it("uses a price the stream has when the underlying was already held", async () => {
    const broker = niftyBroker();
    broker.setQuote("NSE", "26000", { lastPrice: "25040" });
    const h = await connected(broker);
    await h.stream.subscribeTouchline([UNDERLYING]); // the client holds it already
    await vi.waitFor(() => {
      expect(acked(h.wire)).toContain(UNDERLYING);
    }, WAIT);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { count: 1, underlying: UNDERLYING });
    // No t for the underlying (held), so no new tick: the known price sets the window at once.
    expect(chain.centre?.eq(25050)).toBe(true);
    expect(chain.rows()).toHaveLength(4);
    await vi.waitFor(() => {
      expect(acked(h.wire).filter((k) => k.startsWith("NFO|"))).toHaveLength(4);
    }, WAIT);
    expect(acked(h.wire).filter((k) => k === UNDERLYING)).toHaveLength(1);
    await chain.close();
  });

  it("never uses the stale price of an underlying released earlier", async () => {
    const broker = niftyBroker();
    broker.setQuote("NSE", "26000", { lastPrice: "25040" });
    const h = await connected(broker);
    await h.stream.subscribeTouchline([UNDERLYING]);
    await h.stream.unsubscribeTouchline([UNDERLYING]); // the snapshot keeps 25040
    await vi.waitFor(() => {
      expect(unsubscribed(h.wire)).toContain(UNDERLYING);
    }, WAIT);
    expect(h.stream.snapshot(UNDERLYING)?.["lp"]).toBe("25040");
    broker.setQuote("NSE", "26000", { lastPrice: "25500" }); // no tick: nobody subscribed

    const chain = await h.stream.optionChain("NFO", "NIFTY", { count: 1, underlying: UNDERLYING });
    expect(chain.centre).toBeNull(); // not the stale 25040
    await vi.waitFor(() => {
      expect(chain.rows()).toHaveLength(4);
    }, WAIT);
    expect(chain.centre?.eq(25500)).toBe(true); // the fresh acknowledgement's price
    await chain.close();
  });
});

// --- the subscription limit -------------------------------------------------------------------------

describe("the subscription limit", () => {
  const filler = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `NFO|${String(90000 + i)}`);

  it("a factory over the limit throws and holds nothing", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    await h.stream.subscribeTouchline(filler(995));
    await expect(h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 2 })).rejects.toThrow(
      SubscriptionLimitError,
    );
    expect(h.hooks.registry.chainHolders.size).toBe(0);
    expect(h.hooks.feeds.size).toBe(0);
    expect(h.hooks.chains.size).toBe(0);
  });

  it("an explicit recenter over the limit throws and changes nothing", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 2 });
    await h.stream.subscribeTouchline(filler(990));
    await expect(chain.recenter(25300)).rejects.toThrow(SubscriptionLimitError); // 8 new: 1006
    expect(chain.centre?.eq(25000)).toBe(true);
    expect(heldBy(h, chain)).toEqual(windowKeys([24950, 25000, 25050, 25100]));
    await chain.recenter(25050); // one new strike: 1000 exactly
    expect(chain.centre?.eq(25050)).toBe(true);
    await chain.close();
  });

  it("a refused first window is logged and tried again only after 5 s", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const clock = new FakeClock(false);
    h.hooks.chainClock = clock;
    const { start, sync } = syncer(broker, h);
    await start();
    await h.stream.subscribeTouchline(filler(998)); // 999 with SENTINEL
    const chain = await h.stream.optionChain("NFO", "NIFTY", { count: 2, underlying: UNDERLYING });

    tick(broker, UNDERLYING, { lp: "25000" });
    await sync();
    expect(warnings(h)).toHaveLength(1);
    expect(warnings(h)[0]).toContain("Subscription limit");
    expect(chain.rows()).toEqual([]);
    expect(heldBy(h, chain)).toEqual(new Set([UNDERLYING]));

    await h.stream.unsubscribeTouchline(filler(998)); // room again
    clock.advance(4000);
    tick(broker, UNDERLYING, { lp: "25001" });
    await sync();
    expect(chain.rows()).toEqual([]); // no new try inside the 5 s

    clock.advance(1000);
    tick(broker, UNDERLYING, { lp: "25002" });
    await sync();
    expect(chain.rows()).toHaveLength(8);
    expect(chain.centre?.eq(25000)).toBe(true);
    expect(warnings(h)).toHaveLength(1);
    await chain.close();
  });

  it("a refused automatic recentre keeps the window and starts the 5 s wait", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const clock = new FakeClock(false);
    h.hooks.chainClock = clock;
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 2,
      underlying: UNDERLYING,
      autoRecenter: true,
    });
    await h.stream.subscribeTouchline(filler(990)); // 1 + 9 + 990 = 1000

    tick(broker, UNDERLYING, { lp: "25300" });
    await sync();
    expect(warnings(h)).toHaveLength(1);
    expect(chain.centre?.eq(25000)).toBe(true);
    expect(heldBy(h, chain)).toEqual(
      new Set([...windowKeys([24950, 25000, 25050, 25100]), UNDERLYING]),
    );

    await h.stream.unsubscribeTouchline(filler(990));
    clock.advance(3000);
    tick(broker, UNDERLYING, { lp: "25301" });
    await sync();
    expect(chain.centre?.eq(25000)).toBe(true);

    clock.advance(2000);
    tick(broker, UNDERLYING, { lp: "25302" });
    await sync();
    expect(chain.centre?.eq(25300)).toBe(true);
    expect(warnings(h)).toHaveLength(1);
    await chain.close();
  });

  it("a refused automatic recentre or first window reaches onError", async () => {
    const broker = niftyBroker();
    const errors: Error[] = [];
    const h = await connected(broker, {
      onError: (error) => {
        errors.push(error);
      },
    });
    h.hooks.chainClock = new FakeClock(false);
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 2,
      underlying: UNDERLYING,
      autoRecenter: true,
    });
    await h.stream.subscribeTouchline(filler(990)); // 1 + 9 + 990 = 1000
    tick(broker, UNDERLYING, { lp: "25300" });
    await sync();
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    }, WAIT);
    expect(errors[0]).toBeInstanceOf(SubscriptionLimitError);
    expect(chain.centre?.eq(25000)).toBe(true); // the old window kept
    await chain.close();

    // A strike-less chain whose first window is refused: 996 + SENTINEL + the underlying + 8.
    await h.stream.subscribeTouchline(filler(996));
    const other = await h.stream.optionChain("NFO", "NIFTY", { count: 2, underlying: UNDERLYING });
    expect(other.rows()).toEqual([]);
    await vi.waitFor(() => {
      expect(errors).toHaveLength(2);
    }, WAIT);
    expect(errors[1]).toBeInstanceOf(SubscriptionLimitError);
    await other.close();
  });
});

// --- script master and arguments ------------------------------------------------------------------

describe("script master and arguments", () => {
  const failures: [string, ErrorClass, (h: Harness) => void][] = [
    [
      "404",
      NotFoundError,
      (h) => {
        h.hooks.scriptMasterDispatcher = notFound().agent;
      },
    ],
    [
      "network error",
      NetworkError,
      (h) => {
        h.hooks.scriptMasterDispatcher = failing("connect_error");
      },
    ],
    [
      "vanished file",
      ResponseParseError,
      (h) => {
        // Removed behind the SDK's back after every download, before the read.
        h.hooks.scriptMasterAfterDownload = (file) => {
          rmSync(file, { force: true });
        };
      },
    ],
  ];
  for (const [name, expected, arrange] of failures) {
    it(`Review Focus 5: a failed script-master read (${name}) subscribes nothing`, async () => {
      const broker = niftyBroker();
      const h = chainStream(broker);
      arrange(h);
      await h.stream.connect();
      await expect(
        h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 2, underlying: UNDERLYING }),
      ).rejects.toThrow(expected);
      await rfFiveAfter(broker, h);
    });
  }

  async function rfFiveAfter(broker: OfflineBroker, h: Harness): Promise<void> {
    expect(h.hooks.registry.chainHolders.size).toBe(0);
    expect(h.hooks.feeds.size).toBe(0);
    expect(h.hooks.chains.size).toBe(0);

    await h.stream.subscribeTouchline([SENTINEL]); // the stream is still usable
    await vi.waitFor(() => {
      expect(acked(h.wire)).toContain(SENTINEL);
    }, WAIT);
    expect(acked(h.wire)).toEqual([SENTINEL]); // no t was sent for the chain
    expect(broker.requests).toEqual([]);
  }

  it("no matching contract is a RangeError before anything is subscribed", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    await expect(h.stream.optionChain("NFO", "NIFTYX", { strike: 25000 })).rejects.toThrow(
      /NIFTYX/,
    );
    await expect(
      h.stream.optionChain("NFO", "NIFTY", {
        expiry: new Date(`${istDay(5)}T00:00:00Z`),
        strike: 1,
      }),
    ).rejects.toThrow(RangeError);
    expect(h.hooks.registry.chainHolders.size).toBe(0);
    expect(h.hooks.feeds.size).toBe(0);
  });

  const invalid: [string, string, Record<string, unknown>][] = [
    ["count 0", "NFO", { strike: 25000, count: 0 }],
    ["count 51", "NFO", { strike: 25000, count: 51 }],
    ["count 2.5", "NFO", { strike: 25000, count: 2.5 }],
    ["count as text", "NFO", { strike: 25000, count: "3" }],
    ["autoRecenter without underlying", "NFO", { strike: 25000, autoRecenter: true }],
    ["neither strike nor underlying", "NFO", {}],
    ["strike not a number", "NFO", { strike: "abc" }],
    ["strike not finite", "NFO", { strike: Number.NaN }],
    ["two underlyings", "NFO", { strike: 25000, underlying: "NSE|1#NSE|2" }],
    ["unknown underlying exchange", "NFO", { strike: 25000, underlying: "XYZ|1" }],
    ["expiry as text", "NFO", { strike: 25000, expiry: "2026-12-01" }],
    ["invalid Date expiry", "NFO", { strike: 25000, expiry: new Date("nope") }],
    ["exchange without options", "NSE", { strike: 25000 }],
  ];
  for (const [name, exchange, options] of invalid) {
    it(`throws RangeError before any download: ${name}`, async () => {
      const broker = niftyBroker();
      const h = chainStream(broker); // never connected: nothing could be sent anyway
      const { agent, calls } = notFound();
      h.hooks.scriptMasterDispatcher = agent;
      await expect(
        h.stream.optionChain(
          exchange,
          "NIFTY",
          options as Parameters<TradeSmartStream["optionChain"]>[2],
        ),
      ).rejects.toThrow(RangeError);
      expect(calls()).toBe(0);
      expect(h.hooks.registry.chainHolders.size).toBe(0);
      expect(broker.requests).toEqual([]);
    });
  }

  it("an onUpdate that is not a function is a TypeError", async () => {
    const broker = niftyBroker();
    const h = chainStream(broker);
    await expect(
      h.stream.optionChain("NFO", "NIFTY", {
        strike: 25000,
        onUpdate: "x" as unknown as () => void,
      }),
    ).rejects.toThrow(TypeError);
  });

  it("rejects on a closed stream, also once close() has begun", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const closing = h.stream.close();
    await expect(h.stream.optionChain("NFO", "NIFTY", { strike: 25000 })).rejects.toThrow(
      TradeSmartError,
    );
    await closing;
    await expect(h.stream.optionChain("NFO", "NIFTY", { strike: 25000 })).rejects.toThrow(/closed/);
  });

  it("a stream closed while the chain starts makes the factory reject", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const creating = h.stream.optionChain("NFO", "NIFTY", { count: 1, underlying: UNDERLYING });
    await h.stream.close();
    await expect(creating).rejects.toThrow(TradeSmartError);
    expect(h.hooks.chains.size).toBe(0);
    expect(h.hooks.feeds.size).toBe(0);
    expect(h.hooks.registry.chainHolders.size).toBe(0);
  });
});

// --- callbacks ------------------------------------------------------------------------------------------

describe("onUpdate", () => {
  it("a returned promise is not awaited inline and its rejection is logged", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    const updates: [LiveOptionChain, ChainRow][] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      onUpdate: async (c, r) => {
        updates.push([c, r]);
        await gate; // a slow callback never holds up receiving
        if (r.lastPrice?.eq(13) === true) throw new Error("async callback bug");
      },
    });
    await vi.waitFor(() => {
      expect(updates).toHaveLength(4); // one per acknowledgement
    }, WAIT);
    tick(broker, key(25000, "CE"), { lp: "13" });
    await sync(); // received while every earlier onUpdate is still waiting
    expect(updates).toHaveLength(5);
    expect(updates[4]?.[0]).toBe(chain);
    expect(updates[4]?.[1].lastPrice?.eq(13)).toBe(true);
    expect(updates[4]?.[1].strike.eq(25000)).toBe(true);
    release();
    await vi.waitFor(() => {
      expect(h.lines.some((l) => l.level === "error" && l.msg.includes("onUpdate"))).toBe(true);
    }, WAIT);
    expect(h.stream.state).toBe(StreamState.CONNECTED);
    await chain.close();
  });

  it("a plain onUpdate runs inline; a throw is logged by the chain", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    const rows: ChainRow[] = [];
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      onUpdate: (_c, r) => {
        rows.push(r);
        throw new Error("plain callback bug");
      },
    });
    tick(broker, key(25050, "PE"), { lp: "5" });
    await sync();
    // Inline: done by the time the next message is through the reader.
    expect(rows.at(-1)?.lastPrice?.eq(5)).toBe(true);
    const errors = h.lines.filter((l) => l.level === "error");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((l) => l.msg.includes("onUpdate"))).toBe(true);
    expect(h.stream.state).toBe(StreamState.CONNECTED);
    await chain.close();
  });

  it("a throwing onUpdate reaches onError (and the log), and keeps running inline", async () => {
    const broker = niftyBroker();
    const errors: Error[] = [];
    const h = await connected(broker, {
      onError: (error) => {
        errors.push(error);
      },
    });
    const { start, sync } = syncer(broker, h);
    await start();
    const rows: ChainRow[] = [];
    const bug = new Error("plain callback bug");
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      onUpdate: (_c, r) => {
        rows.push(r);
        if (r.lastPrice?.eq(7) === true) throw bug;
      },
    });
    await vi.waitFor(() => {
      expect(rows).toHaveLength(4); // every acknowledgement is through
    }, WAIT);
    tick(broker, key(25050, "CE"), { lp: "7" });
    await sync();
    expect(rows.at(-1)?.lastPrice?.eq(7)).toBe(true); // inline, as before
    await vi.waitFor(() => {
      expect(errors).toContain(bug);
    }, WAIT);
    expect(h.lines.some((l) => l.level === "error" && l.msg.includes("onUpdate"))).toBe(true);
    expect(h.stream.state).toBe(StreamState.CONNECTED);
    await chain.close();
  });

  it("an onUpdate whose promise rejects reaches onError", async () => {
    const broker = niftyBroker();
    const errors: Error[] = [];
    const h = await connected(broker, {
      onError: (error) => {
        errors.push(error);
      },
    });
    const bug = new Error("async callback bug");
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      onUpdate: async (_c, r) => {
        await Promise.resolve();
        if (r.lastPrice?.eq(9) === true) throw bug;
      },
    });
    tick(broker, key(25000, "PE"), { lp: "9" });
    await vi.waitFor(() => {
      expect(errors).toContain(bug);
    }, WAIT);
    expect(h.stream.state).toBe(StreamState.CONNECTED);
    await chain.close();
  });

  it("an onError that throws is only logged, as for any other callback", async () => {
    const broker = niftyBroker();
    let calls = 0;
    const h = await connected(broker, {
      onError: () => {
        calls += 1;
        throw new Error("onError bug");
      },
    });
    let updates = 0;
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      onUpdate: (_c, r) => {
        updates += 1;
        if (r.lastPrice?.eq(11) === true) throw new Error("plain callback bug");
      },
    });
    await vi.waitFor(() => {
      expect(updates).toBe(4); // every acknowledgement is through
    }, WAIT);
    tick(broker, key(25000, "CE"), { lp: "11" });
    await vi.waitFor(() => {
      expect(h.lines.some((l) => l.level === "error" && l.msg.includes("onError"))).toBe(true);
    }, WAIT);
    expect(calls).toBe(1);
    expect(h.stream.state).toBe(StreamState.CONNECTED);
    await chain.close();
  });
});

// --- a read while a tick is received ---------------------------------------------------------------

/** (last price, updatedAt) of each row: the read, then the row before and after the tick. */
const pairs = (...rows: ChainRow[]): [string | undefined, number | undefined][] =>
  rows.map((r) => [r.lastPrice?.toFixed(), r.updatedAt?.getTime()]);

describe("a read while a tick is received", () => {
  it("never pairs one tick's values with another tick's updatedAt (another chain's onUpdate)", async () => {
    // Two chains hold the same key; the one fed first reads the other's row in its inline
    // onUpdate: the stream has merged the tick, the other chain is not fed yet. That row is the
    // other chain's row before the tick or after it (Java production readiness Task 6).
    const broker = niftyBroker();
    broker.setQuote("NFO", token(25000, "CE"), { lastPrice: "100" });
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    const chains = new Map<string, LiveOptionChain>();
    const seen: [string, ChainRow][] = [];
    const reading =
      (other: string) =>
      (_chain: LiveOptionChain, r: ChainRow): void => {
        const read = chains.get(other);
        if (r.token === token(25000, "CE") && read !== undefined) {
          seen.push([other, row(read, 25000, "CE")]);
        }
      };
    const options = { strike: 25000, count: 1 };
    chains.set(
      "a",
      await h.stream.optionChain("NFO", "NIFTY", { ...options, onUpdate: reading("b") }),
    );
    await sync(); // chain a's acknowledgements are through
    chains.set(
      "b",
      await h.stream.optionChain("NFO", "NIFTY", { ...options, onUpdate: reading("a") }),
    );
    await sync();
    const rowsOf = (): Map<string, ChainRow> =>
      new Map([...chains].map(([name, chain]) => [name, row(chain, 25000, "CE")]));
    const before = rowsOf();
    expect(before.get("a")?.lastPrice?.eq(100)).toBe(true);
    seen.length = 0;
    tick(broker, key(25000, "CE"), { lp: "123.45" });
    await sync();
    const after = rowsOf();
    expect([...after.values()].map((r) => r.lastPrice?.toFixed())).toEqual(["123.45", "123.45"]);
    expect(seen).toHaveLength(2);
    for (const [other, read] of seen) {
      const was = before.get(other) as ChainRow;
      const now = after.get(other) as ChainRow;
      expect(pairs(was, now), JSON.stringify(pairs(read, was, now))).toContainEqual(pairs(read)[0]);
    }
    for (const chain of chains.values()) await chain.close();
  });

  it("a depth message changes the row's values but not its updatedAt", async () => {
    const broker = niftyBroker();
    broker.setQuote("NFO", token(25000, "CE"), { lastPrice: "100", bid: "99" });
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    await vi.waitFor(() => {
      expect(row(chain, 25000, "CE").updatedAt).not.toBeNull();
    }, WAIT);
    const before = row(chain, 25000, "CE");
    expect(before.bid?.eq(99)).toBe(true);
    broker.setQuote("NFO", token(25000, "CE"), { bid: "77" }); // not pushed: the depth ack has it
    await h.stream.subscribeDepth([key(25000, "CE")]);
    await vi.waitFor(() => {
      expect(row(chain, 25000, "CE").bid?.eq(77)).toBe(true);
    }, WAIT);
    expect(pairs(row(chain, 25000, "CE"))).toEqual(pairs(before));
    await chain.close();
  });

  it("a key held before reads the stream's values at once, with no updatedAt", async () => {
    const broker = niftyBroker();
    broker.setQuote("NFO", token(25000, "CE"), { lastPrice: "100" });
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    await h.stream.subscribeTouchline([key(25000, "CE")]);
    await sync(); // the client's acknowledgement is through
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    const ce = row(chain, 25000, "CE");
    expect(pairs(ce)).toEqual([["100", undefined]]);
    const snap = chain.snapshot();
    expect(snap.missing).not.toContain(tsym(25000, "CE"));
    expect(
      snap.rows.filter((r) => r.token === ce.token).map((r) => r.lastPrice?.toFixed()),
    ).toEqual(["100"]);
    await chain.close();
  });

  it("a key released and acquired again has no old updatedAt", async () => {
    // The chain releases a key the client still holds, the client alone gets a tick, the chain
    // acquires the key again (no new acknowledgement): its row has that tick's values and no
    // updatedAt (the chain received nothing for it since), until its next touchline message.
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    await sync();
    tick(broker, key(25000, "CE"), { lp: "111" });
    await sync();
    await h.stream.subscribeTouchline([key(25000, "CE")]); // the client holds it too
    await sync();
    expect(row(chain, 25000, "CE").updatedAt).not.toBeNull();
    await chain.recenter(25500); // released by the chain, still held by the client
    tick(broker, key(25000, "CE"), { lp: "222" }); // reaches the client only
    await sync();
    await chain.recenter(25000); // acquired again: no new acknowledgement
    expect(pairs(row(chain, 25000, "CE"))).toEqual([["222", undefined]]);
    tick(broker, key(25000, "CE"), { lp: "333" });
    await sync();
    const fresh = row(chain, 25000, "CE");
    expect(fresh.lastPrice?.eq(333)).toBe(true);
    expect(fresh.updatedAt).not.toBeNull();
    await chain.close();
  });

  it("a closed chain keeps its last values", async () => {
    // A closed chain's row does not follow a later tick of a key the client still holds.
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start, sync } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    await h.stream.subscribeTouchline([key(25000, "CE")]);
    tick(broker, key(25000, "CE"), { lp: "111" });
    await sync();
    const last = row(chain, 25000, "CE");
    expect(last.lastPrice?.eq(111)).toBe(true);
    expect(last.updatedAt).not.toBeNull();
    await chain.close();
    tick(broker, key(25000, "CE"), { lp: "222" }); // the client still holds the key
    await sync();
    expect(h.stream.snapshot(key(25000, "CE"))?.["lp"]).toBe("222");
    expect(row(chain, 25000, "CE")).toEqual(last);
    expect(chain.snapshot().rows.filter((r) => r.token === last.token)).toEqual([last]);
  });
});

// --- close and reconnect --------------------------------------------------------------------------------

describe("close and reconnect", () => {
  it("close releases every key; closing the stream drops its chains and the script master", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    await h.stream.subscribeTouchline([key(25000, "CE")]); // the client holds one too
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      underlying: UNDERLYING,
    });
    await vi.waitFor(() => {
      expect(acked(h.wire)).toHaveLength(5); // 25000 CE was sent once only
    }, WAIT);
    tick(broker, key(25000, "PE"), { lp: "31" });
    await vi.waitFor(() => {
      expect(row(chain, 25000, "PE").lastPrice?.eq(31)).toBe(true);
    }, WAIT);
    const last = chain.rows();

    await chain.close();
    expect(chain.closed).toBe(true);
    await chain.close(); // idempotent
    await vi.waitFor(() => {
      expect(unsubscribed(h.wire)).toHaveLength(4);
    }, WAIT);
    // Every key it held, but not the one the client still holds.
    const released = windowKeys([25000, 25050]);
    released.delete(key(25000, "CE"));
    released.add(UNDERLYING);
    expect(new Set(unsubscribed(h.wire))).toEqual(released);
    expect(h.hooks.registry.chainHolders.size).toBe(0);
    expect([...h.hooks.registry.touchline]).toEqual([key(25000, "CE")]);
    expect(h.hooks.feeds.has(chain)).toBe(false);
    expect(chain.rows()).toEqual(last); // a closed chain reads its last values
    await expect(chain.recenter(25100)).rejects.toThrow(/closed/);

    const other = await h.stream.optionChain("NFO", "NIFTY", { strike: 25500, count: 1 });
    const transport = h.hooks.scriptMasterTransport;
    expect(transport).not.toBeNull();
    const mark = h.wire.length;
    await h.stream.close();
    expect(other.closed).toBe(true); // closing the stream closes its chains
    expect(h.hooks.feeds.size).toBe(0);
    expect(h.hooks.chains.size).toBe(0);
    expect(h.hooks.registry.chainHolders.size).toBe(0);
    expect(transport?.isClosed()).toBe(true);
    expect(unsubscribed(h.wire.slice(mark))).toEqual([]);
  });

  for (const outcome of ["completes", "fails"] as const) {
    it(`closing while a recentre's download is held (it then ${outcome}) leaves nothing held`, async () => {
      const broker = niftyBroker();
      const h = chainStream(broker);
      const switcher = new SwitchDispatcher(h.offline);
      h.hooks.scriptMasterDispatcher = switcher;
      await h.stream.connect();
      const chain = await h.stream.optionChain("NFO", "NIFTY", {
        strike: 25000,
        count: 1,
        underlying: UNDERLYING,
      });
      await vi.waitFor(() => {
        expect(acked(h.wire)).toHaveLength(5);
      }, WAIT);
      let open: () => void = () => undefined;
      switcher.gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      forgetNfo(h.stream);
      const before = switcher.requests;
      const recentre = chain.recenter(25500);
      await vi.waitFor(() => {
        expect(switcher.requests).toBe(before + 1); // the download waits at the gate
      }, WAIT);
      // A bad strike is refused at once, not queued behind the held recentre.
      await expect(chain.recenter("abc")).rejects.toThrow(RangeError);

      let closed = false;
      const closing = chain.close().then(() => {
        closed = true;
      });
      expect(chain.closed).toBe(true);
      await Promise.resolve();
      expect(closed).toBe(false); // the release waits for the recentre in progress
      if (outcome === "fails") switcher.target = notFound().agent;
      switcher.gate = null;
      open();
      // Closed meanwhile: that is the error, whatever the download did.
      await expect(recentre).rejects.toThrow(/live option chain is closed/);
      await closing;
      expect(heldBy(h, chain).size).toBe(0);
      expect(h.hooks.registry.chainHolders.size).toBe(0);
      await vi.waitFor(() => {
        expect(new Set(unsubscribed(h.wire))).toEqual(new Set(acked(h.wire)));
      }, WAIT);
    });
  }

  it("closing during an explicit recentre leaves nothing held", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      underlying: UNDERLYING,
    });
    await vi.waitFor(() => {
      expect(acked(h.wire)).toHaveLength(5);
    }, WAIT);
    const recentre = chain.recenter(25500); // reading the script master
    await chain.close();
    await expect(recentre).rejects.toThrow(TradeSmartError);
    expect(heldBy(h, chain).size).toBe(0);
    expect(h.hooks.registry.chainHolders.size).toBe(0);
    await vi.waitFor(() => {
      expect(new Set(unsubscribed(h.wire))).toEqual(new Set(acked(h.wire)));
    }, WAIT);
  });

  it("close waits for a pending onUpdate at most the close timeout", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const clock = new FakeClock(false);
    h.hooks.chainClock = clock;
    let calls = 0;
    const chain = await h.stream.optionChain("NFO", "NIFTY", {
      strike: 25000,
      count: 1,
      onUpdate: () => {
        calls += 1;
        return new Promise<void>(() => undefined); // never settles
      },
    });
    await vi.waitFor(() => {
      expect(calls).toBeGreaterThan(0);
    }, WAIT);
    let done = false;
    const closing = h.stream.close().then(() => {
      done = true;
    });
    await vi.waitFor(() => {
      expect(clock.pending).toBe(1);
    }, WAIT);
    expect(done).toBe(false);
    expect(chain.closed).toBe(true); // dropped at once, before the wait
    clock.advance(2000);
    await closing;
    expect(h.hooks.registry.chainHolders.size).toBe(0);
  });

  it("a reconnect keeps rows and their times until the new acknowledgement; no REST call", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const { start } = syncer(broker, h);
    await start();
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: 25000, count: 1 });
    await vi.waitFor(() => {
      expect(acked(h.wire)).toHaveLength(5);
    }, WAIT);
    tick(broker, key(25000, "CE"), { lp: "40" });
    await vi.waitFor(() => {
      expect(row(chain, 25000, "CE").lastPrice?.eq(40)).toBe(true);
    }, WAIT);
    const heldBack = key(25050, "PE");
    const old = row(chain, 25050, "PE");
    expect(old.updatedAt).not.toBeNull();
    const ceAt = row(chain, 25000, "CE").updatedAt as Date;

    // After the drop, the acknowledgement of one key never arrives.
    const record = h.hooks.tap;
    h.hooks.tap = (parsed) => {
      const raw = parsed.message.raw;
      if (
        h.stream.reconnectCount > 0 &&
        parsed.kind === "TouchlineAck" &&
        `${String(raw["e"])}|${String(raw["tk"])}` === heldBack
      ) {
        return false;
      }
      return record?.(parsed);
    };
    const mark = h.wire.length;
    broker.dropStream();
    await vi.waitFor(() => {
      expect(h.stream.reconnectCount).toBe(1);
    }, WAIT);
    await h.stream.subscribeTouchline([SENTINEL]); // answered after the replay
    await vi.waitFor(() => {
      expect(acked(h.wire.slice(mark))).toContain(SENTINEL);
    }, WAIT);
    const expected = windowKeys([25000, 25050]);
    expected.delete(heldBack);
    expected.add(SENTINEL);
    expect(new Set(acked(h.wire.slice(mark)))).toEqual(expected);
    expect(row(chain, 25050, "PE")).toEqual(old); // values and updatedAt unchanged
    const fresh = row(chain, 25000, "CE");
    expect(fresh.lastPrice?.eq(40)).toBe(true); // the new acknowledgement's value
    // Taken anew from the new acknowledgement (a new instant, never earlier).
    expect(fresh.updatedAt).not.toBe(ceAt);
    expect((fresh.updatedAt as Date).getTime()).toBeGreaterThanOrEqual(ceAt.getTime());
    await chain.close();
    expect(broker.requests).toEqual([]);
  });

  it("strike values are Decimal", async () => {
    const broker = niftyBroker();
    const h = await connected(broker);
    const chain = await h.stream.optionChain("NFO", "NIFTY", { strike: new Decimal("25000") });
    // count defaults to 25: 21 listed strikes at or below 25000 (the list starts at 24000), 20 above.
    expect(chain.strikes).toHaveLength(41);
    expect(chain.strikes.every((s) => s instanceof Decimal)).toBe(true);
    await chain.close();
  });
});

// --- Review Focus 2 with a real chain --------------------------------------------------------------

describe("Review Focus 2: a real chain around a reconnect", () => {
  const keysOf = (frames: readonly Frame[], t: string): string[] =>
    frames.filter((f) => f["t"] === t).flatMap((f) => String(f["k"]).split("#"));

  /** Wait until the server has every frame the client sent so far (a `uo` marker after them). */
  async function flushed(stream: TradeSmartStream, conn: ServerConnection): Promise<void> {
    const markers = conn.framesOf("uo").length + 1;
    await stream.unsubscribeOrders();
    await vi.waitFor(() => {
      expect(conn.framesOf("uo").length).toBe(markers);
    }, WAIT);
  }

  /** The broker's script master, a local recording stream server, refusing at will. */
  async function setup(): Promise<{ stream: TradeSmartStream; server: TestWsServer }> {
    const broker = niftyBroker();
    const server = await TestWsServer.start();
    const probe = broker.stream();
    const offline = streamHooks(probe).scriptMasterDispatcher;
    const base = probe.config;
    void probe.close();
    const stream = new TradeSmartStream(broker.clientId, "offline-synthetic-token", {
      config: ClientConfig.create({
        wsUrl: server.url,
        scriptMasterBaseUrl: base.scriptMasterBaseUrl,
        instrumentsDir: base.instrumentsDir,
        reconnectBackoffBase: 0.01,
        reconnectBackoffCap: 0.02,
        reconnectMaxAttempts: null,
      }),
    });
    streams.push(stream);
    streamHooks(stream).scriptMasterDispatcher = offline;
    await stream.connect();
    return { stream, server };
  }

  async function reconnecting(stream: TradeSmartStream, server: TestWsServer): Promise<void> {
    server.refuse = true; // every attempt fails until allowed again
    server.last.terminate();
    await vi.waitFor(() => {
      expect(stream.state).toBe(StreamState.RECONNECTING);
    }, WAIT);
  }

  async function reconnected(
    stream: TradeSmartStream,
    server: TestWsServer,
    count: number,
  ): Promise<ServerConnection> {
    server.refuse = false;
    await vi.waitFor(() => {
      expect(stream.reconnectCount).toBe(count);
    }, WAIT);
    const conn = server.last;
    await flushed(stream, conn);
    return conn;
  }

  it("a recentre while reconnecting is sent once by the replay; a close leaves nothing", async () => {
    const { stream, server } = await setup();
    try {
      const hooks = streamHooks(stream);
      await stream.subscribeTouchline([SENTINEL]); // the client's own key
      const chain = await stream.optionChain("NFO", "NIFTY", {
        strike: 25000,
        count: 1,
        underlying: UNDERLYING,
      });
      const first = server.last;
      await flushed(stream, first);
      expect(new Set(keysOf(first.frames, "t"))).toEqual(
        new Set([SENTINEL, ...windowKeys([25000, 25050]), UNDERLYING]),
      );

      await reconnecting(stream, server);
      await chain.recenter(25500); // registry only: the stream is not CONNECTED
      expect(chain.centre?.eq(25500)).toBe(true);
      const second = await reconnected(stream, server, 1);
      // Each held key exactly once (the replay), none of the dropped window, no u.
      expect(keysOf(second.frames, "t").sort()).toEqual(
        [SENTINEL, ...windowKeys([25500, 25550]), UNDERLYING].sort(),
      );
      expect(second.framesOf("u")).toEqual([]);

      await reconnecting(stream, server);
      await chain.close(); // registry only again
      expect(hooks.registry.chainHolders.size).toBe(0);
      const third = await reconnected(stream, server, 2);
      expect(keysOf(third.frames, "t")).toEqual([SENTINEL]); // nothing of the chain is left
      expect(third.framesOf("u")).toEqual([]);
    } finally {
      await stream.close();
      await server.stop();
    }
  });
});
