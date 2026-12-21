// The environment switch (sdk-behaviour 6.8): `ClientConfig.environment`, `TRADESMART_ENVIRONMENT`,
// the sandbox addresses and variables, the token file's environment and the INFO line.
//
// All values are synthetic. The sandbox host is never written on its own: it is derived from the
// published constants.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AccessToken } from "../../src/auth.js";
import { TradeSmart } from "../../src/client.js";
import { ClientConfig, configInit, SANDBOX_URLS, type Environment } from "../../src/config.js";
import { resolveFromEnv } from "../../src/env.js";
import * as environments from "../../src/environments.js";
import { AuthenticationError, ConfigurationError } from "../../src/errors.js";
import * as index from "../../src/index.js";
import { withStreamInternals, TradeSmartStream } from "../../src/stream/stream.js";
import {
  defaultTokenFilePath,
  readTokenFile,
  refuseLogout as refuseLogoutIn,
  refuseSave as refuseSaveIn,
  tokenFileEnvironment,
  TokenFileError,
  writeTokenFile,
} from "../../src/token-store/token-file.js";
import { recordingLogger, type LogLine } from "../helpers/scripted-client.js";

const SANDBOX_HOST = new URL(SANDBOX_URLS.baseUrl).hostname;
const PRODUCTION = ClientConfig.create();
const URL_FIELDS = ["baseUrl", "wsUrl", "authorizeUrl", "scriptMasterBaseUrl"] as const;

const PRODUCTION_VARIABLES = {
  TRADESMART_CLIENT_ID: "PRODID1",
  TRADESMART_ACCESS_TOKEN: "production-token-1",
  TRADESMART_APP_KEY: "production-app-key-1",
  TRADESMART_SECRET_KEY: "production-secret-1",
};
const SANDBOX_VARIABLES = {
  TRADESMART_SANDBOX_CLIENT_ID: "SANDID1",
  TRADESMART_SANDBOX_ACCESS_TOKEN: "sandbox-token-1",
  TRADESMART_SANDBOX_APP_KEY: "sandbox-app-key-1",
  TRADESMART_SANDBOX_SECRET_KEY: "sandbox-secret-1",
};

const root = mkdtempSync(path.join(os.tmpdir(), "tradesmart-environments-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let prodFile = "";
let sandFile = "";
beforeEach(() => {
  const dir = mkdtempSync(path.join(root, "e-"));
  prodFile = path.join(dir, "prod", "token.json");
  sandFile = path.join(dir, "sand", "sandbox-token.json");
});

/** An environment object: both token files in empty temp folders, plus `extra`. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    TRADESMART_TOKEN_FILE: prodFile,
    TRADESMART_SANDBOX_TOKEN_FILE: sandFile,
    ...extra,
  };
}

function token(text = "saved-token-1"): AccessToken {
  const issued = new Date(Date.now() - 60_000);
  return AccessToken.fromParts(text, issued, new Date(issued.getTime() + 20 * 3_600_000));
}

function addresses(config: ClientConfig): string[] {
  return URL_FIELDS.map((name) => config[name]);
}

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("did not throw");
}

function sandbox(init: Record<string, unknown> = {}): TradeSmart {
  return new TradeSmart("X", { config: { environment: "sandbox", ...init } });
}

// ----------------------------------------------------------------------------- the setting

describe("the setting", () => {
  it("default_not_set_resolves_production", () => {
    expect(ClientConfig.create().environment).toBeUndefined();
    const client = new TradeSmart("X");
    expect(client.environment).toBe("production");
    expect(client.config.environment).toBe("production");
    expect(addresses(client.config)).toEqual(addresses(PRODUCTION));
    expect(String(client)).toBe("TradeSmart(client_id=X, environment=production)");
  });

  it("sandbox_replaces_defaults", () => {
    const client = sandbox();
    expect(client.environment).toBe("sandbox");
    expect(client.config.baseUrl).toBe(SANDBOX_URLS.baseUrl);
    expect(client.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
    expect(client.config.authorizeUrl).toBe(SANDBOX_URLS.authorizeUrl);
    expect(client.config.scriptMasterBaseUrl).toBe("https://v2api.tradesmartonline.in");
    expect(PRODUCTION.scriptMasterBaseUrl).toBe(SANDBOX_URLS.scriptMasterBaseUrl);
    expect(String(client)).toBe("TradeSmart(client_id=X, environment=sandbox)");
  });

  it("sandbox_constants_are_the_published_addresses", () => {
    expect(SANDBOX_URLS.baseUrl.endsWith("/NorenWClientAPIV2")).toBe(true);
    expect(SANDBOX_URLS.wsUrl.endsWith("/NorenWSAPIExtra/")).toBe(true);
    expect(SANDBOX_URLS.authorizeUrl.endsWith("/OAuthlogin/authorize/oauth")).toBe(true);
    for (const url of [SANDBOX_URLS.baseUrl, SANDBOX_URLS.wsUrl, SANDBOX_URLS.authorizeUrl]) {
      expect(new URL(url).hostname).toBe(SANDBOX_HOST);
    }
    expect(SANDBOX_HOST).not.toBe(environments.PRODUCTION_HOST);
    expect(Object.isFrozen(SANDBOX_URLS)).toBe(true);
    expect(Object.keys(SANDBOX_URLS).sort()).toEqual([
      "authorizeUrl",
      "baseUrl",
      "scriptMasterBaseUrl",
      "wsUrl",
    ]);
  });

  it("plain_config_keeps_production_defaults", () => {
    const config = ClientConfig.create({ environment: "sandbox" });
    expect(addresses(config)).toEqual(addresses(PRODUCTION)); // replacement happens when built
  });

  it("sandbox_keeps_hand_set_proxy", () => {
    const client = sandbox({ baseUrl: "https://proxy.example/api" });
    expect(client.config.baseUrl).toBe("https://proxy.example/api");
    expect(client.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
  });

  it("trailing_slash_of_production_base_url_counts_as_left_at_default", () => {
    const client = sandbox({ baseUrl: `${PRODUCTION.baseUrl}/` });
    expect(client.config.baseUrl).toBe(SANDBOX_URLS.baseUrl);
  });

  it.each([
    ["wsUrl", "ws_url", "wss://V2API.tradesmartonline.in/x/"],
    ["baseUrl", "base_url", "https://v2api.tradesmartonline.in/NorenWClientAPIv2/x"],
    ["baseUrl", "base_url", "https://v2api.tradesmartonline.in./NorenWClientAPIv2"],
    [
      "authorizeUrl",
      "authorize_url",
      "https://v2api.tradesmartonline.in:443/OAuthlogin/authorize/oauth/",
    ],
    ["wsUrl", "ws_url", "wss://user@v2api.tradesmartonline.in/NorenWSAPI"],
    // The `\@` and `%2E` forms are refused earlier, as encoded hosts: sandbox_refuses_an_encoded_host.
  ])("sandbox_refuses_production_host %s %s", (field, name, value) => {
    const error = thrown(() => sandbox({ [field]: value }));
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.message).toBe(`environment 'sandbox' cannot use the production host in ${name}`);
  });

  // U+3002, U+FF0E and U+FF61: full stops that IDNA turns into "."
  const FULL_STOPS = ["。", "．", "｡"];
  const PRODUCTION_PATHS: [string, string, string][] = [
    ["baseUrl", "base_url", "https://v2api{dot}tradesmartonline.in/NorenWClientAPIv2"],
    ["wsUrl", "ws_url", "wss://v2api{dot}tradesmartonline.in/NorenWSAPI/"],
    [
      "authorizeUrl",
      "authorize_url",
      "https://v2api{dot}tradesmartonline.in/OAuthlogin/authorize/oauth",
    ],
  ];

  it.each(
    FULL_STOPS.flatMap((dot) => PRODUCTION_PATHS.map(([f, n, v]) => [dot, f, n, v] as const)),
  )("sandbox_refuses_unicode_full_stop_host %s %s", (dot, field, name, template) => {
    const error = thrown(() => sandbox({ [field]: template.replace("{dot}", dot) }));
    expect(error.message).toBe(`environment 'sandbox' cannot use a non-ASCII host in ${name}`);
  });

  it("stream_refuses_unicode_full_stop_host", () => {
    const error = thrown(
      () =>
        new TradeSmartStream("X", "tok", {
          config: { environment: "sandbox", wsUrl: "wss://v2api．tradesmartonline.in/x/" },
        }),
    );
    expect(error.message).toBe("environment 'sandbox' cannot use a non-ASCII host in ws_url");
  });

  it.each(PRODUCTION_PATHS)("sandbox_refuses_a_non_ascii_proxy_host %s", (field, name) => {
    const scheme = field === "wsUrl" ? "wss" : "https";
    const error = thrown(() => sandbox({ [field]: `${scheme}://prøxy.example/api` }));
    expect(error.message).toBe(`environment 'sandbox' cannot use a non-ASCII host in ${name}`);
  });

  it("non_ascii_host_that_a_url_parser_would_split_is_still_refused", () => {
    // U+FF0F (fullwidth solidus) normalises to "/" in some parsers: the raw host is judged.
    const error = thrown(() => sandbox({ baseUrl: "https://v2api／x.example/api" }));
    expect(error.message).toBe("environment 'sandbox' cannot use a non-ASCII host in base_url");
  });

  it("ascii_url_that_no_parser_accepts_is_not_judged", () => {
    expect(sandbox({ baseUrl: "https://[::1/api" }).config.baseUrl).toBe("https://[::1/api");
  });

  it("non_ascii_check_comes_before_the_production_host_check", () => {
    const error = thrown(() =>
      sandbox({
        baseUrl: "https://v2api.tradesmartonline.in/other",
        wsUrl: "wss://v2api。tradesmartonline.in/x/",
      }),
    );
    expect(error.message).toContain("non-ASCII host in");
  });

  it("non_ascii_host_stays_allowed_in_production", () => {
    const client = new TradeSmart("X", { config: { baseUrl: "https://prøxy.example/api" } });
    expect(client.environment).toBe("production");
  });

  it("non_ascii_outside_the_host_is_not_judged", () => {
    expect(sandbox({ baseUrl: "https://proxy.example/ápi" }).config.baseUrl).toBe(
      "https://proxy.example/ápi",
    );
  });

  it.each(PRODUCTION_PATHS)("sandbox_refuses_kelvin_sign_host %s", (field, name) => {
    // U+212A lower-cases to an ASCII "k"; the raw host is tested before any lower-casing.
    const scheme = field === "wsUrl" ? "wss" : "https";
    const error = thrown(() => sandbox({ [field]: `${scheme}://proKy.example/x` }));
    expect(error.message).toBe(`environment 'sandbox' cannot use a non-ASCII host in ${name}`);
  });

  // A "%" or "\" anywhere in the authority is refused in the sandbox.
  const ENCODED_HOSTS = [
    "{scheme}://v2api%2Etradesmartonline.in/x",
    "{scheme}://v2api.tradesmartonline.in\\@x.example/x",
    "{scheme}://proxy%2Dsandbox.example/x",
    "{scheme}://user%40@proxy.example/x",
    "{scheme}://proxy.example\\x/y",
  ];

  it.each(ENCODED_HOSTS.flatMap((t) => PRODUCTION_PATHS.map(([f, n]) => [t, f, n] as const)))(
    "sandbox_refuses_an_encoded_host %s %s",
    (template, field, name) => {
      const value = template.replace("{scheme}", field === "wsUrl" ? "wss" : "https");
      const error = thrown(() => sandbox({ [field]: value }));
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(error.message).toBe(`environment 'sandbox' cannot use an encoded host in ${name}`);
    },
  );

  it("stream_refuses_an_encoded_host", () => {
    const error = thrown(
      () =>
        new TradeSmartStream("X", "tok", {
          config: { environment: "sandbox", wsUrl: "wss://v2api%2Etradesmartonline.in/x/" },
        }),
    );
    expect(error.message).toBe("environment 'sandbox' cannot use an encoded host in ws_url");
  });

  it("encoded_host_test_comes_between_the_non_ascii_and_production_host_tests", () => {
    const first = thrown(() =>
      sandbox({
        baseUrl: "https://v2api%2Etradesmartonline.in/x",
        wsUrl: "wss://v2api。tradesmartonline.in/x/",
      }),
    );
    expect(first.message).toBe("environment 'sandbox' cannot use a non-ASCII host in ws_url");
    const second = thrown(() =>
      sandbox({
        baseUrl: "https://v2api.tradesmartonline.in/other",
        authorizeUrl: "https://v2api%2Etradesmartonline.in/x",
      }),
    );
    expect(second.message).toBe(
      "environment 'sandbox' cannot use an encoded host in authorize_url",
    );
  });

  it("percent_outside_the_authority_is_not_judged", () => {
    const url = "https://proxy.example/a%20b?c=%2E#%25";
    expect(sandbox({ baseUrl: url }).config.baseUrl).toBe(url);
    const error = thrown(() => sandbox({ baseUrl: "https://v2api.tradesmartonline.in/a%2Eb" }));
    expect(error.message).toBe("environment 'sandbox' cannot use the production host in base_url");
  });

  it("encoded_host_stays_allowed_in_production_and_in_the_script_master", () => {
    const client = new TradeSmart("X", { config: { baseUrl: "https://proxy%2Dx.example/api" } });
    expect(client.environment).toBe("production");
    expect(
      sandbox({ scriptMasterBaseUrl: "https://proxy%2Dx.example" }).config.scriptMasterBaseUrl,
    ).toBe("https://proxy%2Dx.example");
  });

  it("production_host_check_is_on_the_host_only", () => {
    const client = sandbox({ baseUrl: "https://v2api.tradesmartonline.in.example/api" });
    expect(client.config.baseUrl.startsWith("https://v2api.")).toBe(true);
  });

  it("script_master_production_host_is_allowed_in_sandbox", () => {
    const client = sandbox({ scriptMasterBaseUrl: "https://v2api.tradesmartonline.in/" });
    expect(client.environment).toBe("sandbox");
  });

  it("sandbox_addresses_by_hand_stay_production", () => {
    const client = new TradeSmart("X", {
      config: {
        baseUrl: SANDBOX_URLS.baseUrl,
        wsUrl: SANDBOX_URLS.wsUrl,
        authorizeUrl: SANDBOX_URLS.authorizeUrl,
      },
    });
    expect(client.environment).toBe("production");
    expect(client.config.baseUrl).toBe(SANDBOX_URLS.baseUrl);
  });

  it.each(["uat", "Sandbox", " sandbox", "prod", "", true, 1])("bad_value_refused %j", (value) => {
    const error = thrown(() => ClientConfig.create({ environment: value as never }));
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.message).toBe("environment must be 'production' or 'sandbox'");
  });

  it("null_means_not_set", () => {
    const config = ClientConfig.create({ environment: null as never });
    expect(config.environment).toBeUndefined();
    expect(new TradeSmart("X", { config }).environment).toBe("production");
    const client = TradeSmart.fromEnv({
      env: env({ ...SANDBOX_VARIABLES, TRADESMART_ENVIRONMENT: "sandbox" }),
      config: { environment: null as never },
    });
    expect(client.environment).toBe("sandbox"); // the variable decides
  });

  it("constructor_ignores_variable", () => {
    const saved = process.env["TRADESMART_ENVIRONMENT"];
    try {
      process.env["TRADESMART_ENVIRONMENT"] = "sandbox";
      expect(new TradeSmart("X").environment).toBe("production");
      process.env["TRADESMART_ENVIRONMENT"] = "uat"; // not even validated
      expect(new TradeSmart("X").environment).toBe("production");
    } finally {
      if (saved === undefined) delete process.env["TRADESMART_ENVIRONMENT"];
      else process.env["TRADESMART_ENVIRONMENT"] = saved;
    }
  });
});

// ----------------------------------------------------------------------------- fromEnv

describe("fromEnv", () => {
  it("from_env_variable_selects_sandbox", () => {
    const client = TradeSmart.fromEnv({
      env: env({
        TRADESMART_ENVIRONMENT: " Sandbox ",
        TRADESMART_SANDBOX_CLIENT_ID: "SANDID1",
        TRADESMART_SANDBOX_ACCESS_TOKEN: "sandbox-token-1",
      }),
    });
    expect(client.environment).toBe("sandbox");
    expect(client.config.baseUrl).toBe(SANDBOX_URLS.baseUrl);
    expect(client.clientId).toBe("SANDID1");
  });

  it.each(["uat", "sandbox1", "prod"])("from_env_bad_variable_refused %s", (value) => {
    const error = thrown(() =>
      TradeSmart.fromEnv({ env: env({ ...PRODUCTION_VARIABLES, TRADESMART_ENVIRONMENT: value }) }),
    );
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.message).toBe("TRADESMART_ENVIRONMENT must be 'production' or 'sandbox'");
  });

  it("bad_variable_refused_even_when_the_config_sets_the_environment", () => {
    const error = thrown(() =>
      TradeSmart.fromEnv({
        env: env({ ...PRODUCTION_VARIABLES, TRADESMART_ENVIRONMENT: "uat" }),
        config: { environment: "production" },
      }),
    );
    expect(error.message).toBe("TRADESMART_ENVIRONMENT must be 'production' or 'sandbox'");
  });

  it("blank_variable_is_unset", () => {
    const client = TradeSmart.fromEnv({
      env: env({ ...PRODUCTION_VARIABLES, TRADESMART_ENVIRONMENT: "  " }),
    });
    expect(client.environment).toBe("production");
  });

  it.each([
    [" SANDBOX ", "production"],
    ["Production", "sandbox"],
  ] as const)("variable_conflicts_with_config %s %s", (variable, configValue) => {
    const error = thrown(() =>
      TradeSmart.fromEnv({
        env: env({ ...PRODUCTION_VARIABLES, TRADESMART_ENVIRONMENT: variable }),
        config: { environment: configValue },
      }),
    );
    expect(error.message).toBe(
      `TRADESMART_ENVIRONMENT=${variable.trim().toLowerCase()} conflicts with the config's ` +
        `environment '${configValue}'; remove one`,
    );
  });

  it("variable_matching_config_is_fine", () => {
    const client = TradeSmart.fromEnv({
      env: env({ ...SANDBOX_VARIABLES, TRADESMART_ENVIRONMENT: "sandbox" }),
      config: { environment: "sandbox" },
    });
    expect(client.environment).toBe("sandbox");
  });

  it("config_not_set_takes_variable", () => {
    const client = TradeSmart.fromEnv({
      env: env({ ...SANDBOX_VARIABLES, TRADESMART_ENVIRONMENT: "sandbox" }),
      config: { readTimeout: 20 },
    });
    expect(client.environment).toBe("sandbox");
    expect(client.config.readTimeout).toBe(20);
    expect(client.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
  });

  it("sandbox_ignores_production_variables", async () => {
    // A production saved login in the production token file: never read in sandbox.
    await writeTokenFile(prodFile, {
      clientId: "PRODID1",
      accessToken: token("production-saved-1"),
    });
    const all = env({
      ...PRODUCTION_VARIABLES,
      ...SANDBOX_VARIABLES,
      TRADESMART_ENVIRONMENT: "sandbox",
    });
    const client = TradeSmart.fromEnv({ env: all });
    expect(client.clientId).toBe("SANDID1");
    expect(client.accessToken).toBe("sandbox-token-1");
    expect(client.loginUrl()).toBe(`${SANDBOX_URLS.authorizeUrl}?client_id=sandbox-app-key-1`);
    const keys = resolveFromEnv(all, { kind: "client", environment: "sandbox" });
    expect(keys.secretKey).toBe("sandbox-secret-1");
    expect(client.config.baseUrl).toBe(SANDBOX_URLS.baseUrl);

    const onlyProduction = env({ ...PRODUCTION_VARIABLES, TRADESMART_ENVIRONMENT: "sandbox" });
    const error = thrown(() => TradeSmart.fromEnv({ env: onlyProduction }));
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.message).toContain("TRADESMART_SANDBOX_CLIENT_ID");
    expect(error.message).toContain("npx tradesmart login --sandbox");
    for (const [name, value] of Object.entries(PRODUCTION_VARIABLES)) {
      expect(error.message).not.toContain(name);
      expect(error.message).not.toContain(value);
    }
    expect(error.message.replace("sandbox-token.json", "")).not.toContain("token.json");
  });

  it("sandbox_uses_its_own_saved_login", async () => {
    await writeTokenFile(
      sandFile,
      { clientId: "SANDID1", accessToken: token("sandbox-saved-1"), environment: "sandbox" },
      {},
    );
    const client = TradeSmart.fromEnv({ env: env({ TRADESMART_ENVIRONMENT: "sandbox" }) });
    expect(client.clientId).toBe("SANDID1");
    expect((client.accessToken as AccessToken).accessToken.reveal()).toBe("sandbox-saved-1");
  });

  it("sandbox_access_token_needs_the_sandbox_client_id", () => {
    const error = thrown(() =>
      TradeSmart.fromEnv({
        env: env({
          TRADESMART_ENVIRONMENT: "sandbox",
          TRADESMART_CLIENT_ID: "PRODID1", // ignored in sandbox
          TRADESMART_SANDBOX_ACCESS_TOKEN: "sandbox-token-1",
        }),
      }),
    );
    expect(
      error.message.startsWith(
        "TRADESMART_SANDBOX_ACCESS_TOKEN is set but TRADESMART_SANDBOX_CLIENT_ID is not",
      ),
    ).toBe(true);
    expect(error.message).toContain("npx tradesmart login --sandbox");
  });

  it("sandbox_without_token_names_the_sandbox_login", () => {
    const error = thrown(() =>
      TradeSmart.fromEnv({
        env: env({ TRADESMART_ENVIRONMENT: "sandbox", TRADESMART_SANDBOX_CLIENT_ID: "SANDID1" }),
      }),
    );
    expect(error.message).toContain("TRADESMART_SANDBOX_ACCESS_TOKEN is not set");
    expect(error.message).toContain("sandbox-token.json");
    expect(error.message).toContain("npx tradesmart login --sandbox");
  });

  it("sandbox_missing_token_reason_names_the_sandbox_login", async () => {
    const client = TradeSmart.fromEnv({
      env: env({
        TRADESMART_ENVIRONMENT: "sandbox",
        TRADESMART_SANDBOX_CLIENT_ID: "SANDID1",
        TRADESMART_SANDBOX_APP_KEY: "sandbox-app-key-1",
      }),
    });
    const error = await client.profile().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error?.message).toContain("npx tradesmart login --sandbox");
    await client.close();
  });

  it("production_ignores_sandbox_variables", async () => {
    const both = env({ ...PRODUCTION_VARIABLES, ...SANDBOX_VARIABLES });
    const client = TradeSmart.fromEnv({ env: both });
    expect(client.environment).toBe("production");
    expect(client.clientId).toBe("PRODID1");
    expect(client.accessToken).toBe("production-token-1");
    expect(resolveFromEnv(both, { kind: "client" }).secretKey).toBe("production-secret-1");

    await writeTokenFile(
      sandFile,
      { clientId: "SANDID1", accessToken: token(), environment: "sandbox" },
      {},
    );
    const error = thrown(() => TradeSmart.fromEnv({ env: env() }));
    expect(error.message).toContain("TRADESMART_CLIENT_ID is not set");
    expect(error.message).not.toContain("TRADESMART_SANDBOX");
    expect(error.message).not.toContain("--sandbox");
  });

  it("copied_production_file_refused_in_sandbox", async () => {
    await writeTokenFile(prodFile, {
      clientId: "PRODID1",
      accessToken: token("production-saved-1"),
    });
    mkdirSync(path.dirname(sandFile), { recursive: true });
    writeFileSync(sandFile, readFileSync(prodFile, "utf8"), { mode: 0o600 });
    chmodSync(sandFile, 0o600);
    const error = thrown(() =>
      TradeSmart.fromEnv({ env: env({ TRADESMART_ENVIRONMENT: "sandbox" }) }),
    );
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.message).toContain(
      `the saved login at ${sandFile} is for production; log in with: npx tradesmart login --sandbox`,
    );
    expect(error.message).not.toContain("production-saved-1");
  });

  it("sandbox_file_refused_in_production", async () => {
    await writeTokenFile(prodFile, {
      clientId: "SANDID1",
      accessToken: token(),
      environment: "sandbox",
    });
    const error = thrown(() => TradeSmart.fromEnv({ env: env() }));
    expect(error.message).toContain(
      `the saved login at ${prodFile} is for the sandbox; log in with: npx tradesmart login`,
    );
  });

  it("the_other_environment_refusal_adds_no_second_login_hint", async () => {
    mkdirSync(path.dirname(sandFile), { recursive: true });
    await writeTokenFile(sandFile, { clientId: "PRODID1", accessToken: token() });
    const error = thrown(() =>
      TradeSmart.fromEnv({ env: env(), config: { environment: "sandbox" } }),
    );
    expect(error.message).toBe(
      `TRADESMART_SANDBOX_CLIENT_ID is not set and the saved login at ${sandFile} is for ` +
        "production; log in with: npx tradesmart login --sandbox",
    );
  });

  it("a_token_less_client_s_first_call_ends_with_the_variable_note", async () => {
    const client = TradeSmart.fromEnv({
      env: env({
        TRADESMART_ENVIRONMENT: "sandbox",
        TRADESMART_SANDBOX_CLIENT_ID: "SANDID1",
        TRADESMART_SANDBOX_APP_KEY: "sandbox-app-key-1",
      }),
    });
    const error = await client.margins().then(
      () => new Error("resolved"),
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe(
      `No access token set: there is no saved login at ${sandFile}; log in with ` +
        "`npx tradesmart login --sandbox` (or the Python SDK's `python -m tradesmart login " +
        "--sandbox`) or call generateSession() (selected by TRADESMART_ENVIRONMENT=sandbox; unset " +
        "it, or set it to production, for your live account)",
    );
  });

  it("a_token_less_client_s_first_call_names_the_login_command_once", async () => {
    mkdirSync(path.dirname(sandFile), { recursive: true });
    await writeTokenFile(sandFile, { clientId: "SANDID1", accessToken: token() });
    const client = TradeSmart.fromEnv({
      env: env({
        TRADESMART_ENVIRONMENT: "sandbox",
        TRADESMART_SANDBOX_CLIENT_ID: "SANDID1",
        TRADESMART_SANDBOX_APP_KEY: "sandbox-app-key-1",
      }),
    });
    const error = await client.margins().then(
      () => new Error("resolved"),
      (e: unknown) => e as Error,
    );
    expect(error.message).toBe(
      `No access token set: the saved login at ${sandFile} is for production; log in with: ` +
        "npx tradesmart login --sandbox or call generateSession() (selected by " +
        "TRADESMART_ENVIRONMENT=sandbox; unset it, or set it to production, for your live account)",
    );
  });

  it("a_token_less_production_client_s_first_call_points_at_the_sandbox_login", async () => {
    const folder = mkdtempSync(path.join(root, "home-"));
    const sandboxLogin = path.join(folder, "tradesmart", "sandbox-token.json");
    mkdirSync(path.dirname(sandboxLogin), { recursive: true });
    writeFileSync(sandboxLogin, "{not json", { mode: 0o600 }); // never read
    const client = TradeSmart.fromEnv({
      env: env({
        XDG_CONFIG_HOME: folder,
        APPDATA: folder,
        TRADESMART_CLIENT_ID: "PRODID1",
        TRADESMART_APP_KEY: "production-app-key-1",
      }),
    });
    const error = await client.margins().then(
      () => new Error("resolved"),
      (e: unknown) => e as Error,
    );
    expect(error.message).toBe(
      `No access token set: there is no saved login at ${prodFile}; log in with ` +
        "`npx tradesmart login` (or the Python SDK's `python -m tradesmart login`) or call " +
        `generateSession() (a sandbox login exists at ${sandboxLogin}; for the sandbox set ` +
        "environment sandbox or TRADESMART_ENVIRONMENT=sandbox)",
    );
  });
});

// ----------------------------------------------------------------------------- streams

describe("streams", () => {
  it("stream_from_sandbox_client_uses_sandbox_ws", () => {
    const client = new TradeSmart("SANDID1", {
      accessToken: "sandbox-token-1",
      config: { environment: "sandbox" },
    });
    const stream = TradeSmartStream.fromClient(client);
    expect(stream.environment).toBe("sandbox");
    expect(stream.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
    expect(String(stream)).toBe(
      "TradeSmartStream(client_id=SANDID1, environment=sandbox, state=DISCONNECTED)",
    );
  });

  it("stream_from_sandbox_client_logs_in_with_the_sandbox_token", async () => {
    const { TestWsServer } = await import("../integration/ws-server.js");
    const server = await TestWsServer.start();
    try {
      // A hand-set address is kept in sandbox: the point is the id and token the stream sends.
      const client = new TradeSmart("SANDID1", {
        accessToken: "sandbox-token-1",
        config: { environment: "sandbox", wsUrl: server.url },
      });
      const stream = TradeSmartStream.fromClient(client);
      await stream.connect();
      const frame = server.connections[0]?.framesOf("a")[0];
      expect(frame?.["uid"]).toBe("SANDID1");
      expect(frame?.["accesstoken"]).toBe("sandbox-token-1");
      await stream.close();
    } finally {
      await server.stop();
    }
  });

  it("stream_from_client_resolves_a_passed_config_in_the_client_environment", () => {
    const client = new TradeSmart("SANDID1", {
      accessToken: "tok",
      config: { environment: "sandbox" },
    });
    const stream = TradeSmartStream.fromClient(client, { config: { heartbeatInterval: 3 } });
    expect(stream.environment).toBe("sandbox");
    expect(stream.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
    expect(stream.config.heartbeatInterval).toBe(3);
  });

  it("stream_from_client_treats_a_raw_null_environment_as_not_set", () => {
    const client = new TradeSmart("SANDID1", {
      accessToken: "tok",
      config: { environment: "sandbox" },
    });
    const stream = TradeSmartStream.fromClient(client, {
      config: { environment: null as never, heartbeatInterval: 3 },
    });
    expect(stream.environment).toBe("sandbox");
    expect(stream.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
    expect(stream.config.heartbeatInterval).toBe(3);
  });

  it.each([
    ["sandbox", "production"],
    ["production", "sandbox"],
  ] as const)("stream_from_client_refuses_the_other_environment %s %s", (clientEnv, configEnv) => {
    const client = new TradeSmart("SANDID1", {
      accessToken: "tok",
      config: { environment: clientEnv },
    });
    const error = thrown(() =>
      TradeSmartStream.fromClient(client, { config: { environment: configEnv } }),
    );
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.message).toBe(
      `the config's environment '${configEnv}' differs from the client's '${clientEnv}'; ` +
        "leave environment unset in the stream's config (or pass no config) and the stream takes " +
        "the client's",
    );
  });

  it("stream_from_client_refuses_an_invalid_environment_value_first", () => {
    const client = new TradeSmart("SANDID1", {
      accessToken: "tok",
      config: { environment: "sandbox" },
    });
    for (const value of ["Sandbox", "uat"]) {
      const error = thrown(() =>
        TradeSmartStream.fromClient(client, {
          config: { environment: value as Environment },
        }),
      );
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(error.message).toBe("environment must be 'production' or 'sandbox'");
    }
  });

  it("stream_from_a_production_client_with_sandbox_addresses_warns_once_more", () => {
    const lines: LogLine[] = [];
    const client = new TradeSmart("X", {
      accessToken: "tok",
      config: { wsUrl: SANDBOX_URLS.wsUrl, logger: recordingLogger(lines) },
    });
    TradeSmartStream.fromClient(client);
    const warnings = lines.filter((line) => line.level === "warn").map((line) => line.msg);
    expect(warnings).toEqual([
      "environment 'production' uses the sandbox host in ws_url; for the sandbox set " +
        "environment sandbox; for production build the client from a default config, not from a " +
        "sandbox client's config",
      "environment 'production' uses the sandbox host in ws_url; for the sandbox set " +
        "environment sandbox; for production build the client from a default config, not from a " +
        "sandbox client's config",
    ]);
  });

  it("stream_constructor_and_from_env_in_sandbox", () => {
    const plain = new TradeSmartStream("X", "tok");
    expect(plain.environment).toBe("production");
    expect(String(plain)).toBe(
      "TradeSmartStream(client_id=X, environment=production, state=DISCONNECTED)",
    );
    const stream = TradeSmartStream.fromEnv({
      env: env({
        ...PRODUCTION_VARIABLES,
        ...SANDBOX_VARIABLES,
        TRADESMART_ENVIRONMENT: "sandbox",
      }),
    });
    expect(stream.environment).toBe("sandbox");
    expect(stream.clientId).toBe("SANDID1");
    expect(stream.config.wsUrl).toBe(SANDBOX_URLS.wsUrl);
  });

  it("stream_refuses_production_host_in_sandbox", () => {
    const error = thrown(
      () =>
        new TradeSmartStream("X", "tok", {
          config: {
            environment: "sandbox",
            wsUrl: "wss://v2api.tradesmartonline.in/NorenWSAPI/x",
          },
        }),
    );
    expect(error.message).toBe("environment 'sandbox' cannot use the production host in ws_url");
  });
});

// ----------------------------------------------------------------------------- reuse and logging

describe("reuse and logging", () => {
  it("resolved_config_reused_stays_sandbox", () => {
    const first = sandbox();
    const reused = ClientConfig.create({ ...configInit(first.config), readTimeout: 20 });
    const second = new TradeSmart("X", { config: reused });
    expect(second.environment).toBe("sandbox");
    expect(addresses(second.config)).toEqual(addresses(first.config));
    expect(second.config.readTimeout).toBe(20);
  });

  it("reused_production_config_conflicts_with_sandbox_variable", () => {
    const config = new TradeSmart("X").config; // resolved: environment 'production'
    const error = thrown(() =>
      TradeSmart.fromEnv({ env: env({ TRADESMART_ENVIRONMENT: "sandbox" }), config }),
    );
    expect(error.message).toContain("conflicts with the config's environment 'production'");
  });

  const sandboxLines = (lines: LogLine[]): LogLine[] =>
    lines.filter((line) => line.msg.startsWith("sandbox environment"));

  it.each([
    ["client", (config: ClientConfig) => new TradeSmart("X", { config })],
    ["stream", (config: ClientConfig) => new TradeSmartStream("X", "tok", { config })],
  ] as const)("info_line_once_in_sandbox (%s)", (_name, build) => {
    const lines: LogLine[] = [];
    const logger = recordingLogger(lines);
    build(ClientConfig.create({ environment: "sandbox", logger }));
    const found = sandboxLines(lines);
    expect(found.map((line) => line.msg)).toEqual([
      `sandbox environment: REST host ${SANDBOX_HOST}`,
    ]);
    expect(found[0]?.level).toBe("info");
    expect(found[0]?.ctx?.logger).toBe("tradesmart");
    lines.length = 0;
    build(ClientConfig.create({ logger }));
    build(ClientConfig.create({ environment: "production", logger }));
    expect(sandboxLines(lines)).toEqual([]);
  });

  it("info_line_once_from_env", () => {
    const lines: LogLine[] = [];
    const logger = recordingLogger(lines);
    const all = env({ ...SANDBOX_VARIABLES, TRADESMART_ENVIRONMENT: "sandbox" });
    TradeSmart.fromEnv({ env: all, config: { logger } });
    TradeSmartStream.fromEnv({ env: all, config: { logger } });
    expect(sandboxLines(lines)).toHaveLength(2); // one per object built
  });

  it("info_line_host_has_no_port", () => {
    const lines: LogLine[] = [];
    sandbox({
      baseUrl: "https://Proxy.Example:8443/api",
      logger: recordingLogger(lines),
    });
    expect(sandboxLines(lines).map((line) => line.msg)).toEqual([
      "sandbox environment: REST host proxy.example",
    ]);
  });
});

// ----------------------------------------------------------------------------- the token file

describe("the token file", () => {
  const NOW = new Date();

  async function save(file: string, environment?: Environment): Promise<void> {
    await writeTokenFile(file, {
      clientId: "TEST123",
      accessToken: token("synthetic-saved-token"),
      ...(environment === undefined ? {} : { environment }),
    });
  }

  it("a production login has no environment field, a sandbox login has", async () => {
    await save(prodFile);
    expect(Object.keys(JSON.parse(readFileSync(prodFile, "utf8")) as object)).toEqual([
      "client_id",
      "access_token",
      "issued_at",
      "expires_at",
    ]);
    await save(sandFile, "sandbox");
    const written = JSON.parse(readFileSync(sandFile, "utf8")) as Record<string, unknown>;
    expect(written["environment"]).toBe("sandbox");
  });

  it("default paths: the sandbox keeps its own name beside the production default", () => {
    const home = path.join(root, "home");
    const where = process.platform;
    const base = { XDG_CONFIG_HOME: root, APPDATA: root };
    const p = defaultTokenFilePath(base, where, home, root);
    const s = defaultTokenFilePath(base, where, home, root, "sandbox");
    expect(path.basename(p)).toBe("token.json");
    expect(path.dirname(s)).toBe(path.dirname(p));
    expect(path.basename(s)).toBe("sandbox-token.json");
    // Only TRADESMART_TOKEN_FILE set: the sandbox default does not follow it.
    const moved = { ...base, TRADESMART_TOKEN_FILE: "mine.json" };
    expect(defaultTokenFilePath(moved, where, home, root, "sandbox")).toBe(s);
    expect(defaultTokenFilePath(moved, where, home, root)).toBe(path.resolve(root, "mine.json"));
    // Each environment follows only its own variable.
    const own = { TRADESMART_SANDBOX_TOKEN_FILE: "sand.json", TRADESMART_TOKEN_FILE: "prod.json" };
    expect(defaultTokenFilePath(own, where, home, root, "sandbox")).toBe(
      path.resolve(root, "sand.json"),
    );
    expect(defaultTokenFilePath(own, where, home, root)).toBe(path.resolve(root, "prod.json"));
  });

  it("reads_only_its_own_environment_and_checks_it_first", async () => {
    await save(prodFile);
    await save(sandFile, "sandbox");
    expect(readTokenFile(prodFile, NOW).clientId).toBe("TEST123");
    expect(readTokenFile(sandFile, NOW, "sandbox").clientId).toBe("TEST123");
    expect(() => readTokenFile(prodFile, NOW, "sandbox")).toThrow(
      `the saved login at ${prodFile} is for production; log in with: npx tradesmart login --sandbox`,
    );
    expect(() => readTokenFile(sandFile, NOW)).toThrow(
      `the saved login at ${sandFile} is for the sandbox; log in with: npx tradesmart login`,
    );
    // The environment comes before the other fields: a broken issued_at is not what is reported.
    writeFileSync(
      sandFile,
      JSON.stringify({ environment: "sandbox", client_id: "T", access_token: "t", issued_at: "x" }),
      { mode: 0o600 },
    );
    expect(() => readTokenFile(sandFile, NOW)).toThrow(/is for the sandbox/);
  });

  it.each([["uat"], [" "], [null], [1], ["ſandbox"]])(
    "an unreadable environment field %j makes the file unusable",
    (value) => {
      mkdirSync(path.dirname(prodFile), { recursive: true });
      const odd = prodFile.replace("token.json", "odd.json");
      writeFileSync(
        odd,
        JSON.stringify({
          environment: value,
          client_id: "T",
          access_token: "t",
          issued_at: "2026-11-10T09:15:30+05:30",
          expires_at: "2026-11-11T06:00:00+05:30",
        }),
        { mode: 0o600 },
      );
      const error = thrown(() => readTokenFile(odd, NOW));
      expect(error).toBeInstanceOf(TokenFileError);
      expect(error.message).toBe(`the saved login at ${odd} has an invalid 'environment'`);
    },
  );

  it("the field is trimmed and its case ignored", () => {
    mkdirSync(path.dirname(sandFile), { recursive: true });
    writeFileSync(
      sandFile,
      JSON.stringify({
        environment: " Sandbox\n",
        client_id: "T",
        access_token: "t",
        issued_at: new Date(NOW.getTime() - 60_000).toISOString(),
        expires_at: new Date(NOW.getTime() + 3_600_000).toISOString(),
      }),
      { mode: 0o600 },
    );
    expect(readTokenFile(sandFile, NOW, "sandbox").clientId).toBe("T");
    expect(tokenFileEnvironment(sandFile)).toBe("sandbox");
  });

  it("refuse_save_and_refuse_logout_judge_only_a_readable_other_environment", async () => {
    const named = (file: string) => ({ pathArg: `<${path.basename(file)}>` });
    const refuseSave = (file: string, environment: Environment) =>
      refuseSaveIn(file, environment, named(file));
    const refuseLogout = (file: string, environment: Environment) =>
      refuseLogoutIn(file, environment, named(file));
    expect(refuseSave(prodFile, "sandbox")).toBeNull(); // no file
    expect(refuseLogout(prodFile, "sandbox")).toBeNull();
    await save(prodFile);
    await save(sandFile, "sandbox");
    expect(refuseSave(prodFile, "production")).toBeNull();
    expect(refuseSave(sandFile, "sandbox")).toBeNull();
    expect(refuseSave(prodFile, "sandbox")).toBe(
      `${prodFile} holds a production login; use another --token-file, or remove it with: ` +
        "npx tradesmart logout --token-file <token.json>",
    );
    expect(refuseSave(sandFile, "production")).toBe(
      `${sandFile} holds a sandbox login; use another --token-file, or remove it with: ` +
        "npx tradesmart logout --sandbox --token-file <sandbox-token.json>",
    );
    expect(refuseLogout(prodFile, "sandbox")).toBe(
      `${prodFile} holds a production login; not removed; remove it with: ` +
        "npx tradesmart logout --token-file <token.json>",
    );
    expect(refuseLogout(sandFile, "production")).toBe(
      `${sandFile} holds a sandbox login; not removed; remove it with: ` +
        "npx tradesmart logout --sandbox --token-file <sandbox-token.json>",
    );
    writeFileSync(sandFile, "not json", { mode: 0o600 });
    expect(refuseSave(sandFile, "production")).toBeNull(); // not judged
    expect(refuseLogout(sandFile, "production")).toBeNull();
    writeFileSync(sandFile, '{"environment": "uat"}', { mode: 0o600 });
    expect(tokenFileEnvironment(sandFile)).toBeNull();
    expect(refuseSave(sandFile, "production")).toBeNull();
  });
});

// ----------------------------------------------------------------------------- internal helpers

describe("helpers", () => {
  it("variables_per_environment", () => {
    expect(environments.VARIABLES.production).toEqual({
      clientId: "TRADESMART_CLIENT_ID",
      accessToken: "TRADESMART_ACCESS_TOKEN",
      appKey: "TRADESMART_APP_KEY",
      secretKey: "TRADESMART_SECRET_KEY",
      tokenFile: "TRADESMART_TOKEN_FILE",
    });
    expect(environments.VARIABLES.sandbox).toEqual({
      clientId: "TRADESMART_SANDBOX_CLIENT_ID",
      accessToken: "TRADESMART_SANDBOX_ACCESS_TOKEN",
      appKey: "TRADESMART_SANDBOX_APP_KEY",
      secretKey: "TRADESMART_SANDBOX_SECRET_KEY",
      tokenFile: "TRADESMART_SANDBOX_TOKEN_FILE",
    });
  });

  it("login_command", () => {
    expect(environments.loginCommand("production")).toBe("npx tradesmart login");
    expect(environments.loginCommand("sandbox")).toBe("npx tradesmart login --sandbox");
  });

  it.each([
    [undefined, null],
    ["", null],
    ["  ", null],
    ["sandbox", "sandbox"],
    [" PRODUCTION\n", "production"],
  ] as const)("selected_by_variable %j", (value, expected) => {
    const variables = value === undefined ? {} : { TRADESMART_ENVIRONMENT: value };
    expect(environments.selectedByVariable(variables)).toBe(expected);
  });

  it.each(["ſandbox", "productıon", "SANDBOX​", "uat", "sandbox1", "prod"])(
    "variable_refused %j",
    (value) => {
      const error = thrown(() =>
        environments.selectedByVariable({ TRADESMART_ENVIRONMENT: value }),
      );
      expect(error.message).toBe("TRADESMART_ENVIRONMENT must be 'production' or 'sandbox'");
    },
  );

  it("resolve_is_idempotent", () => {
    const resolved = environments.resolve(ClientConfig.create({ environment: "sandbox" }), {
      fromEnv: false,
    });
    expect(environments.resolve(resolved, { fromEnv: false })).toBe(resolved);
  });

  it("refusal_texts", () => {
    const file = "/x/token.json";
    const options = { pathArg: "'/x/token.json'" };
    expect(environments.saveRefusal(file, "sandbox", options)).toBe(
      `${file} holds a sandbox login; use another --token-file, or remove it with: ` +
        "npx tradesmart logout --sandbox --token-file '/x/token.json'",
    );
    expect(environments.logoutRefusal(file, "production", options)).toBe(
      `${file} holds a production login; not removed; remove it with: ` +
        "npx tradesmart logout --token-file '/x/token.json'",
    );
    // TRADESMART_ENVIRONMENT set: the command named cannot run until it is unset.
    const set = { ...options, variableSet: true };
    expect(environments.saveRefusal(file, "production", set)).toMatch(
      / \(unset TRADESMART_ENVIRONMENT first\)$/,
    );
    expect(environments.logoutRefusal(file, "sandbox", set)).toBe(
      `${file} holds a sandbox login; not removed; remove it with: ` +
        "npx tradesmart logout --sandbox --token-file '/x/token.json' (unset TRADESMART_ENVIRONMENT first)",
    );
  });

  it("public_names", () => {
    expect(index.SANDBOX_URLS).toBe(SANDBOX_URLS);
    expect(Object.keys(index)).not.toContain("resolve");
  });
});

// Keep the unused import honest: a stream built with internals still resolves its environment.
it("a stream built through the test seam resolves its environment too", () => {
  const stream = new TradeSmartStream(
    "X",
    "tok",
    withStreamInternals({ config: { environment: "sandbox" } }, {}),
  );
  expect(stream.environment).toBe("sandbox");
});
