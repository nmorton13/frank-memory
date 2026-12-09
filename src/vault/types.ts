import { parseStoredTags, type MemoryStatus, type MemoryType } from "../helpers";

export const EMBED_MODEL = "@cf/baai/bge-base-en-v1.5";
export const EMBED_DIMS = 768;
/** Settings that describe this instance's schedule rather than the vault, so backups leave them out. */
export const LOCAL_SETTINGS = ["next_cleanup_at"];

export interface Memory {
  id: string; content: string; type: MemoryType; status: MemoryStatus;
  supersedes: string | null; source: string | null; content_hash: string;
  batch_id: string | null; source_date: string | null; confirmed_at: string | null;
  created_at: string; updated_at: string;
  /** Set by bulk import when this item closely resembles an existing memory; the pair is reviewed together. */
  similar_to: string | null; similar_content: string | null; similar_status: string | null;
  /** The project or area the memory belongs to (null = general); see pickArea. */
  area: string | null; area_source: string | null; area_hint: string | null;
  /** Outcome feedback counters (harmful weighs 4x heavier than helpful) and evergreen flag. */
  helpful_count: number; harmful_count: number; flagged_reason: string | null; evergreen: number;
  /** Lightweight cross-area entity/topic tags (normalized kebab-case). */
  tags?: string[];
  /** Session-digest provenance (null for ordinary writes). */
  provenance?: string | null;
  /** How often a staged candidate was seen before promotion (null for ordinary writes). */
  seen_count?: number | null;
}
export interface RecallWhy {
  bucket: "search" | "area" | "area_prefs" | "general" | "general_prefs";
  matched?: ("semantic" | "keyword" | "tag")[];
  similarity?: number;
  keyword?: number;
  relevance?: number;
  harmful_penalty?: number;
  mmr?: boolean;
  est_tokens: number;
}
export interface RecallHit extends Memory {
  score: number; matched: ("semantic" | "keyword" | "tag")[]; similarity?: number; keyword?: number; relevance?: number;
  harmful_penalty?: number; why?: RecallWhy;
}
export interface ListFilters { type?: string; status?: string; batch_id?: string; q?: string; area?: string; tag?: string; conflicts?: boolean; stale?: boolean; flagged?: boolean }

export const COLS = "id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, area, area_source, area_hint, helpful_count, harmful_count, flagged_reason, evergreen, tags, provenance, seen_count, " +
  "(SELECT s.content FROM memories s WHERE s.id = memories.similar_to) AS similar_content, " +
  "(SELECT s.status FROM memories s WHERE s.id = memories.similar_to) AS similar_status";

/** Vectorize ingestion is async (can take minutes); rows written within this window are also scored locally. */
export const FRESH_WINDOW_MS = 30 * 60_000;
/** Most memories one forget-by-phrase call deletes. */
export const FORGET_PAGE = 50;
/** Case-insensitive substring match. Not LIKE: Durable Object SQLite caps LIKE patterns at 50 bytes. */
export const PHRASE_MATCH = "instr(lower(content), lower(?)) > 0";
export const CLEANUP_EVERY_MS = 24 * 60 * 60_000;
/** Most queued index jobs one sync pass handles; the alarm picks up the rest. */
export const INDEX_BATCH = 100;
/** Retry backoff for failed index jobs: 1, 2, 4 … minutes, capped at an hour. */
export const indexRetryMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(attempts - 1, 0), 60 * 60_000);
/** Background area-labeling jobs per alarm, and attempts before one is given up (the memory stays general). */
export const AREA_JOB_BATCH = 10, AREA_JOB_MAX_ATTEMPTS = 5;
/** Background entity-tagging jobs per alarm, attempts before giving up, and max 1-hop tag candidates for recall. */
export const TAG_JOB_BATCH = 10, TAG_JOB_MAX_ATTEMPTS = 5, TAG_EXPANSION_MAX = 10;
/** Background merge checks per alarm, and attempts before one is given up (both memories stay). */
export const MERGE_JOB_BATCH = 5, MERGE_JOB_MAX_ATTEMPTS = 5, MERGE_MAX_WAIT_MS = 24 * 60 * 60_000;
/** Session digest jobs per alarm, and attempts before giving up on a raw session dump. */
export const SESSION_DIGEST_BATCH = 3, SESSION_DIGEST_MAX_ATTEMPTS = 5;
/** Memories the owner confirmed, edited or placed in an area are never merged automatically. */
export const UNTOUCHED = `confirmed_at IS NULL AND coalesce(area_source, '') != 'owner'
  AND NOT EXISTS (SELECT 1 FROM audit u WHERE u.memory_id = memories.id AND u.action = 'update' AND u.actor = 'ui')`;

export type MergeRow = {
  id: string; content: string; type: string; area: string | null; source_date: string | null; created_at: string;
  supersedes: string | null; content_hash: string; embedded_hash: string | null; embedding: ArrayBuffer | null;
};

export const now = () => new Date().toISOString();
export const newId = (p = "mem") => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

export function hydrateMemory(r: Record<string, unknown> | undefined): Memory | null {
  if (!r) return null;
  return { ...(r as unknown as Memory), tags: parseStoredTags(r.tags) };
}

export function getSetting(sql: SqlStorage, key: string): string | null {
  const r = sql.exec(`SELECT value FROM settings WHERE key = ?`, key).toArray()[0];
  return r ? (r.value as string) : null;
}

export function setSetting(sql: SqlStorage, key: string, value: string) {
  sql.exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
}

export function audit(sql: SqlStorage, action: string, memoryId: string | null, actor = "system", details?: unknown) {
  sql.exec(
    `INSERT INTO audit(action, memory_id, actor, details, timestamp) VALUES (?, ?, ?, ?, ?)`,
    action, memoryId, actor, details === undefined ? null : JSON.stringify(details), now(),
  );
}

export function getMemory(sql: SqlStorage, id: string): Memory | null {
  return hydrateMemory(sql.exec(`SELECT ${COLS} FROM memories WHERE id = ?`, id).toArray()[0]);
}

export function isExcluded(sql: SqlStorage, hash: string): boolean {
  return sql.exec(`SELECT 1 FROM exclusions WHERE pattern_hash = ? LIMIT 1`, hash).toArray().length > 0;
}

export function findByHash(sql: SqlStorage, hash: string): Memory | null {
  // Copies can exist (a restated fact next to its superseded original), so prefer the current one.
  return hydrateMemory(sql.exec(`SELECT ${COLS} FROM memories WHERE content_hash = ? AND status != 'rejected'
    ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END LIMIT 1`, hash).toArray()[0]);
}
