// Unified background job queue (index, area, merge, tag, session_digest) backed by a single SQLite `jobs` table.
import { indexRetryMs, now } from "./types";

export type JobKind = "index" | "area" | "merge" | "tag" | "session_digest";

export interface JobRow {
  target_id: string;
  seq: number;
  reembed: number;
  content_hash: string | null;
  attempts: number;
  next_at: string;
  last_error: string | null;
}

export function enqueueIndexJobs(sql: SqlStorage, ids: string[], reembed = false) {
  const t = now();
  for (const id of new Set(ids)) {
    sql.exec(
      `INSERT INTO jobs(kind, target_id, seq, reembed, attempts, next_at) VALUES ('index', ?, 1, ?, 0, ?)
       ON CONFLICT(kind, target_id) DO UPDATE SET seq = seq + 1, reembed = max(reembed, excluded.reembed),
         attempts = 0, next_at = excluded.next_at, last_error = NULL`,
      id, reembed ? 1 : 0, t,
    );
  }
}

export function enqueueHashJob(
  sql: SqlStorage,
  kind: Exclude<JobKind, "index">,
  targetId: string,
  contentHash: string,
  onlyIfHashChanged = false,
) {
  const where = onlyIfHashChanged ? " WHERE jobs.content_hash IS NOT excluded.content_hash" : "";
  sql.exec(
    `INSERT INTO jobs(kind, target_id, content_hash, attempts, next_at) VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(kind, target_id) DO UPDATE SET content_hash = excluded.content_hash, attempts = 0,
       next_at = excluded.next_at, last_error = NULL${where}`,
    kind, targetId, contentHash, now(),
  );
}

export function dueJobs(sql: SqlStorage, kind: JobKind, limit: number): JobRow[] {
  return sql.exec(
    `SELECT target_id, seq, reembed, content_hash, attempts, next_at, last_error
     FROM jobs WHERE kind = ? AND next_at <= ? ORDER BY next_at LIMIT ?`,
    kind, now(), limit,
  ).toArray() as unknown as JobRow[];
}

export function deleteJob(
  sql: SqlStorage,
  kind: JobKind,
  targetId: string,
  opts: { seq?: number; contentHash?: string } = {},
) {
  if (opts.seq !== undefined) {
    sql.exec(`DELETE FROM jobs WHERE kind = ? AND target_id = ? AND seq = ?`, kind, targetId, opts.seq);
  } else if (opts.contentHash !== undefined) {
    sql.exec(`DELETE FROM jobs WHERE kind = ? AND target_id = ? AND content_hash = ?`, kind, targetId, opts.contentHash);
  } else {
    sql.exec(`DELETE FROM jobs WHERE kind = ? AND target_id = ?`, kind, targetId);
  }
}

export function failJob(
  sql: SqlStorage,
  kind: JobKind,
  targetId: string,
  nextAttempts: number,
  error: string,
  opts: { seq?: number; maxAttempts?: number } = {},
): { gaveUp: boolean } {
  if (opts.maxAttempts !== undefined && nextAttempts >= opts.maxAttempts) {
    deleteJob(sql, kind, targetId, { seq: opts.seq });
    return { gaveUp: true };
  }
  const nextAt = new Date(Date.now() + indexRetryMs(nextAttempts)).toISOString();
  if (opts.seq !== undefined) {
    sql.exec(
      `UPDATE jobs SET attempts = ?, next_at = ?, last_error = ? WHERE kind = ? AND target_id = ? AND seq = ?`,
      nextAttempts, nextAt, error, kind, targetId, opts.seq,
    );
  } else {
    sql.exec(
      `UPDATE jobs SET attempts = ?, next_at = ?, last_error = ? WHERE kind = ? AND target_id = ?`,
      nextAttempts, nextAt, error, kind, targetId,
    );
  }
  return { gaveUp: false };
}

export function deferJob(sql: SqlStorage, kind: JobKind, targetId: string, delayMs: number, reason: string) {
  sql.exec(
    `UPDATE jobs SET next_at = ?, last_error = ? WHERE kind = ? AND target_id = ?`,
    new Date(Date.now() + delayMs).toISOString(), reason, kind, targetId,
  );
}

export function hasJob(sql: SqlStorage, kind: JobKind, targetId?: string): boolean {
  if (targetId !== undefined) {
    return sql.exec(`SELECT 1 FROM jobs WHERE kind = ? AND target_id = ? LIMIT 1`, kind, targetId).toArray().length > 0;
  }
  return sql.exec(`SELECT 1 FROM jobs WHERE kind = ? LIMIT 1`, kind).toArray().length > 0;
}

export function countJobs(sql: SqlStorage, kind: JobKind): number {
  return Number(sql.exec(`SELECT COUNT(*) AS n FROM jobs WHERE kind = ?`, kind).one().n);
}

export function jobStats(sql: SqlStorage, kind: JobKind, maxAttempts: number) {
  const r = sql.exec(
    `SELECT COUNT(*) AS pending, SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS failing,
     SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS stuck FROM jobs WHERE kind = ?`,
    maxAttempts, kind,
  ).one();
  return { pending: Number(r.pending ?? 0), failing: Number(r.failing ?? 0), stuck: Number(r.stuck ?? 0) };
}

export function resetFailingJobs(sql: SqlStorage, kind: JobKind): number {
  const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND attempts > 0`, kind).one().n);
  if (n > 0) sql.exec(`UPDATE jobs SET attempts = 0, next_at = ?, last_error = NULL WHERE kind = ? AND attempts > 0`, now(), kind);
  return n;
}

export function earliestJobAt(sql: SqlStorage): string | null {
  return (sql.exec(`SELECT MIN(next_at) AS t FROM jobs`).one().t as string | null) ?? null;
}
