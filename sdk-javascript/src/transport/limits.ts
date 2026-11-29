// Response limits: a total deadline for each REST response (and a longer one for script-master
// downloads), size caps for REST bodies, script-master downloads and unpacked script-master files,
// and the largest WebSocket message. They are not settings: the values are fixed by the SDK.
import type { ClientConfig } from "../config.js";

/** The largest REST response body read (32 MiB); a longer one is a protocol failure. */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** The largest script-master download read (256 MiB); a longer one is a `ResponseParseError`. */
export const MAX_SCRIPT_MASTER_BYTES = 256 * 1024 * 1024;

/** The largest unpacked script-master file (512 MiB), checked against the zip's declared size before inflating. */
export const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;

/**
 * The total time for one script-master download (5 minutes), headers and body: a file of several
 * MB on a slow link may need longer than the REST deadline. Past it: `read_timeout`.
 */
export const SCRIPT_MASTER_DEADLINE_MS = 300_000;

/** The largest WebSocket message accepted (1 MiB, like the Python SDK); a larger one closes the socket with 1009. */
export const WS_MAX_PAYLOAD = 1024 * 1024;

/** The longest delay a Node timer takes (2^31 - 1 ms); a longer one fires after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** The underlying type name of a `read_timeout` failure raised by the response deadline. */
export const RESPONSE_DEADLINE_EXCEEDED = "ResponseDeadlineExceeded";

/** The underlying type name of a `remote_protocol_error` failure raised by a size cap. */
export const RESPONSE_TOO_LARGE = "ResponseTooLarge";

/**
 * The total time for one response, headers and body, counted from the hand-over: 6 × `readTimeout`
 * (60 s at the default 10 s), in whole milliseconds clamped to [1, 2^31 - 1] like every timer.
 * `readTimeout` alone restarts with every chunk, so a body dripping slowly would never time out.
 */
export function responseDeadlineMs(cfg: ClientConfig): number {
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.round(cfg.readTimeout * 6 * 1000)));
}
