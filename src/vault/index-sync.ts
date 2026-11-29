// Embeddings and durable Vectorize index synchronization.
import type { Env } from "../env";
import { AI_TIMEOUT_MS, chunk, VECTORIZE_TIMEOUT_MS, withTimeout } from "../helpers";
import { EMBED_MODEL, INDEX_BATCH, indexRetryMs, now } from "./types";

/** Embed texts; returns null (never throws) if Workers AI is unavailable. */
export async function embedTexts(env: Env, texts: string[]): Promise<number[][] | null> {
  try {
    const out: number[][] = [];
    for (const part of chunk(texts, 50)) {
      const r = (await withTimeout(env.AI.run(EMBED_MODEL as any, { text: part }), AI_TIMEOUT_MS, "embedding")) as { data?: number[][] };
      if (!r?.data || r.data.length !== part.length) return null;
      out.push(...r.data);
    }
    return out;
  } catch (e) {
    console.warn("embedding unavailable:", (e as Error).message);
    return null;
  }
}

export function queueIndexJobs(sql: SqlStorage, ids: string[], reembed = false) {
  const t = now();
  for (const id of new Set(ids))
    sql.exec(`INSERT INTO index_jobs(memory_id, seq, reembed, attempts, next_at) VALUES (?, 1, ?, 0, ?)
      ON CONFLICT(memory_id) DO UPDATE SET seq = seq + 1, reembed = max(reembed, excluded.reembed), attempts = 0,
        next_at = excluded.next_at, last_error = NULL`, id, reembed ? 1 : 0, t);
}

export async function syncIndexJobs(
  sql: SqlStorage,
  env: Env,
  indexing: Set<string>,
  scheduleAlarm: () => Promise<void>,
  ids?: string[],
): Promise<{ indexed: number; pending: number; error?: string }> {
  type Job = { memory_id: string; seq: number; reembed: number; attempts: number };
  const jobs = ((ids
    ? [...new Set(ids)].flatMap((id) => sql.exec(`SELECT memory_id, seq, reembed, attempts FROM index_jobs WHERE memory_id = ?`, id).toArray())
    : sql.exec(`SELECT memory_id, seq, reembed, attempts FROM index_jobs WHERE next_at <= ? ORDER BY next_at LIMIT ?`, now(), INDEX_BATCH).toArray()
  ) as unknown as Job[]).filter((j) => !indexing.has(j.memory_id));
  if (!jobs.length) return { indexed: 0, pending: 0 };
  for (const j of jobs) indexing.add(j.memory_id);
  const errors = new Map<string, string>();
  try {
    type Upsert = { job: Job; id: string; hash: string; type: string; status: string; content: string; vec: number[] | null };
    const upserts: Upsert[] = []; const deletes: Job[] = [];
    for (const job of jobs) {
      const r = sql.exec(`SELECT id, content, type, status, content_hash, embedded_hash, embedding FROM memories WHERE id = ?`, job.memory_id).toArray()[0];
      if (!r || r.status === "rejected") { deletes.push(job); continue; }
      const current = !job.reembed && r.embedding && r.embedded_hash === r.content_hash;
      upserts.push({
        job, id: r.id as string, hash: r.content_hash as string, type: r.type as string, status: r.status as string, content: r.content as string,
        vec: current ? Array.from(new Float32Array(r.embedding as ArrayBuffer)) : null,
      });
    }
    const toEmbed = upserts.filter((u) => !u.vec);
    if (toEmbed.length) {
      const vecs = await embedTexts(env, toEmbed.map((u) => u.content));
      toEmbed.forEach((u, i) => {
        if (!vecs) { errors.set(u.id, "embedding unavailable"); return; }
        u.vec = vecs[i];
        sql.exec(`UPDATE memories SET embedding = ?, embedded_hash = ? WHERE id = ? AND content_hash = ?`,
          new Float32Array(vecs[i]).buffer, u.hash, u.id, u.hash);
      });
    }
    const ready = upserts.filter((u) => u.vec);
    for (const part of chunk(ready, 500)) {
      try { await withTimeout(env.VECTORIZE.upsert(part.map((u) => ({ id: u.id, values: u.vec!, metadata: { type: u.type, status: u.status } }))), VECTORIZE_TIMEOUT_MS, "vectorize upsert"); }
      catch (e) { for (const u of part) errors.set(u.id, `vectorize upsert failed: ${(e as Error).message}`); }
    }
    for (const part of chunk(deletes, 500)) {
      try { await withTimeout(env.VECTORIZE.deleteByIds(part.map((j) => j.memory_id)), VECTORIZE_TIMEOUT_MS, "vectorize delete"); }
      catch (e) { for (const j of part) errors.set(j.memory_id, `vectorize delete failed: ${(e as Error).message}`); }
    }
  } finally {
    for (const j of jobs) indexing.delete(j.memory_id);
  }
  let indexed = 0;
  const t = Date.now();
  for (const j of jobs) {
    const err = errors.get(j.memory_id);
    if (err) {
      sql.exec(`UPDATE index_jobs SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE memory_id = ? AND seq = ?`,
        new Date(t + indexRetryMs(j.attempts + 1)).toISOString(), err, j.memory_id, j.seq);
      continue;
    }
    sql.exec(`DELETE FROM index_jobs WHERE memory_id = ? AND seq = ?`, j.memory_id, j.seq);
    indexed++;
  }
  if (errors.size) console.warn("index sync failed for", errors.size, "memories:", [...new Set(errors.values())].join("; "));
  const pending = jobs.length - indexed;
  if (pending || jobs.some((j) => sql.exec(`SELECT 1 FROM index_jobs WHERE memory_id = ?`, j.memory_id).toArray().length)) await scheduleAlarm();
  return { indexed, pending, ...(errors.size ? { error: [...new Set(errors.values())][0] } : {}) };
}

export function getIndexStatus(sql: SqlStorage) {
  const r = sql.exec(`SELECT COUNT(*) AS pending, SUM(attempts > 0) AS failing, MIN(next_at) AS next_retry FROM index_jobs`).one();
  const last = sql.exec(`SELECT last_error FROM index_jobs WHERE last_error IS NOT NULL ORDER BY next_at DESC LIMIT 1`).toArray()[0];
  return { pending: Number(r.pending), failing: Number(r.failing ?? 0), next_retry: r.pending ? r.next_retry : null, last_error: last?.last_error ?? null };
}
