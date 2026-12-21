// compose.yaml: the `login` service passes the environment switch and the sandbox login values
// into its container (the container sees only what compose passes), and only that service: the
// test and live services never see `TRADESMART_ENVIRONMENT`. A service's own `environment:` list
// replaces a shared one, so the login service repeats every shared name.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sdkFile } from "../helpers/repo-files.js";

const text = readFileSync(sdkFile("compose.yaml"), "utf8");
const lines = text.split(/\r?\n/);

/** The `- NAME` items of the list that starts on the line after `header` (by exact text); comment lines are skipped. */
function listAfter(header: string, from = 0): string[] {
  const start = lines.indexOf(header, from);
  expect(start, header).toBeGreaterThanOrEqual(0);
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#/.test(line)) continue;
    const match = /^\s+- ([A-Z0-9_]+)$/.exec(line);
    if (match === null) break;
    items.push(match[1] as string);
  }
  return items;
}

/** The lines of the service `name` (from `  name:` to the next service or top-level key). */
function service(name: string): { start: number; body: string[] } {
  const start = lines.indexOf(`  ${name}:`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && /^ {0,2}[A-Za-z0-9_-]+:/.test(line));
  return { start, body: lines.slice(start + 1, end < 0 ? undefined : end) };
}

const SWITCH = [
  "TRADESMART_ENVIRONMENT",
  "TRADESMART_SANDBOX_CLIENT_ID",
  "TRADESMART_SANDBOX_APP_KEY",
  "TRADESMART_SANDBOX_SECRET_KEY",
  "TRADESMART_SANDBOX_ACCESS_TOKEN",
];

describe("compose.yaml", () => {
  const shared = listAfter("x-live-env: &live-env");

  it("the login service passes every shared name plus the switch and the sandbox values", () => {
    // The last shared name: the whole list was read, not only the part before a comment.
    expect(shared).toContain("TRADESMART_TOKEN_FILE");
    const login = service("login");
    const at = lines.indexOf("    environment:", login.start);
    expect(at).toBeGreaterThan(login.start);
    const names = listAfter("    environment:", login.start);
    for (const name of [...shared, ...SWITCH]) expect(names).toContain(name);
    // A token-file variable names a path inside the container: the sandbox one is not passed.
    expect(names).not.toContain("TRADESMART_SANDBOX_TOKEN_FILE");
  });

  it("no other service and no shared list carries the switch or the sandbox values", () => {
    for (const name of [...SWITCH, "TRADESMART_SANDBOX_TOKEN_FILE"]) {
      expect(shared).not.toContain(name);
    }
    for (const name of ["dev", "node22", "node24"]) {
      const body = service(name).body.join("\n");
      for (const variable of SWITCH) expect(body).not.toContain(variable);
    }
  });
});
