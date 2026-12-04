// Lightweight cross-area entity tagging: background extraction via TAG_MODEL and memory_tags index management.
import type { Env } from "../env";
import { AI_TIMEOUT_MS, chatText, normalizeTagList, ownerTagBlocklist, parseTags, TAG_MODEL, tagExtractPrompt, withTimeout } from "../helpers";
import { deleteJob, dueJobs, enqueueHashJob, failJob } from "./jobs";
import { TAG_JOB_BATCH, TAG_JOB_MAX_ATTEMPTS } from "./types";

export interface TagDeps {
  sql: SqlStorage;
  env: Env;
  audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => void;
}

export function queueTag(sql: SqlStorage, id: string, contentHash: string) {
  enqueueHashJob(sql, "tag", id, contentHash, true);
}

/** Write normalized tags to both `memories.tags` and the indexed `memory_tags` join table. */
export function writeMemoryTags(sql: SqlStorage, id: string, rawTags: string[]) {
  const tags = normalizeTagList(rawTags);
  sql.exec(`UPDATE memories SET tags = ? WHERE id = ?`, JSON.stringify(tags), id);
  sql.exec(`DELETE FROM memory_tags WHERE memory_id = ?`, id);
  for (const tag of tags) {
    sql.exec(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, ?)`, id, tag);
  }
}

/** Remove tag links and any pending tag job (called on delete, reject, or forget). */
export function clearMemoryTags(sql: SqlStorage, id: string) {
  sql.exec(`DELETE FROM memory_tags WHERE memory_id = ?`, id);
  deleteJob(sql, "tag", id);
}

/** Known tags in the vault, most frequently used first. */
export function listKnownTags(sql: SqlStorage, limit = 200): string[] {
  return sql.exec(
    `SELECT mt.tag FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
     WHERE m.status IN ('active','proposed') GROUP BY mt.tag ORDER BY COUNT(*) DESC, mt.tag LIMIT ?`,
    limit,
  ).toArray().map((r) => r.tag as string);
}

/** Extract 0–4 concrete entity/topic tags for queued memories in the background (alarm). */
export async function tagInBackground(deps: TagDeps): Promise<number> {
  const { sql, env } = deps;
  const jobs = dueJobs(sql, "tag", TAG_JOB_BATCH);
  if (!jobs.length) return 0;
  const exclude = ownerTagBlocklist(env.OWNER_NAME);
  const known = listKnownTags(sql, 60).filter((t) => !exclude.has(t));
  let tagged = 0;
  for (const j of jobs) {
    const id = j.target_id, hash = j.content_hash ?? "";
    const m = sql.exec(`SELECT content, status, content_hash FROM memories WHERE id = ?`, id).toArray()[0];
    if (!m || m.content_hash !== hash || (m.status !== "active" && m.status !== "proposed")) {
      deleteJob(sql, "tag", id);
      continue;
    }
    try {
      const r = await withTimeout(env.AI.run(TAG_MODEL as any, {
        messages: [{ role: "user", content: tagExtractPrompt(m.content as string, known, env.OWNER_NAME) }],
        max_tokens: 60, temperature: 0,
      }), AI_TIMEOUT_MS, "tag model");
      const tags = parseTags(chatText(r), exclude);
      if (!tags) throw new Error("tag model gave no usable answer");
      const cur = sql.exec(`SELECT content_hash, status FROM memories WHERE id = ?`, id).toArray()[0];
      if (cur && cur.content_hash === hash && (cur.status === "active" || cur.status === "proposed")) {
        writeMemoryTags(sql, id, tags);
        for (const t of tags) if (!known.includes(t)) known.push(t);
        tagged++;
      }
      deleteJob(sql, "tag", id, { contentHash: hash });
    } catch (e) {
      const { gaveUp } = failJob(sql, "tag", id, j.attempts + 1, (e as Error).message, { maxAttempts: TAG_JOB_MAX_ATTEMPTS });
      if (gaveUp) deps.audit("tag_gave_up", id, "system", { error: (e as Error).message });
    }
  }
  return tagged;
}
