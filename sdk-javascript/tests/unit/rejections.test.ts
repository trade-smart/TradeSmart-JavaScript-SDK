// Typed price-band refusals (sdk-behaviour.md 4.2.2): `rejectionKind` and `PriceBandError`.
import { afterEach, describe, expect, it } from "vitest";
import { OrderRejectedError, PriceBandError } from "../../src/errors.js";
import { rejectionKind } from "../../src/lib/rejections.js";
import { scriptedClient, type Reply, type Scripted } from "../helpers/scripted-client.js";
import type { PlaceOrderParams } from "../../src/client.js";

const NSE_LPP = "17070: The Price is out of the current LPP range.";

const LIMIT_SELL: PlaceOrderParams = {
  exchange: "NFO",
  tradingsymbol: "NIFTY26DEC26000CE",
  quantity: 65,
  transactionType: "SELL",
  product: "MIS",
  orderType: "LIMIT",
  price: "0.10",
};
const MODIFY = {
  exchange: "NFO",
  tradingsymbol: "NIFTY26DEC26000CE",
  quantity: 65,
  price: "0.10",
  orderType: "LIMIT",
  product: "MIS",
} as const;

const open: Scripted[] = [];
function scripted(replies: Reply[]): Scripted {
  const s = scriptedClient(replies);
  open.push(s);
  return s;
}
afterEach(async () => {
  while (open.length > 0) await open.pop()?.agent.close();
});

const notOk = (emsg: string): Reply => ({ body: JSON.stringify({ stat: "Not_Ok", emsg }) });

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

describe("rejectionKind", () => {
  it("noneAndEmptyAreNone", () => {
    expect(rejectionKind(null)).toBeNull();
    expect(rejectionKind(undefined)).toBeNull();
    expect(rejectionKind("")).toBeNull();
  });

  it("a value that is not text is none and never throws", () => {
    expect(rejectionKind(5 as unknown as string)).toBeNull();
    expect(rejectionKind({} as unknown as string)).toBeNull();
  });

  it("folds ASCII letter case only", () => {
    expect(rejectionKind("beyond lpp limit")).toBe("price_band");
    expect(rejectionKind("BEYOND LPP LIMIT")).toBe("price_band");
    expect(rejectionKind("BEYOND LPP LıMıT")).toBeNull(); // dotless i
    expect(rejectionKind("beyond lpp lſimit")).toBeNull(); // long s is not an ASCII s
    expect(rejectionKind("check circuit limit")).toBe("price_band");
    expect(rejectionKind("LPP")).toBeNull();
    expect(rejectionKind("circuit limit")).toBeNull();
  });
});

describe("PriceBandError", () => {
  it("priceBandIsOrderRejected", () => {
    const error = new PriceBandError("x", { endpoint: "PlaceOrder", httpStatus: 200 });
    expect(error).toBeInstanceOf(OrderRejectedError);
    expect(error.name).toBe("PriceBandError");
  });

  it("placeOrderLppRaisesPriceBand", async () => {
    const s = scripted([notOk(NSE_LPP)]);
    const error = await rejection(s.client.placeOrder(LIMIT_SELL));
    expect(error).toBeInstanceOf(PriceBandError);
    expect(error).toBeInstanceOf(OrderRejectedError);
    const e = error as PriceBandError;
    expect(e.emsg).toBe(NSE_LPP);
    expect(e.endpoint).toBe("PlaceOrder");
    expect(e.httpStatus).toBe(200);
    expect(e.raw).toMatchObject({ stat: "Not_Ok", emsg: NSE_LPP });
    expect(s.hits).toBe(1);
  });

  it("modifyOrder and exitOrder LPP raise PriceBandError, one request each", async () => {
    const s = scripted([notOk("SELL ORDER PRICE [0.10000000] IS BEYOND LPP LIMIT: [36.00000000]")]);
    expect(await rejection(s.client.modifyOrder("26111000000001", MODIFY))).toBeInstanceOf(
      PriceBandError,
    );
    expect(await rejection(s.client.exitOrder("26111000000001", "BO"))).toBeInstanceOf(
      PriceBandError,
    );
    expect(s.hits).toBe(2);
  });

  it("PlaceMultiOrder through request() raises PriceBandError", async () => {
    const s = scripted([notOk(NSE_LPP)]);
    const error = await rejection(
      s.client.request("placemultiorder", {}, { stateChanging: true, expect: "list" }),
    );
    expect(error).toBeInstanceOf(PriceBandError);
    expect(s.hits).toBe(1);
  });

  it("an HTTP 500 Not_Ok with an LPP text is still PriceBandError", async () => {
    const s = scripted([{ status: 500, body: JSON.stringify({ stat: "Not_Ok", emsg: NSE_LPP }) }]);
    expect(await rejection(s.client.placeOrder(LIMIT_SELL))).toBeInstanceOf(PriceBandError);
    expect(s.hits).toBe(1);
  });

  it("cancelOrderLppStaysOrderRejected", async () => {
    const s = scripted([notOk(NSE_LPP)]);
    const error = await rejection(s.client.cancelOrder("26111000000001"));
    expect(error).toBeInstanceOf(OrderRejectedError);
    expect(error).not.toBeInstanceOf(PriceBandError);
    expect((error as Error).name).toBe("OrderRejectedError");
  });

  it("another refusal stays OrderRejectedError", async () => {
    const s = scripted([notOk("RMS:Margin Exceeds")]);
    const error = await rejection(s.client.placeOrder(LIMIT_SELL));
    expect((error as Error).name).toBe("OrderRejectedError");
  });
});
