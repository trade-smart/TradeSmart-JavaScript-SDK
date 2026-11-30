// The fixed `option_chain` rate group (sdk-behaviour.md §3.4) and the `count` cap of 1 to 50 on
// `optionChain` / `optionChainSnapshot` (§2.3, §11.4).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientConfig } from "../../src/config.js";
import { RateLimitError, RequestValidationError } from "../../src/errors.js";
import { canonicalEndpoint } from "../../src/lib/names.js";
import { RateLimiter } from "../../src/lib/ratelimit.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { scriptedClient, type Scripted } from "../helpers/scripted-client.js";

const EMPTY_CHAIN = '{"stat":"Ok","values":[]}';

const open: Scripted[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.agent.close();
});

function scripted(config: Parameters<typeof scriptedClient>[1] = {}): Scripted {
  const s = scriptedClient([{ body: EMPTY_CHAIN }], config);
  open.push(s);
  return s;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("option_chain rate group", () => {
  it("GetOptionChain is in the option_chain group, any letter case", () => {
    expect(canonicalEndpoint("GetOptionChain").rateGroup).toBe("option_chain");
    expect(canonicalEndpoint("getoptionchain").endpoint).toBe("GetOptionChain");
    expect(canonicalEndpoint("/GETOPTIONCHAIN ").rateGroup).toBe("option_chain");
  });

  it("allows 5 per second; the 6th waits for the rest of the second", async () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(ClientConfig.create({}), clock);
    for (let i = 0; i < 5; i++) await rl.acquire("option_chain", "GetOptionChain");
    expect(clock.sleeps).toEqual([]);
    clock.time = 300;
    await rl.acquire("option_chain", "GetOptionChain");
    expect(clock.sleeps).toEqual([700]);
  });

  it("raise mode: the 6th in a second raises naming the second window", async () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(ClientConfig.create({ rateLimitMode: "raise" }), clock);
    for (let i = 0; i < 5; i++) await rl.acquire("option_chain", "GetOptionChain");
    const err = await caught(rl.acquire("option_chain", "GetOptionChain"));
    expect(err).toBeInstanceOf(RateLimitError);
    const e = err as RateLimitError;
    expect(e.message).toBe("client-side rate limit for option_chain (5 per second)");
    expect(e.endpoint).toBe("GetOptionChain");
    expect(e.httpStatus).toBeNull();
    expect(e.retryAfter).toBe(1);
  });

  it("raise mode: the 61st in a minute raises naming the minute window", async () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(ClientConfig.create({ rateLimitMode: "raise" }), clock);
    for (let i = 0; i < 60; i++) {
      await rl.acquire("option_chain", "GetOptionChain");
      clock.time += 250; // 4 per second never trips the second window
    }
    const err = await caught(rl.acquire("option_chain", "GetOptionChain"));
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).message).toBe(
      "client-side rate limit for option_chain (60 per minute)",
    );
  });

  it("wait mode waits without a cap for the minute window", async () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(ClientConfig.create({}), clock);
    for (let i = 0; i < 60; i++) {
      await rl.acquire("option_chain", "GetOptionChain");
      clock.time += 250;
    }
    await rl.acquire("option_chain", "GetOptionChain");
    expect(clock.sleeps).toEqual([45_000]);
  });

  it("is fixed: no ClientConfig setting names it, and order and quote settings leave it alone", async () => {
    const cfg = ClientConfig.create({
      rateLimitMode: "raise",
      orderRateLimitPerSecond: 30,
      orderRateLimitPerMinute: 600,
      algoId: "ALGO1",
    });
    expect(Object.keys(cfg).filter((k) => /chain/i.test(k))).toEqual([]);
    const rl = new RateLimiter(cfg, new FakeClock());
    for (let i = 0; i < 5; i++) await rl.acquire("option_chain", "GetOptionChain");
    await expect(rl.acquire("option_chain", "GetOptionChain")).rejects.toThrow(RateLimitError);
  });

  it("is per client instance", async () => {
    const clock = new FakeClock();
    const a = new RateLimiter(ClientConfig.create({ rateLimitMode: "raise" }), clock);
    const b = new RateLimiter(ClientConfig.create({ rateLimitMode: "raise" }), clock);
    for (let i = 0; i < 5; i++) await a.acquire("option_chain", "GetOptionChain");
    await b.acquire("option_chain", "GetOptionChain");
    await expect(a.acquire("option_chain", "GetOptionChain")).rejects.toThrow(RateLimitError);
  });

  it("the client's 6th optionChain in a second raises in raise mode, nothing sent", async () => {
    const s = scripted({ config: { rateLimitMode: "raise" } });
    for (let i = 0; i < 5; i++) await s.client.optionChain("NFO", "NIFTY", "25000", 2);
    const err = await caught(s.client.optionChain("NFO", "NIFTY", "25000", 2));
    expect(err).toBeInstanceOf(RateLimitError);
    expect(s.hits).toBe(5);
  });

  it("request('GetOptionChain') counts in the same group as optionChain", async () => {
    const s = scripted({ config: { rateLimitMode: "raise" } });
    for (let i = 0; i < 4; i++) await s.client.optionChain("NFO", "NIFTY", "25000", 2);
    await s.client.request("getoptionchain", {}, { stateChanging: false, expect: "object" });
    const err = await caught(s.client.optionChain("NFO", "NIFTY", "25000", 2));
    expect(err).toBeInstanceOf(RateLimitError);
    expect(s.hits).toBe(5);
  });
});

describe("option_chain count", () => {
  for (const count of [0, 51, -1, 1000, 2.5]) {
    it(`count ${String(count)} is refused before any request`, async () => {
      const s = scripted();
      const direct = await caught(s.client.optionChain("NFO", "NIFTY", "25000", count));
      expect(direct).toBeInstanceOf(RequestValidationError);
      expect((direct as RequestValidationError).errors[0]?.loc).toEqual(["cnt"]);
      const snap = await caught(s.client.optionChainSnapshot("NFO", "NIFTY", "25000", { count }));
      expect(snap).toBeInstanceOf(RequestValidationError);
      expect((snap as RequestValidationError).errors[0]?.loc).toEqual(["cnt"]);
      expect(s.sends).toBe(0);
    });
  }

  it("a count above 50 is a less_than_equal error, below 1 greater_than_equal", async () => {
    const s = scripted();
    const high = (await caught(
      s.client.optionChain("NFO", "NIFTY", "25000", 51),
    )) as RequestValidationError;
    expect(high.errors[0]?.type).toBe("less_than_equal");
    const low = (await caught(
      s.client.optionChain("NFO", "NIFTY", "25000", 0),
    )) as RequestValidationError;
    expect(low.errors[0]?.type).toBe("greater_than_equal");
  });

  for (const count of [1, 50]) {
    it(`count ${String(count)} is sent as cnt`, async () => {
      const s = scripted();
      await s.client.optionChain("NFO", "NIFTY", "25000", count);
      expect(s.hits).toBe(1);
      expect(s.bodies[0]).toContain(`"cnt":"${String(count)}"`);
    });
  }
});

describe("optionChainSnapshot rate groups", () => {
  it("its GetOptionChain counts in option_chain and its quotes in quotes", async () => {
    const fixtures = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../specifications/test-fixtures",
    );
    const fixture = (name: string): string => readFileSync(path.join(fixtures, name), "utf8");
    const s = scriptedClient([
      { body: fixture("option_chain_success.json") },
      { body: fixture("get_quotes_success.json") },
    ]);
    open.push(s);
    const acquired: [string | null, string][] = [];
    const spy = vi.spyOn(RateLimiter.prototype, "acquire").mockImplementation((group, endpoint) => {
      acquired.push([group, endpoint]);
      return Promise.resolve();
    });
    try {
      await s.client.optionChainSnapshot("NFO", "TCS30JUN26C2300", "2300", { count: 2 });
    } finally {
      spy.mockRestore();
    }
    expect(acquired[0]).toEqual(["option_chain", "GetOptionChain"]);
    const rest = acquired.slice(1);
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.every(([group, endpoint]) => group === "quotes" && endpoint === "GetQuotes")).toBe(
      true,
    );
  });
});
