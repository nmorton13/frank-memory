// Tests for the local off-Cloudflare backup scripts: scripts/backup.sh (download + validation)
// and scripts/prune-backups.sh (retention window). They run the real scripts against a local mock
// vault server, so nothing here touches a real deployment.
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;
const backupScript = join(root, "scripts/backup.sh");
const pruneScript = join(root, "scripts/prune-backups.sh");

// Async spawn, not spawnSync: the mock server lives in this process, and a synchronous
// child would block the event loop the server needs in order to answer.
const run = async (script: string, args: string[], env: Record<string, string> = {}) => {
  const child = spawn("bash", [script, ...args], {
    env: { ...process.env, CF_ACCESS_CLIENT_ID: "test-client-id", CF_ACCESS_CLIENT_SECRET: "test-client-secret", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const status = await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 0)));
  return { status, stdout, stderr };
};

// A minimal but complete backup file, matching the shape scripts/backup.sh validates.
const backupFixture = {
  format: "frank-memory-backup",
  exported_at: "2026-12-07T00:00:00Z",
  memories: [{ id: "m1", content: "Sam likes figs", type: "fact", status: "active" }],
  exclusions: [{ pattern: "old" }],
  batches: [{ batch_id: "b1" }],
  guide: { version: 1, content: "# guide" },
};

let server: Server;
let baseUrl: string;
let requested: { url: string; headers: Record<string, unknown> }[] = [];
let mode: "json" | "html" = "json";

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? "";
    requested.push({ url, headers: req.headers });
    if (mode === "html" || url.startsWith("/not-json")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><title>Access</title><p>Authentication required</p></html>");
      return;
    }
    if (url.includes("denied")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad token" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(backupFixture));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server.closeAllConnections?.();
  server.close();
});

describe("backup scripts (bash syntax)", () => {
  it("pass bash -n", () => {
    for (const script of [backupScript, pruneScript]) {
      const r = spawnSync("bash", ["-n", script], { encoding: "utf8" });
      expect(r.status, `${script}: ${r.stderr}`).toBe(0);
    }
  });
});

describe("backup script (download and validation)", () => {
  it("downloads, validates and saves a complete backup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: baseUrl });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/backup: 1 memories, 1 exclusions, 1 batches, guide v1, made 2026-12-07T00:00:00Z/);
      const files = readdirSync(dir).filter((f) => f.startsWith("frank-memory-backup-") && f.endsWith(".json"));
      expect(files).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, files[0]), "utf8"))).toEqual(backupFixture);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requests the plain endpoint by default and sends the access headers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: baseUrl });
      expect(r.status, r.stderr).toBe(0);
      expect(requested.at(-1)!.url).toBe("/api/backup");
      expect(requested.at(-1)!.headers["cf-access-client-id"]).toBe("test-client-id");
      expect(requested.at(-1)!.headers["cf-access-client-secret"]).toBe("test-client-secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FM_INCLUDE_EMBEDDINGS=0 asks the API for a backup without embeddings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: baseUrl, FM_INCLUDE_EMBEDDINGS: "0" });
      expect(r.status, r.stderr).toBe(0);
      expect(requested.at(-1)!.url).toBe("/api/backup?embeddings=0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails and leaves nothing behind when the response is an Access login page", async () => {
    mode = "html";
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: baseUrl });
      expect(r.status).not.toBe(0);
      // The script reports the failure without echoing the response body.
      expect(r.stderr + r.stdout).toMatch(/not valid JSON/);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      mode = "json";
    }
  });

  it("fails when the response is not valid JSON, even with status 200", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: `${baseUrl}/not-json` });
      expect(r.status).not.toBe(0);
      expect(r.stderr + r.stdout).toMatch(/not valid JSON/);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the vault denies the request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: `${baseUrl}/denied` });
      expect(r.status).not.toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the output path is not a directory", async () => {
    const r = await run(backupScript, [join(tmpdir(), "does-not", "dir")], { FM_URL: baseUrl });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not a directory/);
  });

  it("fails early when the vault origin is not configured", async () => {
    const r = await run(backupScript, [], { FM_URL: "" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/FM_URL/);
  });

  it("never prints the access secret in its output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-backup-"));
    try {
      const r = await run(backupScript, [dir], { FM_URL: baseUrl, CF_ACCESS_CLIENT_SECRET: "s3kr3t-value" });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout + r.stderr).not.toContain("s3kr3t-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("prune script", () => {
  const day = 24 * 3600 * 1000;
  const stamp = (d: Date) => `${d.toISOString().slice(0, 19).replace(/:/g, "")}Z`;
  const backupName = (d: Date, ext = ".json") => `frank-memory-backup-${stamp(d)}${ext}`;

  it("deletes backups whose filename timestamp is past the window, even when the mtime is fresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const old = new Date(Date.now() - 40 * day);
      for (const ext of [".json", ".json.gz", ".json.enc"]) writeFileSync(join(dir, backupName(old, ext)), "{}");
      const fresh = backupName(new Date());
      writeFileSync(join(dir, fresh), "{}");
      writeFileSync(join(dir, "important-notes.md"), "keep me");
      const r = await run(pruneScript, [dir, "30"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/removed 3 file\(s\) older than 30 day\(s\)/);
      expect(readdirSync(dir).sort()).toEqual([fresh, "important-notes.md"].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps backups whose filename timestamp is inside the window, even with an old mtime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const fresh = backupName(new Date());
      writeFileSync(join(dir, fresh), "{}");
      utimesSync(join(dir, fresh), new Date(Date.now() - 40 * day), new Date(Date.now() - 40 * day));
      const r = await run(pruneScript, [dir, "30"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/removed 0 file\(s\)/);
      expect(existsSync(join(dir, fresh))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never touches files that are not backups", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const old = new Date(Date.now() - 40 * day);
      for (const f of ["important-notes.md", "frank-memory-backup-notes.txt", "backup-2020-01-01.json"]) {
        writeFileSync(join(dir, f), "keep me");
        utimesSync(join(dir, f), old, old);
      }
      const r = await run(pruneScript, [dir, "30"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/removed 0 file\(s\)/);
      expect(readdirSync(dir).sort()).toEqual(["backup-2020-01-01.json", "frank-memory-backup-notes.txt", "important-notes.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves files inside subdirectories alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const old = new Date(Date.now() - 40 * day);
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "nested", backupName(old)), "{}");
      const r = await run(pruneScript, [dir, "30"]);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(dir, "nested", backupName(old)))).toBe(true);
      expect(r.stdout).toMatch(/removed 0 file\(s\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a non-numeric retention window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const r = await run(pruneScript, [dir, "abc"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/positive integer/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a retention window of 0 so the newly created backup is never deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const fresh = backupName(new Date());
      writeFileSync(join(dir, fresh), "{}");
      const r = await run(pruneScript, [dir, "0"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/at least 1/);
      expect(existsSync(join(dir, fresh))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the directory does not exist", async () => {
    const r = await run(pruneScript, [join(tmpdir(), "does-not", "dir"), "30"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not a directory/);
  });

  it("succeeds when there is nothing to prune", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-prune-"));
    try {
      const r = await run(pruneScript, [dir, "30"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/removed 0 file\(s\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
