// The login CLI end to end (sdk-behaviour 6.6-6.7): real loopback callback server, real token and
// key files in a temp folder, the GenAcsTok call answered by a scripted undici MockAgent.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeChecksum } from "../../src/auth.js";
import { SANDBOX_URLS, type ClientConfigInit } from "../../src/config.js";
import { CliCancelled, type CliIo } from "../../src/cli/io.js";
import { commandArg, envHints, pathArg } from "../../src/cli/login.js";
import { runCli } from "../../src/cli/run.js";
import { saveKeys } from "../../src/token-store/key-file.js";
import { BASE_URL, scriptedClient, type Reply, type Scripted } from "../helpers/scripted-client.js";

const APP = "synthetic-app-key";
const SECRET = "synthetic-secret-key";
const CODE = "synthetic-code";
const NEW_TOKEN = "synthetic-new-token";
const AUTHORIZE = "https://auth.example.test/authorize";
const TOKEN_FILE_TEXT = JSON.stringify({
  client_id: "TEST123",
  access_token: "synthetic-saved-token",
  issued_at: "2026-11-10T09:15:30+05:30",
  expires_at: "2026-11-11T06:00:00+05:30",
});
const OK_BODY = JSON.stringify({
  stat: "Ok",
  access_token: NEW_TOKEN,
  uid: "TEST123",
  actid: "TEST123",
  uname: "Test User",
  expires_in: "86400",
});

const root = mkdtempSync(path.join(os.tmpdir(), "tradesmart-cli-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const posix = process.platform !== "win32";
/** A path as the CLI quotes it on this platform (the quoting itself: tests/unit/cli-args). */
const arg = (p: string): string => commandArg(p, process.platform)[0];
/** A path as the refusals name it in their removal command on this platform. */
const parg = (p: string): string => pathArg(p, process.platform);

let dir = "";
let tokenFile = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(root, "case-"));
  tokenFile = path.join(dir, "token.json");
});

const servers: Scripted[] = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.agent.close();
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => {
        resolve(port);
      });
    });
  });
}

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { agent: false }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
      })
      .on("error", reject);
  });
}

interface Harness {
  io: CliIo;
  out: string[];
  err: string[];
  asked: { question: string; echo: boolean }[];
  /** Every prompt (`? <question>`) and stderr line (`! <line>`), in order. */
  events: string[];
  opened: string[];
  session: Scripted;
}

interface HarnessOptions {
  env?: Record<string, string>;
  answers?: Record<string, string | null | typeof CliCancelled>;
  replies?: Reply[];
  /** Runs when the browser is "opened" (the redirect, normally); its result is the opener's. */
  browser?: (url: string) => Promise<boolean> | boolean;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  config?: ClientConfigInit;
  interrupt?: AbortSignal;
}

function harness(options: HarnessOptions = {}): Harness {
  const session = scriptedClient(options.replies ?? [{ body: OK_BODY }], { token: "none" });
  servers.push(session);
  const out: string[] = [];
  const err: string[] = [];
  const asked: Harness["asked"] = [];
  const events: string[] = [];
  const opened: string[] = [];
  const answers = options.answers ?? {};
  const io: CliIo = {
    env: { ...options.env },
    platform: options.platform ?? process.platform, // the real path rules: the temp folders are real paths
    home: dir,
    cwd: dir,
    stdout: (line) => out.push(line),
    stderr: (line) => {
      err.push(line);
      events.push(`! ${line}`);
    },
    prompt: (question, { echo }) => {
      asked.push({ question, echo });
      events.push(`? ${question}`);
      const key = Object.keys(answers).find((k) => question.startsWith(k));
      if (key === undefined) return Promise.resolve(null);
      const answer = answers[key];
      if (answer === CliCancelled) return Promise.reject(new CliCancelled());
      return Promise.resolve(answer as string | null);
    },
    openBrowser: (url) => {
      opened.push(url);
      return Promise.resolve(options.browser === undefined ? false : options.browser(url));
    },
    now: () => new Date(),
    httpDispatcher: session.agent,
    config: options.config ?? { baseUrl: BASE_URL, authorizeUrl: AUTHORIZE },
    callbackTimeoutMs: options.timeoutMs ?? 5_000,
    ...(options.interrupt === undefined ? {} : { interrupt: options.interrupt }),
  };
  return { io, out, err, asked, events, opened, session };
}

const KEYS = { TRADESMART_APP_KEY: APP, TRADESMART_SECRET_KEY: SECRET };

/** A browser that delivers the redirect with `code` to the callback. */
function redirecting(port: number, code = CODE): (url: string) => Promise<boolean> {
  return async () => {
    const reply = await get(`http://127.0.0.1:${String(port)}/callback?code=${code}`);
    expect(reply.status).toBe(200);
    return true;
  };
}

function loginArgs(port: number, ...extra: string[]): string[] {
  return [
    "login",
    "--client-id",
    "TEST123",
    "--token-file",
    tokenFile,
    "--port",
    String(port),
    ...extra,
  ];
}

const allOutput = (h: Harness): string[] => [...h.out, ...h.err];

describe("login in the browser", () => {
  it("completes from the redirect, saves the token and prints the success lines", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS, browser: redirecting(port) });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);

    expect(h.opened).toEqual([`${AUTHORIZE}?client_id=${APP}`]);
    expect(h.out).toContain("Your browser shows the TradeSmart login page; log in there.");
    expect(h.out).toContain(
      `Waiting up to 5 s for the redirect to http://127.0.0.1:${String(port)}/callback ...`,
    );
    expect(h.out).toContain("Logged in as Test User (TEST123).");
    expect(h.out).toContainEqual(
      expect.stringMatching(
        /^The token is valid until \d{4}-\d{2}-\d{2} 06:00 IST \(TradeSmart tokens expire daily at 06:00 IST\)\.$/,
      ),
    );
    expect(h.out).toContain(
      `Saved to ${tokenFile}. For TradeSmart.fromEnv() to use this file, set TRADESMART_TOKEN_FILE in the environment of your scripts:`,
    );
    for (const hint of envHints(tokenFile, process.platform)) expect(h.out).toContain(`  ${hint}`);
    if (posix) expect(h.out).toContain(`  export TRADESMART_TOKEN_FILE='${tokenFile}'`);
    expect(h.out).toContain(
      `Remove the saved login with \`npx tradesmart logout --token-file ${arg(tokenFile)}\`.`,
    );

    const saved = JSON.parse(readFileSync(tokenFile, "utf8")) as Record<string, string>;
    expect(saved["client_id"]).toBe("TEST123");
    expect(saved["access_token"]).toBe(NEW_TOKEN);
    expect(h.session.hits).toBe(1);
    expect(h.session.bodies[0]).toBe(
      `jData={"code":"${CODE}","checksum":"${computeChecksum(APP, SECRET, CODE)}"}`,
    );
    expect(h.session.headers[0]?.["authorization"]).toBeUndefined();
    // Environment keys are never saved.
    expect(existsSync(path.join(dir, "credentials.json"))).toBe(false);
  });

  it("a login to the default token file says TradeSmart.fromEnv() uses it", async () => {
    const port = await freePort();
    const h = harness({
      env: { ...KEYS, TRADESMART_TOKEN_FILE: tokenFile },
      browser: redirecting(port),
    });
    expect(await runCli(["login", "--client-id", "TEST123", "--port", String(port)], h.io)).toBe(0);
    expect(h.out).toContain(`Saved to ${tokenFile}; TradeSmart.fromEnv() uses it.`);
    expect(h.out).toContain("Remove the saved login with `npx tradesmart logout`.");
    expect(existsSync(tokenFile)).toBe(true);
  });

  it("a ~ in --token-file is expanded", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS, browser: redirecting(port) });
    const code = await runCli(
      ["login", "--client-id", "TEST123", "--token-file", "~/sub/t.json", "--port", String(port)],
      h.io,
    );
    expect(code).toBe(0);
    expect(existsSync(path.join(dir, "sub", "t.json"))).toBe(true);
  });

  it("when no browser opens it prints the URL and keeps listening", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS });
    h.io.openBrowser = (url) => {
      h.opened.push(url);
      void redirecting(port)(url);
      return Promise.resolve(false);
    };
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(h.out).toContain(
      "Open this URL in your browser and log in; this window continues by itself after the redirect.",
    );
    expect(h.out).toContain(`${AUTHORIZE}?client_id=${APP}`);
  });

  it("a second redirect with a code gets 409 and is not used", async () => {
    const port = await freePort();
    const statuses: { status: number; body: string }[] = [];
    const h = harness({
      env: KEYS,
      browser: async () => {
        const base = `http://127.0.0.1:${String(port)}/callback`;
        statuses.push(await get(`${base}?code=first`));
        statuses.push(await get(`${base}?code=second`));
        return true;
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(statuses.map((s) => s.status)).toEqual([200, 409]);
    expect(statuses[1]?.body).toBe("Login already received. You can close this window.");
    expect(h.session.hits).toBe(1);
    expect(h.session.bodies[0]).toContain('"code":"first"');
  });

  it("answers 400 without a code and 404 for other paths, then still takes the real one", async () => {
    const port = await freePort();
    const seen: number[] = [];
    const h = harness({
      env: KEYS,
      browser: async () => {
        const base = `http://127.0.0.1:${String(port)}`;
        seen.push((await get(`${base}/callback`)).status);
        seen.push((await get(`${base}/callback?code=`)).status);
        seen.push((await get(`${base}/other?code=x`)).status);
        seen.push((await get(`${base}/callback/?code=${CODE}`)).status);
        return true;
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(seen).toEqual([400, 400, 404, 200]);
  });

  it("a web page's no-cors request or a foreign Host cannot spoil the login: the real redirect after it logs in", async () => {
    const port = await freePort();
    const seen: number[] = [];
    const h = harness({
      env: KEYS,
      browser: async () => {
        const base = `http://127.0.0.1:${String(port)}/callback`;
        const request = (code: string, headers: Record<string, string>): Promise<number> =>
          new Promise((resolve, reject) => {
            http
              .get(`${base}?code=${code}`, { agent: false, headers }, (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              })
              .on("error", reject);
          });
        seen.push(await request("spoiled", { "Sec-Fetch-Mode": "no-cors" }));
        seen.push(await request("spoiled", { "Sec-Fetch-Dest": "image" }));
        seen.push(await request("spoiled", { Host: `evil.example:${String(port)}` }));
        seen.push(await request("spoiled", { Host: "evil.example:8080" }));
        seen.push(
          await request(CODE, { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }),
        );
        return true;
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(seen).toEqual([400, 400, 400, 400, 200]);
    expect(h.session.hits).toBe(1);
    expect(h.session.bodies[0]).toContain(`"code":"${CODE}"`);
    // Each refusal kind is named once on stderr, never with the Host value or the code.
    const refused = h.err.filter((line) => line.startsWith("Refused a callback request"));
    expect(refused).toHaveLength(2);
    expect(h.err).toEqual(refused);
    expect(refused.join("\n")).not.toMatch(/evil|spoiled/);
  });

  it("a client that vanishes mid-request does not end the login", async () => {
    const port = await freePort();
    const h = harness({
      env: KEYS,
      browser: async () => {
        const socket = net.connect(port, "127.0.0.1");
        await new Promise((resolve) => socket.once("connect", resolve));
        socket.write("GET /callback HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 50\r\n\r\nabc");
        await new Promise((resolve) => setTimeout(resolve, 30));
        socket.destroy();
        await new Promise((resolve) => setTimeout(resolve, 30));
        return redirecting(port)("");
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(h.err).toEqual([]);
  });

  it("garbage that is not HTTP is dropped and the login still completes", async () => {
    const port = await freePort();
    const h = harness({
      env: KEYS,
      browser: async () => {
        const socket = net.connect(port, "127.0.0.1");
        await new Promise((resolve) => socket.once("connect", resolve));
        socket.write("\u0001\u0002 not http at all\r\n\r\n");
        await new Promise((resolve) => socket.once("close", resolve));
        return redirecting(port)("");
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(h.err).toEqual([]);
  });

  it("a malformed request target gets a fixed 400 and the login still completes", async () => {
    const port = await freePort();
    const raw = (target: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
        });
        let text = "";
        socket.on("data", (c: Buffer) => (text += c.toString()));
        socket.on("close", () => {
          resolve(text);
        });
        socket.on("error", reject);
      });
    const replies: string[] = [];
    const h = harness({
      env: KEYS,
      browser: async () => {
        for (const target of ["//", "//:", "///x?code=leak", "http://"]) {
          replies.push(await raw(target));
        }
        return redirecting(port)("");
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    for (const reply of replies) {
      expect(reply).toMatch(/^HTTP\/1\.1 (400|404) /);
      expect(reply).not.toContain("leak");
      expect(reply).not.toContain("//:");
    }
    expect(h.err).toEqual([]);
    expect(h.session.hits).toBe(1);
    expect(h.session.bodies[0]).toContain(`"code":"${CODE}"`);
  });

  it("an idle connection does not block the redirect", async () => {
    const port = await freePort();
    let idle: net.Socket | null = null;
    const h = harness({
      env: KEYS,
      browser: async () => {
        const socket = net.connect(port, "127.0.0.1"); // a speculative pre-connect, sends nothing
        idle = socket;
        await new Promise((resolve) => socket.once("connect", resolve));
        return redirecting(port)("");
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    (idle as net.Socket | null)?.destroy();
  });

  // The test run refuses every non-loopback address (tests/setup/network-block.ts also refuses the
  // lookup behind listen("0.0.0.0")), so the listener itself cannot bind here: the warning and the
  // paste fallback are what is observable. The real 0.0.0.0 bind is the compose login service.
  it("a non-loopback --listen-host prints one warning, before listening", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS, answers: { "code or URL": CODE } });
    expect(await runCli(loginArgs(port, "--listen-host", "0.0.0.0"), h.io)).toBe(0);
    const warnings = h.err.filter((line) => line.startsWith("Warning: listening on 0.0.0.0:"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`-p 127.0.0.1:${String(port)}:${String(port)}`);
    expect(h.err.some((line) => line.startsWith("Cannot listen on 0.0.0.0:"))).toBe(true);
  });

  it("a loopback --listen-host prints no warning", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS, browser: redirecting(port) });
    expect(await runCli(loginArgs(port, "--listen-host", "127.0.0.1"), h.io)).toBe(0);
    expect(h.err).toEqual([]);
  });

  it("an IPv6 --listen-host is a usage error before anything happens", async () => {
    const h = harness({ env: KEYS });
    expect(await runCli(["login", "--client-id", "TEST123", "--listen-host", "::1"], h.io)).toBe(2);
    expect(h.err.join("\n")).toMatch(/accepts IPv4 addresses only/);
    expect(h.session.hits).toBe(0);
    expect(h.opened).toEqual([]);
  });
});

describe("the paste fallback", () => {
  it("a busy port opens no browser, says another program listens, and takes a pasted URL", async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const h = harness({
        env: KEYS,
        browser: () => true,
        answers: { "code or URL": `http://127.0.0.1:8080/callback?code=${CODE}` },
      });
      expect(await runCli(loginArgs(port), h.io)).toBe(0);
      // The redirect would reach that other program: the browser is not opened for the user.
      expect(h.opened).toEqual([]);
      expect(h.err[0]).toContain(`port ${String(port)}`);
      expect(h.err[0]).toContain("another program is listening");
      expect(h.out).toContain(
        "Paste the `code` from the address bar after logging in (or the whole URL) and press Enter.",
      );
      expect(h.out).toContain("Open this URL in a browser and log in:");
      expect(h.out).toContain(`${AUTHORIZE}?client_id=${APP}`);
      expect(h.session.bodies[0]).toContain(`"code":"${CODE}"`);
    } finally {
      blocker.close();
    }
  });

  it("a timeout falls back to pasting a bare code", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS, timeoutMs: 50, answers: { "code or URL": ` ${CODE} ` } });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(h.err).toContain(
      "No redirect received in time. If no browser opened, run `npx tradesmart login --no-browser`.",
    );
    expect(h.session.bodies[0]).toContain(`"code":"${CODE}"`);
    // The listener is closed again: the port can be bound.
    const again = http.createServer();
    await new Promise<void>((resolve, reject) => {
      again.once("error", reject);
      again.listen(port, "127.0.0.1", resolve);
    });
    again.close();
  });

  it("--no-browser neither opens a browser nor listens", async () => {
    const port = await freePort();
    const h = harness({ env: KEYS, answers: { "code or URL": CODE } });
    expect(await runCli(loginArgs(port, "--no-browser"), h.io)).toBe(0);
    expect(h.opened).toEqual([]);
    expect(h.out.slice(0, 2)).toEqual([
      "Open this URL in a browser and log in:",
      `${AUTHORIZE}?client_id=${APP}`,
    ]);
    expect(h.asked.at(-1)).toEqual({ question: "code or URL: ", echo: true });
  });

  it("no code pasted (end of input) fails with exit 1 and exchanges nothing", async () => {
    const h = harness({ env: KEYS });
    expect(await runCli(loginArgs(await freePort(), "--no-browser"), h.io)).toBe(1);
    expect(h.err).toContain("No authorisation code received; run `npx tradesmart login` again.");
    expect(h.session.hits).toBe(0);
    expect(existsSync(tokenFile)).toBe(false);
  });
});

describe("the exchange and the account check", () => {
  it("a failed exchange exits 1, is not retried and saves nothing", async () => {
    const h = harness({
      env: KEYS,
      replies: [{ body: '{"stat":"Not_Ok","emsg":"Invalid code"}' }],
      answers: { "code or URL": CODE },
    });
    expect(await runCli(loginArgs(await freePort(), "--no-browser"), h.io)).toBe(1);
    // The refusal names the client's environment and host (sdk-behaviour 4.2).
    expect(h.err).toContain(
      "Login failed: GenAcsTok failed: Invalid code " +
        `(this client: production, ${new URL(BASE_URL).host})`,
    );
    expect(h.session.hits).toBe(1);
    expect(existsSync(tokenFile)).toBe(false);
  });

  it("an account that differs from the requested one saves nothing and exits 1", async () => {
    const other = JSON.stringify({
      stat: "Ok",
      access_token: NEW_TOKEN,
      uid: "OTHER9",
      actid: "OTHER9",
    });
    const h = harness({ env: KEYS, replies: [{ body: other }], answers: { "code or URL": CODE } });
    expect(await runCli(loginArgs(await freePort(), "--no-browser"), h.io)).toBe(1);
    expect(h.err).toContain(
      "This login belongs to account OTHER9, not TEST123 - nothing was saved.",
    );
    expect(existsSync(tokenFile)).toBe(false);
  });

  it("the account check ignores case and the token is saved under the server's spelling", async () => {
    const lower = JSON.stringify({
      stat: "Ok",
      access_token: NEW_TOKEN,
      uid: "Test123",
      actid: "TEST123",
      uname: "Test User",
    });
    const h = harness({ env: KEYS, replies: [{ body: lower }], answers: { "code or URL": CODE } });
    expect(await runCli(loginArgs(await freePort(), "--no-browser"), h.io)).toBe(0);
    expect(JSON.parse(readFileSync(tokenFile, "utf8"))).toMatchObject({ client_id: "Test123" });
    expect(h.out).toContain("Logged in as Test User (Test123).");
  });

  it("server text (emsg, uname, uid) reaches the terminal without control characters", async () => {
    const ESC = "\u001b";
    const BIDI = "\u202e";
    const bodies = [
      JSON.stringify({ stat: "Not_Ok", emsg: `Invalid${ESC}[2J code` }),
      JSON.stringify({ stat: "Ok", access_token: NEW_TOKEN, uid: `OTHER${ESC}[2J9` }),
      JSON.stringify({
        stat: "Ok",
        access_token: NEW_TOKEN,
        uid: "TEST123",
        actid: "TEST123",
        uname: `Test${ESC}[2J${ESC}]0;title\u0007User${BIDI}`,
      }),
    ];
    const codes: number[] = [];
    for (const body of bodies) {
      const h = harness({ env: KEYS, replies: [{ body }], answers: { "code or URL": CODE } });
      codes.push(await runCli(loginArgs(await freePort(), "--no-browser"), h.io));
      for (const line of allOutput(h)) {
        expect(line).not.toContain(ESC);
        expect(line).not.toContain("\u0007");
        expect(line).not.toContain(BIDI);
      }
      if (body.includes("uname"))
        expect(h.out).toContain("Logged in as Test [2J ]0;title User  (TEST123).");
    }
    expect(codes).toEqual([1, 1, 0]);
  });

  it("a token file that cannot be saved exits 1 and says the code is single-use", async () => {
    mkdirSync(tokenFile); // a directory where the file should go
    const h = harness({ env: KEYS, answers: { "code or URL": CODE } });
    expect(await runCli(loginArgs(await freePort(), "--no-browser"), h.io)).toBe(1);
    const text = h.err.join("\n");
    expect(text).toMatch(/^Logged in, but the token could not be saved to .+/);
    expect(text).toContain("(the login code is single-use)");
    expect(text).toContain("npx tradesmart login");
  });

  it("no output line contains the token, secret key, checksum or code", async () => {
    const checksum = computeChecksum(APP, SECRET, CODE);
    const secrets = [NEW_TOKEN, SECRET, checksum, CODE];
    const port = await freePort();
    const cases: Harness[] = [];
    // success through the browser
    const a = harness({ env: KEYS, browser: redirecting(port) });
    await runCli(loginArgs(port), a.io);
    cases.push(a);
    // a pasted URL: failed exchange, wrong account, token that cannot be saved, success
    for (const body of [
      '{"stat":"Not_Ok","emsg":"Invalid code"}',
      JSON.stringify({ stat: "Ok", access_token: NEW_TOKEN, uid: "OTHER9" }),
      OK_BODY,
    ]) {
      const h = harness({
        env: { ...KEYS, TRADESMART_TOKEN_FILE: path.join(dir, "token-dir") },
        replies: [{ body }],
        answers: { "code or URL": `http://127.0.0.1:8080/callback?code=${CODE}` },
      });
      mkdirSync(path.join(dir, "token-dir"), { recursive: true });
      await runCli(["login", "--client-id", "TEST123", "--no-browser"], h.io);
      cases.push(h);
    }
    for (const h of cases) {
      expect(allOutput(h).length).toBeGreaterThan(0);
      for (const line of allOutput(h)) {
        for (const secret of secrets) expect(line).not.toContain(secret);
      }
    }
  });
});

describe("keys", () => {
  it("asks for missing keys without echo and saves typed keys after the token", async () => {
    const port = await freePort();
    const h = harness({
      browser: redirecting(port),
      answers: { "App key": APP, "Secret key": SECRET },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(h.asked).toEqual([
      { question: "App key: ", echo: false },
      { question: "Secret key: ", echo: false },
    ]);
    const keysFile = path.join(dir, "credentials.json");
    expect(JSON.parse(readFileSync(keysFile, "utf8"))).toEqual({
      version: 1,
      clients: { TEST123: { app_key: APP, secret_key: SECRET } },
    });
    expect(h.out).toContain(
      `Saved the App Key and Secret key for TEST123 to ${keysFile} (readable only by you, not encrypted); the next login uses them.`,
    );
    expect(h.out).toContain(
      `Forget them with \`npx tradesmart logout --token-file ${arg(tokenFile)} --forget-keys --client-id TEST123\`.`,
    );
    if (posix) expect(statSync(keysFile).mode & 0o777).toBe(0o600);
    for (const line of allOutput(h)) expect(line).not.toContain(SECRET);
  });

  it("asks for the client id when neither a flag nor the environment has it", async () => {
    const port = await freePort();
    const h = harness({
      env: KEYS,
      browser: redirecting(port),
      answers: { "Client id": "TEST123" },
    });
    expect(await runCli(["login", "--token-file", tokenFile, "--port", String(port)], h.io)).toBe(
      0,
    );
    expect(h.asked[0]).toEqual({ question: "Client id: ", echo: true });
  });

  it("no client id at all exits 2", async () => {
    const h = harness({ env: KEYS });
    expect(await runCli(["login", "--token-file", tokenFile], h.io)).toBe(2);
    expect(h.err).toContain("No client id given: pass --client-id or set TRADESMART_CLIENT_ID.");
  });

  it("no app key at the prompt exits 2 saying how to give it", async () => {
    const h = harness({ env: { TRADESMART_SECRET_KEY: SECRET } });
    expect(await runCli(loginArgs(await freePort()), h.io)).toBe(2);
    expect(h.err).toContain("No app key given: pass --app-key or set TRADESMART_APP_KEY.");
  });

  it("no secret key at the prompt exits 2 naming only the environment variable", async () => {
    const h = harness({ env: { TRADESMART_APP_KEY: APP } });
    expect(await runCli(loginArgs(await freePort()), h.io)).toBe(2);
    expect(h.err).toContain("No secret key given: set TRADESMART_SECRET_KEY.");
  });

  it("a blank key exits 2", async () => {
    const h = harness({ env: { TRADESMART_SECRET_KEY: SECRET }, answers: { "App key": "   " } });
    expect(await runCli(loginArgs(await freePort()), h.io)).toBe(2);
    expect(h.err).toContain("The app key must not be empty.");
  });

  it("--app-key is saved, the environment's secret key is not", async () => {
    const port = await freePort();
    const h = harness({ env: { TRADESMART_SECRET_KEY: SECRET }, browser: redirecting(port) });
    expect(await runCli(loginArgs(port, "--app-key", APP), h.io)).toBe(0);
    expect(JSON.parse(readFileSync(path.join(dir, "credentials.json"), "utf8"))).toEqual({
      version: 1,
      clients: { TEST123: { app_key: APP } },
    });
    expect(h.out.join("\n")).toContain("Saved the App Key for TEST123 to ");
  });

  it("--no-save-keys saves nothing", async () => {
    const port = await freePort();
    const h = harness({
      browser: redirecting(port),
      answers: { "App key": APP, "Secret key": SECRET },
    });
    expect(await runCli(loginArgs(port, "--no-save-keys"), h.io)).toBe(0);
    expect(existsSync(path.join(dir, "credentials.json"))).toBe(false);
  });

  it("uses saved keys without asking and says where they came from", async () => {
    const keysFile = path.join(dir, "credentials.json");
    await saveKeys(keysFile, "TEST123", { appKey: APP, secretKey: SECRET });
    const port = await freePort();
    const h = harness({ browser: redirecting(port) });
    expect(await runCli(loginArgs(port), h.io)).toBe(0);
    expect(h.asked).toEqual([]);
    expect(h.out[0]).toBe(`Using the App Key and Secret key saved for TEST123 in ${keysFile}.`);
    expect(h.session.bodies[0]).toContain(computeChecksum(APP, SECRET, CODE));
  });

  it("a failed login with saved keys names how to forget them", async () => {
    const keysFile = path.join(dir, "credentials.json");
    await saveKeys(keysFile, "TEST123", { appKey: APP, secretKey: SECRET });
    const h = harness({
      replies: [{ body: '{"stat":"Not_Ok","emsg":"Invalid code"}' }],
      answers: { "code or URL": CODE },
    });
    expect(await runCli(loginArgs(await freePort(), "--no-browser"), h.io)).toBe(1);
    expect(h.err).toContain(
      `The keys saved for TEST123 in ${keysFile} were used. If they are wrong or were changed on the API Dashboard, forget them with \`npx tradesmart logout --token-file ${arg(tokenFile)} --forget-keys --client-id TEST123\` and log in again.`,
    );
    expect(existsSync(keysFile)).toBe(true);
  });

  it("an unusable saved-keys file exits 2 before any request and is left alone", async () => {
    const keysFile = path.join(dir, "credentials.json");
    writeFileSync(keysFile, '{"version": 2, "clients": {}}', { mode: 0o600 });
    const h = harness({});
    expect(await runCli(loginArgs(await freePort()), h.io)).toBe(2);
    expect(h.err[0]).toMatch(
      /^Cannot log in with saved keys: .+ Remove that file with `npx tradesmart logout/,
    );
    expect(readFileSync(keysFile, "utf8")).toBe('{"version": 2, "clients": {}}');
    expect(h.session.hits).toBe(0);
  });

  it("another program's credentials.json exits 2 advising to move or rename it, not logout", async () => {
    const keysFile = path.join(dir, "credentials.json");
    for (const text of ['{"installed":{"client_id":"x"}}', "{not json"]) {
      writeFileSync(keysFile, text, { mode: 0o600 });
      const h = harness({});
      expect(await runCli(loginArgs(await freePort()), h.io)).toBe(2);
      expect(h.err[0]).toContain(`${keysFile} is not a TradeSmart saved-keys file`);
      expect(h.err[0]).toContain("move or rename it");
      expect(h.err[0]).not.toContain("logout");
      expect(readFileSync(keysFile, "utf8")).toBe(text);
      expect(h.session.hits).toBe(0);
    }
  });

  it.runIf(posix)("a credentials.json linked to another environment's keys exits 2", async () => {
    writeFileSync(path.join(dir, "uat-credentials.json"), "{}", { mode: 0o600 });
    symlinkSync(path.join(dir, "uat-credentials.json"), path.join(dir, "credentials.json"));
    const h = harness({ env: KEYS });
    expect(await runCli(loginArgs(await freePort()), h.io)).toBe(2);
    expect(h.err[0]).toMatch(/^Cannot use the saved keys: .*another environment's saved keys/);
    expect(h.session.hits).toBe(0);
  });

  it("a keys file that cannot be saved only warns and still exits 0", async () => {
    mkdirSync(path.join(dir, "credentials.json")); // a directory where the file should go
    const port = await freePort();
    const h = harness({ env: { TRADESMART_SECRET_KEY: SECRET }, browser: redirecting(port) });
    expect(await runCli(loginArgs(port, "--app-key", APP), h.io)).toBe(0);
    expect(h.err.join("\n")).toMatch(
      /The keys could not be saved to .+; the next login asks for them again\./,
    );
    expect(existsSync(tokenFile)).toBe(true);
  });
});

describe("cancelling", () => {
  it("Ctrl-C at a prompt prints Cancelled. and exits 1", async () => {
    const h = harness({ answers: { "App key": CliCancelled } });
    expect(await runCli(loginArgs(await freePort()), h.io)).toBe(1);
    expect(h.err).toEqual(["Cancelled."]);
  });

  it("an interrupt while waiting for the redirect cancels and frees the port", async () => {
    const port = await freePort();
    const controller = new AbortController();
    const h = harness({
      env: KEYS,
      interrupt: controller.signal,
      browser: () => {
        setTimeout(() => {
          controller.abort();
        }, 20);
        return true;
      },
    });
    expect(await runCli(loginArgs(port), h.io)).toBe(1);
    expect(h.err).toEqual(["Cancelled."]);
    expect(h.session.hits).toBe(0);
    const again = http.createServer();
    await new Promise<void>((resolve, reject) => {
      again.once("error", reject);
      again.listen(port, "127.0.0.1", resolve);
    });
    again.close();
  });
});

describe("token-path and logout", () => {
  it("token-path prints the file", async () => {
    const h = harness({});
    expect(await runCli(["token-path", "--token-file", tokenFile], h.io)).toBe(0);
    expect(h.out).toEqual([tokenFile]);
  });

  it("token-path without a flag follows TRADESMART_TOKEN_FILE, then the platform default", async () => {
    const withEnv = harness({ env: { TRADESMART_TOKEN_FILE: "rel/t.json" } });
    await runCli(["token-path"], withEnv.io);
    expect(withEnv.out).toEqual([path.join(dir, "rel", "t.json")]);
    const plain = harness({ env: { XDG_CONFIG_HOME: dir } });
    await runCli(["token-path"], plain.io);
    // Windows: %APPDATA% (unset here), else <home>\AppData\Roaming; elsewhere $XDG_CONFIG_HOME.
    const base = posix ? dir : path.join(dir, "AppData", "Roaming");
    expect(plain.out).toEqual([path.join(base, "tradesmart", "token.json")]);
  });

  it("logout removes the token and says so, then says there is none", async () => {
    writeFileSync(tokenFile, TOKEN_FILE_TEXT, { mode: 0o600 });
    const h = harness({});
    expect(await runCli(["logout", "--token-file", tokenFile], h.io)).toBe(0);
    expect(h.out).toEqual([`Removed the saved login at ${tokenFile}.`]);
    expect(await runCli(["logout", "--token-file", tokenFile], h.io)).toBe(0);
    expect(h.out.at(-1)).toBe(`No saved login at ${tokenFile}.`);
  });

  it("logout keeps the saved keys unless --forget-keys is given", async () => {
    const keysFile = path.join(dir, "credentials.json");
    await saveKeys(keysFile, "TEST123", { appKey: APP, secretKey: SECRET });
    await saveKeys(keysFile, "OTHER9", { appKey: APP });
    const h = harness({});
    await runCli(["logout", "--token-file", tokenFile], h.io);
    expect(existsSync(keysFile)).toBe(true);

    const forget = ["logout", "--token-file", tokenFile, "--forget-keys"];
    expect(await runCli([...forget, "--client-id", "test123"], h.io)).toBe(0);
    expect(h.out.at(-1)).toBe(`Forgot the saved keys for test123 in ${keysFile}.`);
    expect(JSON.parse(readFileSync(keysFile, "utf8"))).toEqual({
      version: 1,
      clients: { OTHER9: { app_key: APP } },
    });
    expect(await runCli([...forget, "--client-id", "NOBODY"], h.io)).toBe(0);
    expect(h.out.at(-1)).toBe(`No saved keys for NOBODY in ${keysFile}.`);

    expect(await runCli(forget, h.io)).toBe(0);
    expect(h.out.at(-1)).toBe(
      `Forgot the saved keys of every client id (OTHER9): removed ${keysFile}.`,
    );
    expect(existsSync(keysFile)).toBe(false);
    expect(await runCli(forget, h.io)).toBe(0);
    expect(h.out.at(-1)).toBe(`No saved keys at ${keysFile}.`);
  });

  it("--forget-keys on an unusable saved-keys file removes it and says it was unreadable", async () => {
    const keysFile = path.join(dir, "credentials.json");
    // Ours (a numeric version and a clients object) but in a format this SDK does not know.
    writeFileSync(keysFile, '{"version": 2, "clients": {}}', { mode: 0o600 });
    const h = harness({});
    expect(await runCli(["logout", "--token-file", tokenFile, "--forget-keys"], h.io)).toBe(0);
    expect(h.out.at(-1)).toBe(`Removed the unreadable saved keys file ${keysFile}.`);
    expect(existsSync(keysFile)).toBe(false);
  });

  it("--forget-keys never removes another program's credentials.json", async () => {
    const keysFile = path.join(dir, "credentials.json");
    for (const text of [
      '{"installed":{"client_id":"x"}}',
      "{bad",
      // Only a numeric `version` with a `clients` object is recognised as a saved-keys file.
      '{"version": "1.0", "clients": {"x": {"client_secret": "y"}}}',
      '{"version": 1}',
    ]) {
      writeFileSync(keysFile, text, { mode: 0o600 });
      for (const extra of [[], ["--client-id", "TEST123"]]) {
        const h = harness({});
        const args = ["logout", "--token-file", tokenFile, "--forget-keys", ...extra];
        expect(await runCli(args, h.io), `${text} ${extra.join(" ")}`).toBe(1);
        expect(h.err.join("\n")).toContain(`${keysFile} is not a TradeSmart saved-keys file`);
        expect(h.err.join("\n")).not.toContain("Run `npx tradesmart logout");
        expect(readFileSync(keysFile, "utf8")).toBe(text);
      }
    }
  });

  it("logout never removes a --token-file that is not a token file", async () => {
    const other = path.join(dir, "token.json");
    for (const text of ['{"token": "x", "client_id": "y", "refresh_token": "z"}', "not json"]) {
      writeFileSync(other, text, { mode: 0o600 });
      const h = harness({});
      expect(await runCli(["logout", "--token-file", other], h.io)).toBe(1);
      expect(h.err.join("\n")).toContain(`${other} is not a TradeSmart token file`);
      expect(h.out).toEqual([]);
      expect(readFileSync(other, "utf8")).toBe(text);
    }
  });

  it("forgetting one client id in an unusable saved-keys file exits 1 and advises forgetting all", async () => {
    const keysFile = path.join(dir, "credentials.json");
    writeFileSync(keysFile, '{"version": 9, "clients": {}}', { mode: 0o600 });
    const h = harness({});
    const args = ["logout", "--token-file", tokenFile, "--forget-keys", "--client-id", "TEST123"];
    expect(await runCli(args, h.io)).toBe(1);
    expect(h.err[0]).toMatch(/^Cannot forget the keys of TEST123: .+ Run `npx tradesmart logout/);
    expect(readFileSync(keysFile, "utf8")).toBe('{"version": 9, "clients": {}}');
  });

  it("--client-id without --forget-keys, or blank, exits 2 and removes nothing", async () => {
    writeFileSync(tokenFile, TOKEN_FILE_TEXT, { mode: 0o600 });
    const h = harness({});
    expect(
      await runCli(["logout", "--token-file", tokenFile, "--client-id", "TEST123"], h.io),
    ).toBe(2);
    const blank = ["logout", "--token-file", tokenFile, "--forget-keys", "--client-id", " "];
    expect(await runCli(blank, h.io)).toBe(2);
    expect(existsSync(tokenFile)).toBe(true);
  });

  it.runIf(posix)("a directory in place of the token file is not removed: exit 1", async () => {
    const file = path.join(dir, "a-directory");
    mkdirSync(file);
    writeFileSync(path.join(file, "inside"), "x");
    chmodSync(file, 0o700);
    const h = harness({});
    expect(await runCli(["logout", "--token-file", file], h.io)).toBe(1);
    expect(h.err[0]).toBe(
      `Nothing removed: ${file} is not a TradeSmart token file (another program may use this name), so it was left as it is.`,
    );
    expect(existsSync(path.join(file, "inside"))).toBe(true);
  });

  it.runIf(posix)("a token file that cannot be read or removed exits 1 naming why", async () => {
    const file = path.join(dir, "loop.json");
    symlinkSync(file, file); // a link to itself: ELOOP
    const h = harness({});
    expect(await runCli(["logout", "--token-file", file], h.io)).toBe(1);
    expect(h.err[0]).toBe(`Could not remove the saved login at ${file} (ELOOP).`);
  });
});

describe("usage errors", () => {
  it("print the message and exit 2", async () => {
    const h = harness({});
    expect(await runCli(["login", "--port", "0"], h.io)).toBe(2);
    expect(h.err.join("\n")).toMatch(/--port/);
    expect(await runCli(["login", "--bogus"], h.io)).toBe(2);
  });

  it("--help prints usage on stdout and exits 0", async () => {
    const h = harness({});
    expect(await runCli(["--help"], h.io)).toBe(0);
    expect(h.out.join("\n")).toContain("npx tradesmart");
  });
});

// --- the sandbox (sdk-behaviour 6.6 and 6.8) ------------------------------------------------

const SANDBOX_FIRST_LINE =
  "SANDBOX: logging in to the TradeSmart sandbox (UAT), not your live account.";
const SANDBOX_FIRST_LOGIN_HINT =
  "No sandbox access yet? Email support@tradesmartonline.in or call 022 6120 8000.";
const SANDBOX_APP = "synthetic-sandbox-app-key";
const SANDBOX_SECRET = "synthetic-sandbox-secret-key";
const SANDBOX_LOGIN = "npx tradesmart login --sandbox";

describe("the sandbox", () => {
  let sandboxFile = "";
  let sandboxKeys = "";
  let sandboxEnv: Record<string, string> = {};
  beforeEach(() => {
    sandboxFile = path.join(dir, "sandbox-token.json");
    sandboxKeys = path.join(dir, "sandbox-credentials.json");
    sandboxEnv = {
      TRADESMART_SANDBOX_TOKEN_FILE: sandboxFile,
      TRADESMART_SANDBOX_CLIENT_ID: "TEST123",
      TRADESMART_SANDBOX_APP_KEY: SANDBOX_APP,
      TRADESMART_SANDBOX_SECRET_KEY: SANDBOX_SECRET,
    };
  });

  /** The harness for a sandbox run: only the REST host is hand-set, the login page is the sandbox's. */
  const sandboxHarness = (options: HarnessOptions = {}): Harness =>
    harness({ config: { baseUrl: BASE_URL }, ...options, env: { ...sandboxEnv, ...options.env } });

  const noSecrets = (h: Harness): void => {
    for (const line of allOutput(h)) {
      expect(line).not.toContain(SANDBOX_SECRET);
      expect(line).not.toContain(NEW_TOKEN);
      expect(line).not.toContain(CODE);
    }
  };

  /** Write a saved login of `environment` (`null`: the production form, no field). */
  function loginFile(file: string, environment: string | null): string {
    const text = JSON.stringify({
      client_id: "TEST123",
      access_token: "synthetic-saved-token",
      issued_at: "2026-12-10T09:00:00+05:30",
      expires_at: "2026-12-11T06:00:00+05:30",
      ...(environment === null ? {} : { environment }),
    });
    writeFileSync(file, text, { mode: 0o600 });
    return text;
  }

  it.each(["login", "token-path", "logout"])("--sandbox is accepted by %s", async (command) => {
    const h = harness({ env: { TRADESMART_SANDBOX_TOKEN_FILE: sandboxFile } });
    expect(await runCli([command, "--sandbox", "--help"], h.io)).toBe(0);
    expect(h.out.join("\n")).toContain("--sandbox");
  });

  it("token-path --sandbox prints the sandbox file, which is its own variable's", async () => {
    const h = harness({ env: { TRADESMART_SANDBOX_TOKEN_FILE: sandboxFile } });
    expect(await runCli(["token-path", "--sandbox"], h.io)).toBe(0);
    expect(h.out).toEqual([sandboxFile]);
  });

  it("the sandbox default sits beside the production default, whatever TRADESMART_TOKEN_FILE says", async () => {
    // Windows: %APPDATA% (unset here), else <home>\AppData\Roaming; elsewhere $XDG_CONFIG_HOME.
    const base = posix ? dir : path.join(dir, "AppData", "Roaming");
    const h = harness({ env: { XDG_CONFIG_HOME: dir, TRADESMART_TOKEN_FILE: "elsewhere.json" } });
    expect(await runCli(["token-path", "--sandbox"], h.io)).toBe(0);
    expect(h.out).toEqual([path.join(base, "tradesmart", "sandbox-token.json")]);
    expect(h.out[0]).not.toContain("elsewhere");
    const plain = harness({ env: { XDG_CONFIG_HOME: dir } });
    expect(await runCli(["token-path"], plain.io)).toBe(0);
    expect(plain.out).toEqual([path.join(base, "tradesmart", "token.json")]);
  });

  it("login prints the sandbox texts, uses the sandbox login page and saves the sandbox file", async () => {
    const port = await freePort();
    const h = sandboxHarness({ browser: redirecting(port) });
    expect(await runCli(["login", "--sandbox", "--port", String(port)], h.io)).toBe(0);
    expect(h.out[0]).toBe(SANDBOX_FIRST_LINE);
    expect(h.opened).toEqual([`${SANDBOX_URLS.authorizeUrl}?client_id=${SANDBOX_APP}`]);
    expect(h.out).toContain("Logged in to the SANDBOX as Test User (TEST123).");
    expect(h.out.some((line) => line.startsWith("Logged in as "))).toBe(false);
    const saved = JSON.parse(readFileSync(sandboxFile, "utf8")) as Record<string, string>;
    expect(saved["environment"]).toBe("sandbox");
    expect(saved["client_id"]).toBe("TEST123");
    expect(existsSync(tokenFile)).toBe(false);
    expect(h.out).toContain(
      `Saved to ${sandboxFile}; TradeSmart.fromEnv() uses it when the config sets environment ` +
        "sandbox or TRADESMART_ENVIRONMENT=sandbox.",
    );
    expect(h.out).toContain(`Remove the saved login with \`npx tradesmart logout --sandbox\`.`);
    noSecrets(h);
  });

  it("the first-login hint is the sandbox one", async () => {
    const h = sandboxHarness({
      env: { TRADESMART_SANDBOX_CLIENT_ID: "" },
      answers: { "Sandbox client id": "TEST123", "code or URL": CODE },
    });
    expect(await runCli(["login", "--sandbox", "--no-browser"], h.io)).toBe(0);
    expect(h.out).toContain(SANDBOX_FIRST_LOGIN_HINT);
    expect(h.out.join("\n")).not.toContain("No TradeSmart account yet?");
    noSecrets(h);
  });

  it("login reads only the sandbox variables", async () => {
    // Production values set, sandbox ones unset: the prompts ask; production is never used.
    const h = harness({
      config: { baseUrl: BASE_URL },
      env: {
        TRADESMART_SANDBOX_TOKEN_FILE: sandboxFile,
        TRADESMART_CLIENT_ID: "PRODID1",
        TRADESMART_APP_KEY: APP,
        TRADESMART_SECRET_KEY: SECRET,
      },
      answers: {
        "Sandbox client id": "test123",
        "Sandbox app key": SANDBOX_APP,
        "Sandbox secret key": SANDBOX_SECRET,
        "code or URL": CODE,
      },
    });
    expect(await runCli(["login", "--sandbox", "--no-browser", "--no-save-keys"], h.io)).toBe(0);
    expect(h.asked.map((a) => a.question)).toEqual([
      "Sandbox client id: ",
      "Sandbox app key: ",
      "Sandbox secret key: ",
      "code or URL: ",
    ]);
    // Each ignored production variable is named on stderr right before its value is asked for.
    expect(h.events).toEqual([
      "! TRADESMART_CLIENT_ID is ignored in the sandbox; set TRADESMART_SANDBOX_CLIENT_ID",
      "? Sandbox client id: ",
      "! TRADESMART_APP_KEY is ignored in the sandbox; set TRADESMART_SANDBOX_APP_KEY",
      "? Sandbox app key: ",
      "! TRADESMART_SECRET_KEY is ignored in the sandbox; set TRADESMART_SANDBOX_SECRET_KEY",
      "? Sandbox secret key: ",
      "? code or URL: ",
    ]);
    expect(h.session.bodies[0]).toContain(computeChecksum(SANDBOX_APP, SANDBOX_SECRET, CODE));
    expect(h.out).toContain(`${SANDBOX_URLS.authorizeUrl}?client_id=${SANDBOX_APP}`);
    expect(h.out.join("\n")).not.toContain(APP);

    // The sandbox variables set: used, no prompt but the code.
    const again = sandboxHarness({ answers: { "code or URL": CODE } });
    expect(await runCli(["login", "--sandbox", "--no-browser"], again.io)).toBe(0);
    expect(again.asked.map((a) => a.question)).toEqual(["code or URL: "]);
    expect(again.session.bodies[0]).toContain(computeChecksum(SANDBOX_APP, SANDBOX_SECRET, CODE));
  });

  it("TRADESMART_ENVIRONMENT selects the sandbox for every command", async () => {
    const env = { TRADESMART_ENVIRONMENT: " Sandbox " };
    const path1 = sandboxHarness({ env });
    expect(await runCli(["token-path"], path1.io)).toBe(0);
    expect(path1.out).toEqual([sandboxFile]);
    const h = sandboxHarness({ env, answers: { "code or URL": CODE } });
    expect(await runCli(["login", "--no-browser"], h.io)).toBe(0);
    expect(h.out[0]).toBe(SANDBOX_FIRST_LINE);
    expect(
      (JSON.parse(readFileSync(sandboxFile, "utf8")) as Record<string, string>)["environment"],
    ).toBe("sandbox");
    expect(await runCli(["logout"], sandboxHarness({ env }).io)).toBe(0);
    expect(existsSync(sandboxFile)).toBe(false);
  });

  it("TRADESMART_ENVIRONMENT=production keeps production", async () => {
    const h = harness({ env: { TRADESMART_ENVIRONMENT: "production" } });
    expect(await runCli(["token-path", "--token-file", tokenFile], h.io)).toBe(0);
    expect(h.out).toEqual([tokenFile]);
  });

  it.each(["login", "token-path", "logout"])(
    "a bad TRADESMART_ENVIRONMENT exits 2 before anything happens (%s)",
    async (command) => {
      for (const value of ["uat", "sandbox1", "prod"]) {
        const before = loginFile(tokenFile, null);
        const h = harness({ env: { ...KEYS, TRADESMART_ENVIRONMENT: value } });
        expect(await runCli([command, "--token-file", tokenFile], h.io)).toBe(2);
        expect(h.session.hits).toBe(0);
        expect(h.opened).toEqual([]);
        expect(h.asked).toEqual([]);
        expect(readFileSync(tokenFile, "utf8")).toBe(before);
        expect(h.err.join("\n")).toContain(
          "TRADESMART_ENVIRONMENT must be 'production' or 'sandbox'",
        );
        expect(h.out).toEqual([]);
      }
    },
  );

  it.each(["login", "token-path", "logout"])(
    "--sandbox with TRADESMART_ENVIRONMENT=production exits 2 before anything happens (%s)",
    async (command) => {
      const before = loginFile(sandboxFile, "sandbox");
      const h = sandboxHarness({ env: { TRADESMART_ENVIRONMENT: "Production" } });
      expect(await runCli([command, "--sandbox"], h.io)).toBe(2);
      expect(h.session.hits).toBe(0);
      expect(h.opened).toEqual([]);
      expect(h.asked).toEqual([]);
      expect(readFileSync(sandboxFile, "utf8")).toBe(before);
      expect(h.err).toEqual([
        "--sandbox conflicts with TRADESMART_ENVIRONMENT=production; remove one",
      ]);
      expect(h.out).toEqual([]);
    },
  );

  it.each([
    ["copied-to-sandbox-file", () => sandboxFile],
    ["token-file-option", () => tokenFile],
  ])("login --sandbox refuses a production file: %s", async (where, target) => {
    const file = target();
    const before = loginFile(file, null);
    const h = sandboxHarness({ answers: { "code or URL": CODE } });
    const args = ["login", "--sandbox", "--no-browser"];
    if (where === "token-file-option") args.push("--token-file", file);
    expect(await runCli(args, h.io)).toBe(2);
    expect(h.session.hits).toBe(0);
    expect(h.asked).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(h.err).toEqual([
      `${file} holds a production login; use another --token-file, or remove it with: ` +
        `npx tradesmart logout --token-file ${parg(file)}`,
    ]);
    expect(h.out).toEqual([SANDBOX_FIRST_LINE]);
  });

  it("login refuses a sandbox file in production", async () => {
    const before = loginFile(tokenFile, "sandbox");
    const h = harness({ env: KEYS, answers: { "code or URL": CODE } });
    expect(await runCli(["login", "--no-browser", "--token-file", tokenFile], h.io)).toBe(2);
    expect(h.session.hits).toBe(0);
    expect(readFileSync(tokenFile, "utf8")).toBe(before);
    expect(h.err).toEqual([
      `${tokenFile} holds a sandbox login; use another --token-file, or remove it with: ` +
        `npx tradesmart logout --sandbox --token-file ${parg(tokenFile)}`,
    ]);
    expect(h.out).toEqual([]);
  });

  it("login --sandbox saves over a file whose environment cannot be read", async () => {
    writeFileSync(sandboxFile, "not json", { mode: 0o600 });
    const h = sandboxHarness({ answers: { "code or URL": CODE } });
    expect(await runCli(["login", "--sandbox", "--no-browser"], h.io)).toBe(0);
    expect(
      (JSON.parse(readFileSync(sandboxFile, "utf8")) as Record<string, string>)["environment"],
    ).toBe("sandbox");
  });

  it.each([[false], [true]])(
    "logout refuses the other environment's file, --forget-keys %s included",
    async (forgetKeys) => {
      for (const environment of ["sandbox", "production"] as const) {
        const [target, held, keysName] =
          environment === "sandbox"
            ? ([tokenFile, "production", "sandbox-credentials.json"] as const)
            : ([sandboxFile, "sandbox", "credentials.json"] as const);
        const before = loginFile(target, held === "sandbox" ? "sandbox" : null);
        const keys = path.join(dir, keysName);
        writeFileSync(keys, '{"version": 1, "clients": {}}', { mode: 0o600 });
        const args = ["logout", "--token-file", target];
        if (environment === "sandbox") args.push("--sandbox");
        if (forgetKeys) args.push("--forget-keys");
        const h = harness({});
        expect(await runCli(args, h.io)).toBe(1);
        expect(readFileSync(target, "utf8")).toBe(before);
        expect(existsSync(keys)).toBe(true); // nothing is removed
        expect(h.err).toEqual([
          `${target} holds a ${held} login; not removed; remove it with: ` +
            `${held === "sandbox" ? "npx tradesmart logout --sandbox" : "npx tradesmart logout"} ` +
            `--token-file ${parg(target)}`,
        ]);
        expect(h.out).toEqual([]);
        rmSync(keys);
      }
    },
  );

  it("logout --sandbox removes only the sandbox file", async () => {
    const production = loginFile(tokenFile, null);
    loginFile(sandboxFile, "sandbox");
    const h = sandboxHarness({ env: { TRADESMART_TOKEN_FILE: tokenFile } });
    expect(await runCli(["logout", "--sandbox"], h.io)).toBe(0);
    expect(existsSync(sandboxFile)).toBe(false);
    expect(readFileSync(tokenFile, "utf8")).toBe(production);
    expect(h.out).toEqual([`Removed the saved login at ${sandboxFile}.`]);
  });

  it("logout removes a file whose environment cannot be read", async () => {
    writeFileSync(
      sandboxFile,
      '{"environment": "uat", "client_id": "T", "access_token": "t", "expires_at": "x"}',
      {
        mode: 0o600,
      },
    );
    const h = sandboxHarness({});
    expect(await runCli(["logout", "--sandbox"], h.io)).toBe(0);
    expect(existsSync(sandboxFile)).toBe(false);
  });

  it("the production logout removes a copied production login at the sandbox path", async () => {
    // The way out the sandbox guide gives for a copied token.json.
    const production = loginFile(tokenFile, null);
    loginFile(sandboxFile, null);
    const h = harness({});
    expect(await runCli(["logout", "--token-file", sandboxFile], h.io)).toBe(0);
    expect(existsSync(sandboxFile)).toBe(false);
    expect(readFileSync(tokenFile, "utf8")).toBe(production);
  });

  it.runIf(posix).each([["sandbox"], ["production"]] as const)(
    "a loose-mode (0644) file of the other environment is judged: %s",
    async (environment) => {
      const [target, held] =
        environment === "sandbox"
          ? ([sandboxFile, "production"] as const)
          : ([tokenFile, "sandbox"] as const);
      const before = loginFile(target, held === "sandbox" ? "sandbox" : null);
      chmodSync(target, 0o644);
      const flag = environment === "sandbox" ? ["--sandbox"] : [];
      const login = environment === "sandbox" ? sandboxHarness({}) : harness({ env: KEYS });
      expect(
        await runCli(["login", ...flag, "--no-browser", "--token-file", target], login.io),
      ).toBe(2);
      expect(login.session.hits).toBe(0);
      const logout = harness({});
      expect(await runCli(["logout", ...flag, "--token-file", target], logout.io)).toBe(1);
      expect(readFileSync(target, "utf8")).toBe(before);
      expect(logout.err).toEqual([
        `${target} holds a ${held} login; not removed; remove it with: ` +
          `${held === "sandbox" ? "npx tradesmart logout --sandbox" : "npx tradesmart logout"} ` +
          `--token-file ${parg(target)}`,
      ]);
    },
  );

  /** A FIFO at `file`, and a writer that fills it after 2 s (a blocking read would wait for it). */
  function fifoWithLateWriter(file: string): ChildProcess {
    execFileSync("mkfifo", [file]);
    const text = JSON.stringify({ client_id: "TEST123", access_token: "t" });
    return spawn("sh", ["-c", 'sleep 2; printf "%s" "$1" > "$2"', "sh", text, file], {
      stdio: "ignore",
    });
  }

  it.runIf(posix)("login --sandbox --token-file <fifo> does not block on it", async () => {
    const fifo = path.join(dir, "fifo-token.json");
    const writer = fifoWithLateWriter(fifo);
    try {
      const h = sandboxHarness({ answers: { "code or URL": CODE } });
      const started = Date.now();
      const code = await runCli(["login", "--sandbox", "--no-browser", "--token-file", fifo], h.io);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(code).not.toBe(2); // not judged: no refusal
      expect(h.err.join("\n")).not.toContain("holds a");
    } finally {
      writer.kill();
    }
  });

  it.runIf(posix)("logout --token-file <fifo> does not block on it", async () => {
    const fifo = path.join(dir, "fifo-token.json");
    const writer = fifoWithLateWriter(fifo);
    try {
      const h = harness({});
      const started = Date.now();
      await runCli(["logout", "--token-file", fifo], h.io);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(h.err.join("\n")).not.toContain("holds a");
      expect(statSync(fifo).isFIFO()).toBe(true); // never removed as a token file
    } finally {
      writer.kill();
    }
  });

  it("the token-file hint names the sandbox variable and the sandbox logout", async () => {
    const target = path.join(dir, "custom", "sandbox-login.json");
    const h = sandboxHarness({
      answers: { "code or URL": CODE },
      env: { TRADESMART_SANDBOX_TOKEN_FILE: sandboxFile },
    });
    expect(await runCli(["login", "--sandbox", "--no-browser", "--token-file", target], h.io)).toBe(
      0,
    );
    expect(
      (JSON.parse(readFileSync(target, "utf8")) as Record<string, string>)["environment"],
    ).toBe("sandbox");
    expect(h.out).toContain(
      "Saved to " +
        target +
        ". For TradeSmart.fromEnv() to use this file when the config sets environment sandbox or " +
        "TRADESMART_ENVIRONMENT=sandbox, set TRADESMART_SANDBOX_TOKEN_FILE in the environment of " +
        "your scripts:",
    );
    for (const hint of envHints(target, process.platform, "TRADESMART_SANDBOX_TOKEN_FILE")) {
      expect(h.out).toContain(`  ${hint}`);
    }
    expect(h.out.join("\n")).not.toMatch(/TRADESMART_TOKEN_FILE/);
    expect(h.out).toContain(
      `Remove the saved login with \`npx tradesmart logout --sandbox --token-file ${arg(target)}\`.`,
    );
    noSecrets(h);
  });

  it("the Windows hints name the sandbox variable", () => {
    const hints = envHints("C:\\x\\sandbox-login.json", "win32", "TRADESMART_SANDBOX_TOKEN_FILE");
    expect(hints).toEqual([
      "PowerShell: $env:TRADESMART_SANDBOX_TOKEN_FILE = 'C:\\x\\sandbox-login.json'",
      'cmd:        set "TRADESMART_SANDBOX_TOKEN_FILE=C:\\x\\sandbox-login.json"',
    ]);
  });

  it("failure hints name the sandbox command", async () => {
    const none = sandboxHarness({ answers: {} });
    expect(await runCli(["login", "--sandbox", "--no-browser"], none.io)).toBe(1);
    expect(none.err).toContain(`No authorisation code received; run \`${SANDBOX_LOGIN}\` again.`);

    const unsaved = sandboxHarness({ answers: { "code or URL": CODE } });
    mkdirSync(sandboxFile); // a directory where the token file should go
    expect(await runCli(["login", "--sandbox", "--no-browser"], unsaved.io)).toBe(1);
    expect(unsaved.err.join("\n")).toContain(`run \`${SANDBOX_LOGIN}\` again`);
    noSecrets(unsaved);
  });

  it("a busy port names the sandbox command", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const h = sandboxHarness({ answers: { "code or URL": CODE } });
      expect(await runCli(["login", "--sandbox", "--port", String(port)], h.io)).toBe(0);
      expect(h.err.join("\n")).toContain(`Stop that program and run \`${SANDBOX_LOGIN}\` again`);
    } finally {
      blocker.close();
    }
  });

  describe("saved keys", () => {
    it("login keeps the sandbox's keys in sandbox-credentials.json and never reads credentials.json", async () => {
      const production = path.join(dir, "credentials.json");
      await saveKeys(production, "TEST123", { appKey: APP, secretKey: SECRET });
      const before = readFileSync(production, "utf8");
      const h = sandboxHarness({
        env: { TRADESMART_SANDBOX_APP_KEY: "", TRADESMART_SANDBOX_SECRET_KEY: "" },
        answers: {
          "Sandbox app key": SANDBOX_APP,
          "Sandbox secret key": SANDBOX_SECRET,
          "code or URL": CODE,
        },
      });
      expect(await runCli(["login", "--sandbox", "--no-browser"], h.io)).toBe(0);
      expect(h.asked.map((a) => a.question)).toEqual([
        "Sandbox app key: ",
        "Sandbox secret key: ",
        "code or URL: ",
      ]);
      expect(h.session.bodies[0]).toContain(computeChecksum(SANDBOX_APP, SANDBOX_SECRET, CODE));
      expect(readFileSync(production, "utf8")).toBe(before);
      expect(JSON.parse(readFileSync(sandboxKeys, "utf8"))).toEqual({
        version: 1,
        clients: { TEST123: { app_key: SANDBOX_APP, secret_key: SANDBOX_SECRET } },
      });
      expect(h.out).toContain(
        `Forget them with \`npx tradesmart logout --sandbox --forget-keys --client-id TEST123\`.`,
      );
      noSecrets(h);
    });

    it("the sandbox's saved keys are used without asking", async () => {
      await saveKeys(sandboxKeys, "TEST123", { appKey: SANDBOX_APP, secretKey: SANDBOX_SECRET });
      const h = sandboxHarness({
        env: { TRADESMART_SANDBOX_APP_KEY: "", TRADESMART_SANDBOX_SECRET_KEY: "" },
        answers: { "code or URL": CODE },
      });
      expect(await runCli(["login", "--sandbox", "--no-browser"], h.io)).toBe(0);
      expect(h.asked.map((a) => a.question)).toEqual(["code or URL: "]);
      expect(h.out).toContain(
        `Using the App Key and Secret key saved for TEST123 in ${sandboxKeys}.`,
      );
    });

    it.each([[undefined], ["TEST123"]])("logout --sandbox --forget-keys %s", async (clientId) => {
      const production = path.join(dir, "credentials.json");
      await saveKeys(production, "TEST123", { appKey: APP, secretKey: SECRET });
      await saveKeys(sandboxKeys, "TEST123", { appKey: SANDBOX_APP, secretKey: SANDBOX_SECRET });
      loginFile(tokenFile, null);
      loginFile(sandboxFile, "sandbox");
      const before = [readFileSync(tokenFile, "utf8"), readFileSync(production, "utf8")];
      const args = [
        "logout",
        "--sandbox",
        "--forget-keys",
        ...(clientId ? ["--client-id", clientId] : []),
      ];
      expect(await runCli(args, sandboxHarness({}).io)).toBe(0);
      expect(existsSync(sandboxFile)).toBe(false);
      expect(existsSync(sandboxKeys)).toBe(false); // the last entry gone: the file is deleted
      expect([readFileSync(tokenFile, "utf8"), readFileSync(production, "utf8")]).toEqual(before);
    });

    it("an unusable sandbox keys file names the sandbox logout", async () => {
      writeFileSync(sandboxKeys, '{"version": 9, "clients": {}}', { mode: 0o600 });
      const h = sandboxHarness({});
      const args = ["logout", "--sandbox", "--forget-keys", "--client-id", "TEST123"];
      expect(await runCli(args, h.io)).toBe(1);
      expect(h.err.join("\n")).toContain("`npx tradesmart logout --sandbox --forget-keys`");
    });

    it.runIf(posix)("a sandbox keys file linked to the production keys is refused", async () => {
      const production = path.join(dir, "credentials.json");
      await saveKeys(production, "TEST123", { appKey: APP, secretKey: SECRET });
      symlinkSync(production, sandboxKeys);
      const before = readFileSync(production, "utf8");
      const h = sandboxHarness({});
      expect(await runCli(["login", "--sandbox", "--client-id", "TEST123"], h.io)).toBe(2);
      expect(h.session.hits).toBe(0);
      expect(readFileSync(production, "utf8")).toBe(before);
      expect(h.err[0]).toContain(sandboxKeys);
      expect(h.err[0]).toContain("another environment");
      const forget = ["logout", "--sandbox", "--forget-keys", "--client-id", "TEST123"];
      expect(await runCli(forget, sandboxHarness({}).io)).toBe(1);
      expect(readFileSync(production, "utf8")).toBe(before);
    });
  });

  it("a sandbox login with only the production file variable set leaves it untouched", async () => {
    const before = loginFile(tokenFile, null);
    const base = posix ? dir : path.join(dir, "AppData", "Roaming");
    const h = harness({
      config: { baseUrl: BASE_URL },
      env: {
        TRADESMART_TOKEN_FILE: tokenFile,
        XDG_CONFIG_HOME: dir,
        TRADESMART_SANDBOX_CLIENT_ID: "TEST123",
        TRADESMART_SANDBOX_APP_KEY: SANDBOX_APP,
        TRADESMART_SANDBOX_SECRET_KEY: SANDBOX_SECRET,
      },
      answers: { "code or URL": CODE },
    });
    expect(await runCli(["login", "--sandbox", "--no-browser", "--no-save-keys"], h.io)).toBe(0);
    expect(readFileSync(tokenFile, "utf8")).toBe(before);
    const saved = path.join(base, "tradesmart", "sandbox-token.json");
    expect((JSON.parse(readFileSync(saved, "utf8")) as Record<string, string>)["environment"]).toBe(
      "sandbox",
    );
  });

  // --- telling the two environments apart (sdk-behaviour 6.6, 6.8) -----------------------------

  const VARIABLE_NOTE =
    "(selected by TRADESMART_ENVIRONMENT=sandbox; unset it, or set it to production, for your " +
    "live account)";
  const UNSET_FIRST = " (unset TRADESMART_ENVIRONMENT first)";

  it("the save refusal says to unset TRADESMART_ENVIRONMENT first when the variable chose", async () => {
    const before = loginFile(sandboxFile, null);
    const h = sandboxHarness({ env: { TRADESMART_ENVIRONMENT: "sandbox" } });
    expect(await runCli(["login", "--no-browser"], h.io)).toBe(2);
    expect(h.session.hits).toBe(0);
    expect(readFileSync(sandboxFile, "utf8")).toBe(before);
    expect(h.err).toEqual([
      `${sandboxFile} holds a production login; use another --token-file, or remove it with: ` +
        `npx tradesmart logout --token-file ${parg(sandboxFile)}${UNSET_FIRST}`,
    ]);
    // The variable chose the sandbox: the note follows the first line.
    expect(h.out).toEqual([SANDBOX_FIRST_LINE, VARIABLE_NOTE]);
  });

  it("the refusals say to unset TRADESMART_ENVIRONMENT first also after --sandbox", async () => {
    loginFile(sandboxFile, null);
    const login = sandboxHarness({ env: { TRADESMART_ENVIRONMENT: " Sandbox " } });
    expect(await runCli(["login", "--sandbox", "--no-browser"], login.io)).toBe(2);
    expect(login.err).toEqual([
      `${sandboxFile} holds a production login; use another --token-file, or remove it with: ` +
        `npx tradesmart logout --token-file ${parg(sandboxFile)}${UNSET_FIRST}`,
    ]);
    // --sandbox decided: no variable note.
    expect(login.out).toEqual([SANDBOX_FIRST_LINE]);
    const logout = sandboxHarness({ env: { TRADESMART_ENVIRONMENT: "sandbox" } });
    expect(await runCli(["logout", "--sandbox"], logout.io)).toBe(1);
    expect(logout.err).toEqual([
      `${sandboxFile} holds a production login; not removed; remove it with: ` +
        `npx tradesmart logout --token-file ${parg(sandboxFile)}${UNSET_FIRST}`,
    ]);
    expect(existsSync(sandboxFile)).toBe(true);
  });

  it("the production logout refusal says to unset TRADESMART_ENVIRONMENT=production first", async () => {
    loginFile(tokenFile, "sandbox");
    const h = harness({ env: { TRADESMART_ENVIRONMENT: "production" } });
    expect(await runCli(["logout", "--token-file", tokenFile], h.io)).toBe(1);
    expect(h.err).toEqual([
      `${tokenFile} holds a sandbox login; not removed; remove it with: ` +
        `npx tradesmart logout --sandbox --token-file ${parg(tokenFile)}${UNSET_FIRST}`,
    ]);
    expect(existsSync(tokenFile)).toBe(true);
  });

  it("a blank TRADESMART_ENVIRONMENT adds no suffix", async () => {
    loginFile(sandboxFile, null);
    const h = sandboxHarness({ env: { TRADESMART_ENVIRONMENT: "  " } });
    expect(await runCli(["login", "--sandbox", "--no-browser"], h.io)).toBe(2);
    expect(h.err).toEqual([
      `${sandboxFile} holds a production login; use another --token-file, or remove it with: ` +
        `npx tradesmart logout --token-file ${parg(sandboxFile)}`,
    ]);
  });

  it("token-path and logout print the variable note first, on stderr", async () => {
    const env = { TRADESMART_ENVIRONMENT: "sandbox" };
    const tokenPath = sandboxHarness({ env });
    expect(await runCli(["token-path"], tokenPath.io)).toBe(0);
    expect(tokenPath.out).toEqual([sandboxFile]); // stdout stays the bare path
    expect(tokenPath.err).toEqual([VARIABLE_NOTE]);
    loginFile(sandboxFile, "sandbox");
    const logout = sandboxHarness({ env });
    expect(await runCli(["logout"], logout.io)).toBe(0);
    expect(logout.err).toEqual([VARIABLE_NOTE]);
    expect(logout.out).toEqual([`Removed the saved login at ${sandboxFile}.`]);
  });

  it("--sandbox prints no variable note, even with TRADESMART_ENVIRONMENT=sandbox", async () => {
    const env = { TRADESMART_ENVIRONMENT: "sandbox" };
    const tokenPath = sandboxHarness({ env });
    expect(await runCli(["token-path", "--sandbox"], tokenPath.io)).toBe(0);
    expect(tokenPath.err).toEqual([]);
    const login = sandboxHarness({ env, answers: { "code or URL": CODE } });
    expect(await runCli(["login", "--sandbox", "--no-browser"], login.io)).toBe(0);
    expect(login.out).not.toContain(VARIABLE_NOTE);
    expect(login.err).not.toContain(VARIABLE_NOTE);
    // Production prints no note either.
    const production = harness({ env: { TRADESMART_ENVIRONMENT: "production" } });
    expect(await runCli(["token-path"], production.io)).toBe(0);
    expect(production.err).toEqual([]);
  });

  it("a login chosen by TRADESMART_ENVIRONMENT prints the note right after the first line", async () => {
    const h = sandboxHarness({
      env: { TRADESMART_ENVIRONMENT: "sandbox" },
      answers: { "code or URL": CODE },
    });
    expect(await runCli(["login", "--no-browser"], h.io)).toBe(0);
    expect(h.out.slice(0, 2)).toEqual([SANDBOX_FIRST_LINE, VARIABLE_NOTE]);
    expect(h.out.filter((line) => line === VARIABLE_NOTE)).toHaveLength(1);
  });

  it("saved sandbox keys mean no key line, even with the production keys set", async () => {
    await saveKeys(sandboxKeys, "TEST123", { appKey: SANDBOX_APP, secretKey: SANDBOX_SECRET });
    const h = harness({
      config: { baseUrl: BASE_URL },
      env: {
        TRADESMART_SANDBOX_TOKEN_FILE: sandboxFile,
        TRADESMART_CLIENT_ID: "PRODID1",
        TRADESMART_APP_KEY: APP,
        TRADESMART_SECRET_KEY: SECRET,
      },
      answers: { "Sandbox client id": "TEST123", "code or URL": CODE },
    });
    expect(await runCli(["login", "--sandbox", "--no-browser"], h.io)).toBe(0);
    expect(h.events).toEqual([
      "! TRADESMART_CLIENT_ID is ignored in the sandbox; set TRADESMART_SANDBOX_CLIENT_ID",
      "? Sandbox client id: ",
      "? code or URL: ",
    ]);
    for (const line of allOutput(h)) {
      expect(line).not.toContain(APP);
      expect(line).not.toContain(SECRET);
    }
  });

  it("a production variable is not named when its value is not asked for", async () => {
    // --client-id given, sandbox keys set: nothing is asked but the code, nothing named.
    const h = sandboxHarness({
      env: { TRADESMART_CLIENT_ID: "PRODID1", TRADESMART_APP_KEY: APP, TRADESMART_SECRET_KEY: " " },
      answers: { "code or URL": CODE },
    });
    expect(
      await runCli(["login", "--sandbox", "--no-browser", "--client-id", "TEST123"], h.io),
    ).toBe(0);
    expect(h.events).toEqual(["? code or URL: "]);
  });

  it("the production prompts are unchanged and name no sandbox variable", async () => {
    const h = harness({
      env: { TRADESMART_SANDBOX_CLIENT_ID: "SANDID1", TRADESMART_SANDBOX_APP_KEY: SANDBOX_APP },
      answers: {
        "Client id": "TEST123",
        "App key": APP,
        "Secret key": SECRET,
        "code or URL": CODE,
      },
    });
    expect(await runCli(["login", "--no-browser", "--token-file", tokenFile], h.io)).toBe(0);
    expect(h.events).toEqual(["? Client id: ", "? App key: ", "? Secret key: ", "? code or URL: "]);
  });
});
