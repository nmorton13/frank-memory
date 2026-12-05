// Bulk import, batch listing, and undoable batch removal.
import {
  bestMatch, classifySimilarity, CLEF_MIN_CONFLICT, coerceItems, contentHash, ImportItem, looksLikeSecret,
  MAX_CONTENT_LEN, MAX_IMPORT_ITEMS, MAX_IMPORT_TEXT, MemoryStatus, metadataProblem, splitImportText, unitVector,
} from "../helpers";
import { clearMemoryTags, queueTag } from "./tagging";
import { Memory, newId, now } from "./types";

export interface ImportDeps {
  sql: SqlStorage;
  approvalMode: () => "review" | "auto";
  get: (id: string) => Memory | null;
  findByHash: (hash: string) => Memory | null;
  isExcluded: (hash: string) => boolean;
  embed: (texts: string[]) => Promise<number[][] | null>;
  areaDefs: () => { name: string; aliases: string[] }[];
  labelArea: (id: string, opts?: { areas?: { name: string; aliases: string[] }[]; run?: string }) => void;
  queueMerge: (id: string) => void;
  promoteAreas: (run?: string) => void;
  judgeConflicts: (pairs: { a: string; b: string }[]) => Promise<number[] | null>;
  automaticMerges: () => { into: string; from: string[]; kept: boolean }[];
  audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => void;
  indexNow: (ids: string[]) => Promise<{ indexed: number } | { index_pending: number; warning: string }>;
  scheduleAlarm: () => Promise<void>;
}

/**
 * Import many items under one undoable batch. Exact duplicates (normalized hash), excluded and secret-like
 * items are skipped. When embeddings are available, each item is also compared with existing memories
 * (active, proposed, superseded) and with earlier items in the same batch:
 *  - near-identical wording with the same numbers/negations -> skipped as a near-duplicate;
 *  - similar (possibly an update or a contradiction) -> stored with similar_to: 'proposed' for review in review mode,
 *    'active' and flagged as a possible conflict in auto mode;
 *  - otherwise -> stored 'active'.
 */
export async function bulkRememberVault(
  deps: ImportDeps,
  input: { items?: unknown[]; text?: string; source?: string; actor?: string },
) {
  const actor = input.actor ?? "import";
  const batchMeta = metadataProblem({ source: input.source });
  if (batchMeta) return { ok: false, error: batchMeta.error };
  if ((input.items?.length ?? 0) > MAX_IMPORT_ITEMS) return { ok: false, error: `too many items: at most ${MAX_IMPORT_ITEMS} per import; split it into batches` };
  if (typeof input.text === "string" && input.text.length > MAX_IMPORT_TEXT) return { ok: false, error: `text too long: at most ${MAX_IMPORT_TEXT} characters per import; split it into batches` };
  const items: ImportItem[] = input.items ? coerceItems(input.items) : splitImportText(typeof input.text === "string" ? input.text : "");
  if (items.length > MAX_IMPORT_ITEMS) return { ok: false, error: `too many items: the text splits into ${items.length}, at most ${MAX_IMPORT_ITEMS} per import; split it into batches` };
  const batchId = newId("batch"); const t = now();
  const auto = deps.approvalMode() === "auto";
  let duplicates = 0, excluded = 0, secrets = 0, invalid = 0;
  const seen = new Set<string>();
  const candidates: (ImportItem & { content: string; hash: string })[] = [];
  for (const it of items) {
    const content = it.content.trim();
    if (!content || content.length > MAX_CONTENT_LEN) { invalid++; continue; }
    if (looksLikeSecret(content)) { secrets++; continue; }
    const meta = metadataProblem(it);
    if (meta) { if (meta.kind === "secret") secrets++; else invalid++; continue; }
    const hash = await contentHash(content);
    if (seen.has(hash) || deps.findByHash(hash)) { duplicates++; continue; }
    if (deps.isExcluded(hash)) { excluded++; continue; }
    seen.add(hash);
    candidates.push({ ...it, content, hash });
  }

  const vecs = candidates.length ? await deps.embed(candidates.map((c) => c.content)) : null;
  type PoolItem = { id: string; content: string; vec: Float32Array };
  const pool: PoolItem[] = [];
  if (vecs) {
    for (const r of deps.sql.exec(`SELECT id, content, embedding FROM memories WHERE status IN ('active','proposed','superseded') AND embedding IS NOT NULL AND embedded_hash = content_hash`))
      pool.push({ id: r.id as string, content: r.content as string, vec: unitVector(new Float32Array(r.embedding as ArrayBuffer)) });
  }

  const nearDuplicates: { content: string; matches_id: string; matches: string; similarity: number }[] = [];
  const areas = deps.areaDefs();
  const inserted: { id: string; type: string; status: string; content: string }[] = [];
  const review: { id: string; similar_to: string; similarity: number }[] = [];
  candidates.forEach((c, i) => {
    // Check again: a forget or an identical save may have landed while we waited for embeddings.
    // From here to the inserts nothing awaits, so no other request can interleave.
    if (deps.isExcluded(c.hash)) { excluded++; return; }
    if (deps.findByHash(c.hash)) { duplicates++; return; }
    let status: MemoryStatus = "active";
    let similarTo: string | null = null, similarity = 0;
    let unit: Float32Array | null = null;
    if (vecs) {
      unit = unitVector(vecs[i]);
      const best = bestMatch(unit, pool);
      const verdict = best ? classifySimilarity(best.sim, c.content, best.item.content) : "new";
      if (best && verdict === "near_duplicate") {
        nearDuplicates.push({ content: c.content, matches_id: best.item.id, matches: best.item.content, similarity: Number(best.sim.toFixed(4)) });
        return;
      }
      if (best && verdict === "similar") {
        if (!auto) status = "proposed";
        similarTo = best.item.id;
        similarity = Number(best.sim.toFixed(4));
      }
    }
    const id = newId(); const type = c.type ?? "note";
    deps.sql.exec(
      `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, embedding, embedded_hash)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      id, c.content, type, status, c.source ?? input.source ?? null, c.hash, batchId, c.source_date ?? null, t, t, similarTo,
      vecs ? new Float32Array(vecs[i]).buffer : null, vecs ? c.hash : null);
    if (similarTo) review.push({ id, similar_to: similarTo, similarity });
    deps.labelArea(id, { areas, run: batchId });
    queueTag(deps.sql, id, c.hash);
    deps.queueMerge(id);
    inserted.push({ id, type, status, content: c.content });
    // Later items in the same batch are compared against this one too.
    if (unit) pool.push({ id, content: c.content, vec: unit });
  });

  // In auto mode a similar item is flagged as a possible conflict only if Clef finds a contradiction (without Clef, all stay flagged).
  if (auto && review.length) {
    const text = (id: string) => (deps.sql.exec(`SELECT content FROM memories WHERE id = ?`, id).toArray()[0]?.content as string) ?? "";
    const conflict = await deps.judgeConflicts(review.map((r) => ({ a: text(r.similar_to), b: text(r.id) })));
    if (conflict) for (let i = review.length - 1; i >= 0; i--) {
      if (conflict[i] >= CLEF_MIN_CONFLICT) continue;
      deps.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, review[i].id);
      review.splice(i, 1);
    }
  }
  if (inserted.length) {
    deps.sql.exec(`INSERT INTO batches(id, source, added, created_at) VALUES (?, ?, ?, ?)`, batchId, input.source ?? null, inserted.length, t);
    deps.promoteAreas(batchId);
  }
  deps.audit("bulk_remember", null, actor, {
    batch_id: batchId, added: inserted.length, needs_review: auto ? 0 : review.length, possible_conflicts: auto ? review.length : 0, near_duplicates: nearDuplicates.length,
    duplicates, excluded, secrets, invalid,
  });
  const idx = await deps.indexNow(inserted.map((m) => m.id));
  await deps.scheduleAlarm();
  return {
    ok: true, batch_id: inserted.length ? batchId : null, total: items.length,
    added: inserted.length, active: auto ? inserted.length : inserted.length - review.length,
    needs_review: auto ? 0 : review.length, possible_conflicts: auto ? review.length : 0, duplicates, near_duplicates: nearDuplicates.length, excluded, secrets_skipped: secrets, invalid,
    ...(vecs ? {} : { dedupe_warning: "embeddings unavailable; only exact duplicates were detected" }),
    [auto ? "conflicts" : "review"]: review.slice(0, 100), near_duplicate_items: nearDuplicates.slice(0, 100),
    ...idx,
  };
}

/**
 * Remove a batch's memories, and what automatic merging wrote from them. Memories that an approved item from the
 * batch replaced, or that were merged with one, become active again, unless something else has replaced them since.
 */
export async function undoBatchVault(deps: ImportDeps, batchId: string, actor = "ui") {
  const rows = deps.sql.exec(`SELECT id, status, supersedes FROM memories WHERE batch_id = ?`, batchId).toArray();
  const removed = new Set(rows.map((r) => r.id as string));
  const replaced = new Set(rows.filter((r) => r.status === "active" && r.supersedes).map((r) => r.supersedes as string));
  // A memory written by merging one of them holds its text, so it goes too (and so on). What a removed memory
  // was merged with comes back.
  const merges = deps.automaticMerges();
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of merges)
      if (!m.kept && !removed.has(m.into) && m.from.some((f) => removed.has(f))) { removed.add(m.into); grew = true; }
  }
  for (const m of merges) if (removed.has(m.into)) m.from.forEach((f) => replaced.add(f));
  const ids = [...removed];
  for (const id of ids) { deps.sql.exec(`DELETE FROM memories WHERE id = ?`, id); clearMemoryTags(deps.sql, id); }
  const t = now();
  const restored: string[] = [];
  for (const id of replaced) {
    const stillReplaced = deps.sql.exec(`SELECT 1 FROM memories WHERE supersedes = ? AND status IN ('active','superseded') LIMIT 1`, id).toArray().length > 0 ||
      merges.some((m) => !removed.has(m.into) && m.from.includes(id) && deps.get(m.into));
    if (stillReplaced || deps.get(id)?.status !== "superseded") continue;
    deps.sql.exec(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?`, t, id);
    restored.push(id);
  }
  deps.sql.exec(`UPDATE batches SET undone_at = ? WHERE id = ?`, t, batchId);
  deps.audit("undo_batch", null, actor, { batch_id: batchId, removed: ids.length, restored });
  await deps.indexNow([...ids, ...restored]);
  return { ok: true, removed: ids.length, restored: restored.length };
}

export function listBatchesVault(sql: SqlStorage) {
  return sql.exec(`SELECT b.*, (SELECT COUNT(*) FROM memories m WHERE m.batch_id = b.id) AS remaining FROM batches b ORDER BY created_at DESC LIMIT 100`).toArray();
}
