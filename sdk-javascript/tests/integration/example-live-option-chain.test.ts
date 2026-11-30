// The live option chain example runs offline, as shipped: importing it runs the whole script
// against the offline broker (the `tradesmart` imports resolve to src/ through vitest's alias, as
// tsconfig `paths` do for the type-check). It throws on a failed check; its printed lines are
// checked here too.
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("examples/live-option-chain.ts", () => {
  it("runs on the offline broker: window, ticks, snapshot, recentre, follow, no REST", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(`error: ${args.map(String).join(" ")}`);
    });

    await import("../../examples/live-option-chain.ts");

    expect(lines.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect(lines).toContainEqual(
      expect.stringMatching(/^NIFTY \d{4}-\d{2}-\d{2}: window 24900\.\.25200$/),
    );
    expect(lines).toContain("25000 CE last=120 oi=150000 bid=119.5 ask=120.5");
    expect(lines).toContain("25000 PE last=95 oi=210000 bid=94.5 ask=95.5");
    expect(lines).toContain("pcr=1.4 rows=8 missing=0");
    expect(lines).toContain("recentred on 25300: 25200, 25300, 25400, 25500");
    expect(lines).toContain("followed the underlying to 24800");
    expect(lines).toContain("chain closed: true");
    expect(lines.at(-1)).toBe("REST requests: 0");
  }, 60_000);
});
