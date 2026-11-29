// The HTTP transport (sdk-behaviour.md §3.1, §3.3, §5.2, §2.2; design §7.4). One undici
// `Agent` per client (a `Pool` per origin: the REST host and the script-master host) unless the
// caller injects a dispatcher, which is used as is and never closed. Redirects are refused on
// every request; an SDK semaphore in front of the pool gives the pool-wait timeout; every
// request is fully built before it is handed to undici. Config values are seconds; undici and
// timers take milliseconds.
import { Agent, type Dispatcher, errors } from "undici";
import { type ClientConfig, headerUserAgent } from "../config.js";
import { ConfigurationError } from "../errors.js";
import { PoolWaitTimeout, TransportFailure } from "./failures.js";
import {
  MAX_RESPONSE_BYTES,
  MAX_TIMER_MS,
  RESPONSE_DEADLINE_EXCEEDED,
  RESPONSE_TOO_LARGE,
  responseDeadlineMs,
} from "./limits.js";

/** A request ready to send: URL, headers (no `User-Agent`; the transport sets it) and body bytes. */
export interface PreparedRequest {
  url: string;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array | null;
  method: "POST" | "GET";
}

export interface SendOptions {
  /** State-changing calls wait at most `connectTimeout` for a pool permit, reads `readTimeout`. */
  stateChanging: boolean;
  /** Aborting rejects with `signal.reason` (before the send nothing is sent). */
  signal?: AbortSignal | undefined;
  /** Called once, synchronously, right after the request was handed to undici. Must not throw. */
  onSent?: (() => void) | undefined;
  /** The longest body read; default `MAX_RESPONSE_BYTES`. Past it: `remote_protocol_error`. */
  maxBytes?: number | undefined;
  /** The total time for the response from the hand-over, ms; default `responseDeadlineMs(cfg)`. */
  deadlineMs?: number | undefined;
}

export interface TransportResponse {
  status: number;
  /** Lower-case names; repeated headers joined with `", "`. */
  headers: Record<string, string>;
  /** The body as UTF-8 text (invalid bytes replaced, like the reference). */
  bodyText: string;
  bodyBytes: Uint8Array;
}

export const CLOSED_MESSAGE = "client is closed; create a new client";

/**
 * Seconds to whole milliseconds for undici and timers, clamped to [1, 2^31 - 1]: undici reads 0
 * as "no timeout", and a Node timer beyond 2^31 - 1 ms fires at once.
 */
const ms = (seconds: number): number =>
  Math.min(MAX_TIMER_MS, Math.max(1, Math.round(seconds * 1000)));

// RFC 9110 token for header names; values: printable ASCII and tab (no CR, LF, NUL, DEL or
// non-ASCII), so a header can never be split or injected (§13).
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/** A FIFO semaphore of `size` permits with a per-acquire timeout and abort. */
class Permits {
  private free: number;
  private readonly waiters: ((release: () => void) => void)[] = [];

  constructor(size: number) {
    this.free = size;
  }

  /** Resolve with a release function; reject with `PoolWaitTimeout` or `signal.reason`. */
  acquire(timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      const grant = (release: () => void): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(release);
      };
      const leave = (): void => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        clearTimeout(timer);
        leave();
        // The abort reason is whatever the caller passed to abort(); it is re-raised unchanged.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        leave();
        reject(new PoolWaitTimeout());
      }, timeoutMs);
      this.waiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** A release function that gives the permit back once (to the next waiter, if any). */
  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next === undefined) this.free += 1;
      else next(this.releaser());
    };
  }
}

type Built = Dispatcher.RequestOptions & { maxRedirections: 0 };

export class HttpTransport {
  private readonly cfg: ClientConfig;
  private readonly dispatcher: Dispatcher;
  private readonly owned: boolean;
  private readonly permits: Permits;
  private readonly userAgent: string;
  private closed = false;

  constructor(cfg: ClientConfig, dispatcher?: Dispatcher) {
    this.cfg = cfg;
    this.owned = dispatcher === undefined;
    this.dispatcher =
      dispatcher ??
      new Agent({
        connections: cfg.maxConnections,
        // undici has no "max idle connections" (maxKeepaliveConnections); the SDK permits cap
        // the total at maxConnections.
        keepAliveTimeout: ms(cfg.keepaliveExpiry),
        keepAliveMaxTimeout: ms(cfg.keepaliveExpiry),
        headersTimeout: ms(cfg.readTimeout),
        bodyTimeout: ms(cfg.readTimeout),
        connect: { timeout: ms(cfg.connectTimeout) },
      });
    this.permits = new Permits(cfg.maxConnections);
    this.userAgent = headerUserAgent(cfg);
  }

  /**
   * Send `req` once (never retried here). Rejects with `ConfigurationError` after `close()`,
   * `signal.reason` on abort, or a `TransportFailure` (see failures.ts). After the hand-over the
   * response (headers and body) must arrive within `deadlineMs` (default `responseDeadlineMs`;
   * else `read_timeout`) and the body may not exceed `maxBytes` (else `remote_protocol_error`);
   * see limits.ts.
   */
  async send(req: PreparedRequest, opts: SendOptions): Promise<TransportResponse> {
    if (this.isClosed()) throw new ConfigurationError(CLOSED_MESSAGE);
    const signal = opts.signal;
    signal?.throwIfAborted();
    const built = this.build(req);

    const waitMs = ms(opts.stateChanging ? this.cfg.connectTimeout : this.cfg.readTimeout);
    let release: () => void;
    try {
      release = await this.permits.acquire(waitMs, signal);
    } catch (e) {
      signal?.throwIfAborted();
      throw TransportFailure.from(e, "pool");
    }

    // The request's own signal: aborted by the caller's signal (with its reason) or by the
    // response deadline, so either tears the request down.
    const internal = new AbortController();
    const onCallerAbort = (): void => {
      internal.abort(signal?.reason);
    };
    built.signal = internal.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      signal?.throwIfAborted();
      // close() may have run while this send waited for its permit: never hand it to a closed
      // pool (nothing is sent; an order logs not_sent, §5.6).
      if (this.isClosed()) throw new ConfigurationError(CLOSED_MESSAGE);
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      let pending: Promise<Dispatcher.ResponseData>;
      try {
        pending = this.dispatcher.request(built);
      } catch (e) {
        // A dispatcher that throws synchronously may already have written: classified below
        // as after the send. The original value is kept for classification.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        pending = Promise.reject(e);
      }
      void pending.catch(() => undefined); // handled below; never an unhandled rejection
      try {
        opts.onSent?.();
      } catch (e) {
        void pending.then(
          (r) => r.body.dump(),
          () => undefined,
        );
        throw e;
      }
      // The total deadline for headers and body, from the hand-over; it does not rely on the
      // dispatcher honouring the abort (an injected one may not).
      const deadlineMs = opts.deadlineMs ?? responseDeadlineMs(this.cfg);
      const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const failure = new TransportFailure("read_timeout", true, RESPONSE_DEADLINE_EXCEEDED);
          internal.abort(failure);
          void pending.then(
            (r) => r.body.destroy(),
            () => undefined,
          );
          reject(failure);
        }, deadlineMs);
      });
      try {
        return await Promise.race([receive(pending, opts.maxBytes ?? MAX_RESPONSE_BYTES), expired]);
      } catch (e) {
        // The caller's abort keeps priority over the deadline and the size cap.
        signal?.throwIfAborted();
        if (e instanceof TransportFailure) throw e;
        throw TransportFailure.from(e, "sent");
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
      release();
    }
  }

  /**
   * True after `close()`, and when the dispatcher itself was closed or destroyed (also an
   * injected one the caller closed, §2.2).
   */
  isClosed(): boolean {
    if (this.closed) return true;
    const d = this.dispatcher as { closed?: unknown; destroyed?: unknown };
    return d.closed === true || d.destroyed === true;
  }

  /** Release the SDK's own pool (idempotent). An injected dispatcher is never closed. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.owned) await this.dispatcher.close();
  }

  /** Every check before anything is sent (§5.2): a failure is `build_error`, nothing sent. */
  private build(req: PreparedRequest): Built {
    const fail = (reason: string): TransportFailure =>
      new TransportFailure("build_error", false, reason);
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      throw fail("invalid URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw fail("invalid URL");
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HEADER_NAME.test(name)) throw fail("a header name is not a valid token");
      if (!HEADER_VALUE.test(value)) throw fail("a header value is not printable ASCII");
      if (name.toLowerCase() !== "user-agent") headers[name] = value;
    }
    headers["user-agent"] = this.userAgent;
    const built: Built = {
      origin: url.origin,
      path: `${url.pathname}${url.search}`,
      method: req.method,
      headers,
      body: req.body,
      headersTimeout: ms(this.cfg.readTimeout),
      bodyTimeout: ms(this.cfg.readTimeout),
      // Never follow a redirect, also through an injected redirect-following dispatcher (§3.1).
      maxRedirections: 0,
    };
    return built;
  }
}

/**
 * The response with its body read by chunks and counted: past `maxBytes` the body is destroyed
 * (which aborts the request) and nothing read is kept; the failure is `remote_protocol_error`.
 * Chunks are kept as delivered (no copy) until the end, then joined once.
 */
async function receive(
  pending: Promise<Dispatcher.ResponseData>,
  maxBytes: number,
): Promise<TransportResponse> {
  const res = await pending;
  const body = res.body;
  const bodyBytes = await new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (error: unknown, bytes?: Uint8Array): void => {
      if (done) return;
      done = true;
      if (bytes !== undefined) resolve(bytes);
      // The underlying error (or the SDK's own failure) is classified by the caller.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      else reject(error);
    };
    body.on("data", (data: Buffer | Uint8Array | string) => {
      if (done) return;
      // An injected dispatcher's stream may hand over strings: counted and copied as UTF-8 bytes.
      const chunk =
        typeof data === "string"
          ? Buffer.from(data, "utf8")
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data);
      total += chunk.length;
      if (total > maxBytes) {
        chunks.length = 0;
        finish(new TransportFailure("remote_protocol_error", true, RESPONSE_TOO_LARGE));
        body.destroy();
        return;
      }
      chunks.push(chunk);
    });
    body.on("end", () => {
      const out = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
      }
      chunks.length = 0;
      finish(null, out);
    });
    body.on("error", (error) => {
      finish(error);
    });
    body.on("close", () => {
      // Closed without an end or an error: the body was cut short.
      finish(new errors.RequestAbortedError());
    });
  });
  return {
    status: res.statusCode,
    headers: flattenHeaders(res.headers),
    bodyText: new TextDecoder("utf-8").decode(bodyBytes),
    bodyBytes,
  };
}

function flattenHeaders(
  raw: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}
