// A production client and a sandbox client in one process do not mix: each request goes to its own
// host, with its own token. Synthetic values only.
import { MockAgent } from "undici";
import { describe, expect, it } from "vitest";
import { TradeSmart } from "../../src/client.js";
import { ClientConfig, SANDBOX_URLS } from "../../src/config.js";

interface Seen {
  path: string;
  authorization: string;
  body: string;
}

function answer(agent: MockAgent, url: string, seen: Seen[]): void {
  const base = new URL(url);
  agent
    .get(base.origin)
    .intercept({ path: () => true, method: "POST" })
    .reply((opts) => {
      const headers = Object.fromEntries(
        Object.entries(opts.headers as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      seen.push({
        path: opts.path,
        authorization: headers["authorization"] ?? "",
        body:
          typeof opts.body === "string"
            ? opts.body
            : new TextDecoder().decode(opts.body as Uint8Array),
      });
      return { statusCode: 200, data: '{"stat":"Ok","uname":"SYNTHETIC"}' };
    })
    .persist();
}

describe("a production client and a sandbox client", () => {
  it("production_and_sandbox_clients_side_by_side", async () => {
    const productionSeen: Seen[] = [];
    const sandboxSeen: Seen[] = [];
    const agent = new MockAgent();
    agent.disableNetConnect();
    const productionBase = ClientConfig.create().baseUrl;
    answer(agent, productionBase, productionSeen);
    answer(agent, SANDBOX_URLS.baseUrl, sandboxSeen);

    await using production = new TradeSmart("PRODID1", {
      accessToken: "production-token-1",
      httpDispatcher: agent,
    });
    await using sandbox = new TradeSmart("SANDID1", {
      accessToken: "sandbox-token-1",
      config: { environment: "sandbox" },
      httpDispatcher: agent,
    });
    await production.profile();
    await sandbox.profile();

    expect(production.environment).toBe("production");
    expect(sandbox.environment).toBe("sandbox");
    expect(productionSeen).toHaveLength(1);
    expect(sandboxSeen).toHaveLength(1);
    expect(productionSeen[0]?.path.startsWith(new URL(productionBase).pathname)).toBe(true);
    expect(sandboxSeen[0]?.path.startsWith(new URL(SANDBOX_URLS.baseUrl).pathname)).toBe(true);
    expect(productionSeen[0]?.authorization).toBe("Bearer production-token-1");
    expect(sandboxSeen[0]?.authorization).toBe("Bearer sandbox-token-1");
    expect(productionSeen[0]?.body).toContain("PRODID1");
    expect(sandboxSeen[0]?.body).toContain("SANDID1");
  });
});
