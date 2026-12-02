// Session capture, background digest, surprisal fast-track, staging, and promotion.
import type { Env } from "../env";
import {
  AI_TIMEOUT_MS, AREA_MODEL, chatText, CLEF_MIN_CONFLICT, contentHash, cosine,
  looksLikeSecret, MAX_CONTENT_LEN, MAX_SESSION_LEN, metadataProblem,
  parseDigestCandidates, SESSION_CONFLICT_SIM, SESSION_DROP_SIM, SESSION_STAGE_SIM,
  sessionDigestPrompt, unitVector, withTimeout,
} from "../helpers";
import { deleteJob, dueJobs, enqueueHashJob, failJob } from "./jobs";
import { judgeConflicts } from "./recall";
import { newId, now, SESSION_DIGEST_BATCH, SESSION_DIGEST_MAX_ATTEMPTS } from "./types";

export interface SessionDeps {
  sql: SqlStorage;
  env: Env;
  embed: (texts: string[]) => Promise<number[][] | null>;
  audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => void;
  scheduleAlarm: () => Promise<void>;
  /** Insert a proposed memory from session digest / fast-track (skips quality gate). */
  insertProposed: (input: {
    content: string; type: string; source?: string | null; similar_to?: string | null;
    provenance?: string | null; seen_count?: number | null; actor: string;
  }) => Promise<{ ok: boolean; id?: string; error?: string; duplicate?: boolean }>;
  findByHash: (hash: string) => { id: string; status: string } | null;
  isExcluded: (hash: string) => boolean;
}

export function queueSessionDigest(sql: SqlStorage, sessionId: string, contentHash: string) {
  enqueueHashJob(sql, "session_digest", sessionId, contentHash, false);
}

export async function logSession(
  deps: SessionDeps,
  input: { content: string; source?: string; actor?: string },
): Promise<{ ok: boolean; session_id?: string; error?: string; status?: string }> {
  const actor = input.actor ?? "agent";
  const content = (input.content ?? "").trim();
  if (!content) return { ok: false, error: "content is empty" };
  if (content.length > MAX_SESSION_LEN) {
    return { ok: false, error: `session too long (max ${MAX_SESSION_LEN} chars); trim the dump before logging` };
  }
  if (looksLikeSecret(content)) {
    deps.audit("reject_secret", null, actor, { reason: "session looks like a secret; not stored" });
    return { ok: false, status: "rejected", error: "Content looks like a secret/credential and was NOT stored." };
  }
  const meta = metadataProblem({ source: input.source });
  if (meta?.kind === "secret") {
    deps.audit("reject_secret", null, actor, { reason: "session metadata looks like a secret; not stored" });
    return { ok: false, status: "rejected", error: meta.error };
  }
  if (meta) return { ok: false, error: meta.error };

  const hash = await contentHash(content);
  const id = newId("sess");
  const t = now();
  deps.sql.exec(
    `INSERT INTO sessions(id, content, source, content_hash, status, created_at, digested_at)
     VALUES (?, ?, ?, ?, 'pending', ?, NULL)`,
    id, content, input.source ?? null, hash, t,
  );
  queueSessionDigest(deps.sql, id, hash);
  deps.audit("log_session", null, actor, { session_id: id, chars: content.length });
  await deps.scheduleAlarm();
  return { ok: true, session_id: id };
}

export function listSessions(sql: SqlStorage, limit = 50) {
  return sql.exec(
    `SELECT id, source, content_hash, status, created_at, digested_at, length(content) AS chars
     FROM sessions ORDER BY created_at DESC LIMIT ?`,
    Math.min(limit, 200),
  ).toArray();
}

export function listStaged(sql: SqlStorage, limit = 50) {
  return sql.exec(
    `SELECT id, content, type, provenance, score, seen_count, session_id, content_hash, created_at, updated_at
     FROM staged_candidates ORDER BY updated_at DESC LIMIT ?`,
    Math.min(limit, 200),
  ).toArray();
}

type ActiveHit = { id: string; content: string; vec: Float32Array };

function loadActiveEmbeddings(sql: SqlStorage): ActiveHit[] {
  const out: ActiveHit[] = [];
  for (const r of sql.exec(
    `SELECT id, content, embedding FROM memories
     WHERE status = 'active' AND embedding IS NOT NULL AND embedded_hash = content_hash`,
  )) {
    out.push({
      id: r.id as string,
      content: r.content as string,
      vec: unitVector(new Float32Array(r.embedding as ArrayBuffer)),
    });
  }
  return out;
}

function bestActive(unit: Float32Array, pool: ActiveHit[]): { id: string; content: string; sim: number } | null {
  let best: { id: string; content: string; sim: number } | null = null;
  for (const p of pool) {
    const sim = cosine(unit, p.vec);
    if (!best || sim > best.sim) best = { id: p.id, content: p.content, sim };
  }
  return best;
}

/** Match an existing staged row by exact content_hash, else by cosine ≥ SESSION_STAGE_SIM on stored embedding. */
function findStagedMatch(
  sql: SqlStorage,
  hash: string,
  unit: Float32Array | null,
): { id: string; seen_count: number; score: number } | null {
  const byHash = sql.exec(
    `SELECT id, seen_count, score FROM staged_candidates WHERE content_hash = ?`,
    hash,
  ).toArray()[0];
  if (byHash) return { id: byHash.id as string, seen_count: Number(byHash.seen_count), score: Number(byHash.score) };
  if (!unit) return null;
  let best: { id: string; seen_count: number; score: number; sim: number } | null = null;
  for (const r of sql.exec(`SELECT id, seen_count, score, embedding FROM staged_candidates WHERE embedding IS NOT NULL`)) {
    const vec = unitVector(new Float32Array(r.embedding as ArrayBuffer));
    const sim = cosine(unit, vec);
    if (sim < SESSION_STAGE_SIM) continue;
    if (!best || sim > best.sim) {
      best = { id: r.id as string, seen_count: Number(r.seen_count), score: Number(r.score), sim };
    }
  }
  return best ? { id: best.id, seen_count: best.seen_count, score: best.score } : null;
}

async function digestOne(deps: SessionDeps, sessionId: string, jobHash: string | null, attempts: number) {
  const row = deps.sql.exec(`SELECT id, content, content_hash, status FROM sessions WHERE id = ?`, sessionId).toArray()[0];
  if (!row) {
    deleteJob(deps.sql, "session_digest", sessionId);
    return;
  }
  if (row.status === "digested") {
    deleteJob(deps.sql, "session_digest", sessionId, jobHash ? { contentHash: jobHash } : undefined);
    return;
  }
  const text = row.content as string;
  let raw: string;
  try {
    const r = await withTimeout(deps.env.AI.run(AREA_MODEL as any, {
      messages: [{ role: "user", content: sessionDigestPrompt(text) }],
      max_tokens: 1200, temperature: 0,
    }), AI_TIMEOUT_MS, "session digest");
    raw = chatText(r);
  } catch (e) {
    const next = attempts + 1;
    const { gaveUp } = failJob(deps.sql, "session_digest", sessionId, next, (e as Error).message, {
      maxAttempts: SESSION_DIGEST_MAX_ATTEMPTS,
    });
    if (gaveUp) {
      deps.sql.exec(`UPDATE sessions SET status = 'failed' WHERE id = ?`, sessionId);
      deps.audit("session_digest_failed", null, "system", { session_id: sessionId, error: (e as Error).message });
    }
    return;
  }

  const candidates = parseDigestCandidates(raw);
  const kept: DigestCandidateWork[] = [];
  for (const c of candidates) {
    if (c.content.length > MAX_CONTENT_LEN) continue;
    if (looksLikeSecret(c.content)) continue;
    const hash = await contentHash(c.content);
    if (deps.isExcluded(hash)) continue;
    if (deps.findByHash(hash)) continue;
    kept.push({ ...c, hash });
  }

  const vecs = kept.length ? await deps.embed(kept.map((c) => c.content)) : null;
  const pool = loadActiveEmbeddings(deps.sql);
  let dropped = 0, staged = 0, promoted = 0, fastTracked = 0;

  for (let i = 0; i < kept.length; i++) {
    const c = kept[i];
    let unit: Float32Array | null = null;
    if (vecs?.[i]) unit = unitVector(vecs[i]);

    const best = unit && pool.length ? bestActive(unit, pool) : null;
    if (best && best.sim >= SESSION_DROP_SIM) {
      const conflict = await judgeConflicts(deps.env, [{ a: c.content, b: best.content }]);
      const contradicts = conflict != null && conflict[0] >= CLEF_MIN_CONFLICT;
      if (!contradicts) {
        dropped++;
        continue;
      }
      // High similarity + contradiction: treat like conflict band below.
      const r = await deps.insertProposed({
        content: c.content, type: c.type, source: `session:${sessionId}`,
        similar_to: best.id, provenance: c.provenance, seen_count: 1, actor: "system:session_digest",
      });
      if (r.ok && r.id) { fastTracked++; deps.audit("session_fast_track", r.id, "system", { session_id: sessionId, similar_to: best.id, sim: Number(best.sim.toFixed(4)) }); }
      continue;
    }

    if (best && best.sim >= SESSION_CONFLICT_SIM) {
      const conflict = await judgeConflicts(deps.env, [{ a: c.content, b: best.content }]);
      if (conflict != null && conflict[0] >= CLEF_MIN_CONFLICT) {
        const r = await deps.insertProposed({
          content: c.content, type: c.type, source: `session:${sessionId}`,
          similar_to: best.id, provenance: c.provenance, seen_count: 1, actor: "system:session_digest",
        });
        if (r.ok && r.id) { fastTracked++; deps.audit("session_fast_track", r.id, "system", { session_id: sessionId, similar_to: best.id, sim: Number(best.sim.toFixed(4)) }); }
        continue;
      }
    }

    // Novel (or similar without contradiction) → stage / bump seen_count (hash or cosine ≥ SESSION_STAGE_SIM).
    const emb = vecs?.[i] ? new Float32Array(vecs[i]).buffer : null;
    const existing = findStagedMatch(deps.sql, c.hash, unit);
    const t = now();
    if (existing) {
      const seen = Number(existing.seen_count) + 1;
      const score = Math.max(Number(existing.score), c.score);
      deps.sql.exec(
        `UPDATE staged_candidates SET seen_count = ?, score = ?, provenance = ?, type = ?, session_id = ?, updated_at = ?,
         content = ?, content_hash = ?, embedding = COALESCE(?, embedding) WHERE id = ?`,
        seen, score, c.provenance, c.type, sessionId, t, c.content, c.hash, emb, existing.id,
      );
      staged++;
      const promote = (c.provenance === "explicit_user" && score >= 6) || seen >= 2;
      if (promote) {
        const r = await promoteStaged(deps, existing.id);
        if (r.ok) promoted++;
      }
    } else {
      const id = newId("stg");
      deps.sql.exec(
        `INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        id, c.content, c.type, c.provenance, c.score, sessionId, c.hash, emb, t, t,
      );
      staged++;
      deps.audit("session_stage", null, "system", { staged_id: id, session_id: sessionId, provenance: c.provenance, score: c.score });
      if (c.provenance === "explicit_user" && c.score >= 6) {
        const r = await promoteStaged(deps, id);
        if (r.ok) promoted++;
      }
    }
  }

  const t = now();
  deps.sql.exec(`UPDATE sessions SET status = 'digested', digested_at = ? WHERE id = ?`, t, sessionId);
  deleteJob(deps.sql, "session_digest", sessionId, jobHash ? { contentHash: jobHash } : undefined);
  deps.audit("session_digest", null, "system", {
    session_id: sessionId, candidates: candidates.length, dropped, staged, promoted, fast_tracked: fastTracked,
  });
}

interface DigestCandidateWork {
  content: string;
  type: string;
  provenance: string;
  score: number;
  hash: string;
}

export async function promoteStaged(
  deps: SessionDeps,
  stagedId: string,
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const row = deps.sql.exec(
    `SELECT id, content, type, provenance, score, seen_count, content_hash FROM staged_candidates WHERE id = ?`,
    stagedId,
  ).toArray()[0];
  if (!row) return { ok: false, error: "not found" };
  if (deps.isExcluded(row.content_hash as string)) {
    deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
    return { ok: false, error: "excluded" };
  }
  if (deps.findByHash(row.content_hash as string)) {
    deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
    return { ok: false, error: "duplicate" };
  }
  const r = await deps.insertProposed({
    content: row.content as string,
    type: row.type as string,
    source: "session:staged",
    provenance: row.provenance as string,
    seen_count: Number(row.seen_count),
    actor: "system:session_promote",
  });
  if (!r.ok || !r.id) return { ok: false, error: r.error ?? "insert failed" };
  deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
  deps.audit("session_promote", r.id, "system", {
    staged_id: stagedId, provenance: row.provenance, seen_count: Number(row.seen_count), score: Number(row.score),
  });
  return { ok: true, id: r.id };
}

/** Process due session_digest jobs. Returns true when any work was attempted (for alarm pacing). */
export async function digestSessionsInBackground(deps: SessionDeps): Promise<boolean> {
  const jobs = dueJobs(deps.sql, "session_digest", SESSION_DIGEST_BATCH);
  if (!jobs.length) return false;
  for (const j of jobs) {
    try {
      await digestOne(deps, j.target_id, j.content_hash, j.attempts);
    } catch (e) {
      failJob(deps.sql, "session_digest", j.target_id, j.attempts + 1, (e as Error).message, {
        maxAttempts: SESSION_DIGEST_MAX_ATTEMPTS,
      });
    }
  }
  return true;
}

/** Hard-delete expired staged candidates (no exclusion). Returns count deleted. */
export function expireStaged(sql: SqlStorage, cutoffIso: string, audit: SessionDeps["audit"]): number {
  const rows = sql.exec(`SELECT id FROM staged_candidates WHERE updated_at < ?`, cutoffIso).toArray();
  if (!rows.length) return 0;
  sql.exec(`DELETE FROM staged_candidates WHERE updated_at < ?`, cutoffIso);
  audit("session_stage_expire", null, "system", { deleted: rows.length, cutoff: cutoffIso });
  return rows.length;
}

/** Delete raw sessions past retention. */
export function expireSessions(sql: SqlStorage, cutoffIso: string, audit: SessionDeps["audit"]): number {
  const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM sessions WHERE created_at < ?`, cutoffIso).one().n);
  if (!n) return 0;
  // Drop pending digest jobs for expired sessions first.
  sql.exec(
    `DELETE FROM jobs WHERE kind = 'session_digest' AND target_id IN (SELECT id FROM sessions WHERE created_at < ?)`,
    cutoffIso,
  );
  sql.exec(`DELETE FROM sessions WHERE created_at < ?`, cutoffIso);
  audit("session_expire", null, "system", { deleted: n, cutoff: cutoffIso });
  return n;
}
