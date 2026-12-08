// The `orders` rate group: place, modify, cancel and exit share one client-side order limit
// (sdk-behaviour.md §3.4; TradeSmart, 2026-12-05: 600 order calls per user per minute,
// modifications and cancellations included). Runs the real client on a fake clock against an
// undici MockAgent that acknowledges every call.
import { afterEach, describe, expect, it } from "vitest";
import { ClientConfig, type ClientConfigInit } from "../../src/config.js";
import { RateLimitError } from "../../src/errors.js";
import { canonicalEndpoint } from "../../src/lib/names.js";
import { scriptedClient, type Reply, type Scripted } from "../helpers/scripted-client.js";

const ORDER_ID = "26120500000001";
const ALERT_ID = "26120500000002";
const ACK = `{"stat":"Ok","norenordno":"${ORDER_ID}","request_time":"10:00:00 05-12-2026"}`;
const CANCEL_ACK = '{"stat":"Ok","request_time":"10:00:00 05-12-2026"}';

const PLACE = {
  exchange: "NSE",
  tradingsymbol: "ITC-EQ",
  quantity: 1,
  transactionType: "BUY",
  product: "CNC",
  orderType: "LIMIT",
  price: "100.05",
};
const MODIFY = {
  exchange: "NSE",
  tradingsymbol: "ITC-EQ",
  quantity: 1,
  price: "100.10",
  orderType: "LIMIT",
  product: "CNC",
};
const OCO = {
  exchange: "NSE",
  tradingsymbol: "RELIANCE-EQ",
  transactionType: "BUY",
  quantity: 1,
  product: "CNC",
  stopLoss: { triggerValue: "1430", price: "1440" },
  target: { triggerValue: "1170", price: "1160" },
  validity: "DAY",
  alertValidity: "GTT",
};

const open: Scripted[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.agent.close();
});

/** A client whose replies are `replies` in turn (the last repeats). */
function rig(replies: readonly Reply[], config: ClientConfigInit = {}): Scripted {
  const s = scriptedClient(replies, { config });
  open.push(s);
  return s;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("the orders rate group", () => {
  it("defaultPerMinuteIs600", () => {
    expect(ClientConfig.create().orderRateLimitPerMinute).toBe(600);
  });

  it("countedEndpoints", () => {
    for (const name of [
      "PlaceOrder",
      "PlaceMultiOrder",
      "ModifyOrder",
      "CancelOrder",
      "ExitSNOOrder",
    ]) {
      expect(canonicalEndpoint(name).rateGroup).toBe("orders");
    }
    // GTT, OCO and iceberg calls are not counted; the other groups are unchanged.
    for (const name of [
      "PlaceGTTOrder",
      "ModifyGTTOrder",
      "CancelGTTOrder",
      "PlaceOCOOrder",
      "ModifyOCOOrder",
      "CancelOCOOrder",
      "PlaceIceBergOrder",
      "ModifyIceBergOrder",
      "CancelIceBergOrder",
    ]) {
      expect(canonicalEndpoint(name).rateGroup).toBeNull();
    }
    expect(canonicalEndpoint("GetQuotes").rateGroup).toBe("quotes");
    expect(canonicalEndpoint("GetQuotesMultiple").rateGroup).toBe("quotes");
    expect(canonicalEndpoint("TPSeries").rateGroup).toBe("tpseries");
    expect(canonicalEndpoint("GetOptionChain").rateGroup).toBe("option_chain");
  });

  it("cancelCountsPerSecond", async () => {
    const s = rig([{ body: CANCEL_ACK }], { rateLimitMode: "raise" });
    for (let i = 0; i < 10; i += 1) await s.client.cancelOrder(ORDER_ID);
    const error = (await caught(s.client.cancelOrder(ORDER_ID))) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.message).toBe("client-side rate limit for orders (10 per second)");
    expect(error.endpoint).toBe("CancelOrder");
    expect(error.httpStatus).toBeNull();
    expect(error.retryAfter).toBe(1);
    expect(s.hits).toBe(10);
  });

  it("cancelWaitsThenSends", async () => {
    const s = rig([{ body: CANCEL_ACK }]); // rateLimitMode "wait", orderRateLimitMaxWait 1
    for (let i = 0; i < 11; i += 1) await s.client.cancelOrder(ORDER_ID);
    expect(s.clock.sleeps).toHaveLength(1);
    expect(s.clock.sleeps[0]).toBeGreaterThan(0);
    expect(s.clock.sleeps[0]).toBeLessThanOrEqual(1000);
    expect(s.hits).toBe(11);
  });

  it("modifyAndExitCountPerMinute", async () => {
    const s = rig([{ body: ACK }], {
      rateLimitMode: "raise",
      orderRateLimitPerSecond: 30,
      algoId: "ALGO1",
    });
    for (let i = 0; i < 600; i += 1) {
      s.clock.time = i * 100; // 10 per second: 300 places, then 200 modifies, then 100 exits
      if (i < 300) await s.client.placeOrder(PLACE);
      else if (i < 500) await s.client.modifyOrder(ORDER_ID, MODIFY);
      else await s.client.exitOrder(ORDER_ID, "B");
    }
    expect(s.hits).toBe(600);
    s.clock.time = 59_950;
    const error = (await caught(s.client.cancelOrder(ORDER_ID))) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.message).toBe("client-side rate limit for orders (600 per minute)");
    expect(error.endpoint).toBe("CancelOrder");
    expect(s.hits).toBe(600);
  });

  it.each(["cancelorder", " ModifyOrder/ ", "EXITSNOORDER"])(
    "requestEscapeHatchCounts %j",
    async (endpoint) => {
      const s = rig([{ body: CANCEL_ACK }], { rateLimitMode: "raise" });
      const send = (): Promise<unknown> =>
        s.client.request(endpoint, { norenordno: ORDER_ID }, { stateChanging: true });
      for (let i = 0; i < 10; i += 1) await send();
      const error = await caught(send());
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as Error).message).toBe("client-side rate limit for orders (10 per second)");
      // the same window as the typed calls
      expect(await caught(s.client.cancelOrder(ORDER_ID))).toBeInstanceOf(RateLimitError);
      expect(s.hits).toBe(10);
    },
  );

  it("gttAndOcoNotCounted", async () => {
    const s = rig(
      [
        ...Array.from({ length: 10 }, () => ({ body: CANCEL_ACK })),
        { body: `{"stat":"OI deleted","al_id":"${ALERT_ID}"}` },
        { body: `{"stat":"OI replaced","al_id":"${ALERT_ID}"}` },
        { body: `{"stat":"OI deleted","al_id":"${ALERT_ID}"}` },
      ],
      { rateLimitMode: "raise" },
    );
    for (let i = 0; i < 10; i += 1) await s.client.cancelOrder(ORDER_ID);
    expect(await caught(s.client.cancelOrder(ORDER_ID))).toBeInstanceOf(RateLimitError);
    expect(await s.client.cancelGtt(ALERT_ID)).toBe(ALERT_ID);
    expect(await s.client.modifyOco(ALERT_ID, OCO)).toBe(ALERT_ID);
    expect(await s.client.cancelOco(ALERT_ID)).toBe(ALERT_ID);
    expect(s.paths.slice(10).map((p) => p.split("/").pop())).toEqual([
      "CancelGTTOrder",
      "ModifyOCOOrder",
      "CancelOCOOrder",
    ]);
  });
});
