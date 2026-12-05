#!/usr/bin/env node
/**
 * Thin zero-dep frank-memory CLI for hooks and scripts.
 *
 * Env:
 *   FM_URL                 vault base URL (required)
 *   CF_ACCESS_CLIENT_ID    Access service token client id
 *   CF_ACCESS_CLIENT_SECRET Access service token secret
 *
 * Commands (all support --json: { ok, data?, error? }):
 *   fm recall <query> [...]
 *   fm remember <content> [--type fact] [--source …]
 *   fm session -            read stdin → POST /api/sessions
 *   fm doctor
 *
 * Exit non-zero on usage errors and on network/HTTP/API failure (with or without --json).
 * The SessionEnd hook stays fail-open via `|| true` around this CLI.
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const jsonMode = args.includes("--json");
const argv = args.filter((a) => a !== "--json");

function out(payload, code = 0) {
  if (jsonMode) {
    process.stdout.write(JSON.stringify(payload) + "\n");
  } else if (payload.ok === false) {
    process.stderr.write((payload.error || "error") + "\n");
  } else if (payload.data !== undefined) {
    const d = payload.data;
    process.stdout.write((typeof d === "string" ? d : JSON.stringify(d, null, 2)) + "\n");
  } else {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  }
  process.exit(code);
}

function usage(msg) {
  out({
    ok: false,
    error: (msg ? msg + "\n" : "") +
      "Usage: fm [--json] recall <query> | remember <content> [--type t] [--source s] | session - | doctor",
  }, 1);
}

function accessHeaders() {
  const id = process.env.CF_ACCESS_CLIENT_ID || "";
  const secret = process.env.CF_ACCESS_CLIENT_SECRET || "";
  const h = { "content-type": "application/json", accept: "application/json" };
  if (id && secret) {
    h["CF-Access-Client-Id"] = id;
    h["CF-Access-Client-Secret"] = secret;
  }
  return h;
}

function baseUrl() {
  const u = (process.env.FM_URL || "").trim().replace(/\/+$/, "");
  if (!u) usage("set FM_URL to the vault origin, e.g. https://memory.example.com");
  return u;
}

async function api(method, path, body) {
  const url = baseUrl() + path;
  try {
    const res = await fetch(url, {
      method,
      headers: accessHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, error: `Unexpected redirect (HTTP ${res.status}) — check Cloudflare Access service token`, status: res.status };
    }
    const text = await res.text();
    const isJson = (res.headers.get("content-type") || "").includes("json");
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok) {
      return { ok: false, error: (data && data.error) || `HTTP ${res.status}`, data: data ?? { raw: text }, status: res.status };
    }
    if (!isJson || data === null) {
      return { ok: false, error: "Expected JSON response (check Cloudflare Access / FM_URL)", status: res.status };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function flag(name) {
  const i = argv.indexOf(name);
  if (i === -1 || i + 1 >= argv.length) return undefined;
  return argv[i + 1];
}

async function main() {
  const cmd = argv[0];
  if (!cmd) usage();

  if (cmd === "doctor") {
    const r = await api("GET", "/api/doctor");
    if (!r.ok) out(r, 1);
    out({ ok: true, data: r.data }, r.data?.ok === false ? 1 : 0);
  }

  if (cmd === "recall") {
    let query = "";
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--type" || argv[i] === "--limit" || argv[i] === "--area") { i++; continue; }
      query += (query ? " " : "") + argv[i];
    }
    query = query.trim();
    if (!query) usage("recall needs a query");
    const params = new URLSearchParams({ q: query });
    const type = flag("--type");
    const limit = flag("--limit");
    const area = flag("--area");
    if (type) params.set("type", type);
    if (limit) params.set("limit", limit);
    if (area) params.set("area", area);
    const r = await api("GET", "/api/recall?" + params.toString());
    if (!r.ok) out(r, 1);
    out({ ok: true, data: r.data });
  }

  if (cmd === "remember") {
    let content = "";
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--type" || argv[i] === "--source" || argv[i] === "--source-date") { i++; continue; }
      content += (content ? " " : "") + argv[i];
    }
    content = content.trim();
    if (!content) usage("remember needs content");
    const body = { content };
    const type = flag("--type");
    const source = flag("--source");
    const source_date = flag("--source-date");
    if (type) body.type = type;
    if (source) body.source = source;
    if (source_date) body.source_date = source_date;
    const r = await api("POST", "/api/memories", body);
    if (!r.ok) out(r, 1);
    out({ ok: !!r.data?.ok, data: r.data, error: r.data?.error }, r.data?.ok ? 0 : 1);
  }

  if (cmd === "session") {
    if (argv[1] !== "-") usage("session reads stdin: fm session -");
    let content = "";
    try {
      content = readFileSync(0, "utf8");
    } catch (e) {
      out({ ok: false, error: e.message || String(e) }, 1);
    }
    content = content.trim();
    if (!content) out({ ok: false, error: "empty stdin" }, 1);
    const source = flag("--source") || "fm session";
    const r = await api("POST", "/api/sessions", { content, source });
    if (!r.ok) out(r, 1);
    out({ ok: !!r.data?.ok, data: r.data, error: r.data?.error }, r.data?.ok ? 0 : 1);
  }

  usage(`unknown command: ${cmd}`);
}

main().catch((e) => out({ ok: false, error: e.message || String(e) }, 1));
