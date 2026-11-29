// An injected undici dispatcher that answers every request with a scripted, streamed reply: the
// headers, then each chunk after a delay (honouring back-pressure), then the end, or never. It
// ignores undici's headers and body timeouts, so it shows the SDK's own response limits. Chunks
// are handed over as given (one shared Buffer may repeat), so a huge body costs little memory.
import { Dispatcher } from "undici";

export interface StreamScript {
  /** Delay before the headers, ms (default 0). `null`: headers are never sent. */
  headersAfterMs?: number | null;
  status?: number;
  headers?: Record<string, string>;
  /** The body chunks, in order. */
  chunks: () => Iterable<Uint8Array>;
  /** Delay before each chunk, ms (default 0: the next turn of the event loop). */
  chunkDelayMs?: number;
  /** Never end the body after the last chunk. */
  endless?: boolean;
  /** Ignore `abort()` (a non-conforming dispatcher). Default false. */
  ignoreAbort?: boolean;
}

/** What the dispatcher saw, for assertions. */
export interface StreamStats {
  requests: number;
  chunksSent: number;
  bytesSent: number;
  aborted: boolean;
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => (ms <= 0 ? setImmediate(resolve) : setTimeout(resolve, ms)));

export class StreamingDispatcher extends Dispatcher {
  readonly stats: StreamStats = { requests: 0, chunksSent: 0, bytesSent: 0, aborted: false };
  private readonly script: StreamScript;

  constructor(script: StreamScript) {
    super();
    this.script = script;
  }

  override dispatch(
    _options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    this.stats.requests += 1;
    const stats = this.stats;
    const script = this.script;
    let aborted = false;
    let reason: Error | null = null;
    let paused = false;
    let resume: (() => void) | null = null;
    const controller: Dispatcher.DispatchController = {
      get aborted() {
        return aborted;
      },
      get paused() {
        return paused;
      },
      get reason() {
        return reason;
      },
      abort(why: Error) {
        if (script.ignoreAbort === true || aborted) return;
        aborted = true;
        reason = why;
        stats.aborted = true;
        handler.onResponseError?.(controller, why);
        resume?.();
      },
      pause() {
        paused = true;
      },
      resume() {
        paused = false;
        resume?.();
      },
    };
    const isAborted = (): boolean => aborted;
    const whilePaused = async (): Promise<void> => {
      while (paused && !aborted) await new Promise<void>((r) => (resume = r));
      resume = null;
    };
    const run = async (): Promise<void> => {
      handler.onRequestStart?.(controller, {});
      if (script.headersAfterMs === null) return;
      await wait(script.headersAfterMs ?? 0);
      if (isAborted()) return;
      handler.onResponseStart?.(controller, script.status ?? 200, script.headers ?? {}, "OK");
      do {
        for (const chunk of script.chunks()) {
          await wait(script.chunkDelayMs ?? 0);
          await whilePaused();
          if (isAborted()) return;
          stats.chunksSent += 1;
          stats.bytesSent += chunk.length;
          handler.onResponseData?.(
            controller,
            Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          );
        }
      } while (script.endless === true && !isAborted());
      if (!isAborted()) handler.onResponseEnd?.(controller, {});
    };
    void run();
    return true;
  }

  override close(): Promise<void>;
  override close(callback: () => void): void;
  override close(callback?: () => void): Promise<void> | void {
    if (callback !== undefined) {
      callback();
      return;
    }
    return Promise.resolve();
  }

  override destroy(err?: Error | null): Promise<void>;
  override destroy(callback: () => void): void;
  override destroy(err: Error | null, callback: () => void): void;
  override destroy(a?: Error | null | (() => void), b?: () => void): Promise<void> | void {
    const callback = typeof a === "function" ? a : b;
    if (callback !== undefined) {
      callback();
      return;
    }
    return Promise.resolve();
  }
}
