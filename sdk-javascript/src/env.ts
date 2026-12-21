// `fromEnv` resolution (sdk-behaviour 6.4): client id, token, keys and the token file from the
// TRADESMART_* variables and the saved login. Every value is stripped; a blank one counts as unset.
// Errors name the problem and the login command, never a token or the file's contents.
import { existsSync } from "node:fs";
import os from "node:os";
import { AccessToken } from "./auth.js";
import { type Environment } from "./config.js";
import { loginHint, type Source, VARIABLE, VARIABLE_NOTE, VARIABLES } from "./environments.js";
import { AuthenticationError, ConfigurationError } from "./errors.js";
import {
  defaultTokenFilePath,
  OtherEnvironmentLoginError,
  perUserTokenFilePath,
  readTokenFile,
  TokenFileError,
  type StoredLogin,
} from "./token-store/token-file.js";

/**
 * Why a `fromEnv` client has no usable token (never secret), in three parts so the delayed error
 * keeps the rules of sdk-behaviour 6.8: `problem`; `tail`, `"; <login hint>"` or `""` when the
 * problem already names the login command; `note`, the variable note or the sandbox-login pointer
 * (with its leading space) or `""`, always at the very end.
 */
export interface MissingToken {
  readonly problem: string;
  readonly tail: string;
  readonly note: string;
}

/** What `TradeSmart.fromEnv` and `TradeSmartStream.fromEnv` need to build a client. */
export interface ResolvedEnv {
  clientId: string;
  /** The env token (a string), the saved login's token, or `null` (an app key can log in). */
  token: string | AccessToken | null;
  appKey: string | null;
  secretKey: string | null;
  tokenFile: string;
  /** Why there is no token when `token` is `null` (never secret); `null` otherwise. */
  missingToken: MissingToken | null;
}

export interface ResolveOptions {
  kind: "client" | "stream";
  /** The environment whose variables and token file are read; default production. */
  environment?: Environment;
  /**
   * What decided the environment (default `"default"`): the notes of the errors depend on it
   * (sdk-behaviour 6.8).
   */
  source?: Source;
  platform?: NodeJS.Platform;
  now?: Date;
  /** Default true: an expired saved login is not used. */
  checkTokenExpiry?: boolean;
}

function value(env: NodeJS.ProcessEnv, name: string): string | null {
  const text = (env[name] ?? "").trim();
  return text === "" ? null : text;
}

/**
 * For a production `fromEnv` that found no saved login: a pointer to the per-user default sandbox
 * login when that file exists (never read; never a path from a `TRADESMART_SANDBOX_*` variable,
 * which production does not read); else `""`. `inConfig`: the config itself set production, where
 * the variable would conflict, so the pointer names only the config.
 */
function sandboxLoginNote(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, inConfig: boolean) {
  const path = perUserTokenFilePath(env, platform, os.homedir(), "sandbox");
  if (!existsSync(path)) return "";
  const how = inConfig ? "in the config" : `or ${VARIABLE}=sandbox`;
  return ` (a sandbox login exists at ${path}; for the sandbox set environment sandbox ${how})`;
}

/**
 * Resolve the client id, token, keys and token file as the 6.4 table says: from the variables of
 * `options.environment` (production reads `TRADESMART_*`, the sandbox only `TRADESMART_SANDBOX_*`).
 *
 * When the variable chose the sandbox, every error ends with the variable note. In production,
 * when no saved login exists and the per-user default sandbox token file does (existence only),
 * the error points at it.
 */
export function resolveFromEnv(env: NodeJS.ProcessEnv, opts: ResolveOptions): ResolvedEnv {
  const now = opts.now ?? new Date();
  const check = opts.checkTokenExpiry ?? true;
  const isClient = opts.kind === "client";
  const environment = opts.environment ?? "production";
  const source = opts.source ?? "default";
  const platform = opts.platform ?? process.platform;
  const names = VARIABLES[environment];
  const hint = loginHint(environment);
  let note = source === "variable" && environment === "sandbox" ? ` ${VARIABLE_NOTE}` : "";
  const tokenFile = defaultTokenFilePath(env, platform, os.homedir(), process.cwd(), environment);

  let clientId = value(env, names.clientId);
  let token: string | AccessToken | null = value(env, names.accessToken);
  const appKey = isClient ? value(env, names.appKey) : null;
  if (token !== null && clientId === null) {
    // Never pair a token from the environment with the saved login's client id.
    throw new ConfigurationError(
      `${names.accessToken} is set but ${names.clientId} is not; set both, or ` +
        `unset ${names.accessToken} and ${hint} to use the saved login${note}`,
    );
  }

  let saved: StoredLogin | null = null;
  let problem = `there is no saved login at ${tokenFile}`;
  // "; <hint>", or nothing when the problem already names the login command (sdk-behaviour 6.8).
  let tail = `; ${hint}`;
  if (clientId === null || token === null) {
    try {
      saved = readTokenFile(tokenFile, now, environment);
    } catch (error) {
      if (!(error instanceof TokenFileError)) throw error;
      problem = error.message;
      if (error instanceof OtherEnvironmentLoginError) tail = "";
      if (error.missing && environment === "production") {
        note = sandboxLoginNote(env, platform, source === "config");
      }
    }
  }
  if (clientId === null) {
    if (saved === null) {
      throw new ConfigurationError(`${names.clientId} is not set and ${problem}${tail}${note}`);
    }
    clientId = saved.clientId;
  }
  let expired = false;
  if (token === null && saved !== null) {
    if (saved.clientId.toLowerCase() !== clientId.toLowerCase()) {
      problem = `the saved login at ${tokenFile} is for a different client id`;
    } else if (check && saved.accessToken.isExpired(now)) {
      expired = true;
      problem =
        `the saved login at ${tokenFile} expired at ${saved.accessToken.expiresAt.toISOString()} ` +
        "(tokens are valid until 06:00 IST)";
    } else {
      token = saved.accessToken;
    }
  }
  if (token === null && appKey === null) {
    if (expired) {
      throw new AuthenticationError(`No usable access token: ${problem}${tail}${note}`, {
        endpoint: "",
        httpStatus: null,
      });
    }
    throw new ConfigurationError(
      `No access token: ${names.accessToken} is not set and ${problem}${tail}${note}`,
    );
  }
  return {
    clientId,
    token,
    appKey,
    secretKey: isClient ? value(env, names.secretKey) : null,
    tokenFile,
    missingToken: token === null ? { problem, tail, note } : null,
  };
}
