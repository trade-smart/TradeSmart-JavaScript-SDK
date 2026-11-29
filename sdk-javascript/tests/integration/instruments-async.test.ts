// instruments() does not block the event loop: the parse yields to the event loop every 10,000
// rows and the zip is inflated asynchronously. Deterministic: ticks are counted with setImmediate,
// never timed. The download itself is asynchronous anyway, so the client-level tests schedule
// their `setImmediate` at the moment the script-master file has been read: from there only the
// parse stands between the read and the result.
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getParsedRows } from "../../src/instruments/cache.js";
import {
  PARSE_YIELD_ROWS,
  parseScriptMaster,
  parseScriptMasterAsync,
} from "../../src/instruments/parse.js";
import {
  NSE_TEXT,
  scriptMasterClient,
  zipOf,
  type SmScripted,
} from "../helpers/script-master-client.js";

/** Large-file tests get time under coverage and parallel-lane load. */
const LARGE = 60_000;

/** Called (once) right after a `*_symbols.txt` file has been read, before its parse starts. */
const afterRead = vi.hoisted(() => ({ hook: null as (() => void) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    const data = await real.readFile(...args);
    const file = args[0];
    if (typeof file === "string" && file.endsWith("_symbols.txt")) {
      const hook = afterRead.hook;
      afterRead.hook = null;
      hook?.();
    }
    return data;
  }) as typeof real.readFile;
  return { ...real, default: { ...real, readFile }, readFile };
});

/** A flag set by a `setImmediate` scheduled the moment the script-master file has been read. */
function immediateAfterRead(): { ran: () => boolean } {
  let ran = false;
  afterRead.hook = () => {
    setImmediate(() => {
      ran = true;
    });
  };
  return { ran: () => ran };
}

const open: SmScripted[] = [];
afterEach(async () => {
  afterRead.hook = null;
  while (open.length > 0) {
    const s = open.pop();
    await s?.cleanup();
    if (s !== undefined) rmSync(s.dir, { recursive: true, force: true });
  }
});

const HEADER = "Exchange,Token,LotSize,Symbol,TradingSymbol,Instrument,TickSize,\n";
function bigText(rows: number): string {
  const lines: string[] = [HEADER];
  for (let i = 0; i < rows; i += 1) {
    const n = String(i);
    lines.push(`NSE,${n},1,S${n},S${n}-EQ,EQ,0.05,\n`);
  }
  return lines.join("");
}

/** Counts event-loop turns (setImmediate) until stopped. */
function tickCounter(): { stop(): number } {
  let ticks = 0;
  let live = true;
  const next = (): void => {
    if (!live) return;
    ticks += 1;
    setImmediate(next);
  };
  setImmediate(next);
  return {
    stop() {
      live = false;
      return ticks;
    },
  };
}

describe("parseScriptMasterAsync", () => {
  it(
    "yields to the event loop every 10,000 rows and matches the synchronous parser",
    async () => {
      expect(PARSE_YIELD_ROWS).toBe(10_000);
      const bytes = new TextEncoder().encode(bigText(50_000));
      const counter = tickCounter();
      const rows = await parseScriptMasterAsync(bytes, "NSE_symbols.txt");
      expect(counter.stop()).toBeGreaterThanOrEqual(4);
      expect(rows).toEqual(parseScriptMaster(bytes, "NSE_symbols.txt"));
    },
    LARGE,
  );

  it("reports the same errors as the synchronous parser", async () => {
    const bad = Uint8Array.from([0xff, 0xfe, 0x0a]);
    await expect(parseScriptMasterAsync(bad, "NSE_symbols.txt")).rejects.toThrow(/not valid UTF-8/);
    const nul = new TextEncoder().encode("A,B\n1,\x002\n");
    await expect(parseScriptMasterAsync(nul, "NSE_symbols.txt")).rejects.toThrow(
      /not a valid script master \(line contains NUL\)/,
    );
  });
});

describe("client.instruments() on a large file", () => {
  it(
    "lets queued event-loop work run before it resolves, with the synchronous parser's rows",
    async () => {
      const text = bigText(50_000);
      const s = scriptMasterClient([{ body: zipOf({ "NSE_symbols.txt": text }) }]);
      open.push(s);
      let ranEarly = false;
      setImmediate(() => {
        ranEarly = true;
      });
      const immediate = immediateAfterRead();
      const rows = await s.client.instruments("NSE");
      expect(ranEarly).toBe(true);
      expect(immediate.ran()).toBe(true);
      expect(rows).toEqual(parseScriptMaster(new TextEncoder().encode(text), "NSE_symbols.txt"));
    },
    LARGE,
  );

  it("the zip and the plain-text file give the synchronous parser's rows", async () => {
    const s = scriptMasterClient([{ body: zipOf({ "NSE_symbols.txt": NSE_TEXT }) }]);
    open.push(s);
    const fromZip = await s.client.instruments("NSE"); // downloads, writes the text file
    const fromFile = await s.client.instruments("NSE"); // reads the cached text file
    expect(s.requests).toHaveLength(1);
    expect(fromFile).toEqual(fromZip);
    expect(fromZip).toEqual(
      parseScriptMaster(new TextEncoder().encode(NSE_TEXT), "NSE_symbols.txt"),
    );
  });

  it(
    "two parallel calls both resolve",
    async () => {
      const s = scriptMasterClient([{ body: zipOf({ "NSE_symbols.txt": bigText(20_000) }) }]);
      open.push(s);
      const [a, b] = await Promise.all([s.client.instruments("NSE"), s.client.instruments("NSE")]);
      expect(a).toHaveLength(20_000);
      expect(b).toHaveLength(20_000);
      expect(b).toEqual(a);
    },
    LARGE,
  );
});

describe("the parsed-rows cache on a large file", () => {
  it(
    "lets queued event-loop work run while it parses, with the synchronous parser's rows",
    async () => {
      const text = bigText(50_000);
      const s = scriptMasterClient([{ body: zipOf({ "NSE_symbols.txt": text }) }]);
      open.push(s);
      const immediate = immediateAfterRead();
      const rows = await getParsedRows(s.ctx, "NSE");
      expect(immediate.ran()).toBe(true);
      expect(rows).toEqual(parseScriptMaster(new TextEncoder().encode(text), "NSE_symbols.txt"));
    },
    LARGE,
  );
});
