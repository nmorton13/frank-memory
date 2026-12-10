// Operational health, deep diagnostics (/api/doctor), safe repairs, and shared SQL filter predicates.
import { AREA_SUMMARY_MIN_MEMORIES } from "../helpers";
import type { getIndexStatus } from "./index-sync";
import { countJobs, enqueueIndexJobs, jobStats, resetFailingJobs } from "./jobs";
import { AREA_JOB_MAX_ATTEMPTS, audit, MERGE_JOB_MAX_ATTEMPTS, now, SESSION_DIGEST_MAX_ATTEMPTS, TAG_JOB_MAX_ATTEMPTS } from "./types";

/** Shared SQL WHERE predicates for content-debt counts and filtered listings. */
export const CONFLICTS_SQL = `status = 'active' AND similar_to IS NOT NULL AND EXISTS (SELECT 1 FROM memories s WHERE s.id = memories.similar_to AND s.status = 'active')`;
export const FLAGGED_SQL = `status IN ('active','proposed') AND harmful_count > 0 AND harmful_count * 4 > helpful_count`;
export const STALE_PROJECT_SQL = `type = 'project' AND status = 'active' AND evergreen = 0 AND updated_at < ?`;
export const EMBEDDING_DRIFT_SQL = `status IN ('active','proposed') AND (embedding IS NULL OR embedded_hash IS NULL OR embedded_hash != content_hash)`;
export const ELIGIBLE_AREA_SQL = `(SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) >= ?`;

export interface DiagnosticsDeps {
  sql: SqlStorage;
  backend?: { vector: "sqlite" | "vectorize"; ai: "local" | "cloudflare" | "none"; judge: "clef" | "llm" | "reranker" | "off" };
  getSettings: () => Promise<{
    counts: Record<string, number>;
    conflicts: number;
    flagged: number;
    stale_projects: number;
    index: ReturnType<typeof getIndexStatus>;
    last_cleanup: any;
  }>;
  scheduleAlarm: () => Promise<void>;
}

/** Operational health & background queue summary, for /api/health and external monitors. */
export async function healthStatus(deps: DiagnosticsDeps) {
  const s = await deps.getSettings();
  const area_jobs = countJobs(deps.sql, "area");
  const merge_jobs = countJobs(deps.sql, "merge");
  const tag_jobs = countJobs(deps.sql, "tag");
  const session_digest_jobs = countJobs(deps.sql, "session_digest");
  const dirty_summaries = Number(deps.sql.exec(
    `SELECT COUNT(*) AS n FROM areas a WHERE a.summary_dirty = 1 AND ${ELIGIBLE_AREA_SQL}`,
    AREA_SUMMARY_MIN_MEMORIES,
  ).one().n);
  const ok = s.index.failing === 0;
  return {
    ok,
    ...(deps.backend ? { backend: deps.backend } : {}),
    counts: s.counts,
    conflicts: s.conflicts,
    flagged: s.flagged,
    stale_projects: s.stale_projects,
    index: s.index,
    queues: { area_jobs, merge_jobs, tag_jobs, session_digest_jobs, dirty_summaries },
    last_cleanup: s.last_cleanup,
  };
}

/** Deep vault diagnostics for /api/doctor: background queues, embedding drift, stale summaries, and content debt. */
export async function doctorVault(deps: DiagnosticsDeps) {
  const s = await deps.getSettings();
  const area_jobs = jobStats(deps.sql, "area", AREA_JOB_MAX_ATTEMPTS);
  const merge_jobs = jobStats(deps.sql, "merge", MERGE_JOB_MAX_ATTEMPTS);
  const tag_jobs = jobStats(deps.sql, "tag", TAG_JOB_MAX_ATTEMPTS);
  const session_digest_jobs = jobStats(deps.sql, "session_digest", SESSION_DIGEST_MAX_ATTEMPTS);
  const embedding_drift = Number(deps.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${EMBEDDING_DRIFT_SQL}`).one().n);
  const dirty_summaries = Number(deps.sql.exec(
    `SELECT COUNT(*) AS n FROM areas a WHERE (a.summary_dirty = 1 OR a.summary IS NULL) AND ${ELIGIBLE_AREA_SQL}`,
    AREA_SUMMARY_MIN_MEMORIES,
  ).one().n);
  const staged = Number(deps.sql.exec(`SELECT COUNT(*) AS n FROM staged_candidates`).one().n);
  const sessions_pending = Number(deps.sql.exec(`SELECT COUNT(*) AS n FROM sessions WHERE status = 'pending'`).one().n);
  const ok = s.index.failing === 0 && area_jobs.stuck === 0 && merge_jobs.stuck === 0 && tag_jobs.stuck === 0
    && session_digest_jobs.stuck === 0 && embedding_drift === 0;
  return {
    ok,
    ...(deps.backend ? { backend: deps.backend } : {}),
    checked_at: now(),
    index: s.index,
    area_jobs,
    merge_jobs,
    tag_jobs,
    session_digest_jobs,
    embedding_drift,
    dirty_summaries,
    sessions_pending,
    staged,
    content_debt: {
      proposed: Number(s.counts.proposed ?? 0),
      conflicts: s.conflicts,
      flagged: s.flagged,
      stale_projects: s.stale_projects,
    },
  };
}

/** Safe one-click repairs for /api/doctor/repair. */
export async function repairDoctorVault(
  deps: DiagnosticsDeps,
  action: "retry_jobs" | "reembed_missing" | "refresh_summaries",
  actor = "ui",
) {
  if (action === "retry_jobs") {
    const reset = {
      index: resetFailingJobs(deps.sql, "index"),
      area: resetFailingJobs(deps.sql, "area"),
      merge: resetFailingJobs(deps.sql, "merge"),
      tag: resetFailingJobs(deps.sql, "tag"),
      session_digest: resetFailingJobs(deps.sql, "session_digest"),
    };
    audit(deps.sql, "doctor_repair", null, actor, { action, reset });
    await deps.scheduleAlarm();
    return { ok: true, action, reset };
  }
  if (action === "reembed_missing") {
    const ids = deps.sql.exec(`SELECT id FROM memories WHERE ${EMBEDDING_DRIFT_SQL}`).toArray().map((r) => r.id as string);
    enqueueIndexJobs(deps.sql, ids, true);
    audit(deps.sql, "doctor_repair", null, actor, { action, queued: ids.length });
    await deps.scheduleAlarm();
    return { ok: true, action, queued: ids.length };
  }
  if (action === "refresh_summaries") {
    const eligible = deps.sql.exec(
      `SELECT name FROM areas a WHERE ${ELIGIBLE_AREA_SQL}`,
      AREA_SUMMARY_MIN_MEMORIES,
    ).toArray().map((r) => r.name as string);
    for (const name of eligible) deps.sql.exec(`UPDATE areas SET summary_dirty = 1 WHERE name = ?`, name);
    audit(deps.sql, "doctor_repair", null, actor, { action, marked: eligible.length });
    await deps.scheduleAlarm();
    return { ok: true, action, marked: eligible.length };
  }
  return { ok: false, error: "action must be retry_jobs, reembed_missing, or refresh_summaries" };
}
