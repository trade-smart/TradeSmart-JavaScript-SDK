// Environments: production and the sandbox (TradeSmart's UAT server), sdk-behaviour 6.8.
//
// The effective environment is decided when a client or stream is built: the config's
// `environment` when set; else, in `fromEnv` only, `TRADESMART_ENVIRONMENT`; else production. In
// the sandbox every address left at its production default is replaced by the sandbox address, and
// the production host is refused in the three other addresses. Each environment reads only its own
// variables and its own token file.
import { ClientConfig, configInit, type Environment, SANDBOX_URLS } from "./config.js";
import { ConfigurationError } from "./errors.js";
import { makeLog } from "./lib/log.js";

export const PRODUCTION_HOST = "v2api.tradesmartonline.in";
/** The sandbox host, derived from the published constant (never written on its own). */
export const SANDBOX_HOST = new URL(SANDBOX_URLS.baseUrl).hostname;
export const VARIABLE = "TRADESMART_ENVIRONMENT";
const PROG = "npx tradesmart";
const LOGIN = `${PROG} login`;
const PYTHON_LOGIN = "python -m tradesmart login";

/**
 * Added to a sandbox `fromEnv` error, and printed by the login command, when
 * `TRADESMART_ENVIRONMENT` chose the sandbox (neither the config nor `--sandbox`).
 */
export const VARIABLE_NOTE = `(selected by ${VARIABLE}=sandbox; unset it, or set it to production, for your live account)`;
/**
 * Added to the save and logout refusals whenever `TRADESMART_ENVIRONMENT` is set: the command they
 * name is the other environment's and cannot run while it is set.
 */
export const UNSET_VARIABLE_FIRST = ` (unset ${VARIABLE} first)`;
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  "https:": "443",
  "wss:": "443",
  "http:": "80",
  "ws:": "80",
};

type AddressName = "baseUrl" | "wsUrl" | "authorizeUrl" | "scriptMasterBaseUrl";
// The contract's name of each address, as the refusals write it.
const SNAKE: Record<AddressName, string> = {
  baseUrl: "base_url",
  wsUrl: "ws_url",
  authorizeUrl: "authorize_url",
  scriptMasterBaseUrl: "script_master_base_url",
};
const ADDRESSES = ["baseUrl", "wsUrl", "authorizeUrl", "scriptMasterBaseUrl"] as const;
// The addresses that may never name the production host in the sandbox (the script master is shared
// with production, so it is exempt).
const GUARDED = ["baseUrl", "wsUrl", "authorizeUrl"] as const;

/** The names of the variables one environment reads (and never the other's). */
export interface EnvVariables {
  readonly clientId: string;
  readonly accessToken: string;
  readonly appKey: string;
  readonly secretKey: string;
  readonly tokenFile: string;
}

export const VARIABLES: Readonly<Record<Environment, EnvVariables>> = {
  production: {
    clientId: "TRADESMART_CLIENT_ID",
    accessToken: "TRADESMART_ACCESS_TOKEN",
    appKey: "TRADESMART_APP_KEY",
    secretKey: "TRADESMART_SECRET_KEY",
    tokenFile: "TRADESMART_TOKEN_FILE",
  },
  sandbox: {
    clientId: "TRADESMART_SANDBOX_CLIENT_ID",
    accessToken: "TRADESMART_SANDBOX_ACCESS_TOKEN",
    appKey: "TRADESMART_SANDBOX_APP_KEY",
    secretKey: "TRADESMART_SANDBOX_SECRET_KEY",
    tokenFile: "TRADESMART_SANDBOX_TOKEN_FILE",
  },
};

/** The login command of `environment` (`... --sandbox` for the sandbox). */
export function loginCommand(environment: Environment): string {
  return environment === "sandbox" ? `${LOGIN} --sandbox` : LOGIN;
}

/** The logout command of `environment` (`... --sandbox` for the sandbox). */
export function logoutCommand(environment: Environment): string {
  return environment === "sandbox" ? `${PROG} logout --sandbox` : `${PROG} logout`;
}

/**
 * The hint the messages end with: this SDK's login command, then the Python SDK's, for the
 * environment.
 */
export function loginHint(environment: Environment): string {
  const sandbox = environment === "sandbox" ? " --sandbox" : "";
  return `log in with \`${LOGIN}${sandbox}\` (or the Python SDK's \`${PYTHON_LOGIN}${sandbox}\`)`;
}

/** `the sandbox` or `production`, as the token-file refusal names an environment. */
export function describe(environment: Environment): string {
  return environment === "sandbox" ? "the sandbox" : "production";
}

/** The environment of a resolved config (`production` when, unresolved, it is unset). */
export function effective(config: ClientConfig): Environment {
  return config.environment ?? "production";
}

/**
 * `TRADESMART_ENVIRONMENT`: trimmed, case ignored (ASCII only), blank = `null`. Any other value
 * throws `ConfigurationError` (never a fall-back to production).
 */
export function selectedByVariable(env: NodeJS.ProcessEnv): Environment | null {
  const raw = (env[VARIABLE] ?? "").trim();
  if (raw === "") return null;
  // ASCII-only case folding: a look-alike such as U+017F (long s) is refused, never folded.
  const value = isAscii(raw) ? raw.toLowerCase() : raw;
  if (value === "production" || value === "sandbox") return value;
  throw new ConfigurationError(`${VARIABLE} must be 'production' or 'sandbox'`);
}

/**
 * The host of `url` as written (`null` when there is none), taken from the raw text: the WHATWG
 * parser would turn look-alike full stops (U+3002, U+FF0E, U+FF61) into dots and hide them from the
 * non-ASCII test. The authority ends at `/`, `\`, `?` or `#`; user information, port and the
 * brackets of an IPv6 address are removed. Not lower-cased.
 */
function rawHost(url: string): string | null {
  const at = url.indexOf("://");
  if (at < 0) return null;
  let authority = url.slice(at + 3);
  const end = authority.search(/[/\\?#]/);
  if (end >= 0) authority = authority.slice(0, end);
  authority = authority.slice(authority.lastIndexOf("@") + 1);
  let host: string;
  if (authority.startsWith("[") && authority.includes("]")) {
    host = authority.slice(1, authority.indexOf("]"));
  } else {
    const colon = authority.indexOf(":");
    host = colon >= 0 ? authority.slice(0, colon) : authority;
  }
  return host === "" ? null : host;
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function hasNonAsciiHost(url: string): boolean {
  const host = rawHost(url);
  return host !== null && !isAscii(host);
}

/**
 * Whether `url`'s authority holds a `%` or a `\`: the raw text between the first `//` and the
 * next `/`, `?` or `#` (the whole value when it has no `//`). A browser decodes
 * `v2api%2Etradesmartonline.in` and reads `\` as `/`, so either can reach the production host.
 */
function hasEncodedHost(url: string): boolean {
  const at = url.indexOf("//");
  let authority = at < 0 ? url : url.slice(at + 2);
  const end = authority.search(/[/?#]/);
  if (end >= 0) authority = authority.slice(0, end);
  return authority.includes("%") || authority.includes("\\");
}

function stripDot(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

/** Whether `url`'s host is `expected` (case ignored, one trailing dot ignored). */
function isHost(url: string, expected: string): boolean {
  const host = rawHost(url);
  if (host !== null && stripDot(host) === expected) return true;
  // Fail safe: what the runtime's own parser connects to (percent-encoded dots and the like).
  try {
    return stripDot(new URL(url).hostname) === expected;
  } catch {
    return false;
  }
}

/** Whether `url`'s host is the production host (case ignored, one trailing dot ignored). */
function isProductionHost(url: string): boolean {
  return isHost(url, PRODUCTION_HOST);
}

/**
 * The host of `url` as the authentication note names it: lower case, without scheme, user
 * information, path, query or fragment; `:<port>` only when the URL names a port other than its
 * scheme's default (443 for https and wss, 80 for http and ws); an IPv6 address in brackets.
 */
export function displayHost(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL the runtime parses: the raw authority, without user information.
    const at = url.indexOf("://");
    let authority = at < 0 ? url : url.slice(at + 3);
    const end = authority.search(/[/\\?#]/);
    if (end >= 0) authority = authority.slice(0, end);
    return authority.slice(authority.lastIndexOf("@") + 1).toLowerCase();
  }
  const port = parsed.port === DEFAULT_PORTS[parsed.protocol] ? "" : parsed.port;
  return port === "" ? parsed.hostname : `${parsed.hostname}:${port}`;
}

/** The lower-case host name of the REST address, for the INFO line (no port, no user). */
function restHost(url: string): string {
  return (rawHost(url) ?? "").toLowerCase();
}

/**
 * `config` with its effective environment set and its final addresses.
 *
 * `fromEnv` reads `TRADESMART_ENVIRONMENT` from `env` (validated even when the config sets the
 * environment; a value naming the other environment is a conflict). The plain constructors pass
 * `false` and never read it. Returns `config` itself when nothing changes, so a resolved config
 * resolves to itself.
 */
export function resolve(
  config: ClientConfig,
  options: { fromEnv: boolean; env?: NodeJS.ProcessEnv },
): ClientConfig {
  const variable = options.fromEnv ? selectedByVariable(options.env ?? process.env) : null;
  let environment = config.environment;
  if (environment === undefined) {
    environment = variable ?? "production";
  } else if (variable !== null && variable !== environment) {
    throw new ConfigurationError(
      `${VARIABLE}=${variable} conflicts with the config's environment '${environment}'; remove one`,
    );
  }
  const changes: Partial<Record<AddressName, string>> = {};
  if (environment === "sandbox") {
    const defaults = ClientConfig.create();
    for (const name of ADDRESSES) {
      const current = config[name];
      if (current === defaults[name] && current !== SANDBOX_URLS[name]) {
        changes[name] = SANDBOX_URLS[name];
      }
    }
    const final = GUARDED.map((name) => [name, changes[name] ?? config[name]] as const);
    for (const [name, url] of final) {
      // Every field's non-ASCII test first.
      if (hasNonAsciiHost(url)) {
        throw new ConfigurationError(
          `environment 'sandbox' cannot use a non-ASCII host in ${SNAKE[name]}`,
        );
      }
    }
    for (const [name, url] of final) {
      // Then every field's encoded-host test.
      if (hasEncodedHost(url)) {
        throw new ConfigurationError(
          `environment 'sandbox' cannot use an encoded host in ${SNAKE[name]}`,
        );
      }
    }
    for (const [name, url] of final) {
      if (isProductionHost(url)) {
        throw new ConfigurationError(
          `environment 'sandbox' cannot use the production host in ${SNAKE[name]}`,
        );
      }
    }
  }
  if (config.environment === environment && Object.keys(changes).length === 0) return config;
  return ClientConfig.create({ ...configInit(config), environment, ...changes });
}

/** What decided a `fromEnv` environment: the config, `TRADESMART_ENVIRONMENT`, or neither. */
export type Source = "config" | "variable" | "default";

/**
 * What decides the environment of `fromEnv(config)` (the unresolved config): the notes of its
 * errors depend on it (sdk-behaviour 6.8). Call after `resolve`, which validates the variable.
 */
export function sourceOf(config: ClientConfig, env: NodeJS.ProcessEnv): Source {
  if (config.environment !== undefined) return "config";
  return selectedByVariable(env) === null ? "default" : "variable";
}

/**
 * Log what a client or stream built from the resolved `config` says once: in the sandbox one INFO
 * line; in production one WARNING per address on the sandbox host (a sandbox client's config
 * reused for production keeps the sandbox addresses).
 */
export function announce(config: ClientConfig): void {
  const log = makeLog(config.logger, "tradesmart");
  if (config.environment === "sandbox") {
    log.info(`sandbox environment: REST host ${restHost(config.baseUrl)}`);
    return;
  }
  for (const name of GUARDED) {
    if (isHost(config[name], SANDBOX_HOST)) {
      log.warn(
        `environment 'production' uses the sandbox host in ${SNAKE[name]}; for the sandbox set ` +
          "environment sandbox; for production build the client from a default config, not " +
          "from a sandbox client's config",
      );
    }
  }
}

/**
 * ` (this client: <environment>, <REST host>)` or ` (this stream: <environment>, <WebSocket
 * host>)`: added to an authentication refusal the server sent (sdk-behaviour 4.2).
 */
export function authNote(config: ClientConfig, side: "client" | "stream"): string {
  const url = side === "client" ? config.baseUrl : config.wsUrl;
  return ` (this ${side}: ${effective(config)}, ${displayHost(url)})`;
}

/** How a refusal names the file and whether `TRADESMART_ENVIRONMENT` is set. */
export interface RefusalOptions {
  /**
   * The path as one command-line argument, quoted as the login command quotes it, with
   * ` (PowerShell)` after it when that quoting works only in PowerShell.
   */
  pathArg: string;
  /** `TRADESMART_ENVIRONMENT` is set (not blank), whether or not `--sandbox` decided. */
  variableSet?: boolean;
}

/** Why the login command does not save over `path`, a login of `fileEnvironment`. */
export function saveRefusal(
  path: string,
  fileEnvironment: Environment,
  options: RefusalOptions,
): string {
  const text =
    `${path} holds a ${fileEnvironment} login; use another --token-file, or remove it with: ` +
    `${logoutCommand(fileEnvironment)} --token-file ${options.pathArg}`;
  return text + (options.variableSet === true ? UNSET_VARIABLE_FIRST : "");
}

/** Why `logout` does not remove `path`, a login of `fileEnvironment`. */
export function logoutRefusal(
  path: string,
  fileEnvironment: Environment,
  options: RefusalOptions,
): string {
  const text =
    `${path} holds a ${fileEnvironment} login; not removed; remove it with: ` +
    `${logoutCommand(fileEnvironment)} --token-file ${options.pathArg}`;
  return text + (options.variableSet === true ? UNSET_VARIABLE_FIRST : "");
}
