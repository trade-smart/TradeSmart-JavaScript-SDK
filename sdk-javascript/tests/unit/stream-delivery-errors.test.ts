// Errors raised outside the ordered callbacks (a live chain's onUpdate) must not defeat the
// backlog merging of §9.7: while one such error waits for onError, later ones are only logged.
import { describe, expect, it } from "vitest";
import type { Logger } from "../../src/lib/log.js";
import { systemClock } from "../../src/lib/ratelimit.js";
import { Delivery } from "../../src/stream/delivery.js";
import { parseMessage } from "../../src/stream/protocol.js";

const quiet: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function tf(lp: number): ReturnType<typeof parseMessage> {
  return parseMessage(JSON.stringify({ t: "tf", e: "NFO", tk: "43000", lp: String(lp) }));
}

describe("Delivery.callbackError under backpressure", () => {
  it("a callback error on every tick, with a slow onTouchline, keeps the backlog merging", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let touchlines = 0;
    const errors: Error[] = [];
    const delivery = new Delivery(
      {},
      {
        onTouchline: async () => {
          touchlines += 1;
          if (touchlines === 1) await gate; // the consumer is stuck on the first tick
        },
        onError: (error) => {
          errors.push(error);
        },
      },
      4,
      quiet,
      systemClock,
    );
    delivery.message(tf(1));
    await new Promise((resolve) => setTimeout(resolve, 0)); // the loop takes it and blocks
    for (let i = 2; i <= 200; i += 1) {
      delivery.message(tf(i));
      delivery.callbackError(new Error(`onUpdate bug ${String(i)}`), "onUpdate");
    }
    release();
    delivery.ended(null);
    await delivery.loopDone;
    // Merging still bounds the backlog: a handful of touchlines, not 200.
    expect(touchlines).toBeLessThanOrEqual(8);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.length).toBeLessThanOrEqual(2);
  });

  it("a limit refusal reaches onError even while an onUpdate error waits", async () => {
    const errors: string[] = [];
    const delivery = new Delivery(
      {},
      {
        onError: (error) => {
          errors.push(error.message);
        },
      },
      4,
      quiet,
      systemClock,
    );
    delivery.callbackError(new Error("onUpdate bug"), "onUpdate");
    delivery.callbackError(new Error("onUpdate bug again"), "onUpdate");
    delivery.callbackError(new Error("limit refused"), "live option chain");
    delivery.ended(null);
    await delivery.loopDone;
    expect(errors).toEqual(["onUpdate bug", "limit refused"]);
  });

  it("a later callback error reaches onError again once the waiting one was delivered", async () => {
    const errors: Error[] = [];
    const delivery = new Delivery(
      {},
      {
        onError: (error) => {
          errors.push(error);
        },
      },
      4,
      quiet,
      systemClock,
    );
    delivery.callbackError(new Error("first"), "onUpdate");
    await new Promise((resolve) => setTimeout(resolve, 0));
    delivery.callbackError(new Error("second"), "onUpdate");
    delivery.ended(null);
    await delivery.loopDone;
    expect(errors.map((e) => e.message)).toEqual(["first", "second"]);
  });
});
