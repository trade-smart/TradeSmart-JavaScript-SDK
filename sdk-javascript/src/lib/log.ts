// Pluggable logging (design 7.5): the library logs through a caller-supplied `Logger`, never
// through `console`. The default is a no-op; `makeLog` redacts everything before it is passed on.
import { cleanServerText, redactObject, redactText } from "./redact.js";

/** The logger names of the library (children of the root `tradesmart`). */
export type LoggerName =
  | "tradesmart"
  | "tradesmart.transport"
  | "tradesmart.orders"
  | "tradesmart.stream"
  | "tradesmart.instruments";

/** Structured context of one log call; `logger` always names the emitting logger. */
export interface LogContext {
  logger: LoggerName;
  [key: string]: unknown;
}

/** What the caller plugs in (pino, winston, `console` wrapped, ...). */
export interface Logger {
  debug(msg: string, ctx?: LogContext): void;
  info(msg: string, ctx?: LogContext): void;
  warn(msg: string, ctx?: LogContext): void;
  error(msg: string, ctx?: LogContext): void;
}

/** The default logger: drops everything. */
export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type Level = "debug" | "info" | "warn" | "error";

/**
 * A logger that redacts the message and the context (secrets per sdk-behaviour 13) and replaces
 * control and bidi characters in the message and in top-level string context values by spaces
 * (so server text cannot forge a log line) before passing them to `logger`, tagged with `name`.
 * Nothing is cut. A logger that throws never breaks the library.
 */
export function makeLog(logger: Logger, name: LoggerName): Logger {
  const emit =
    (level: Level) =>
    (msg: string, ctx?: Record<string, unknown>): void => {
      try {
        const redacted = ctx === undefined ? {} : redactObject(ctx);
        const safe = typeof redacted === "object" ? (redacted as Record<string, unknown>) : {};
        // Top-level string values may carry server text (a stream message's `t`); other values
        // are passed as they are. fromEntries defines own properties (a `__proto__` key stays data).
        const cleaned = Object.fromEntries(
          Object.entries(safe).map(([key, value]) => [
            key,
            typeof value === "string" ? cleanServerText(value, Number.POSITIVE_INFINITY) : value,
          ]),
        );
        const text = cleanServerText(
          redactText(msg, Number.POSITIVE_INFINITY),
          Number.POSITIVE_INFINITY,
        );
        logger[level](text, { ...cleaned, logger: name });
      } catch {
        // A failing sink must not disturb the call that logged.
      }
    };
  return { debug: emit("debug"), info: emit("info"), warn: emit("warn"), error: emit("error") };
}
