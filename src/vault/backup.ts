import {
  Backup, BACKUP_FORMAT, BACKUP_VERSION, base64ToBuffer, bufferToBase64, contentHash, normalizeTagList, parseBackup, parseStoredTags, TYPE_ORDER,
} from "../helpers";
import { areaDefs, refreshAreaTerms, relabelAreas } from "./areas";
import { enqueueIndexJobs } from "./jobs";
import { writeMemoryTags } from "./tagging";
import { audit, COLS, EMBED_DIMS, EMBED_MODEL, hydrateMemory, LOCAL_SETTINGS, now } from "./types";

/** Owner rows a backup restores. A non-empty one of these refuses restore unless replace=1. */
export const RESTORE_GUARDED_TABLES = [
  "memories",
  "exclusions",
  "batches",
  "areas",
  "sessions",
  "staged_candidates",
  "skills",
] as const;

/**
 * Wiped on restore, but a row here does not refuse restore.
 * Derived queues and logs only. A content table belongs in RESTORE_GUARDED_TABLES.
 */
export const RESTORE_CLEARED_ONLY_TABLES = [
  "memory_tags",
  "guide_history",
  "audit",
  "jobs",
  "merge_checked",
] as const;

/** Rewritten in place, or instance state that is not part of a vault backup. */
export const RESTORE_KEPT_TABLES = [
  "operating_guide",
  "settings",
  "revoked_grants",
] as const;

export const RESTORE_CLEARED_TABLES = [...RESTORE_GUARDED_TABLES, ...RESTORE_CLEARED_ONLY_TABLES] as const;

export interface BackupDeps {
  sql: SqlStorage;
  ctx: DurableObjectState;
  embedModel?: string;
  strictEmbedDims?: boolean;
  getOperatingGuide: () => Promise<{ content: string; version: number; updated_at: string }>;
  getSettings: () => Promise<unknown>;
  scheduleAlarm: () => Promise<void>;
}

export async function exportVault(deps: BackupDeps, format: "md" | "json" = "md") {
  const guide = await deps.getOperatingGuide();
  const memories = deps.sql.exec(`SELECT ${COLS} FROM memories WHERE status != 'rejected' ORDER BY type, created_at`).toArray().map((r) => hydrateMemory(r)!);
  if (format === "json") return JSON.stringify({ exported_at: now(), guide, settings: await deps.getSettings(), memories }, null, 2);
  let md = `# frank-memory export (${now()})\n\n## Operating Guide (v${guide.version}, ${guide.updated_at})\n\n${guide.content}\n\n# Memories\n`;
  for (const t of [...TYPE_ORDER, ...new Set(memories.map((m) => m.type).filter((x) => !TYPE_ORDER.includes(x)))]) {
    const group = memories.filter((m) => m.type === t);
    if (!group.length) continue;
    md += `\n## ${t}\n\n`;
    for (const m of group) {
      const meta = [m.status, m.area && `area: ${m.area}`, m.source && `source: ${m.source}`, m.source_date && `source date: ${m.source_date}`, `added: ${m.created_at}`, m.confirmed_at && `confirmed: ${m.confirmed_at}`, `id: ${m.id}`].filter(Boolean).join(" · ");
      md += `- ${m.content.replace(/\n/g, " ")}\n  <!-- ${meta} -->\n`;
    }
  }
  return md;
}

export async function backupVault(deps: BackupDeps, opts: { embeddings?: boolean } = {}): Promise<Backup> {
  const all = (q: string) => deps.sql.exec(q).toArray() as any[];
  const withEmbeddings = opts.embeddings !== false;
  return {
    format: BACKUP_FORMAT, version: BACKUP_VERSION, exported_at: now(), embed_model: deps.embedModel ?? EMBED_MODEL,
    guide: await deps.getOperatingGuide(),
    guide_history: all(`SELECT version, content, updated_at, actor FROM guide_history ORDER BY id`),
    settings: Object.fromEntries(all(`SELECT key, value FROM settings`).filter((r) => !LOCAL_SETTINGS.includes(r.key)).map((r) => [r.key, r.value])),
    memories: all(`SELECT id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at,
        similar_to, embedded_hash, embedding, area, area_source, area_hint, helpful_count, harmful_count, flagged_reason, evergreen, tags, provenance, seen_count FROM memories ORDER BY created_at, id`)
      .map((m) => ({ ...m, tags: parseStoredTags(m.tags), embedding: withEmbeddings && m.embedding ? bufferToBase64(m.embedding) : null })),
    exclusions: all(`SELECT id, pattern_hash, description, created_at FROM exclusions ORDER BY created_at, id`),
    batches: all(`SELECT id, source, added, created_at, undone_at FROM batches ORDER BY created_at, id`),
    audit: all(`SELECT action, memory_id, actor, details, timestamp FROM audit ORDER BY id`),
    areas: all(`SELECT name, aliases, description, embedding, summary, summary_updated_at, created_by, created_at FROM areas ORDER BY name`)
      .map((a) => ({ ...a, aliases: JSON.parse(a.aliases), embedding: withEmbeddings && a.embedding ? bufferToBase64(a.embedding) : null })),
    sessions: all(`SELECT id, content, source, content_hash, status, created_at, digested_at FROM sessions ORDER BY created_at, id`),
    staged_candidates: all(`SELECT id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, created_at, updated_at FROM staged_candidates ORDER BY created_at, id`)
      .map((s) => ({ ...s, embedding: withEmbeddings && s.embedding ? bufferToBase64(s.embedding) : null })),
    skills: all(`SELECT id, slug, name, description, content, status, enabled, source_url, source, reason, created_at, updated_at FROM skills ORDER BY slug, updated_at`)
      .map((s) => ({ ...s, enabled: Boolean(s.enabled) })),
  };
}

export async function restoreVault(deps: BackupDeps, input: unknown, opts: { replace?: boolean } = {}, actor = "ui") {
  const parsed = parseBackup(input);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const b = parsed.backup;
  const activeModel = deps.embedModel ?? EMBED_MODEL;
  const sameModel = b.embed_model === activeModel;
  const strictDims = deps.strictEmbedDims !== false;
  const validVec = (buf: ArrayBuffer | null) =>
    buf && buf.byteLength > 0 && buf.byteLength % 4 === 0 && (!strictDims || buf.byteLength === EMBED_DIMS * 4) ? buf : null;
  let memories: (Omit<typeof b.memories[number], "embedding"> & { embedding: ArrayBuffer | null })[];
  try {
    memories = await Promise.all(b.memories.map(async (m) => {
      const hash = await contentHash(m.content);
      const buf = sameModel && m.embedding && m.embedded_hash === hash && m.content_hash === hash ? base64ToBuffer(m.embedding) : null;
      return { ...m, content_hash: hash, embedding: validVec(buf) };
    }));
  } catch {
    return { ok: false, error: "backup contains invalid base64 embedding data" };
  }
  const count = (table: string) => deps.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n as number;
  if (!opts.replace && RESTORE_GUARDED_TABLES.some((table) => count(table) > 0))
    return { ok: false, not_empty: true, error: "This vault already has data. Restoring replaces everything in it; download a backup of it first, then restore with replace." };

  const previous = deps.sql.exec(`SELECT id FROM memories`).toArray().map((r) => r.id as string);
  const reembed = memories.filter((m) => !m.embedding && m.status !== "rejected").length;
  const sessions = b.sessions ?? [];
  const staged = b.staged_candidates ?? [];
  const skills = b.skills ?? [];
  const restored = {
    memories: memories.length, exclusions: b.exclusions.length, batches: b.batches.length, audit: b.audit.length,
    guide_version: b.guide.version, sessions: sessions.length, staged_candidates: staged.length, skills: skills.length,
  };
  try {
    deps.ctx.storage.transactionSync(() => {
      for (const table of RESTORE_CLEARED_TABLES) deps.sql.exec(`DELETE FROM ${table}`);
      deps.sql.exec(`DELETE FROM settings WHERE key NOT IN (${LOCAL_SETTINGS.map(() => "?").join(",")})`, ...LOCAL_SETTINGS);
      for (const m of memories) {
        const tags = normalizeTagList(m.tags);
        deps.sql.exec(`INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at,
            created_at, updated_at, similar_to, embedding, embedded_hash, area, area_source, area_hint,
            helpful_count, harmful_count, flagged_reason, evergreen, tags, provenance, seen_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          m.id, m.content, m.type, m.status, m.supersedes ?? null, m.source ?? null, m.content_hash, m.batch_id ?? null, m.source_date ?? null,
          m.confirmed_at ?? null, m.created_at, m.updated_at, m.similar_to ?? null, m.embedding, m.embedding ? m.content_hash : null,
          m.area ?? null, m.area_source ?? null, m.area_hint ?? null,
          Number(m.helpful_count ?? 0), Number(m.harmful_count ?? 0), m.flagged_reason ?? null, m.evergreen ? 1 : 0, JSON.stringify(tags),
          m.provenance ?? null, m.seen_count == null ? null : Number(m.seen_count));
        if (tags.length) writeMemoryTags(deps.sql, m.id, tags);
      }
      for (const a of b.areas ?? []) {
        const emb = sameModel && a.embedding ? base64ToBuffer(a.embedding) : null;
        deps.sql.exec(`INSERT INTO areas(name, aliases, description, embedding, summary, summary_updated_at, summary_dirty, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          a.name, JSON.stringify(a.aliases), a.description, emb?.byteLength === EMBED_DIMS * 4 ? emb : null,
          a.summary ?? null, a.summary_updated_at ?? null, a.summary ? 0 : 1, a.created_by, a.created_at);
      }
      for (const e of b.exclusions)
        deps.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`, e.id, e.pattern_hash, e.description ?? null, e.created_at);
      for (const x of b.batches)
        deps.sql.exec(`INSERT INTO batches(id, source, added, created_at, undone_at) VALUES (?, ?, ?, ?, ?)`, x.id, x.source ?? null, x.added, x.created_at, x.undone_at ?? null);
      for (const g of b.guide_history)
        deps.sql.exec(`INSERT INTO guide_history(version, content, updated_at, actor) VALUES (?, ?, ?, ?)`, g.version, g.content, g.updated_at, g.actor ?? null);
      deps.sql.exec(`UPDATE operating_guide SET content = ?, version = ?, updated_at = ? WHERE id = 1`, b.guide.content, b.guide.version, b.guide.updated_at);
      for (const [k, v] of Object.entries(b.settings))
        if (!LOCAL_SETTINGS.includes(k)) deps.sql.exec(`INSERT INTO settings(key, value) VALUES (?, ?)`, k, v);
      deps.sql.exec(`INSERT OR IGNORE INTO settings(key, value) VALUES ('approval_mode', 'review')`);
      for (const a of b.audit)
        deps.sql.exec(`INSERT INTO audit(action, memory_id, actor, details, timestamp) VALUES (?, ?, ?, ?, ?)`, a.action, a.memory_id ?? null, a.actor ?? null, a.details ?? null, a.timestamp);
      for (const s of sessions)
        deps.sql.exec(`INSERT INTO sessions(id, content, source, content_hash, status, created_at, digested_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          s.id, s.content, s.source ?? null, s.content_hash, s.status, s.created_at, s.digested_at ?? null);
      for (const s of staged) {
        const emb = sameModel && s.embedding ? base64ToBuffer(s.embedding) : null;
        deps.sql.exec(`INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          s.id, s.content, s.type, s.provenance, s.score, s.seen_count, s.session_id ?? null, s.content_hash,
          emb?.byteLength === EMBED_DIMS * 4 ? emb : null, s.created_at, s.updated_at);
      }
      for (const sk of skills) {
        deps.sql.exec(`INSERT INTO skills(id, slug, name, description, content, status, enabled, source_url, source, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          sk.id, sk.slug, sk.name, sk.description, sk.content, sk.status, sk.enabled ? 1 : 0,
          sk.source_url ?? null, sk.source ?? null, sk.reason ?? null, sk.created_at, sk.updated_at);
      }
      enqueueIndexJobs(deps.sql, [...previous, ...memories.map((m) => m.id)]);
      audit(deps.sql, "restore", null, actor, { from: b.exported_at, replaced: previous.length, ...restored, reembed });
      for (const a of areaDefs(deps.sql)) refreshAreaTerms(deps.sql, a.name);
      relabelAreas(deps.sql, "restore");
    });
  } catch (e) {
    return { ok: false, error: `restore failed and nothing was changed: ${(e as Error).message}` };
  }
  await deps.scheduleAlarm();
  return { ok: true, from: b.exported_at, replaced: previous.length, restored, reembed, note: "The search index is rebuilding in the background; keyword search works meanwhile." };
}
