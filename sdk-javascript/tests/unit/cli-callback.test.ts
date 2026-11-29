// The loopback callback server on its own: who may deliver a code, when it is handed over, and
// what the terminal is told about a refused request.
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { hostAllowed, startCallbackServer, type CallbackServer } from "../../src/cli/callback.js";

function freePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, host, () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => {
        resolve(port);
      });
    });
  });
}

/** One raw HTTP/1.1 GET with exactly `headers`; the whole response text. */
function raw(port: number, target: string, headers: string[], host = "127.0.0.1"): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host, () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\n${[...headers, "Connection: close"].join("\r\n")}\r\n\r\n`,
      );
    });
    let text = "";
    socket.on("data", (c: Buffer) => (text += c.toString()));
    socket.on("close", () => {
      resolve(text);
    });
    socket.on("error", reject);
  });
}

const statusOf = (reply: string): number => Number(/^HTTP\/1\.1 (\d{3}) /.exec(reply)?.[1] ?? 0);

const NAVIGATE = ["Sec-Fetch-Mode: navigate", "Sec-Fetch-Dest: document"];

const open: CallbackServer[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

async function serve(
  host = "127.0.0.1",
): Promise<{ server: CallbackServer; port: number; lines: string[] }> {
  const port = await freePort(host);
  const lines: string[] = [];
  const server = await startCallbackServer(host, port, (line) => lines.push(line));
  open.push(server);
  return { server, port, lines };
}

describe("handing the code over", () => {
  // Whether Node calls the `end` callback of a reply whose connection was reset differs between
  // versions (Node 22 and 26), and a reply queued behind a pipelined one is never written at all.
  // Either way the claimed code must be handed over at once, not after the whole wait.
  // Skipped on Windows only: there an RST discards the request the server has not read yet, so no
  // code is ever claimed and the scenario cannot be produced. The hand-over path itself does not
  // depend on the OS and runs on Linux and macOS.
  it.skipIf(process.platform === "win32").each([
    ["alone", ""],
    ["behind a pipelined request", "GET /other HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"],
  ])(
    "a callback reset before its reply is written still hands the code over at once (%s)",
    async (_name, before) => {
      const { server, port } = await serve();
      const socket = net.connect(port, "127.0.0.1");
      socket.on("error", () => undefined);
      await new Promise((resolve) => socket.once("connect", resolve));
      socket.write(`${before}GET /callback?code=junk HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      socket.resetAndDestroy();
      const started = Date.now();
      // The wait is far longer than the bound below: a hand-over only at the timeout fails.
      expect(await server.waitForCode(10_000)).toBe("junk");
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );
});

describe("who may deliver a code", () => {
  it("a no-cors or image request (a sub-resource of a web page) gets 400 and claims nothing", async () => {
    const { server, port } = await serve();
    const host = `Host: 127.0.0.1:${String(port)}`;
    const noCors = await raw(port, "/callback?code=spoil1", [host, "Sec-Fetch-Mode: no-cors"]);
    const image = await raw(port, "/callback?code=spoil2", [host, "Sec-Fetch-Dest: image"]);
    const cors = await raw(port, "/callback?code=spoil3", [
      host,
      "Sec-Fetch-Mode: cors",
      "Sec-Fetch-Dest: empty",
    ]);
    expect([noCors, image, cors].map(statusOf)).toEqual([400, 400, 400]);
    const real = await raw(port, "/callback?code=real", [host, ...NAVIGATE]);
    expect(statusOf(real)).toBe(200);
    expect(await server.waitForCode(5_000)).toBe("real");
  });

  it("a Host other than the loopback names or the listen address gets 400 and claims nothing", async () => {
    const { server, port } = await serve();
    const evil = await raw(port, "/callback?code=spoil", ["Host: evil.example:8080", ...NAVIGATE]);
    const bad = await raw(port, "/callback?code=spoil", ["Host: a b", ...NAVIGATE]);
    expect([evil, bad].map(statusOf)).toEqual([400, 400]);
    expect(evil).not.toContain("spoil");
    expect(evil).not.toContain("evil.example");
    const real = await raw(port, "/callback?code=real", [`Host: localhost:${String(port)}`]);
    expect(statusOf(real)).toBe(200);
    expect(await server.waitForCode(5_000)).toBe("real");
  });

  it.each([
    ["127.0.0.1:8080 without Sec-Fetch headers (the Docker login)", "127.0.0.1:8080", []],
    ["localhost:8080 without Sec-Fetch headers", "localhost:8080", []],
    ["LOCALHOST", "LOCALHOST", []],
    ["[::1]:8080", "[::1]:8080", NAVIGATE],
    ["127.0.0.1 with navigate/document", "127.0.0.1", NAVIGATE],
  ])("Host %s is accepted", async (_name, hostHeader, extra) => {
    const { server, port } = await serve();
    const reply = await raw(port, "/callback?code=ok", [`Host: ${hostHeader}`, ...extra]);
    expect(statusOf(reply)).toBe(200);
    expect(await server.waitForCode(5_000)).toBe("ok");
  });

  it.runIf(process.platform === "linux")(
    "the --listen-host address is accepted as a Host, any port",
    async () => {
      const { server, port } = await serve("127.0.0.2");
      const other = await raw(port, "/callback?code=x", ["Host: 127.0.0.3:8080"], "127.0.0.2");
      expect(statusOf(other)).toBe(400);
      const reply = await raw(port, "/callback?code=ok", ["Host: 127.0.0.2:9999"], "127.0.0.2");
      expect(statusOf(reply)).toBe(200);
      expect(await server.waitForCode(5_000)).toBe("ok");
    },
  );

  // The test run cannot bind 0.0.0.0 (tests/setup/network-block.ts), so the Docker login's rule is
  // checked on the Host test itself: the browser on the host opens http://127.0.0.1:8080/callback,
  // which the published port carries into the container's 0.0.0.0 listener.
  it("the Docker login (--listen-host 0.0.0.0) accepts the browser's loopback Host", () => {
    for (const header of ["127.0.0.1:8080", "localhost:8080", "127.0.0.1", "[::1]:8080"]) {
      expect(hostAllowed(header, "0.0.0.0"), header).toBe(true);
    }
    expect(hostAllowed("evil.example:8080", "0.0.0.0")).toBe(false);
    expect(hostAllowed(undefined, "0.0.0.0")).toBe(false);
    expect(hostAllowed("", "127.0.0.1")).toBe(false);
  });
});

describe("telling the terminal about a refused request", () => {
  it("a foreign Host prints one line, once, without the Host value or the code", async () => {
    const { port, lines } = await serve();
    await raw(port, "/callback?code=spoil1", ["Host: lan-name.example:8080", ...NAVIGATE]);
    await raw(port, "/callback?code=spoil2", ["Host: lan-name.example:8080", ...NAVIGATE]);
    expect(lines).toEqual([
      "Refused a callback request with an unexpected Host header; the redirect URL must use " +
        "127.0.0.1 or localhost.",
    ]);
    expect(lines.join("\n")).not.toMatch(/lan-name|spoil/);
  });

  it("a request that is not a page load prints its own line, once, without the code", async () => {
    const { port, lines } = await serve();
    const host = `Host: 127.0.0.1:${String(port)}`;
    await raw(port, "/callback?code=spoil1", [host, "Sec-Fetch-Mode: no-cors"]);
    await raw(port, "/callback?code=spoil2", [host, "Sec-Fetch-Dest: image"]);
    await raw(port, "/callback?code=spoil3", ["Host: other.example", ...NAVIGATE]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "Refused a callback request that the browser did not make as a page load (an image, " +
        "script or fetch of a web page); the code must arrive through the browser's address bar.",
    );
    expect(lines[1]).toContain("unexpected Host header");
    expect(lines.join("\n")).not.toMatch(/spoil|other\.example/);
  });

  it("an accepted callback prints nothing", async () => {
    const { server, port, lines } = await serve();
    await raw(port, "/callback?code=real", [`Host: 127.0.0.1:${String(port)}`, ...NAVIGATE]);
    expect(await server.waitForCode(5_000)).toBe("real");
    expect(lines).toEqual([]);
  });
});
