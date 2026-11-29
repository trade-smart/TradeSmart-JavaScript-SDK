// The loopback server that receives the OAuth redirect (sdk-behaviour 6.6 step 1) and the
// extraction of a pasted code or URL. Nothing here logs: the request line carries the code.
import http from "node:http";
import { CliCancelled } from "./io.js";

export const CALLBACK_PATH = "/callback";
export const DEFAULT_CALLBACK_TIMEOUT_MS = 120_000;

/** The first non-blank `code` value of a query string, stripped; `null` when there is none. */
function codeOf(query: string): string | null {
  const first = new URLSearchParams(query).getAll("code").find((value) => value !== "");
  const code = first?.trim() ?? "";
  return code === "" ? null : code;
}

/** The `code` from a pasted redirect URL, or the pasted text itself when it is a bare code. */
export function extractCode(pasted: string): string | null {
  const text = pasted.trim();
  if (text === "") return null;
  if (
    text.includes("://") ||
    text.startsWith("?") ||
    text.startsWith("/") ||
    text.includes("code=")
  ) {
    const mark = text.indexOf("?");
    if (mark >= 0) return codeOf(text.slice(mark + 1).split("#", 1)[0] ?? "");
    return codeOf(text);
  }
  return text;
}

/** A client that vanishes mid-request is not worth a crash or a message. */
function ignoreError(): void {}

/** A `Host` header: a name, an IPv4 address or a bracketed IPv6 address, then an optional port. */
const HOST_HEADER = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/;
const LOOPBACK_NAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Whether the `Host` header names this computer's loopback (`127.0.0.1`, `localhost`, `[::1]`) or
 * the listen address, with any port (in a container the published port may differ, and the
 * Docker login listens on 0.0.0.0 while the browser opens 127.0.0.1). Anything else is a page
 * reached under another name (DNS rebinding), never the login redirect.
 */
export function hostAllowed(header: string | undefined, listenHost: string): boolean {
  const name = HOST_HEADER.exec(header ?? "")?.[1]?.toLowerCase();
  return name !== undefined && (LOOPBACK_NAMES.has(name) || name === listenHost.toLowerCase());
}

/**
 * Whether a browser marked the request as something other than a top-level page load: an image,
 * script or `fetch` of some web page (`Sec-Fetch-Mode` not `navigate`, or `Sec-Fetch-Dest` not
 * `document`). Such a request must not use up the single code. Without these headers (an older
 * browser, a pasted URL opened by a tool) the request is accepted.
 */
function notANavigation(req: http.IncomingMessage): boolean {
  const mode = req.headers["sec-fetch-mode"];
  const dest = req.headers["sec-fetch-dest"];
  return (
    (mode !== undefined && mode.trim().toLowerCase() !== "navigate") ||
    (dest !== undefined && dest.trim().toLowerCase() !== "document")
  );
}

/** The line printed (once) for each kind of refused callback request; never the Host or the code. */
const REFUSED_HOST =
  "Refused a callback request with an unexpected Host header; the redirect URL must use " +
  "127.0.0.1 or localhost.";
const REFUSED_NOT_A_PAGE_LOAD =
  "Refused a callback request that the browser did not make as a page load (an image, script " +
  "or fetch of a web page); the code must arrive through the browser's address bar.";

export interface CallbackServer {
  /** The code, or `null` after `timeoutMs`. Rejects with `CliCancelled` when `signal` aborts. */
  waitForCode(timeoutMs: number, signal?: AbortSignal): Promise<string | null>;
  close(): Promise<void>;
}

/**
 * Listen on `host:port` for `GET /callback?code=...`; rejects when the address cannot be bound.
 * Only a request whose `Host` names the loopback or `host` and that is not marked by the browser
 * as a sub-resource or `fetch` of a page can deliver the code. `notify` gets one line the first
 * time each kind of request is refused (else the user would only see the wait run out).
 */
export function startCallbackServer(
  host: string,
  port: number,
  notify: (line: string) => void = () => undefined,
): Promise<CallbackServer> {
  let publish: (code: string) => void = () => undefined;
  const published = new Promise<string>((resolve) => {
    publish = resolve;
  });
  let claimed = false;
  const told = new Set<string>();
  const tell = (line: string): void => {
    if (told.has(line)) return;
    told.add(line);
    notify(line);
  };

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const reply = (status: number, text: string): void => {
      const body = Buffer.from(text, "utf8");
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": body.length,
        Connection: "close",
      });
      res.end(body);
    };
    if (req.method !== "GET") {
      reply(501, "Unsupported method.");
      return;
    }
    if (!hostAllowed(req.headers.host, host)) {
      reply(400, "Bad request."); // never echo the Host
      tell(REFUSED_HOST);
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      reply(400, "Bad request."); // never echo the target
      return;
    }
    if (url.pathname.replace(/\/+$/, "") !== CALLBACK_PATH) {
      reply(404, "Not found.");
      return;
    }
    if (notANavigation(req)) {
      reply(400, "This request cannot deliver a login code; use the browser's address bar.");
      tell(REFUSED_NOT_A_PAGE_LOAD);
      return;
    }
    const code = codeOf(url.search.slice(1));
    if (code === null) {
      reply(400, "No authorisation code in the redirect.");
    } else if (!claimed) {
      claimed = true;
      // Hand the code over once the reply is done (the main flow may close the server at once),
      // also when the connection went away first and the reply was never written. The response's
      // `close` alone is not enough: on Node 22 a reply queued behind a pipelined one never emits
      // it when the socket is reset, while the socket's `close` does. Whichever fires first hands
      // the code over; `publish` settles a promise, so only once.
      const handOver = (): void => {
        publish(code);
      };
      res.once("close", handOver);
      req.socket.once("close", handOver);
      reply(200, "Login complete. You can close this window and return to the terminal.");
    } else {
      reply(409, "Login already received. You can close this window.");
    }
  };
  // Nothing a client sends may raise an uncaught exception: any local process or page can reach
  // this port, and a crash would abort the login.
  const server = http.createServer((req, res) => {
    req.on("error", ignoreError);
    res.on("error", ignoreError);
    try {
      handle(req, res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "Content-Length": 12, Connection: "close" });
        res.end("Bad request.");
      } else res.destroy();
    }
  });
  // A connection that sends nothing cannot hold the login (and never blocks another one).
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.off("error", reject);
      server.on("error", ignoreError); // a later error (EMFILE on accept) must not crash the login
      resolve({
        waitForCode(timeoutMs, signal) {
          return new Promise<string | null>((done, fail) => {
            const finish = (): void => {
              clearTimeout(timer);
              signal?.removeEventListener("abort", onAbort);
            };
            const onAbort = (): void => {
              finish();
              fail(new CliCancelled());
            };
            const timer = setTimeout(() => {
              finish();
              done(null);
            }, timeoutMs);
            if (signal?.aborted === true) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            void published.then((code) => {
              finish();
              done(code);
            });
          });
        },
        close() {
          return new Promise<void>((closed) => {
            server.close(() => {
              closed();
            });
            server.closeAllConnections();
          });
        },
      });
    });
  });
}
