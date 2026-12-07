import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...testFiles(path));
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("tests do not return early on a failed result", () => {
  it("rejects a bare return after !ok", () => {
    const pattern = /if\s*\(\s*![^)\n]{0,200}\.ok\)\s*return\s*;/g;
    const hits: string[] = [];
    for (const file of testFiles(join(ROOT, "test"))) {
      if (file.endsWith("no-silent-ok-return.test.ts")) continue;
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(0, match.index).split("\n").length;
        hits.push(`${file.slice(ROOT.length)}:${line}`);
      }
    }
    expect(hits, "Use assertOk(result) from test/support/assert-ok.ts. A bare return after !ok skips the rest of the test and Vitest marks it passed. assertOk throws and narrows { ok: true }.").toEqual([]);
  });

  it("rejects expect(result.ok && field).toBe(false)", () => {
    const pattern = /expect\([^)\n]*\.ok &&[^)\n]*\)\.toBe\(false\)/g;
    const hits: string[] = [];
    for (const file of testFiles(join(ROOT, "test"))) {
      if (file.endsWith("no-silent-ok-return.test.ts")) continue;
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(0, match.index).split("\n").length;
        hits.push(`${file.slice(ROOT.length)}:${line}`);
      }
    }
    expect(hits, "assertOk(result) first, then expect the field on its own. expect(result.ok && field).toBe(false) passes when result.ok is false, so a failed call looks like the field was false.").toEqual([]);
  });
});
