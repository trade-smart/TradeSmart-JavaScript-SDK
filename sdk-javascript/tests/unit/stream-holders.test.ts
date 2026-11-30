// The touchline key holders of the subscription registry (sdk-behaviour.md §9.4, §9.9): the
// client and each live option chain hold keys; the replay and the 1000 limit use the union.
// The shared vectors run over the wire in tests/conformance/chain_holders.test.ts.
import { describe, expect, it } from "vitest";
import { SubscriptionLimitError } from "../../src/errors.js";
import { SubscriptionRegistry, messageKey } from "../../src/stream/state.js";

const A = { name: "A" };
const B = { name: "B" };

describe("SubscriptionRegistry holders", () => {
  it("acquire returns only the keys that had no holder, once each, in order", () => {
    const registry = new SubscriptionRegistry();
    registry.addTouchline(["NFO|1"]);
    expect(registry.acquire(A, ["NFO|2", "NFO|1", "NFO|2", "NFO|3"])).toEqual(["NFO|2", "NFO|3"]);
    expect(registry.acquire(B, ["NFO|3", "NFO|4"])).toEqual(["NFO|4"]);
    expect(registry.acquire(A, ["NFO|2"])).toEqual([]); // already its own
    expect([...registry.heldBy(A)].sort()).toEqual(["NFO|1", "NFO|2", "NFO|3"]);
    expect([...registry.heldBy(B)].sort()).toEqual(["NFO|3", "NFO|4"]);
  });

  it("release returns the keys it held last and the client does not hold", () => {
    const registry = new SubscriptionRegistry();
    registry.addTouchline(["NFO|1"]);
    registry.acquire(A, ["NFO|1", "NFO|2", "NFO|3"]);
    registry.acquire(B, ["NFO|3"]);
    expect(registry.release(A, ["NFO|1", "NFO|2", "NFO|3", "NFO|9", "NFO|2"])).toEqual(["NFO|2"]);
    expect(registry.release(A, ["NFO|3"])).toEqual([]); // no longer its key: ignored
    expect(registry.release(B, ["NFO|3"])).toEqual(["NFO|3"]);
    expect(registry.chainHolders.size).toBe(0);
    expect([...registry.touchline]).toEqual(["NFO|1"]);
  });

  it("the client's unsubscribe returns the keys no chain holds, in the order given", () => {
    const registry = new SubscriptionRegistry();
    registry.addTouchline(["NFO|3", "NFO|1", "NFO|2"]);
    registry.acquire(A, ["NFO|2"]);
    expect(registry.removeClientTouchline(["NFO|3", "NFO|2", "NFO|1"])).toEqual(["NFO|3", "NFO|1"]);
    expect(registry.clientHolds("NFO|2")).toBe(false);
    expect([...registry.touchline]).toEqual(["NFO|2"]);
  });

  it("delivers to the client unless a chain holds the key and the client does not", () => {
    const registry = new SubscriptionRegistry();
    registry.addTouchline(["NFO|1"]);
    registry.acquire(A, ["NFO|1", "NFO|2"]);
    expect(registry.deliversToClient("NFO|1")).toBe(true); // the client holds it
    expect(registry.deliversToClient("NFO|2")).toBe(false); // chain only
    expect(registry.deliversToClient("NFO|3")).toBe(true); // no one: late ticks still arrive
  });

  it("the replay and the limit count every holder's keys once", () => {
    const registry = new SubscriptionRegistry();
    registry.addTouchline(["NFO|2"]);
    registry.acquire(A, ["NFO|1", "NFO|2"]);
    registry.acquire(B, ["NFO|2", "NFO|3"]);
    registry.addDepth(["NFO|1"]);
    expect(registry.restoreMessages("U1")).toEqual([
      { t: "t", k: "NFO|1#NFO|2#NFO|3" },
      { t: "d", k: "NFO|1" },
    ]);
    const filler = Array.from({ length: 996 }, (_, i) => `NSE|${String(10_000 + i)}`);
    expect(() => {
      registry.ensureCapacity({ touchline: [...filler, "NFO|3"] }); // 3 + 996 + 1 depth = 1000
    }).not.toThrow();
    expect(() => {
      registry.ensureCapacity({ touchline: [...filler, "NSE|1"] });
    }).toThrow(SubscriptionLimitError);
  });

  it("touchline is a fresh union, not the registry's own set", () => {
    const registry = new SubscriptionRegistry();
    registry.addTouchline(["NFO|1"]);
    const keys = registry.touchline;
    keys.add("NFO|9");
    expect([...registry.touchline]).toEqual(["NFO|1"]);
  });
});

describe("messageKey", () => {
  it("is EXCH|TOKEN of a message, or null without both", () => {
    expect(messageKey({ e: "NFO", tk: "1" })).toBe("NFO|1");
    expect(messageKey({ e: "NFO" })).toBeNull();
    expect(messageKey({ tk: "1" })).toBeNull();
    expect(messageKey({ e: "", tk: "1" })).toBeNull();
  });
});
