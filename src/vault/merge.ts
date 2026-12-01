// Background repeat-merging: find near-repeat pairs, verify with MERGE_MODEL + Clef contradiction lock, merge & undo.
import type { Env } from "../env";
import {
  AI_TIMEOUT_MS, chatText, cleanMerged, CLEF_MIN_CONFLICT, contentHash, cosine, isNothingMissing, isYes,
  looksLikeSecret, lostDetails, MAX_CONTENT_LEN, MERGE_MIN_SIM, MERGE_MODEL, mergeCheckPrompt, mergePrompt,
  sameFactPrompt, withTimeout,
} from "../helpers";
import { deferJob, deleteJob, dueJobs, enqueueHashJob, failJob, hasJob } from "./jobs";
import { clearMemoryTags, queueTag } from "./tagging";
import { Memory, MERGE_JOB_BATCH, MERGE_JOB_MAX_ATTEMPTS, MERGE_MAX_WAIT_MS, MergeRow, newId, now, UNTOUCHED } from "./types";

export interface MergeDeps {
  sql: SqlStorage;
  env: Env;
  get: (id: string) => Memory | null;
  findByHash: (hash: string) => Memory | null;
  isExcluded: (hash: string) => boolean;
  markSuperseded: (oldId: string, byId: string, actor: string) => void;
  labelArea: (id: string, opts?: { run?: string }) => void;
  queueIndex: (ids: string[]) => void;
  syncIndex: (ids?: string[]) => Promise<{ indexed: number; pending: number; error?: string }>;
  indexNow: (ids: string[]) => Promise<{ indexed?: number; index_pending?: number; warning?: string }>;
  judgeConflicts: (pairs: { a: string; b: string }[]) => Promise<number[] | null>;
  audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => void;
}

export function queueMerge(sql: SqlStorage, id: string) {
  const row = sql.exec(`SELECT content_hash FROM memories WHERE id = ? AND status = 'active'`, id).toArray()[0];
  if (row) enqueueHashJob(sql, "merge", id, row.content_hash as string, false);
}

function mergeRow(sql: SqlStorage, id: string): MergeRow | null {
  return (sql.exec(`SELECT id, content, type, area, source_date, created_at, supersedes, content_hash, embedded_hash, embedding
    FROM memories WHERE id = ? AND status = 'active' AND ${UNTOUCHED}`, id).toArray()[0] as unknown as MergeRow) ?? null;
}

function closestRepeat(sql: SqlStorage, m: MergeRow): MergeRow | null {
  const vec = new Float32Array(m.embedding!);
  let best: { row: MergeRow; sim: number } | null = null;
  for (const r of sql.exec(`SELECT id, content, type, area, source_date, created_at, supersedes, content_hash, embedded_hash, embedding
      FROM memories WHERE status = 'active' AND type = ? AND area IS ? AND id != ? AND embedding IS NOT NULL AND embedded_hash = content_hash
      AND ${UNTOUCHED} AND id NOT IN (SELECT target_id FROM jobs WHERE kind = 'area')`, m.type, m.area, m.id)) {
    const sim = cosine(vec, new Float32Array(r.embedding as ArrayBuffer));
    if (sim >= MERGE_MIN_SIM && (!best || sim > best.sim)) best = { row: r as unknown as MergeRow, sim };
  }
  return best?.row ?? null;
}

async function askMerge(deps: MergeDeps, a: MergeRow, b: MergeRow): Promise<string | null> {
  const ask = async (content: string, max: number) => chatText(await withTimeout(deps.env.AI.run(MERGE_MODEL as any, {
    messages: [{ role: "user", content }], max_tokens: max, temperature: 0,
  }), AI_TIMEOUT_MS, "merge model"));
  const same = await ask(sameFactPrompt(a.type, a.content, b.content), 5);
  if (!same) throw new Error("merge model gave no answer");
  if (!isYes(same)) return null;
  const conflict = await deps.judgeConflicts([{ a: a.content, b: b.content }]);
  if (conflict && conflict[0] >= CLEF_MIN_CONFLICT) {
    deps.audit("merge_refused", b.id, "system", { with: a.id, reason: "contradiction", conflict: Number(conflict[0].toFixed(4)) });
    return null;
  }
  const [short, long] = a.content.length <= b.content.length ? [a, b] : [b, a];
  if (!lostDetails(short.content, long.content).length && isNothingMissing(await ask(mergeCheckPrompt(a.content, b.content, long.content), 600)))
    return long.content;
  const merged = cleanMerged(await ask(mergePrompt(a.content, b.content), 600));
  if (!merged || merged.length > MAX_CONTENT_LEN || looksLikeSecret(merged)) return null;
  if (lostDetails(a.content, merged).length || lostDetails(b.content, merged).length) return null;
  return isNothingMissing(await ask(mergeCheckPrompt(a.content, b.content, merged), 600)) ? merged : null;
}

function applyMerge(deps: MergeDeps, a: MergeRow, b: MergeRow, content: string, hash: string, run: string): string[] {
  const { sql } = deps;
  const kept = content === a.content ? a : content === b.content ? b : null;
  if (kept) {
    const other = kept === a ? b : a;
    if (!kept.supersedes) sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, other.id, kept.id);
    deps.markSuperseded(other.id, kept.id, "system");
    deps.audit("merge", kept.id, "system", { run, into: kept.id, from: [other.id], kept: true });
    return [other.id];
  }
  if (deps.findByHash(hash) || deps.isExcluded(hash)) return [];
  const [older, newer] = a.created_at <= b.created_at ? [a, b] : [b, a];
  const id = newId(); const t = now();
  const sourceDate = [a.source_date, b.source_date].filter(Boolean).sort().pop() ?? null;
  sql.exec(`INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?, ?, NULL, ?, NULL, ?, ?)`, id, content, a.type, older.id, `merged from ${older.id} and ${newer.id}`, hash, sourceDate, t, t);
  deps.markSuperseded(older.id, id, "system");
  deps.markSuperseded(newer.id, id, "system");
  deps.labelArea(id, { run });
  queueTag(sql, id, hash);
  deps.audit("merge", id, "system", { run, into: id, from: [older.id, newer.id] });
  deps.queueIndex([id]);
  queueMerge(sql, id);
  return [id, older.id, newer.id];
}

export async function mergeInBackground(deps: MergeDeps) {
  const { sql } = deps;
  const jobs = dueJobs(sql, "merge", MERGE_JOB_BATCH);
  if (!jobs.length) return;
  const run = `merge-${now()}`;
  const changed: string[] = [];
  for (const j of jobs) {
    const id = j.target_id, hash = j.content_hash ?? "";
    const done = () => deleteJob(sql, "merge", id, { contentHash: hash });
    const m = mergeRow(sql, id);
    if (!m || m.content_hash !== hash) { done(); continue; }
    if (m.embedded_hash !== m.content_hash || hasJob(sql, "area", id)) {
      if (Date.now() - Date.parse(m.created_at) > MERGE_MAX_WAIT_MS) done();
      else deferJob(sql, "merge", id, 60_000, "waiting for its embedding or area");
      continue;
    }
    const other = closestRepeat(sql, m);
    const pair = other && [m.content_hash, other.content_hash].sort().join(":");
    if (!other || sql.exec(`SELECT 1 FROM merge_checked WHERE pair = ?`, pair).toArray().length) { done(); continue; }
    try {
      const content = await askMerge(deps, m, other);
      const mergedHash = content === null ? null : await contentHash(content);
      const a = mergeRow(sql, m.id), b = mergeRow(sql, other.id);
      if (content !== null && a?.content_hash === m.content_hash && b?.content_hash === other.content_hash)
        changed.push(...applyMerge(deps, a, b, content, mergedHash!, run));
      sql.exec(`INSERT OR IGNORE INTO merge_checked(pair, checked_at) VALUES (?, ?)`, pair, now());
      done();
    } catch (e) {
      const { gaveUp } = failJob(sql, "merge", id, j.attempts + 1, (e as Error).message, { maxAttempts: MERGE_JOB_MAX_ATTEMPTS });
      if (gaveUp) deps.audit("merge_gave_up", id, "system", { error: (e as Error).message });
    }
  }
  if (changed.length) await deps.syncIndex(changed);
}

export function listMerges(sql: SqlStorage, limit = 20) {
  const text = (id: string) => (sql.exec(`SELECT content FROM memories WHERE id = ?`, id).toArray()[0]?.content as string | undefined) ?? null;
  return sql.exec(`SELECT id, details, timestamp FROM audit WHERE action = 'merge' ORDER BY id DESC LIMIT ?`, limit).toArray().map((r) => {
    const d = JSON.parse(r.details as string) as { into: string; from: string[]; kept?: boolean; undone?: string };
    return {
      id: r.id as number, at: r.timestamp as string, kept: !!d.kept, undone: d.undone ?? null,
      into: { id: d.into, content: text(d.into) }, from: d.from.map((id) => ({ id, content: text(id) })),
    };
  });
}

export async function undoMerge(deps: MergeDeps, mergeId: number, actor = "ui") {
  const { sql } = deps;
  const r = sql.exec(`SELECT details FROM audit WHERE id = ? AND action = 'merge'`, mergeId).toArray()[0];
  if (!r) return { ok: false, error: "merge not found" };
  const d = JSON.parse(r.details as string) as { into: string; from: string[]; kept?: boolean; undone?: string };
  if (d.undone) return { ok: false, error: "this merge was already undone" };
  if (deps.get(d.into)?.status !== "active" || d.from.some((id) => deps.get(id)?.status !== "superseded"))
    return { ok: false, error: "these memories changed after the merge, so it can't be undone automatically" };
  const t = now();
  for (const id of d.from) sql.exec(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?`, t, id);
  if (d.kept) sql.exec(`UPDATE memories SET supersedes = NULL WHERE id = ? AND supersedes IN (${d.from.map(() => "?").join(",")})`, d.into, ...d.from);
  else { sql.exec(`DELETE FROM memories WHERE id = ?`, d.into); clearMemoryTags(sql, d.into); }
  deleteJob(sql, "merge", d.into);
  sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, t, mergeId);
  deps.audit("merge_undo", d.into, actor, { merge: mergeId, restored: d.from });
  return { ok: true, restored: d.from.length, ...(await deps.indexNow([d.into, ...d.from])) };
}
