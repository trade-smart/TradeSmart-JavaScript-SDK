// The per-user token file shared with the Python SDK (sdk-behaviour 6.5, 13): the same location
// rules and JSON format, so a login made with either SDK's CLI serves both.
//
// Write: directory 0700, temp file `.<name>.<random>.tmp` created exclusively with mode 0600,
// fsync, atomic rename; no partial file on failure. Read (POSIX): the file is opened once, its
// owner and mode are checked on that handle and it is read from the same handle; a file owned by
// another user or open to group/others is refused. Messages name the file, never its contents.
import { statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import nodePath from "node:path";
import { AccessToken, nextIstSixAm } from "../auth.js";
import { type Environment } from "../config.js";
import {
  describe,
  loginCommand,
  logoutRefusal,
  saveRefusal,
  VARIABLES,
  type RefusalOptions,
} from "../environments.js";
import { ConfigurationError } from "../errors.js";
import {
  objectKeys,
  readPrivateText,
  recognise,
  writePrivateFile,
  type WriteHooks,
} from "./private-file.js";

/** How far `issued_at` may lie ahead of this computer's clock (small clock differences). */
const ISSUE_SKEW_MS = 5 * 60_000;
/** The login command writes `+05:30`. */
const IST_OFFSET_MINUTES = 330;

/** The token file exists but cannot be used, or does not exist (`missing`). */
export class TokenFileError extends ConfigurationError {
  override name = "TokenFileError";
  /** True when there is simply no file (so no saved login). */
  readonly missing: boolean;

  constructor(message: string, missing = false) {
    super(message);
    this.missing = missing;
  }
}

/**
 * The token file holds the other environment's login. The message already names the login command
 * of the reader's environment, so a caller adds no second login hint (sdk-behaviour 6.8).
 */
export class OtherEnvironmentLoginError extends TokenFileError {
  override name = "OtherEnvironmentLoginError";
}

/** A saved login: the client id and its token. */
export interface StoredLogin {
  clientId: string;
  accessToken: AccessToken;
  /** The offset (minutes) written with `issued_at`; default `+05:30` like the login command. */
  issuedOffsetMinutes?: number;
  /** Written as `"environment": "sandbox"` for a sandbox login; a production login has no field. */
  environment?: Environment;
}

/**
 * Where the token file lives. The environment's variable (`TRADESMART_TOKEN_FILE`, in the sandbox
 * `TRADESMART_SANDBOX_TOKEN_FILE`; stripped; blank is unset; a leading `~` expanded; a relative path
 * made absolute against `cwd`; a symbolic link is not resolved); else `token.json` (in the sandbox
 * `sandbox-token.json`) in `%APPDATA%\tradesmart` on Windows (fallback `<home>\AppData\Roaming`),
 * else in `$XDG_CONFIG_HOME/tradesmart` (fallback `<home>/.config`). The sandbox's default sits
 * beside the production default, whatever `TRADESMART_TOKEN_FILE` says.
 */
export function defaultTokenFilePath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
  cwd: string,
  environment: Environment = "production",
): string {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const override = (env[VARIABLES[environment].tokenFile] ?? "").trim();
  if (override !== "") {
    let expanded = override;
    if (override === "~") expanded = home;
    else if (override.startsWith("~/") || (platform === "win32" && override.startsWith("~\\"))) {
      expanded = p.join(home, override.slice(2));
    }
    return p.resolve(cwd, expanded);
  }
  return perUserTokenFilePath(env, platform, home, environment);
}

/**
 * The per-user default token file of `environment`, whatever the token-file variables say:
 * `token.json` or `sandbox-token.json` in the per-user folder (see `defaultTokenFilePath`).
 */
export function perUserTokenFilePath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
  environment: Environment = "production",
): string {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const name = environment === "sandbox" ? "sandbox-token.json" : "token.json";
  if (platform === "win32") {
    const appdata = env["APPDATA"];
    const base = appdata ? appdata : p.join(home, "AppData", "Roaming");
    return p.join(base, "tradesmart", name);
  }
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg !== undefined && xdg.trim() !== "" ? xdg : p.join(home, ".config");
  return p.join(base, "tradesmart", name);
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/**
 * `YYYY-MM-DDTHH:MM:SS±HH:MM` for the instant `d` at the offset `offsetMinutes`: seconds
 * precision (the fraction is dropped), a numeric offset with a colon, never `Z`.
 */
export function formatTokenTimestamp(d: Date, offsetMinutes: number): string {
  const seconds = Math.floor(d.getTime() / 1000) * 1000;
  const local = new Date(seconds + offsetMinutes * 60_000);
  const text = local.toISOString().slice(0, 19);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${text}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export type { WriteHooks };

/**
 * Write the login to `path` atomically: directory 0700, temp file created exclusively with mode
 * 0600, fsync, rename. No partial file is left on failure; the error is rethrown.
 */
export async function writeTokenFile(
  path: string,
  login: StoredLogin,
  hooks: WriteHooks = {},
): Promise<void> {
  const token = login.accessToken;
  const payload = JSON.stringify({
    client_id: login.clientId,
    access_token: token.accessToken.reveal(),
    issued_at: formatTokenTimestamp(
      token.issuedAt,
      login.issuedOffsetMinutes ?? IST_OFFSET_MINUTES,
    ),
    expires_at: formatTokenTimestamp(token.expiresAt, IST_OFFSET_MINUTES),
    ...(login.environment === "sandbox" ? { environment: "sandbox" } : {}),
  });
  await writePrivateFile(path, payload, hooks);
}

const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|z|[+-]\d{2}:\d{2})$/;

/**
 * The instant of a token-file timestamp, or `null` when the text is not accepted: exactly
 * `YYYY-MM-DDTHH:MM:SS`, optionally `.` and 1 to 9 fraction digits (kept to milliseconds), then
 * `Z`, `z` or `±HH:MM`.
 */
function parseTimestamp(text: string): Date | null {
  const m = TIMESTAMP.exec(text);
  if (m === null) return null;
  const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i])) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const millis = Number((m[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const zone = m[8] as string;
  let offsetMs = 0;
  if (zone !== "Z" && zone !== "z") {
    const oh = Number(zone.slice(1, 3));
    const om = Number(zone.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMs = (zone.startsWith("-") ? -1 : 1) * (oh * 60 + om) * 60_000;
  }
  const utc = new Date(Date.UTC(y, mo - 1, d, h, mi, s, millis));
  // Date.UTC maps years 0-99 to 1900+ and rolls impossible dates over; refuse both.
  if (
    y < 100 ||
    utc.getUTCFullYear() !== y ||
    utc.getUTCMonth() !== mo - 1 ||
    utc.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    return null;
  }
  return new Date(utc.getTime() - offsetMs);
}

/** The non-blank string `key`, trimmed. */
function field(data: Record<string, unknown>, key: string, where: string): string {
  const value = data[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new TokenFileError(`the saved login at ${where} has no usable '${key}'`);
  }
  return value.trim();
}

function timestamp(data: Record<string, unknown>, key: string, where: string): Date {
  const value = parseTimestamp(field(data, key, where));
  if (value === null)
    throw new TokenFileError(`the saved login at ${where} has an invalid '${key}'`);
  return value;
}

/**
 * The environment a token file's JSON object names: its `environment` field (absent: production),
 * trimmed, case ignored (ASCII only: a look-alike such as U+017F is refused); `null` for any other
 * value or one that is not a string.
 */
function environmentOf(data: Record<string, unknown>): Environment | null {
  if (!Object.hasOwn(data, "environment")) return "production";
  const value = data["environment"];
  if (typeof value !== "string") return null;
  const text = value.trim();
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return null;
  }
  const folded = text.toLowerCase();
  return folded === "production" || folded === "sandbox" ? folded : null;
}

/**
 * The environment of the login in `path`; `null` when there is no file or its environment cannot be
 * read (not a regular file, over 1 MiB, unreadable, not a JSON object, an unknown `environment`).
 * Only the field is judged, and no owner/mode check applies (a loose-mode file is judged). Never
 * blocks: a path that is not a regular file is never opened, and `recognise` opens non-blocking and
 * checks the open file again (sdk-behaviour 6.8).
 */
export function tokenFileEnvironment(path: string): Environment | null {
  let found: Environment | null = null;
  try {
    if (!statSync(path).isFile()) return null;
    recognise(path, (data) => {
      if (typeof data === "object" && data !== null && !Array.isArray(data)) {
        found = environmentOf(data as Record<string, unknown>);
      }
      return found !== null;
    });
  } catch {
    return null;
  }
  return found;
}

/**
 * Why a login of `environment` must not be saved over `path` (another environment's login); `null`
 * when it may (no file, the same environment, or an unreadable environment). `options`: how the
 * refusal names the file in its removal command, and whether `TRADESMART_ENVIRONMENT` is set.
 */
export function refuseSave(
  path: string,
  environment: Environment,
  options: RefusalOptions,
): string | null {
  const found = tokenFileEnvironment(path);
  return found === null || found === environment ? null : saveRefusal(path, found, options);
}

/**
 * Why `logout` of `environment` must not remove `path` (another environment's login); `null` when
 * it may (no file, the same environment, or an unreadable environment). `options` as for
 * `refuseSave`.
 */
export function refuseLogout(
  path: string,
  environment: Environment,
  options: RefusalOptions,
): string | null {
  const found = tokenFileEnvironment(path);
  return found === null || found === environment ? null : logoutRefusal(path, found, options);
}

/**
 * Read the saved login at `path`. Throws `TokenFileError` (`missing` when there is no file) when
 * it cannot be used. `expiresAt` never exceeds the next 06:00 IST after `issuedAt`, and an
 * `issued_at` more than 5 minutes after `now` refuses the file.
 */
export function readTokenFile(
  path: string,
  now: Date = new Date(),
  environment: Environment = "production",
): StoredLogin {
  const text = readPrivateText(path, "saved login", (message) => new TokenFileError(message));
  if (text === null) throw new TokenFileError(`there is no saved login at ${path}`, true);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new TokenFileError(`the saved login at ${path} is not valid JSON`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new TokenFileError(`the saved login at ${path} is not a JSON object`);
  }
  const record = data as Record<string, unknown>;
  // The environment comes first: a login of the other environment is not read any further.
  const savedIn = environmentOf(record);
  if (savedIn === null) {
    throw new TokenFileError(`the saved login at ${path} has an invalid 'environment'`);
  }
  if (savedIn !== environment) {
    throw new OtherEnvironmentLoginError(
      `the saved login at ${path} is for ${describe(savedIn)}; log in with: ${loginCommand(environment)}`,
    );
  }
  const issuedAt = timestamp(record, "issued_at", path);
  if (issuedAt.getTime() > now.getTime() + ISSUE_SKEW_MS) {
    // Otherwise the 06:00 IST cap below, anchored on issued_at, would not bound anything.
    throw new TokenFileError(
      `the saved login at ${path} has an 'issued_at' in the future (check this computer's ` +
        "clock); log in again",
    );
  }
  // An edited file cannot extend the token's local validity past the 06:00 IST rule.
  const stored = timestamp(record, "expires_at", path);
  const cap = nextIstSixAm(issuedAt);
  const expiresAt = stored.getTime() < cap.getTime() ? stored : cap;
  const accessToken = AccessToken.fromParts(
    field(record, "access_token", path),
    issuedAt,
    expiresAt,
  );
  return { clientId: field(record, "client_id", path), accessToken };
}

/** The keys every token file holds (6.5); a file without them is not one. */
const TOKEN_KEYS = ["client_id", "access_token", "expires_at"] as const;

/**
 * Remove the token file, valid, expired or damaged; `false` when there was none. A file that is
 * not recognisably a token file (a JSON object with `client_id`, `access_token` and
 * `expires_at`) is never removed: `TokenFileError`. Other failures are rethrown.
 */
export async function deleteTokenFile(path: string): Promise<boolean> {
  const kind = recognise(path, (data) => {
    const keys = objectKeys(data);
    return keys !== null && TOKEN_KEYS.every((key) => keys.has(key));
  });
  if (kind === "missing") return false;
  if (kind === "foreign") {
    throw new TokenFileError(
      `${path} is not a TradeSmart token file (another program may use this name)`,
    );
  }
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return true;
}
