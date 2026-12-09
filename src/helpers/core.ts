// Core pure helpers: types, hashing, import parsing, secrets, timeouts, slimming, staleness, owner/client tags.
import { parseStoredTags } from "./tags";

// No "task" type: to-dos and open loops belong in the agent's own tools or a work log, not durable memory.
export const MEMORY_TYPES = ["fact", "preference", "avoid", "decision", "note", "project"] as const;
export const MEMORY_STATUSES = ["active", "proposed", "superseded", "rejected"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export interface ImportItem {
  content: string;
  type?: MemoryType;
  source?: string;
  source_date?: string;
}

/** Normalize text for hashing/dedupe: trim, collapse whitespace, lowercase. */
export function normalizeForHash(s: string): string {
  return s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const contentHash = (s: string) => sha256Hex(normalizeForHash(s));

const BULLET_RE = /^\s*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

/**
 * Split raw text/markdown into candidate memory items.
 * - JSON array of strings or {content,type?} objects is accepted.
 * - If the text contains `---` separator lines, split on those.
 * - Otherwise split on blank-line paragraphs; a paragraph made only of bullet
 *   lines becomes one item per bullet. Standalone markdown headings are dropped.
 */
export function splitImportText(raw: string): ImportItem[] {
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return coerceItems(parsed);
    } catch {
      /* fall through to text handling */
    }
  }
  const blocks = /^\s*---+\s*$/m.test(text) ? text.split(/^\s*---+\s*$/m) : text.split(/\n\s*\n/);
  const out: ImportItem[] = [];
  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() && !/^\s*#{1,6}\s/.test(l)); // drop headings
    if (!lines.length) continue;
    const bullets = lines.filter((l) => BULLET_RE.test(l));
    if (bullets.length === lines.length) {
      for (const l of lines) {
        const c = l.replace(BULLET_RE, "").trim();
        if (c) out.push({ content: c });
      }
    } else {
      const c = lines.map((l) => l.trim()).join(" ").trim();
      if (c) out.push({ content: c });
    }
  }
  return out;
}

export function coerceItems(arr: unknown[]): ImportItem[] {
  const out: ImportItem[] = [];
  for (const x of arr) {
    if (typeof x === "string") {
      if (x.trim()) out.push({ content: x.trim() });
    } else if (x && typeof x === "object" && typeof (x as any).content === "string") {
      const o = x as any;
      if (!o.content.trim()) continue;
      out.push({
        content: o.content.trim(),
        type: isMemoryType(o.type) ? o.type : undefined,
        source: typeof o.source === "string" ? o.source : undefined,
        source_date: typeof o.source_date === "string" ? o.source_date : undefined,
      });
    }
  }
  return out;
}

export const isMemoryType = (t: unknown): t is MemoryType =>
  typeof t === "string" && (MEMORY_TYPES as readonly string[]).includes(t);

/** Order memory types are grouped in when whole areas are returned (and in the Markdown export). */
export const TYPE_ORDER = ["fact", "preference", "avoid", "decision", "project", "note"];

/** A source with each run of the same " (via App)" suffix cut to one: "x (via Cursor) (via Cursor)" -> "x (via Cursor)". */
export function collapseVia(source: string): string {
  return source.replace(/( \(via ([^()]+)\))(?: \(via \2\))+/g, "$1");
}

/**
 * A source tagged with the app that wrote it, once. Agents often pass back the source of a memory they recalled,
 * suffix included, which used to store "(via Claude Code) (via Claude Code)".
 */
export function withClient(source: string | undefined, client: string | undefined): string | undefined {
  if (!client) return source;
  if (!source) return `via ${client}`;
  const s = collapseVia(source.trim());
  return s === `via ${client}` || s.endsWith(`(via ${client})`) ? s : `${s} (via ${client})`;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|live_|test_)?[A-Za-z0-9_-]{16,}/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\b(?:password|passwd|pwd|passcode|pin)\s*(?:is|[:=])\s*\S{4,}/i,
  /\b(?:api[_ -]?key|secret|access[_ -]?token|auth[_ -]?token|token|client[_ -]?secret)\s*(?:is|[:=])\s*["']?[A-Za-z0-9._~+/=-]{12,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i, // credentials in URL
];

/** Heuristic: does this text look like it contains a credential/secret? */
export function looksLikeSecret(s: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(s));
}

/**
 * Limits on memory content and metadata. Content stays within what the embedding model reads (512 tokens, about
 * 2,000 chars), so all of it is searchable by meaning. `source` leaves room for the " (via <client>)" suffix MCP adds.
 */
export const MAX_CONTENT_LEN = 2000;
/** Session dumps (hook/CLI) may be larger than a durable memory; digest extracts short facts. */
export const MAX_SESSION_LEN = 16_384;
export const MAX_SOURCE_LEN = 300;
export const MAX_SOURCE_DATE_LEN = 40;
export const MAX_GUIDE_LEN = 50_000;

/** Provenance labels written by session digest onto staged/promoted rows. */
export const SESSION_PROVENANCES = ["explicit_user", "observed_pattern", "inferred", "tool_result"] as const;
export type SessionProvenance = (typeof SESSION_PROVENANCES)[number];
export const isSessionProvenance = (t: unknown): t is SessionProvenance =>
  typeof t === "string" && (SESSION_PROVENANCES as readonly string[]).includes(t);

/** Checks the metadata stored next to a memory's content: too long, or looks like a secret. */
export function metadataProblem(m: { source?: string | null; source_date?: string | null }): { kind: "invalid" | "secret"; error: string } | null {
  if (m.source && m.source.length > MAX_SOURCE_LEN) return { kind: "invalid", error: `source too long (max ${MAX_SOURCE_LEN} chars)` };
  if (m.source_date && m.source_date.length > MAX_SOURCE_DATE_LEN) return { kind: "invalid", error: `source_date too long (max ${MAX_SOURCE_DATE_LEN} chars)` };
  if ((m.source && looksLikeSecret(m.source)) || (m.source_date && looksLikeSecret(m.source_date)))
    return { kind: "secret", error: "source or source_date looks like a secret/credential; nothing was stored." };
  return null;
}

/** Import limits, the same for MCP `bulk_remember` and `POST /api/bulk`. */
export const MAX_IMPORT_ITEMS = 1000;
export const MAX_IMPORT_TEXT = 400_000;

/** Time limits for Workers AI and Vectorize calls, so a slow service fails fast instead of hanging a request. */
export const AI_TIMEOUT_MS = 15_000;
export const VECTORIZE_TIMEOUT_MS = 10_000;

/** Rejects if `p` hasn't settled within `ms` (the call itself keeps running; its result is ignored). */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Is value (case-insensitive) in a comma-separated allow-list? Used for Access emails and service-token IDs. */
export function listIncludes(value: unknown, allowList: string | undefined): boolean {
  if (typeof value !== "string" || !value.trim() || !allowList) return false;
  const want = value.trim().toLowerCase();
  return allowList.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).includes(want);
}

/** Clamp a numeric query parameter; NaN or missing falls back to the default. */
export function intParam(raw: string | null, def: number, min: number, max: number): number {
  const n = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : def;
}

/**
 * Fill owner placeholders in user-facing text: {owner}, {Owner}, {owner's}, {Owner's}.
 * With no name configured the text reads "the vault owner"; wording elsewhere avoids gendered pronouns.
 */
export function fillOwner(text: string, ownerName?: string): string {
  const name = ownerName?.trim();
  const lower = name || "the vault owner", upper = name || "The vault owner";
  return text
    .replace(/\{owner's\}/g, `${lower}'s`).replace(/\{Owner's\}/g, `${upper}'s`)
    .replace(/\{owner\}/g, lower).replace(/\{Owner\}/g, upper);
}

/** Active project-state memories untouched for this many days are flagged as stale so agents/owner can verify them. */
export const PROJECT_STALE_DAYS = 60;

export function isStaleProject(
  m: { type: string; status: string; updated_at?: string; evergreen?: number | boolean | null },
  nowMs = Date.now(),
  staleDays = PROJECT_STALE_DAYS,
): boolean {
  if (staleDays <= 0 || m.evergreen || m.type !== "project" || m.status !== "active" || !m.updated_at) return false;
  const ts = Date.parse(m.updated_at);
  return Number.isFinite(ts) && nowMs - ts > staleDays * 86_400_000;
}

/** Asymmetric "trauma" check: harmful marks weigh 4x heavier than helpful marks. */
export function isFlaggedHarmful(m: { helpful_count?: number | null; harmful_count?: number | null }): boolean {
  const harmful = Number(m.harmful_count ?? 0);
  const helpful = Number(m.helpful_count ?? 0);
  return harmful > 0 && harmful * 4 > helpful;
}

/**
 * Compact memory record for MCP tool results, to keep agent context small.
 * Drops bookkeeping (content_hash, batch_id, embedding scores, created_at, nulls) and shortens dates.
 * The dashboard API still returns full records.
 */
export function slimMemory(m: {
  id: string; content: string; type: string; status: string; source?: string | null; source_date?: string | null;
  confirmed_at?: string | null; updated_at?: string; supersedes?: string | null; similar_to?: string | null; batch_id?: string | null;
  similar_status?: string | null; score?: number; area?: string | null; tags?: string[] | string | null;
  evergreen?: number | boolean | null; helpful_count?: number | null; harmful_count?: number | null; flagged_reason?: string | null;
}, opts?: { staleDays?: number }): Record<string, unknown> {
  const day = (s?: string | null) => (s ? s.slice(0, 10) : undefined);
  const out: Record<string, unknown> = { id: m.id, type: m.type, status: m.status, content: m.content };
  if (m.area) out.area = m.area;
  const tags = Array.isArray(m.tags) ? m.tags : parseStoredTags(m.tags);
  if (tags.length) out.tags = tags;
  if (m.source) out.source = m.source;
  if (m.source_date) out.source_date = m.source_date;
  if (m.confirmed_at) out.confirmed = day(m.confirmed_at);
  if (m.batch_id) out.imported = true;
  if (m.updated_at) out.updated = day(m.updated_at);
  if (isStaleProject(m, Date.now(), opts?.staleDays ?? PROJECT_STALE_DAYS)) out.stale = true;
  if (isFlaggedHarmful(m)) {
    out.flagged = true;
    if (m.flagged_reason) out.flagged_reason = m.flagged_reason;
  }
  if (m.supersedes) out.supersedes = m.supersedes;
  if (m.similar_to && m.status === "proposed") out.review_with = m.similar_to;
  // Auto mode stores possible conflicts as active; flag them while the other memory is still active too.
  if (m.similar_to && m.status === "active" && m.similar_status === "active") out.may_conflict_with = m.similar_to;
  if (typeof m.score === "number") out.score = Number(m.score.toFixed(3));
  return out;
}

/**
 * The text of a Workers AI chat answer. Some models answer in OpenAI form (`choices`), and Workers AI parses a JSON
 * answer into `response` (`["bookclub"]` arrives as an array), so this prefers the raw message text.
 */
export function chatText(r: unknown): string {
  const o = r as { response?: unknown; choices?: { message?: { content?: unknown } }[] } | null;
  const content = o?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (typeof o?.response === "string") return o.response.trim();
  return o?.response === undefined || o?.response === null ? "" : JSON.stringify(o.response);
}

/** Lowercase kebab-case slug with common domain suffixes stripped ("BookClub.town" -> "bookclub"). */
export function toSlug(s: string): string {
  return s.toLowerCase().trim()
    .replace(/\.(com|net|org|io|ai|app|dev|town|co|xyz)$/, "")
    .replace(/[\s_.]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word match for a kebab-case term in text ("frank-memory" also matches "frank memory"). */
export function matchesTerm(text: string, term: string): boolean {
  return new RegExp(`(?<![a-z0-9])${term.split("-").map(escapeRe).join("[-\\s]?")}(?![a-z0-9])`, "i").test(text);
}
