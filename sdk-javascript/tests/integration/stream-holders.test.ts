// Touchline key holders on a real TradeSmartStream (sdk-behaviour.md §9.4, §9.9): a live chain
// holds keys next to the client. These tests drive the stream's internal holder calls (what the
// live chain uses) against a local recording server. Sync points, no fixed sleeps: a frame the
// client sends after a step (`uo`) marks the step's end at the server, and a `uk` the server sends
// after its ticks marks their end at the client (every non-touchline message reaches it).
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientConfig } from "../../src/config.js";
import { SubscriptionLimitError, TradeSmartError } from "../../src/errors.js";
import type { Logger, LogContext } from "../../src/lib/log.js";
import type { TouchlineAck, TouchlineFeed } from "../../src/models/generated/stream.js";
import { StreamState } from "../../src/stream/state.js";
import {
  TradeSmartStream,
  streamHooks,
  type InboundStreamMessage,
  type StreamOptions,
} from "../../src/stream/stream.js";
import { TestWsServer, type Frame, type ServerConnection } from "./ws-server.js";

const WAIT = { timeout: 5000, interval: 2 };
// Chain holders (any object).
const A = { holder: "A" };
const B = { holder: "B" };
const C = { holder: "C" };

interface Line {
  level: string;
  msg: string;
  ctx: LogContext | undefined;
}

const servers: TestWsServer[] = [];
const streams: TradeSmartStream[] = [];

afterEach(async () => {
  while (streams.length > 0) await streams.pop()?.close();
  while (servers.length > 0) await servers.pop()?.stop();
});

async function setup(options: StreamOptions = {}): Promise<{
  server: TestWsServer;
  stream: TradeSmartStream;
  seen: InboundStreamMessage[];
  lines: Line[];
}> {
  const server = await TestWsServer.start();
  servers.push(server);
  const lines: Line[] = [];
  const at =
    (level: string) =>
    (msg: string, ctx?: LogContext): void => {
      lines.push({ level, msg, ctx });
    };
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
  const seen: InboundStreamMessage[] = [];
  const stream = new TradeSmartStream("TEST123", "synthetic-holders-token", {
    onMessage: (message) => {
      seen.push(message);
    },
    ...options,
    config: ClientConfig.create({
      wsUrl: server.url,
      reconnectBackoffBase: 0.01,
      reconnectBackoffCap: 0.02,
      logger,
    }),
  });
  streams.push(stream);
  await stream.connect();
  return { server, stream, seen, lines };
}

const keysOf = (frames: readonly Frame[], t: string): string[] =>
  frames.filter((f) => f["t"] === t).flatMap((f) => String(f["k"]).split("#"));

const touchlineKeys = (messages: readonly { raw: Readonly<Record<string, unknown>> }[]): string[] =>
  messages
    .filter((m) => m.raw["t"] === "tk" || m.raw["t"] === "tf")
    .map((m) => `${String(m.raw["e"])}|${String(m.raw["tk"])}`);

/** Wait until the server has every frame the client sent so far (a `uo` marker after them). */
async function flushed(stream: TradeSmartStream, conn: ServerConnection): Promise<void> {
  const markers = conn.framesOf("uo").length + 1;
  await stream.unsubscribeOrders();
  await vi.waitFor(() => {
    expect(conn.framesOf("uo").length).toBe(markers);
  }, WAIT);
}

let syncs = 0;
/** Push `frames`, then wait until the client has received all of them (a `uk` marker). */
async function push(
  conn: ServerConnection,
  seen: readonly InboundStreamMessage[],
  frames: readonly Frame[],
): Promise<void> {
  syncs += 1;
  const sync = `SYNC${String(syncs)}`;
  for (const frame of frames) conn.send(frame);
  conn.send({ t: "uk", k: sync });
  await vi.waitFor(() => {
    expect(seen.some((m) => m.raw["k"] === sync)).toBe(true);
  }, WAIT);
}

const tf = (key: string, lp: string): Frame => {
  const [e, tk] = key.split("|");
  return { t: "tf", e, tk, lp };
};
const tk = (key: string): Frame => {
  const [e, token] = key.split("|");
  return { t: "tk", e, tk: token, lp: "0.00" };
};

type Touchline = TouchlineAck | TouchlineFeed;

describe("Review Focus 1: the client's unsubscribe never unsubscribes a chain-held key", () => {
  it("sends no u, the chain keeps updating and the client's handlers stop getting it", async () => {
    const { server, stream, seen } = await setup();
    const conn = server.last;
    const hooks = streamHooks(stream);
    const fed: Touchline[] = [];
    const chain = {};
    hooks.feeds.set(chain, (message) => {
      fed.push(message);
    });
    await stream.subscribeTouchline(["NFO|1001"]);
    hooks.chainAcquire(chain, ["NFO|1001", "NFO|1002"]);
    await stream.unsubscribeTouchline(["NFO|1001"]);
    await flushed(stream, conn);
    expect(keysOf(conn.frames, "t")).toEqual(["NFO|1001", "NFO|1002"]);
    expect(conn.framesOf("u")).toEqual([]); // no u was sent

    const mark = seen.length;
    await push(conn, seen, [tf("NFO|1001", "101"), tf("NFO|1002", "102")]);
    // The chain receives both keys (it holds them) ...
    expect(touchlineKeys(fed)).toEqual(["NFO|1001", "NFO|1002"]);
    // ... but the client, which unsubscribed, gets neither.
    expect(touchlineKeys(seen.slice(mark))).toEqual([]);
    expect(hooks.registry.clientHolds("NFO|1001")).toBe(false);
    expect([...hooks.registry.touchline].sort()).toEqual(["NFO|1001", "NFO|1002"]);

    // Once the last holder lets go, u goes out and late ticks reach the client again.
    hooks.chainRelease(chain, ["NFO|1001", "NFO|1002"]);
    await flushed(stream, conn);
    expect(keysOf(conn.frames, "u")).toEqual(["NFO|1001", "NFO|1002"]);
    const later = seen.length;
    await push(conn, seen, [tf("NFO|1001", "103")]);
    expect(touchlineKeys(seen.slice(later))).toEqual(["NFO|1001"]);
  });
});

describe("tick delivery", () => {
  it("chain-only ticks never reach onMessage, onTouchline or iteration", async () => {
    const touchline: string[] = [];
    const { server, stream, seen } = await setup({
      onTouchline: (message) => {
        touchline.push(String(message.raw["tk"]));
      },
    });
    const iterator = stream[Symbol.asyncIterator]();
    const conn = server.last;
    const hooks = streamHooks(stream);
    const fed: Touchline[] = [];
    const chain = {};
    hooks.feeds.set(chain, (message) => {
      fed.push(message);
    });
    hooks.chainAcquire(chain, ["NFO|1001"]);
    await stream.subscribeTouchline(["NFO|1009"]);
    await push(conn, seen, [
      tk("NFO|1001"),
      tf("NFO|1001", "101"),
      tf("NFO|1001", "102"),
      tf("NFO|1009", "9"),
    ]);
    expect(fed.map((m) => m.raw["t"])).toEqual(["tk", "tf", "tf"]); // the chain got its ack too
    expect(touchlineKeys(seen)).toEqual(["NFO|1009"]);
    expect(touchline).toEqual(["1009"]);
    const iterated: InboundStreamMessage[] = [];
    while (!iterated.some((m) => m.raw["t"] === "uk")) {
      const next = await iterator.next();
      if (next.done === true) break;
      iterated.push(next.value);
    }
    expect(touchlineKeys(iterated)).toEqual(["NFO|1009"]);
  });

  it("a stream without chains delivers every tick, held or not", async () => {
    const { server, stream, seen } = await setup();
    const conn = server.last;
    await stream.subscribeTouchline(["NFO|1001"]);
    await stream.unsubscribeTouchline(["NFO|1001"]);
    await push(conn, seen, [tf("NFO|1001", "1"), tf("NFO|1002", "2")]);
    expect(touchlineKeys(seen)).toEqual(["NFO|1001", "NFO|1002"]);
  });

  it("the uk a chain's u causes still reaches the client", async () => {
    const { server, stream, seen } = await setup();
    const conn = server.last;
    const hooks = streamHooks(stream);
    hooks.chainAcquire(A, ["NFO|1001"]);
    hooks.chainRelease(A, ["NFO|1001"]);
    await flushed(stream, conn);
    conn.send({ t: "uk", k: "NFO|1001" });
    await vi.waitFor(() => {
      expect(seen.some((m) => m.raw["t"] === "uk" && m.raw["k"] === "NFO|1001")).toBe(true);
    }, WAIT);
  });

  it("a throwing chain feed is logged and never stops the reader", async () => {
    const { server, stream, seen, lines } = await setup();
    const conn = server.last;
    const hooks = streamHooks(stream);
    hooks.feeds.set(A, () => {
      throw new Error("chain bug");
    });
    hooks.chainAcquire(A, ["NFO|1001"]);
    await stream.subscribeTouchline(["NFO|1009"]);
    await push(conn, seen, [tf("NFO|1001", "1"), tf("NFO|1009", "9")]);
    expect(touchlineKeys(seen)).toEqual(["NFO|1009"]);
    expect(stream.state).toBe(StreamState.CONNECTED);
    expect(lines.filter((l) => l.level === "error").map((l) => l.msg)).toEqual([
      "live option chain feed raised",
    ]);
  });
});

describe("sends", () => {
  it("the client's subscribe always sends t, also for a chain-held key", async () => {
    const { server, stream } = await setup();
    const conn = server.last;
    const hooks = streamHooks(stream);
    hooks.chainAcquire(A, ["NFO|1001"]);
    await stream.subscribeTouchline(["NFO|1001"]);
    await stream.unsubscribeTouchline(["NFO|1001"]); // the chain holds it: no u
    await stream.subscribeTouchline(["NFO|1001"]);
    await flushed(stream, conn);
    expect(keysOf(conn.frames, "t")).toEqual(["NFO|1001", "NFO|1001", "NFO|1001"]);
    expect(conn.framesOf("u")).toEqual([]);
  });

  it("an acquire over the limit throws, registers nothing and sends nothing", async () => {
    const { server, stream } = await setup();
    const conn = server.last;
    const hooks = streamHooks(stream);
    const filler = Array.from({ length: 999 }, (_, i) => `NSE|${String(10_000 + i)}`);
    await stream.subscribeTouchline(filler);
    expect(() => {
      hooks.chainAcquire(A, ["NFO|1001", "NFO|1002"]);
    }).toThrow(SubscriptionLimitError);
    hooks.chainAcquire(B, ["NSE|10000"]); // held already: no room needed
    await flushed(stream, conn);
    expect(conn.framesOf("t")).toHaveLength(1);
    expect(hooks.registry.heldBy(A).size).toBe(0);
    expect([...hooks.registry.heldBy(B)]).toEqual(["NSE|10000"]);
  });

  it("an acquire on a closed stream throws; a release never does", async () => {
    const { stream } = await setup();
    const hooks = streamHooks(stream);
    hooks.chainAcquire(A, ["NFO|1001"]);
    await stream.close();
    expect(() => {
      hooks.chainAcquire(A, ["NFO|1002"]);
    }).toThrow(TradeSmartError);
    expect(() => {
      hooks.chainRelease(A, ["NFO|1001"]);
    }).not.toThrow();
  });
});

describe("Review Focus 2: holder changes around a reconnect's replay are sent exactly once", () => {
  it("changes made while reconnecting are replayed once; changes right after it are sent once", async () => {
    const hooksRef: { current: ReturnType<typeof streamHooks> | null } = { current: null };
    let reconnecting = 0;
    let connected = 0;
    const { server, stream } = await setup({
      onStateChange: (state) => {
        const hooks = hooksRef.current;
        if (hooks === null) return;
        if (state === StreamState.RECONNECTING) {
          reconnecting += 1;
          // Registry only (not CONNECTED): the replay sends them.
          hooks.chainAcquire(B, ["NFO|1002", "NFO|1003"]);
          hooks.chainRelease(A, ["NFO|1001", "NFO|1002"]);
        } else if (state === StreamState.CONNECTED && reconnecting > 0) {
          connected += 1;
          // Right after the replay, in the same step: sent once, by this call.
          hooks.chainAcquire(C, ["NFO|1003", "NFO|1004"]);
        }
      },
    });
    const hooks = streamHooks(stream);
    hooksRef.current = hooks;
    await stream.subscribeTouchline(["NFO|1009"]);
    hooks.chainAcquire(A, ["NFO|1001", "NFO|1002"]);
    await flushed(stream, server.last);
    const first = server.last;

    first.terminate();
    await vi.waitFor(() => {
      expect(stream.reconnectCount).toBe(1);
    }, WAIT);
    const conn = server.last;
    expect(conn).not.toBe(first);
    await flushed(stream, conn);
    expect([reconnecting, connected]).toEqual([1, 1]);
    const t = conn.framesOf("t").map((f) => String(f["k"]));
    // The replay (sorted union), then C's one new key; NFO|1001 was released before the replay.
    expect(t).toEqual(["NFO|1002#NFO|1003#NFO|1009", "NFO|1004"]);
    expect(conn.framesOf("u")).toEqual([]);

    // Releasing the last holders leaves only the client's key subscribed.
    hooks.chainRelease(B, ["NFO|1002", "NFO|1003"]);
    hooks.chainRelease(C, ["NFO|1003", "NFO|1004"]);
    await flushed(stream, conn);
    expect(new Set(keysOf(conn.frames, "u"))).toEqual(
      new Set(["NFO|1002", "NFO|1003", "NFO|1004"]),
    );
    expect([...hooks.registry.touchline]).toEqual(["NFO|1009"]);
  });
});
