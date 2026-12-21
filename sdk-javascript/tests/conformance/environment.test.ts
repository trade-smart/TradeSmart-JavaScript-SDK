// environment.json (sdk-behaviour 6.8, 4.2): the environment switch. The kinds of case:
//   resolve          a config, optionally `TRADESMART_ENVIRONMENT`, through the constructor or
//                    `fromEnv`, for a client or a stream (with the WARNING lines logged)
//   variables        which variables each environment reads (clients and streams), and the notes
//                    a `fromEnv` error ends with
//   token_file       default file names, and the token file's environment on read, save and logout
//   auth_note        the environment note of an authentication refusal the server sent
//   server_auth      a client whose `margins()` call gets a scripted reply
//   generate_session the same for `generateSession()`
//
// The vectors' messages name the Python commands; this SDK's are `npx tradesmart login` and
// `npx tradesmart logout`, so its messages are compared with them mapped back to the Python ones.
// `<sandbox-host>` (and `<SANDBOX-HOST>`, upper case) stand for the sandbox host in the vectors.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockAgent } from "undici";
import { afterAll, describe, expect, it } from "vitest";
import { AccessToken, nextIstSixAm } from "../../src/auth.js";
import { pathArg } from "../../src/cli/login.js";
import { TradeSmart } from "../../src/client.js";
import {
  ClientConfig,
  SANDBOX_URLS,
  type ClientConfigInit,
  type Environment,
} from "../../src/config.js";
import { resolveFromEnv } from "../../src/env.js";
import {
  authNote,
  loginCommand,
  resolve,
  VARIABLES,
  type EnvVariables,
} from "../../src/environments.js";
import { APIError, AuthenticationError, ConfigurationError } from "../../src/errors.js";
import { JsonNumber } from "../../src/lib/json.js";
import { TradeSmartStream } from "../../src/stream/stream.js";
import {
  defaultTokenFilePath,
  readTokenFile,
  refuseLogout,
  refuseSave,
  TokenFileError,
  writeTokenFile,
} from "../../src/token-store/token-file.js";
import { recordingLogger, type LogLine } from "../helpers/scripted-client.js";
import { loadVector } from "./vectors.js";

const FILE = "environment.json";
const vector = loadVector(FILE);

interface Case {
  name: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
}

const SANDBOX_HOST = new URL(SANDBOX_URLS.baseUrl).hostname;

/** `value` with the vectors' host placeholders replaced by the sandbox host (numbers as numbers). */
function realHost(value: unknown): unknown {
  if (value instanceof JsonNumber) return Number(value.text);
  if (typeof value === "string") {
    return value
      .replaceAll("<sandbox-host>", SANDBOX_HOST)
      .replaceAll("<SANDBOX-HOST>", SANDBOX_HOST.toUpperCase());
  }
  if (Array.isArray(value)) return value.map(realHost);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, realHost(v)]));
  }
  return value;
}

const cases = (vector.cases as unknown as Case[]).map((c) => ({
  ...c,
  input: realHost(c.input) as Record<string, unknown>,
  expected: realHost(c.expected) as Record<string, unknown>,
}));

const root = mkdtempSync(path.join(os.tmpdir(), "tradesmart-environment-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const SYNTHETIC_CREDENTIALS = {
  TRADESMART_CLIENT_ID: "PRODID1",
  TRADESMART_ACCESS_TOKEN: "production-token-1",
  TRADESMART_SANDBOX_CLIENT_ID: "SANDID1",
  TRADESMART_SANDBOX_ACCESS_TOKEN: "sandbox-token-1",
};
const SYNTHETIC_TOKEN = "synthetic-token";
const names = (v: EnvVariables): string[] => [
  v.clientId,
  v.accessToken,
  v.appKey,
  v.secretKey,
  v.tokenFile,
];
const ENV_NAMES = [
  "TRADESMART_ENVIRONMENT",
  ...names(VARIABLES.production),
  ...names(VARIABLES.sandbox),
];
const ADDRESS_FIELDS = [
  ["base_url", "baseUrl"],
  ["ws_url", "wsUrl"],
  ["authorize_url", "authorizeUrl"],
  ["script_master_base_url", "scriptMasterBaseUrl"],
] as const;
// The notes a `fromEnv` error may end with (sdk-behaviour 6.8), as the vectors write them.
const NOTES = [
  " (selected by TRADESMART_ENVIRONMENT=sandbox; unset it, or set it to production, for your " +
    "live account)",
  " (a sandbox login exists at <path>; for the sandbox set environment sandbox or " +
    "TRADESMART_ENVIRONMENT=sandbox)",
  " (a sandbox login exists at <path>; for the sandbox set environment sandbox in the config)",
];

function camel(name: string): string {
  return name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

function toValue(v: unknown): unknown {
  return v instanceof JsonNumber ? Number(v.text) : v;
}

function init(config: Record<string, unknown>): ClientConfigInit {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(config)) out[camel(key)] = toValue(v);
  return out;
}

/** The vector's Python commands in place of this SDK's. */
function inPythonWords(message: string): string {
  return message.replaceAll("npx tradesmart ", "python -m tradesmart ");
}

function thrown(run: () => unknown): Error | null {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  return null;
}

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The names of the variables and the login command a (not pinned) message names, and how many
 * times this SDK's login command of that environment appears (never a second login hint).
 */
function named(message: string): {
  names: string[];
  login_for: Environment | null;
  login_count: number;
} {
  const found = ENV_NAMES.filter((name) => message.includes(name)).sort();
  let login: Environment | null = null;
  if (message.includes(loginCommand("sandbox"))) login = "sandbox";
  else if (message.includes(loginCommand("production"))) login = "production";
  let times = 0;
  if (login !== null) {
    const tail = login === "production" ? "(?! --sandbox)" : "";
    times = count(message, new RegExp(escaped(loginCommand(login)) + tail, "g"));
  }
  return { names: found, login_for: login, login_count: times };
}

/** The environment's variables set, every other TRADESMART_* name unset; token files in `dir`. */
function variables(
  values: Record<string, string>,
  variable: string | null,
  dir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: dir, APPDATA: dir, ...values };
  if (variable !== null) env["TRADESMART_ENVIRONMENT"] = variable;
  return env;
}

function evalResolve(i: Record<string, unknown>, dir: string): Record<string, unknown> {
  const variable = i["variable"] as string | null;
  const lines: LogLine[] = [];
  const config = {
    ...init(i["config"] as Record<string, unknown>),
    logger: recordingLogger(lines),
  };
  const fromEnv = i["from_env"] === true;
  const stream = i["stream"] === true;
  const env = variables(
    {
      ...SYNTHETIC_CREDENTIALS,
      ...(variable === null ? {} : { TRADESMART_ENVIRONMENT: variable }),
    },
    null,
    dir,
  );
  const saved = process.env["TRADESMART_ENVIRONMENT"];
  try {
    // The constructor never reads the variable, even a bad one.
    if (variable !== null) process.env["TRADESMART_ENVIRONMENT"] = variable;
    let built: { config: ClientConfig; environment: Environment };
    try {
      if (stream) {
        built = fromEnv
          ? TradeSmartStream.fromEnv({ config, env })
          : new TradeSmartStream("X", SYNTHETIC_TOKEN, { config });
      } else {
        built = fromEnv ? TradeSmart.fromEnv({ config, env }) : new TradeSmart("X", { config });
      }
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      return { error: "ConfigurationError", message: error.message };
    }
    const resolved = built.config as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [wire, name] of ADDRESS_FIELDS) out[wire] = resolved[name];
    out["environment"] = built.environment;
    out["warnings"] = lines
      .filter((line) => line.level === "warn" || line.level === "error")
      .map((line) => line.msg);
    return out;
  } finally {
    if (saved === undefined) delete process.env["TRADESMART_ENVIRONMENT"];
    else process.env["TRADESMART_ENVIRONMENT"] = saved;
  }
}

/** The pinned note `message` ends with (`<path>` for the default sandbox token file), or null. */
function endsWith(message: string, folder: string): string | null {
  const text = message.replaceAll(path.join(folder, "sandbox-token.json"), "<path>");
  return NOTES.find((note) => text.endsWith(note)) ?? null;
}

function evalVariables(i: Record<string, unknown>, dir: string): Record<string, unknown> {
  // <token-folder>: the per-user default token folder, where the saved files are written.
  const folder = path.join(dir, "tradesmart");
  const set = Object.fromEntries(
    Object.entries(i["set"] as Record<string, string>).map(([k, v]) => [
      k,
      v.replaceAll("<token-folder>", folder),
    ]),
  );
  const env = variables(set, i["variable"] as string | null, dir);
  for (const [name, existing] of Object.entries((i["saved"] ?? {}) as Record<string, unknown>)) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeExisting(path.join(folder, name), existing);
  }
  const config = init((i["config"] ?? {}) as Record<string, unknown>);
  try {
    if (i["stream"] === true) {
      const stream = TradeSmartStream.fromEnv({ config, env });
      const resolved = resolveFromEnv(env, { kind: "stream", environment: stream.environment });
      return {
        environment: stream.environment,
        client_id: stream.clientId,
        access_token: resolved.token,
      };
    }
    const client = TradeSmart.fromEnv({ config, env });
    const resolved = resolveFromEnv(env, { kind: "client", environment: client.environment });
    const token = client.accessToken;
    return {
      environment: client.environment,
      client_id: client.clientId,
      access_token: token === null || typeof token === "string" ? token : "<saved>",
      app_key: resolved.appKey,
      secret_key: resolved.secretKey,
    };
  } catch (error) {
    if (!(error instanceof ConfigurationError || error instanceof AuthenticationError)) {
      throw error;
    }
    return {
      error: error instanceof AuthenticationError ? "AuthenticationError" : "ConfigurationError",
      ...named(error.message),
      ends_with: endsWith(error.message, folder),
    };
  }
}

function loginContent(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    client_id: "TEST123",
    access_token: "synthetic-token",
    issued_at: "2026-11-10T09:15:30+05:30",
    expires_at: "2026-11-11T06:00:00+05:30",
    ...extra,
  };
}

/** `existing`: null no file, "not_json" a file that is not JSON, else the extra fields of a login. */
function writeExisting(file: string, existing: unknown): void {
  if (existing === null) return;
  const text =
    existing === "not_json"
      ? "{not json"
      : JSON.stringify(loginContent(existing as Record<string, unknown>));
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

async function evalTokenFile(
  i: Record<string, unknown>,
  dir: string,
): Promise<Record<string, unknown>> {
  const operation = i["operation"] as string;
  const environment = i["environment"] as Environment;
  if (operation === "default_path") {
    const env = variables(i["set"] as Record<string, string>, null, dir);
    const home = path.join(dir, "home");
    const where = process.platform;
    const file = defaultTokenFilePath(env, where, home, dir, environment);
    // The default lies in the production default's folder; a variable names its own file.
    const source = path.dirname(file) === path.join(dir, "tradesmart") ? "default" : "variable";
    return { name: path.basename(file), from: source };
  }
  if (operation === "keys_file_name") {
    const { keyFilePath } = await import("../../src/token-store/key-file.js");
    return { name: path.basename(keyFilePath(path.join(dir, "token-file.json"), environment)) };
  }
  const file = path.join(dir, "token-file.json");
  // The path as one command-line argument, as the login command quotes it.
  const arg = pathArg(file, process.platform);
  const placeholder = (text: string): string =>
    inPythonWords(text.replaceAll(arg, "<path-arg>").replaceAll(file, "<path>"));
  if (operation === "write") {
    const issued = new Date("2026-11-10T09:15:30+05:30");
    await writeTokenFile(file, {
      clientId: "TEST123",
      accessToken: AccessToken.fromParts("synthetic-token", issued, nextIstSixAm(issued)),
      environment,
    });
    const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return { keys: Object.keys(data), environment: data["environment"] ?? null };
  }
  writeExisting(file, i["existing"]);
  if (operation === "read") {
    const error = thrown(() => readTokenFile(file, new Date("2026-11-10T04:00:00Z"), environment));
    if (error === null) return { client_id: "TEST123" };
    expect(error).toBeInstanceOf(TokenFileError);
    return { error: "invalid", message: placeholder(error.message) };
  }
  const variable = (i["variable"] ?? null) as string | null;
  const options = { pathArg: arg, variableSet: variable !== null && variable.trim() !== "" };
  const problem =
    operation === "save"
      ? refuseSave(file, environment, options)
      : refuseLogout(file, environment, options);
  return problem === null ? { allowed: true } : { error: "refused", message: placeholder(problem) };
}

function evalAuthNote(i: Record<string, unknown>): Record<string, unknown> {
  const config = resolve(ClientConfig.create(init(i["config"] as Record<string, unknown>)), {
    fromEnv: false,
  });
  return { note: authNote(config, i["side"] as "client" | "stream") };
}

/** A client built with `config` whose every request gets the reply `status` / `body`. */
function repliedClient(i: Record<string, unknown>): { client: TradeSmart; agent: MockAgent } {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const config = ClientConfig.create({
    backoffBase: 1e-6,
    backoffCap: 1e-6,
    ...init(i["config"] as Record<string, unknown>),
  });
  const client = new TradeSmart("TEST123", {
    accessToken: SYNTHETIC_TOKEN,
    appKey: "APPKEY-SYNTH",
    secretKey: "SECRET-SYNTH",
    config,
    httpDispatcher: agent,
  });
  agent
    .get(new URL(client.config.baseUrl).origin)
    .intercept({ path: () => true, method: "POST" })
    .reply(toValue(i["status"]) as number, i["body"] as string)
    .persist();
  return { client, agent };
}

async function evalServerReply(i: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { client, agent } = repliedClient(i);
  try {
    if (i["function"] === "server_auth") await client.margins();
    else await client.generateSession("synthetic-code");
  } catch (error) {
    if (!(error instanceof APIError)) throw error;
    return { error: error.name, message: error.message };
  } finally {
    await client.close();
    await agent.close();
  }
  throw new Error("the reply was expected to fail");
}

describe(FILE, () => {
  it("is not empty and every case has a known function", () => {
    expect(cases.length).toBeGreaterThanOrEqual(162);
    const functions = new Set(cases.map((c) => c.input["function"]));
    expect([...functions].sort()).toEqual([
      "auth_note",
      "generate_session",
      "resolve",
      "server_auth",
      "token_file",
      "variables",
    ]);
  });

  cases.forEach((c, index) => {
    it(c.name, async () => {
      const dir = mkdtempSync(path.join(root, `case-${String(index)}-`));
      mkdirSync(path.join(dir, "home"));
      const fn = c.input["function"];
      let got: Record<string, unknown>;
      if (fn === "resolve") got = evalResolve(c.input, dir);
      else if (fn === "variables") got = evalVariables(c.input, dir);
      else if (fn === "auth_note") got = evalAuthNote(c.input);
      else if (fn === "server_auth" || fn === "generate_session") {
        got = await evalServerReply(c.input);
      } else got = await evalTokenFile(c.input, dir);
      expect(got).toEqual(c.expected);
    });
  });
});
