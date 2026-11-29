// How a failure of the asynchronous unzip is handled: a zip-format error (fflate's numeric error
// code) is "not a valid zip file". Anything else means the worker thread could not start or run
// (for example under the Node.js permission model without `--allow-worker`): the member is then
// unpacked inline with `unzipSync`, as 2.1.1 did, and the rows are the same. The declared-size
// refusal runs before either. A failure is a ResponseParseError and nothing is written to the
// instruments folder.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { strToU8 } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResponseParseError } from "../../src/errors.js";
import { parseScriptMaster } from "../../src/instruments/parse.js";
import { MAX_UNPACKED_BYTES } from "../../src/transport/limits.js";
import {
  NSE_TEXT,
  scriptMasterClient,
  zipOf,
  type SmScripted,
} from "../helpers/script-master-client.js";

const mock = vi.hoisted(() => ({
  /** Thrown by `unzip` itself, as `new Worker()` does when it cannot start. */
  thrown: null as Error | null,
  /** Passed to `unzip`'s callback later, as fflate does when the worker fails while running. */
  called: null as Error | null,
  /** Thrown by the second `unzipSync` call (the inline unpack; the first only lists members). */
  syncThrown: null as Error | null,
  unzipCalls: 0,
  syncCalls: 0,
}));
vi.mock("fflate", async (importOriginal) => {
  const real = await importOriginal<typeof import("fflate")>();
  return {
    ...real,
    unzip: ((...args: Parameters<typeof real.unzip>) => {
      mock.unzipCalls += 1;
      if (mock.thrown !== null) throw mock.thrown;
      const failure = mock.called;
      if (failure !== null) {
        const cb = args[args.length - 1] as (err: Error | null, data: unknown) => void;
        setImmediate(() => {
          cb(failure, null);
        });
        return () => undefined;
      }
      return real.unzip(...args);
    }) as typeof real.unzip,
    unzipSync: ((...args: Parameters<typeof real.unzipSync>) => {
      mock.syncCalls += 1;
      if (mock.syncCalls === 2 && mock.syncThrown !== null) throw mock.syncThrown;
      return real.unzipSync(...args);
    }) as typeof real.unzipSync,
  };
});

const open: SmScripted[] = [];
afterEach(async () => {
  mock.thrown = null;
  mock.called = null;
  mock.syncThrown = null;
  mock.unzipCalls = 0;
  mock.syncCalls = 0;
  while (open.length > 0) {
    const s = open.pop();
    await s?.cleanup();
    if (s !== undefined) rmSync(s.dir, { recursive: true, force: true });
  }
});

function client(body: Uint8Array): SmScripted {
  const s = scriptMasterClient([{ body }]);
  open.push(s);
  return s;
}

async function failedInstruments(body: Uint8Array): Promise<{ error: unknown; s: SmScripted }> {
  const s = client(body);
  try {
    await s.client.instruments("NSE");
  } catch (error) {
    return { error, s };
  }
  throw new Error("expected a rejection");
}

/** A script master of about 600 KB: fflate would inflate it in a worker thread. */
function largeText(): string {
  const rows: string[] = [NSE_TEXT.split("\n")[0] ?? ""];
  for (let i = 0; i < 12_000; i += 1) {
    rows.push(`NSE,${String(100 + i)},1,S${String(i)},S${String(i)}-EQ,EQ,0.05,`);
  }
  return `${rows.join("\n")}\n`;
}

/**
 * A zip whose directory is valid but whose deflate data of its one member is garbage. fflate
 * inflates a member of 512 KiB or more in a worker thread, a smaller one inline.
 */
function corruptDeflate(repeat: number): Uint8Array {
  const zip = zipOf({ "NSE_symbols.txt": NSE_TEXT.repeat(repeat) });
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  expect(view.getUint16(8, true)).toBe(8); // deflated
  const start = 30 + view.getUint16(26, true) + view.getUint16(28, true);
  const size = view.getUint32(18, true);
  const out = zip.slice();
  out.fill(0xff, start, start + size); // deflate block type 3: invalid
  return out;
}

/** The zip with the central directory's uncompressed size of its one member set to `size`. */
function declaringSize(zip: Uint8Array, size: number): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i + 46 <= out.length; i += 1) {
    if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, size, true);
  }
  return out;
}

describe("the worker thread cannot run: unpacked inline, the same rows", () => {
  it("unzip throws ERR_ACCESS_DENIED (the permission model): rows equal the synchronous parse", async () => {
    mock.thrown = Object.assign(new Error("Access to this API has been restricted"), {
      code: "ERR_ACCESS_DENIED",
    });
    const text = largeText();
    const s = client(zipOf({ "NSE_symbols.txt": text }));
    const rows = await s.client.instruments("NSE");
    expect(mock.unzipCalls).toBe(1);
    expect(rows).toEqual(parseScriptMaster(strToU8(text), "NSE_symbols.txt"));
    expect(rows).toHaveLength(12_000);
    expect(readFileSync(s.file, "utf8")).toBe(text);
  });

  it("the worker fails while running (the callback gets an error without a numeric code)", async () => {
    mock.called = new ReferenceError("u8 is not defined");
    const s = client(zipOf({ "NSE_symbols.txt": NSE_TEXT }));
    const rows = await s.client.instruments("NSE");
    expect(mock.unzipCalls).toBe(1);
    expect(rows).toEqual(parseScriptMaster(strToU8(NSE_TEXT), "NSE_symbols.txt"));
  });

  it("downloadInstruments() writes the same file", async () => {
    mock.thrown = Object.assign(new Error("restricted"), { code: "ERR_ACCESS_DENIED" });
    const s = client(zipOf({ "NSE_symbols.txt": NSE_TEXT }));
    await s.client.downloadInstruments("NSE");
    expect(readFileSync(s.file, "utf8")).toBe(NSE_TEXT);
  });

  it("the declared-size refusal still runs first: nothing is unpacked, nothing cached", async () => {
    mock.thrown = Object.assign(new Error("restricted"), { code: "ERR_ACCESS_DENIED" });
    const zip = declaringSize(zipOf({ "NSE_symbols.txt": NSE_TEXT }), MAX_UNPACKED_BYTES + 1);
    const { error, s } = await failedInstruments(zip);
    expect(error).toBeInstanceOf(ResponseParseError);
    expect((error as Error).message).toContain("too large");
    expect(mock.unzipCalls).toBe(0);
    expect(mock.syncCalls).toBe(1); // the member listing only
    expect(existsSync(s.file)).toBe(false);
  });

  it("the inline unpack fails too, without a code: names the error type only, nothing cached", async () => {
    mock.thrown = Object.assign(new Error("restricted"), { code: "ERR_ACCESS_DENIED" });
    mock.syncThrown = new RangeError("Array buffer allocation failed");
    const { error, s } = await failedInstruments(zipOf({ "NSE_symbols.txt": NSE_TEXT }));
    expect(error).toBeInstanceOf(ResponseParseError);
    expect((error as Error).message).toContain("could not be unpacked (RangeError)");
    expect((error as Error).message).not.toContain("allocation");
    expect((error as Error).message).not.toContain("restricted");
    expect(existsSync(s.file)).toBe(false);
  });

  it("the inline unpack meets a corrupt member: not a valid zip file, nothing cached", async () => {
    mock.thrown = Object.assign(new Error("restricted"), { code: "ERR_ACCESS_DENIED" });
    const { error, s } = await failedInstruments(corruptDeflate(200));
    expect(error).toBeInstanceOf(ResponseParseError);
    expect((error as Error).message).toContain("not a valid zip file");
    expect(existsSync(s.file)).toBe(false);
  });
});

describe("the asynchronous unzip reports a zip-format error", () => {
  it("fflate's numeric code: not a valid zip file, no inline retry, nothing cached", async () => {
    mock.called = Object.assign(new Error("invalid distance"), { code: 3 });
    const { error, s } = await failedInstruments(zipOf({ "NSE_symbols.txt": NSE_TEXT }));
    expect(error).toBeInstanceOf(ResponseParseError);
    expect((error as Error).message).toContain("not a valid zip file");
    expect(mock.syncCalls).toBe(1); // the member listing only
    expect(existsSync(s.file)).toBe(false);
  });
});

describe("a corrupt zip (the real asynchronous unzip)", () => {
  it("is a ResponseParseError, nothing is cached, and the next call downloads again", async () => {
    const { error, s } = await failedInstruments(corruptDeflate(200));
    expect(error).toBeInstanceOf(ResponseParseError);
    expect((error as Error).message).toContain("not a valid zip file");
    expect(existsSync(s.file)).toBe(false);
    await expect(s.client.instruments("NSE")).rejects.toBeInstanceOf(ResponseParseError);
    expect(s.requests).toHaveLength(2);
  });

  it("inflated in a worker thread: a ResponseParseError, nothing cached", async () => {
    const { error, s } = await failedInstruments(corruptDeflate(10_000)); // about 1 MB
    expect(error).toBeInstanceOf(ResponseParseError);
    expect((error as Error).message).toContain("not a valid zip file");
    expect(mock.syncCalls).toBe(1); // no inline retry
    expect(existsSync(s.file)).toBe(false);
  }, 60_000);
});
