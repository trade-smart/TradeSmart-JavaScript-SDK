// chain_holders.json: the touchline key holders and the tick delivery (sdk-behaviour.md §9.4,
// §9.9), run over the wire. Each case gets a fresh CONNECTED stream on a local recording server;
// the client ops are the public subscribe / unsubscribe, the chain ops the stream's internal
// holder calls (what a live chain uses). After each step:
// - sent: the `t` / `u` frames the server received for that step (a `uo` frame sent right after
//   marks the step's end; it is answered by nothing and changes no touchline state);
// - delivered: the server pushes one `tf` per key named in the case, then a `uk` marker (every
//   non-touchline message reaches the client), and the `tf` keys that reached `onMessage` before
//   the marker are compared.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ClientConfig } from "../../src/config.js";
import { TradeSmartStream, streamHooks } from "../../src/stream/stream.js";
import type { InboundStreamMessage } from "../../src/stream/stream.js";
import { TestWsServer, type Frame } from "../integration/ws-server.js";
import { loadVector } from "./vectors.js";

interface Step {
  op: "client_sub" | "client_unsub" | "chain_acquire" | "chain_release";
  holder: string | null;
  keys: string[];
  expect_sent: { t: string[]; u: string[] };
  expect_client_delivered: string[];
}

interface HolderCase {
  name: string;
  steps: Step[];
}

const vector = loadVector("chain_holders.json") as unknown as { cases: HolderCase[] };
const WAIT = { timeout: 5000, interval: 2 };

let server: TestWsServer;
beforeAll(async () => {
  server = await TestWsServer.start();
});
afterAll(async () => {
  await server.stop();
});

const keysOf = (frames: readonly Frame[], t: string): string[] =>
  frames.filter((f) => f["t"] === t).flatMap((f) => String(f["k"]).split("#"));

describe("chain_holders.json", () => {
  it("has cases", () => {
    expect(vector.cases.length).toBeGreaterThan(0);
  });

  for (const c of vector.cases) {
    it(c.name, async () => {
      const seen: InboundStreamMessage[] = [];
      const stream = new TradeSmartStream("TEST123", "synthetic-holders-token", {
        config: ClientConfig.create({ wsUrl: server.url }),
        onMessage: (message) => {
          seen.push(message);
        },
      });
      try {
        await stream.connect();
        const conn = server.last;
        const hooks = streamHooks(stream);
        const holders = new Map<string, object>();
        const named = [...new Set(c.steps.flatMap((s) => s.keys))].sort();
        let markers = 0;
        for (const [i, step] of c.steps.entries()) {
          const label = `${c.name} step ${String(i)} ${step.op}`;
          const before = conn.frames.length;
          if (step.op === "client_sub") await stream.subscribeTouchline(step.keys);
          else if (step.op === "client_unsub") await stream.unsubscribeTouchline(step.keys);
          else {
            const name = step.holder ?? "";
            if (!holders.has(name)) holders.set(name, { name });
            const holder = holders.get(name) as object;
            if (step.op === "chain_acquire") hooks.chainAcquire(holder, step.keys);
            else hooks.chainRelease(holder, step.keys);
          }
          await stream.unsubscribeOrders(); // the end-of-step marker
          markers += 1;
          await vi.waitFor(() => {
            expect(conn.framesOf("uo").length).toBe(markers);
          }, WAIT);
          const frames = conn.frames.slice(before).filter((f) => f["t"] !== "uo");
          expect(new Set(keysOf(frames, "t")), `${label}: t`).toEqual(new Set(step.expect_sent.t));
          expect(new Set(keysOf(frames, "u")), `${label}: u`).toEqual(new Set(step.expect_sent.u));

          const mark = seen.length;
          for (const key of named) {
            const [e, tk] = key.split("|");
            conn.send({ t: "tf", e, tk, lp: String(i + 1) });
          }
          const sync = `SYNC${String(i)}`;
          conn.send({ t: "uk", k: sync });
          await vi.waitFor(() => {
            expect(seen.some((m) => m.raw["k"] === sync)).toBe(true);
          }, WAIT);
          const delivered = seen
            .slice(mark)
            .filter((m) => m.raw["t"] === "tf")
            .map((m) => `${String(m.raw["e"])}|${String(m.raw["tk"])}`)
            .sort();
          expect(delivered, `${label}: delivered`).toEqual(step.expect_client_delivered);
        }
      } finally {
        await stream.close();
      }
    });
  }
});
