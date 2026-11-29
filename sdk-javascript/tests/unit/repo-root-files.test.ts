// The repository files of `repo-root/` live there in the monorepo, and at the repository root in
// the exported JavaScript repository (the export places them there and leaves the folder out).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SDK_DIR, sdkFile } from "../helpers/repo-files.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "tradesmart-repo-files-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A repository with `sdk-javascript/` and the given files (paths relative to the repository). */
function repo(name: string, files: Record<string, string>): string {
  const root = path.join(tmp, name);
  mkdirSync(path.join(root, "sdk-javascript"), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return path.join(root, "sdk-javascript");
}

describe("sdkFile", () => {
  it("reads a repo-root file from the folder in the monorepo", () => {
    const sdk = repo("monorepo", {
      "sdk-javascript/repo-root/README.md": "folder\n",
      "README.md": "monorepo root\n",
    });
    expect(readFileSync(sdkFile("repo-root/README.md", sdk), "utf8")).toBe("folder\n");
  });

  it("reads it from the repository root in the exported repository", () => {
    const sdk = repo("export", { "README.md": "export root\n", "docs/README.md": "docs\n" });
    expect(readFileSync(sdkFile("repo-root/README.md", sdk), "utf8")).toBe("export root\n");
    expect(readFileSync(sdkFile("repo-root/docs/README.md", sdk), "utf8")).toBe("docs\n");
  });

  it("never falls back to the root while the folder exists, and never skips a missing file", () => {
    const monorepo = repo("monorepo-missing", {
      "sdk-javascript/repo-root/CONTRIBUTING.md": "x\n",
      "README.md": "monorepo root\n",
    });
    expect(() => readFileSync(sdkFile("repo-root/README.md", monorepo), "utf8")).toThrow(/ENOENT/);
    const exported = repo("export-missing", {});
    expect(() => readFileSync(sdkFile("repo-root/README.md", exported), "utf8")).toThrow(/ENOENT/);
  });

  it("leaves every other path inside the SDK folder", () => {
    const sdk = repo("plain", {});
    expect(sdkFile("docs/README.md", sdk)).toBe(path.join(sdk, "docs", "README.md"));
    expect(sdkFile("README.md")).toBe(path.join(SDK_DIR, "README.md"));
  });

  it("knows this checkout's SDK folder", () => {
    expect(readFileSync(path.join(SDK_DIR, "package.json"), "utf8")).toContain(
      '"name": "tradesmart"',
    );
  });
});
