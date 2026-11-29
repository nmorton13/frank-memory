import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { defaultGuide } from "./guide";
import {
  Backup, AI_TIMEOUT_MS, bestMatch, classifySimilarity, cosine, coerceItems, contentHash, sha256Hex, ImportItem, isMemoryStatus, isMemoryType,
  looksLikeSecret, MAX_CONTENT_LEN, MAX_GUIDE_LEN, MAX_IMPORT_ITEMS, MAX_IMPORT_TEXT, MemoryStatus, MemoryType, metadataProblem, parseRetentionDays, Retention, RETENTION_DEFAULTS, RETENTION_KEYS,
  retentionCutoff, splitImportText,
  AREA_ALIAS_SIM, AREA_MIN_MEMORIES, AREA_MODEL, AREA_SUMMARY_MIN_MEMORIES, AreaDef, areaDescriptionPrompt, areaLabelPrompt, areaSummaryPrompt, cleanAreaSummary, PROJECT_STALE_DAYS, SUMMARY_MODEL,
  fillOwner, namesNoOne, parseQuality, QUALITY_MODEL, QUALITY_TIMEOUT_MS, qualityPrompt,
  CLEF_MIN_CONFLICT,
  aliasOf, areaConfirmPrompt, areaPreferencePrompt, chatText, cleanMerged, isNothingMissing, isYes, lostDetails, MERGE_MIN_SIM, MERGE_MODEL, mergeCheckPrompt, mergePrompt, sameFactPrompt, closestArea, normalizeArea, parseAreaNames, pickArea, resolveArea, unitVector, withTimeout,
} from "./helpers";
import {
  AREA_JOB_BATCH, AREA_JOB_MAX_ATTEMPTS, CLEANUP_EVERY_MS, COLS, EMBED_MODEL, FORGET_PAGE, indexRetryMs,
  ListFilters, Memory, MERGE_JOB_BATCH, MERGE_JOB_MAX_ATTEMPTS, MERGE_MAX_WAIT_MS, MergeRow, newId, now, PHRASE_MATCH, RecallHit, UNTOUCHED,
} from "./vault/types";
import { migrateVault } from "./vault/schema";
import { embedTexts, getIndexStatus, queueIndexJobs, syncIndexJobs } from "./vault/index-sync";
import { judgeConflicts, recallMemories } from "./vault/recall";
import { backupVault, exportVault, restoreVault } from "./vault/backup";

export { EMBED_MODEL };
export type { ListFilters, Memory, RecallHit };

/**
 * One vault = one Durable Object (SQLite backend). Address with
 * env.MEMORY_VAULT.getByName("personal"). All methods are public RPC.
 */
export class MemoryVault extends DurableObject<Env> {
  private sql: SqlStorage;
  /** Memories a sync pass in this instance is working on, so concurrent passes don't race on them. */
  private indexing = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Daily history cleanup and index retries run on a Durable Object alarm; make sure schema and alarm are ready.
    ctx.blockConcurrencyWhile(async () => {
      migrateVault(this.sql, this.env, {
        relabelAreas: (run) => this.relabelAreas(run),
        clearArea: (id) => this.writeArea(id, null, null, null),
      });
      await this.scheduleAlarm();
    });
  }

  // ---------- areas ----------
  private areaDefs(): AreaDef[] {
    return this.sql.exec(`SELECT name, aliases FROM areas ORDER BY name`).toArray()
      .map((r) => ({ name: r.name as string, aliases: JSON.parse(r.aliases as string) as string[] }));
  }

  /** Mark an area's living summary as needing a background refresh. */
  private markAreaSummaryDirty(area: string | null | undefined) {
    if (area) this.sql.exec(`UPDATE areas SET summary_dirty = 1 WHERE name = ?`, area);
  }

  /** Set a memory's area and its keyword-search terms (the area's name and aliases). Not an edit: updated_at stays. */
  private writeArea(id: string, area: string | null, source: string | null, hint: string | null, prevArea?: string | null, skipDirty = false, areas?: AreaDef[]) {
    const prev = prevArea !== undefined ? prevArea : (this.sql.exec(`SELECT area FROM memories WHERE id = ?`, id).toArray()[0]?.area as string | null | undefined);
    this.sql.exec(`UPDATE memories SET area = ?, area_source = ?, area_hint = ?, area_terms = ? WHERE id = ?`,
      area, source, hint, this.areaTerms(area, areas), id);
    if (!skipDirty && prev !== area) {
      this.markAreaSummaryDirty(prev);
      this.markAreaSummaryDirty(area);
    }
  }
  private areaTerms(area: string | null, areas?: AreaDef[]): string | null {
    if (!area) return null;
    const aliases = areas
      ? (areas.find((a) => a.name === area)?.aliases ?? [])
      : (() => {
        const r = this.sql.exec(`SELECT aliases FROM areas WHERE name = ?`, area).toArray()[0];
        return r ? (JSON.parse(r.aliases as string) as string[]) : [];
      })();
    return [area, ...aliases].map((t) => t.replace(/-/g, " ")).join(" ");
  }
  private refreshAreaTerms(area: string) {
    this.sql.exec(`UPDATE memories SET area_terms = ? WHERE area = ?`, this.areaTerms(area), area);
  }

  /** Area names the owner removed: never created again, and treated as "general" when suggested. */
  private blockedAreas(): string[] {
    const r = this.sql.exec(`SELECT value FROM settings WHERE key = 'blocked_areas'`).toArray()[0];
    return r ? (JSON.parse(r.value as string) as string[]) : [];
  }
  private setBlockedAreas(names: string[]) {
    this.sql.exec(`INSERT INTO settings(key, value) VALUES ('blocked_areas', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      JSON.stringify([...new Set(names)].sort()));
  }

  /**
   * Label one memory by the area rules (pickArea). An agent's choice sticks until an agent changes it, and the
   * model's label sticks until the content changes (`reset`). A memory the rules leave
   * general is queued for background labeling.
   */
  private labelArea(id: string, opts: { explicit?: string | null; areas?: AreaDef[]; run?: string; reset?: boolean; skipDirty?: boolean } = {}) {
    const m = this.sql.exec(`SELECT content, type, source, status, content_hash, supersedes, area, area_source, area_hint,
        (SELECT o.area FROM memories o WHERE o.id = memories.supersedes) AS inherited FROM memories WHERE id = ?`, id).toArray()[0];
    if (!m) return;
    // The owner's choice (or undo) is never changed automatically.
    if (m.area_source === "owner") { this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ?`, id); return; }
    const areas = opts.areas ?? this.areaDefs();
    const background = !opts.reset && m.area_source === "model";
    if (background && m.area && !opts.explicit) return;
    const explicit = opts.explicit ?? (m.area_source === "agent" ? ((m.area ?? m.area_hint) as string | null) : null);
    let pick: { area: string | null; source: string | null; hint: string | null } = pickArea(
      m as { content: string; type: string; source: string | null }, { explicit, inherited: m.inherited as string | null }, areas);
    // The model already looked at this memory: keep its verdict, and use its suggested name once that is an area.
    if (background && !pick.area && !explicit) {
      const named = m.area_hint ? resolveArea(m.area_hint as string, areas) : null;
      pick = named ? { area: named, source: "model", hint: null } : { area: null, source: "model", hint: m.area_hint as string | null };
    }
    if (pick.hint && this.blockedAreas().includes(pick.hint)) pick = { ...pick, hint: null };
    if (pick.area !== m.area || pick.source !== m.area_source || pick.hint !== m.area_hint) {
      this.writeArea(id, pick.area, pick.source, pick.hint, m.area as string | null, opts.skipDirty);
      if (pick.area !== m.area) this.audit("area", id, "system", { from: m.area, to: pick.area, by: pick.source, run: opts.run ?? id });
    }
    const live = m.status === "active" || m.status === "proposed";
    if (!pick.area && live && pick.source !== "agent" && pick.source !== "model")
      this.sql.exec(`INSERT INTO area_jobs(memory_id, content_hash, next_at) VALUES (?, ?, ?)
        ON CONFLICT(memory_id) DO UPDATE SET content_hash = excluded.content_hash, attempts = 0, next_at = excluded.next_at, last_error = NULL
        WHERE area_jobs.content_hash != excluded.content_hash`, id, m.content_hash, now());
    else this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ?`, id);
  }

  /** Create an area for each name AREA_MIN_MEMORIES live memories point to, then label general memories again. */
  private promoteAreas(run = `write-${now()}`, relabel = false) {
    const ready = this.sql.exec(`SELECT area_hint AS name FROM memories WHERE area IS NULL AND area_hint IS NOT NULL
        AND status IN ('active','proposed') GROUP BY area_hint HAVING COUNT(*) >= ?`, AREA_MIN_MEMORIES).toArray();
    if (!ready.length && !relabel) return;
    const blocked = this.blockedAreas();
    for (const r of ready) {
      if (blocked.includes(r.name as string) || this.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, r.name).toArray().length) continue;
      this.sql.exec(`INSERT INTO areas(name, created_by, created_at) VALUES (?, 'auto', ?)`, r.name, now());
      this.audit("area_created", null, "system", { name: r.name, run });
    }
    const areas = this.areaDefs();
    for (const r of this.sql.exec(
      `SELECT id FROM memories WHERE area IS NULL AND (area_source IS NULL OR area_hint IS NOT NULL OR supersedes IS NOT NULL OR instr(lower(coalesce(source, '')), 'repo') > 0)`,
    ).toArray())
      this.labelArea(r.id as string, { areas, run, skipDirty: true });
  }

  /** Label every memory again, e.g. after the areas migration or a restore. */
  private relabelAreas(run: string) {
    const areas = this.areaDefs();
    // Oldest first, so a replacement inherits its predecessor's area.
    for (const r of this.sql.exec(`SELECT id FROM memories ORDER BY created_at`).toArray()) this.labelArea(r.id as string, { areas, run });
    this.promoteAreas(run);
  }

  /**
   * Label memories the rules left general, in the background (alarm), by asking AREA_MODEL. Not by embedding: on a
   * real vault that put memories into the closest existing area before their own area existed (HodlJuice into LFKai).
   * Failures leave the memory general and retry with backoff.
   */
  private async labelAreasInBackground(): Promise<boolean> {
    await this.describeAreas();
    const jobs = this.sql.exec(
      `SELECT j.memory_id, j.content_hash, j.attempts FROM area_jobs j LEFT JOIN memories m ON m.id = j.memory_id
       WHERE j.next_at <= ? ORDER BY (m.type = 'preference'), j.next_at LIMIT ?`,
      now(), AREA_JOB_BATCH,
    ).toArray();
    if (!jobs.length) return false;
    const areas = this.areaDefs();
    const vecs = this.areaVectors();
    const blocked = this.blockedAreas();
    const run = `background-${now()}`;
    let changed = false;
    const touchedAreas = new Set<string>();
    for (const j of jobs) {
      const id = j.memory_id as string, hash = j.content_hash as string;
      const m = this.sql.exec(`SELECT content, type, status, content_hash, area, area_source FROM memories WHERE id = ?`, id).toArray()[0];
      if (!m || m.content_hash !== hash || m.area || m.area_source === "agent" || m.area_source === "owner" || (m.status !== "active" && m.status !== "proposed")) {
        this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ?`, id);
        continue;
      }
      try {
        const names = await this.askAreaModel(m as { content: string; type: string }, areas);
        let pick: { area: string | null; hint: string | null; source: string } = { area: null, hint: null, source: "model" };
        const suggested = names.length === 1 ? normalizeArea(names[0]) : null;
        const name = suggested && !blocked.includes(suggested) ? suggested : null;
        if (name) {
          const direct = resolveArea(name, areas);
          const learned = direct ? null : await this.learnAlias(name, areas, vecs);
          const known = direct ?? learned?.area ?? null;
          if (learned?.added) changed = true;
          // An existing area only after a second yes/no check. A new name only counts toward creating that area,
          // and never for a preference.
          if (known) {
            if (await this.confirmArea(m as { content: string; type: string }, known)) pick = { area: known, hint: null, source: "model" };
          } else if (m.type !== "preference") pick = { area: null, hint: name, source: "model" };
        }
        // Only if the memory didn't change, and nobody gave it an area, while the model was answering.
        const cur = this.sql.exec(`SELECT content_hash, area, area_source FROM memories WHERE id = ?`, id).toArray()[0];
        if (cur && cur.content_hash === hash && !cur.area && cur.area_source !== "agent" && cur.area_source !== "owner") {
          this.writeArea(id, pick.area, pick.source, pick.hint, null, true, areas);
          if (pick.area) {
            touchedAreas.add(pick.area);
            this.audit("area", id, "system", { from: null, to: pick.area, by: pick.source, run });
          }
        }
        this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ? AND content_hash = ?`, id, hash);
      } catch (e) {
        const attempts = (j.attempts as number) + 1;
        if (attempts >= AREA_JOB_MAX_ATTEMPTS) {
          this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ?`, id);
          this.audit("area_gave_up", id, "system", { error: (e as Error).message });
        } else this.sql.exec(`UPDATE area_jobs SET attempts = ?, next_at = ?, last_error = ? WHERE memory_id = ?`,
          attempts, new Date(Date.now() + indexRetryMs(attempts)).toISOString(), (e as Error).message, id);
      }
    }
    if (touchedAreas.size) {
      const list = [...touchedAreas];
      this.sql.exec(`UPDATE areas SET summary_dirty = 1 WHERE name IN (${list.map(() => "?").join(",")})`, ...list);
    }
    // New aliases can match general memories by name; new hints can reach AREA_MIN_MEMORIES.
    this.promoteAreas(run, changed);
    return true;
  }

  /** Ask AREA_MODEL which area a memory is about. Throws when the model is unavailable or answers nonsense. */
  private async askAreaModel(m: { content: string; type: string }, areas: AreaDef[]): Promise<string[]> {
    const described = this.sql.exec(`SELECT name, description FROM areas ORDER BY name`).toArray() as { name: string; description: string }[];
    const r = await withTimeout(this.env.AI.run(AREA_MODEL as any, {
      messages: [{ role: "user", content: areaLabelPrompt(m, described.length ? described : areas.map((a) => ({ name: a.name, description: "" }))) }],
      max_tokens: 40, temperature: 0,
    }), AI_TIMEOUT_MS, "area model");
    const names = parseAreaNames(chatText(r));
    if (!names) throw new Error("area model gave no usable answer");
    return names;
  }

  /** Ask AREA_MODEL to confirm a placement: for a preference, that it applies only in that area. */
  private async confirmArea(m: { content: string; type: string }, area: string): Promise<boolean> {
    const a = this.sql.exec(`SELECT name, description FROM areas WHERE name = ?`, area).toArray()[0] as { name: string; description: string };
    const prompt = m.type === "preference" ? areaPreferencePrompt(m.content, a) : areaConfirmPrompt(m.content, a);
    const r = await withTimeout(this.env.AI.run(AREA_MODEL as any, {
      messages: [{ role: "user", content: prompt }], max_tokens: 5, temperature: 0,
    }), AI_TIMEOUT_MS, "area model");
    const answer = chatText(r).toLowerCase();
    if (!/^(yes|no)\b/.test(answer)) throw new Error("area model gave no usable answer");
    return answer.startsWith("yes");
  }

  /** A name the model suggests that is really an existing area: record it as an alias and return the area. */
  private async learnAlias(name: string, areas: AreaDef[], vecs: { name: string; vec: Float32Array }[]): Promise<{ area: string; added: boolean } | null> {
    let area = aliasOf(name, areas);
    if (!area && vecs.length) {
      const v = await this.embed([name.replace(/-/g, " ")]);
      if (v) area = closestArea(v[0], vecs, AREA_ALIAS_SIM, 0);
    }
    if (!area) return null;
    const def = areas.find((a) => a.name === area)!;
    const added = !def.aliases.includes(name);
    if (added) {
      def.aliases.push(name);
      this.sql.exec(`UPDATE areas SET aliases = ? WHERE name = ?`, JSON.stringify(def.aliases), area);
      this.refreshAreaTerms(area);
      this.audit("area_alias", null, "system", { area, alias: name });
    }
    return { area, added };
  }

  /** Write a one-line description for areas that lack one (AREA_MODEL) and embed it, for matching by embedding. */
  private async describeAreas() {
    for (const a of this.sql.exec(`SELECT name, description FROM areas WHERE embedding IS NULL ORDER BY created_at LIMIT 3`).toArray()) {
      const name = a.name as string;
      let description = a.description as string;
      if (!description) {
        const samples = this.sql.exec(`SELECT content FROM memories WHERE area = ? AND status IN ('active','proposed') ORDER BY updated_at DESC LIMIT 8`, name)
          .toArray().map((r) => r.content as string);
        try {
          const r = await withTimeout(this.env.AI.run(AREA_MODEL as any, {
            messages: [{ role: "user", content: areaDescriptionPrompt(name, samples) }], max_tokens: 60, temperature: 0,
          }), AI_TIMEOUT_MS, "area model");
          description = chatText(r).split("\n")[0].replace(/^["']|["']$/g, "").slice(0, 200);
        } catch (e) { console.warn("area description failed:", (e as Error).message); }
        if (!description) continue; // retried on the next alarm
      }
      const v = await this.embed([`${name.replace(/-/g, " ")}: ${description}`]);
      this.sql.exec(`UPDATE areas SET description = ?, embedding = ? WHERE name = ?`, description, v ? new Float32Array(v[0]).buffer : null, name);
    }
  }

  private areaVectors(): { name: string; vec: Float32Array }[] {
    return this.sql.exec(`SELECT name, embedding FROM areas WHERE embedding IS NOT NULL`).toArray()
      .map((r) => ({ name: r.name as string, vec: new Float32Array(r.embedding as ArrayBuffer) }));
  }

  /**
   * Build or refresh living summaries for dirty areas (up to 2 per alarm, or one specific area on demand).
   * Summaries are returned by agent recall when an area outgrows its whole-area budget, and shown in the dashboard.
   */
  private async summarizeAreas(onlyArea?: string): Promise<number> {
    // Wait until background area labeling settles so bulk imports don't regenerate summaries repeatedly.
    if (!onlyArea && this.sql.exec(`SELECT 1 FROM area_jobs LIMIT 1`).toArray().length) return 0;
    const rows = (onlyArea
      ? this.sql.exec(`SELECT name, description FROM areas WHERE name = ?`, onlyArea).toArray()
      : this.sql.exec(`SELECT name, description FROM areas WHERE summary_dirty = 1 ORDER BY summary_updated_at IS NOT NULL, summary_updated_at LIMIT 2`).toArray()
    ) as { name: string; description: string }[];
    let updated = 0;
    for (const a of rows) {
      const mems = this.sql.exec(
        `SELECT type, content, updated_at FROM memories WHERE area = ? AND status IN ('active','proposed')
         ORDER BY (status = 'proposed'), (confirmed_at IS NULL), updated_at DESC LIMIT 60`,
        a.name,
      ).toArray() as { type: string; content: string; updated_at: string }[];
      if (mems.length < AREA_SUMMARY_MIN_MEMORIES) {
        this.sql.exec(`UPDATE areas SET summary = NULL, summary_updated_at = NULL, summary_dirty = 0 WHERE name = ?`, a.name);
        continue;
      }
      try {
        const r = await withTimeout(this.env.AI.run(SUMMARY_MODEL as any, {
          messages: [{ role: "user", content: areaSummaryPrompt(a.name, a.description, mems) }],
          max_tokens: 320, temperature: 0,
        }), AI_TIMEOUT_MS, "area summary");
        const summary = cleanAreaSummary(chatText(r));
        if (!summary) continue;
        this.sql.exec(`UPDATE areas SET summary = ?, summary_updated_at = ?, summary_dirty = 0 WHERE name = ?`, summary, now(), a.name);
        updated++;
      } catch (e) { console.warn("area summary failed:", (e as Error).message); }
    }
    return updated;
  }

  /** Refresh one area's living summary on demand (from the dashboard). */
  async refreshAreaSummary(name: string, actor = "ui") {
    const canonical = normalizeArea(name);
    if (!canonical || !this.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, canonical).toArray().length)
      return { ok: false, error: "area not found" };
    this.markAreaSummaryDirty(canonical);
    const updated = await this.summarizeAreas(canonical);
    const row = this.sql.exec(`SELECT summary, summary_updated_at FROM areas WHERE name = ?`, canonical).one();
    this.audit("area_summary_refresh", null, actor, { area: canonical, updated: updated > 0 });
    return { ok: true, area: canonical, summary: (row.summary as string | null) ?? null, summary_updated_at: (row.summary_updated_at as string | null) ?? null };
  }

  // ---------- areas: owner actions (dashboard) ----------
  /** The owner sets a memory's area (null or "general" = no area). A new name creates the area. The choice sticks. */
  async setMemoryArea(id: string, area: string | null, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    const general = area === null || area.trim().toLowerCase() === "general";
    const name = general ? null : normalizeArea(area);
    if (!general && !name) return { ok: false, error: "that name is too generic or empty for an area" };
    const target = name ? resolveArea(name, this.areaDefs()) ?? name : null;
    if (target && !this.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, target).toArray().length) {
      this.sql.exec(`INSERT INTO areas(name, created_by, created_at) VALUES (?, 'owner', ?)`, target, now());
      this.setBlockedAreas(this.blockedAreas().filter((b) => b !== target));
      this.audit("area_created", null, actor, { name: target });
    }
    this.writeArea(id, target, "owner", null);
    this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ?`, id);
    this.audit("area", id, actor, { from: m.area, to: target, by: "owner" });
    await this.scheduleAlarm(); // a new area gets its description
    return { ok: true, area: target };
  }

  /**
   * Move every memory of `from` into `into` and keep `from` (and its aliases) as aliases of `into`, so it is never
   * created again. Into a new name, this is a rename.
   */
  async mergeArea(from: string, into: string, actor = "ui") {
    const src = normalizeArea(from), dst = normalizeArea(into);
    const a = src ? this.sql.exec(`SELECT * FROM areas WHERE name = ?`, src).toArray()[0] : undefined;
    if (!a) return { ok: false, error: `no area named ${from}` };
    if (!dst) return { ok: false, error: "that name is too generic or empty for an area" };
    const target = resolveArea(dst, this.areaDefs().filter((d) => d.name !== src)) ?? dst;
    if (target === src) return { ok: false, error: "that is the same area" };
    const aliases = [...(JSON.parse(a.aliases as string) as string[]), src!];
    const existing = this.sql.exec(`SELECT aliases FROM areas WHERE name = ?`, target).toArray()[0];
    if (existing) {
      const merged = [...new Set([...(JSON.parse(existing.aliases as string) as string[]), ...aliases])].filter((x) => x !== target);
      this.sql.exec(`UPDATE areas SET aliases = ? WHERE name = ?`, JSON.stringify(merged), target);
    } else {
      // A rename keeps the description and its embedding.
      this.sql.exec(`INSERT INTO areas(name, aliases, description, embedding, created_by, created_at) VALUES (?, ?, ?, ?, 'owner', ?)`,
        target, JSON.stringify(aliases.filter((x) => x !== target)), a.description, a.embedding, now());
    }
    const moved = this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE area = ?`, src).one().n as number;
    this.sql.exec(`UPDATE memories SET area = ? WHERE area = ?`, target, src);
    this.sql.exec(`DELETE FROM areas WHERE name = ?`, src);
    this.setBlockedAreas(this.blockedAreas().filter((b) => b !== target));
    this.refreshAreaTerms(target);
    this.audit(existing ? "area_merge" : "area_rename", null, actor, { from: src, into: target, memories: moved });
    return { ok: true, into: target, memories: moved, renamed: !existing };
  }

  /** Remove an area: its memories become general (and are labeled again), and the name is never created again. */
  async removeArea(name: string, actor = "ui") {
    const n = normalizeArea(name);
    if (!n || !this.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, n).toArray().length) return { ok: false, error: `no area named ${name}` };
    const ids = this.sql.exec(`SELECT id FROM memories WHERE area = ?`, n).toArray().map((r) => r.id as string);
    this.sql.exec(`DELETE FROM areas WHERE name = ?`, n);
    this.setBlockedAreas([...this.blockedAreas(), n]);
    for (const id of ids) this.writeArea(id, null, null, null);
    const areas = this.areaDefs();
    for (const id of ids) this.labelArea(id, { areas, run: `remove-${n}` });
    this.audit("area_removed", null, actor, { name: n, memories: ids.length });
    await this.scheduleAlarm();
    return { ok: true, memories: ids.length };
  }

  async removedAreas() { return this.blockedAreas(); }

  /** Allow a removed area name to be created again: general memories are labeled afresh, so it can come back. */
  async unblockArea(name: string, actor = "ui") {
    const n = normalizeArea(name);
    this.setBlockedAreas(this.blockedAreas().filter((b) => b !== n));
    for (const r of this.sql.exec(`SELECT id FROM memories WHERE area IS NULL AND (area_source IS NULL OR area_source = 'model')`).toArray())
      this.writeArea(r.id as string, null, null, null);
    this.relabelAreas(`unblock-${n}`);
    this.audit("area_unblocked", null, actor, { name: n });
    await this.scheduleAlarm();
    return { ok: true };
  }

  /** Recent automatic labeling runs (from the audit log), newest first. */
  async areaRuns(limit = 20) {
    return this.sql.exec(`SELECT json_extract(details, '$.run') AS run, COUNT(*) AS changes, MIN(timestamp) AS started, MAX(timestamp) AS finished,
        SUM(json_extract(details, '$.undone') IS NOT NULL) AS undone
      FROM audit WHERE action = 'area' AND actor = 'system' AND json_extract(details, '$.run') IS NOT NULL
      GROUP BY run ORDER BY finished DESC LIMIT ?`, limit).toArray();
  }

  /**
   * Undo an automatic labeling run: each memory it changed goes back to its earlier area, unless it changed again
   * since. The restored labels count as the owner's, so they stick.
   */
  async undoAreaRun(run: string, actor = "ui") {
    const rows = this.sql.exec(`SELECT id, memory_id, details FROM audit WHERE action = 'area' AND actor = 'system'
        AND json_extract(details, '$.run') = ? AND json_extract(details, '$.undone') IS NULL ORDER BY id DESC`, run).toArray();
    let restored = 0;
    for (const r of rows) {
      const d = JSON.parse(r.details as string) as { from: string | null; to: string | null };
      const m = this.get(r.memory_id as string);
      if (m && m.area === d.to) {
        const back = d.from && this.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, d.from).toArray().length ? d.from : null;
        this.writeArea(m.id, back, "owner", null);
        this.sql.exec(`DELETE FROM area_jobs WHERE memory_id = ?`, m.id);
        restored++;
      }
      this.sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, now(), r.id);
    }
    this.audit("area_undo", null, actor, { run, restored });
    return { ok: true, restored };
  }

  async listAreas() {
    return this.sql.exec(`SELECT a.name, a.aliases, a.description, a.summary, a.summary_updated_at, a.summary_dirty, a.created_by, a.created_at,
        (SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) AS memories
      FROM areas a ORDER BY a.name`).toArray()
      .map((r) => ({
        name: r.name as string, aliases: JSON.parse(r.aliases as string) as string[], description: r.description as string,
        summary: (r.summary as string | null) ?? null, summary_updated_at: (r.summary_updated_at as string | null) ?? null,
        summary_dirty: Boolean(r.summary_dirty),
        created_by: r.created_by as string, created_at: r.created_at as string, memories: r.memories as number,
      }));
  }

  // ---------- merging repeats ----------
  /** Queue an active memory to be checked, in the background, for a repeat of another one. */
  private queueMerge(id: string) {
    this.sql.exec(`INSERT INTO merge_jobs(memory_id, content_hash, next_at) SELECT id, content_hash, ? FROM memories WHERE id = ? AND status = 'active'
      ON CONFLICT(memory_id) DO UPDATE SET content_hash = excluded.content_hash, attempts = 0, next_at = excluded.next_at, last_error = NULL`, now(), id);
  }

  private mergeRow(id: string): MergeRow | null {
    return (this.sql.exec(`SELECT id, content, type, area, source_date, created_at, supersedes, content_hash, embedded_hash, embedding
      FROM memories WHERE id = ? AND status = 'active' AND ${UNTOUCHED}`, id).toArray()[0] as unknown as MergeRow) ?? null;
  }

  /** The most similar other active memory of the same type and area, if it is close enough to be a repeat. */
  private closestRepeat(m: MergeRow): MergeRow | null {
    const vec = new Float32Array(m.embedding!);
    let best: { row: MergeRow; sim: number } | null = null;
    for (const r of this.sql.exec(`SELECT id, content, type, area, source_date, created_at, supersedes, content_hash, embedded_hash, embedding
        FROM memories WHERE status = 'active' AND type = ? AND area IS ? AND id != ? AND embedding IS NOT NULL AND embedded_hash = content_hash
        AND ${UNTOUCHED} AND id NOT IN (SELECT memory_id FROM area_jobs)`, m.type, m.area, m.id)) {
      const sim = cosine(vec, new Float32Array(r.embedding as ArrayBuffer));
      if (sim >= MERGE_MIN_SIM && (!best || sim > best.sim)) best = { row: r as unknown as MergeRow, sim };
    }
    return best?.row ?? null;
  }

  /**
   * Check queued memories for repeats (alarm) and replace each repeat pair with one memory, keeping both in history.
   * MERGE_MODEL decides and writes; a merge that loses a detail or fails the final check leaves both memories as they are.
   */
  private async mergeInBackground() {
    const jobs = this.sql.exec(`SELECT memory_id, content_hash, attempts FROM merge_jobs WHERE next_at <= ? ORDER BY next_at LIMIT ?`,
      now(), MERGE_JOB_BATCH).toArray();
    if (!jobs.length) return;
    const run = `merge-${now()}`;
    const changed: string[] = [];
    for (const j of jobs) {
      const id = j.memory_id as string, hash = j.content_hash as string;
      const done = () => this.sql.exec(`DELETE FROM merge_jobs WHERE memory_id = ? AND content_hash = ?`, id, hash);
      const m = this.mergeRow(id);
      if (!m || m.content_hash !== hash) { done(); continue; }
      // Wait (without counting it as a failure, for up to a day) until the memory is embedded and its area is
      // settled, so it is compared within the right area.
      if (m.embedded_hash !== m.content_hash || this.sql.exec(`SELECT 1 FROM area_jobs WHERE memory_id = ?`, id).toArray().length) {
        if (Date.now() - Date.parse(m.created_at) > MERGE_MAX_WAIT_MS) done();
        else this.sql.exec(`UPDATE merge_jobs SET next_at = ?, last_error = ? WHERE memory_id = ?`,
          new Date(Date.now() + 60_000).toISOString(), "waiting for its embedding or area", id);
        continue;
      }
      const other = this.closestRepeat(m);
      const pair = other && [m.content_hash, other.content_hash].sort().join(":");
      if (!other || this.sql.exec(`SELECT 1 FROM merge_checked WHERE pair = ?`, pair).toArray().length) { done(); continue; }
      try {
        const content = await this.askMerge(m, other);
        const mergedHash = content === null ? null : await contentHash(content);
        // Only if neither memory changed while the model was answering.
        const a = this.mergeRow(m.id), b = this.mergeRow(other.id);
        if (content !== null && a?.content_hash === m.content_hash && b?.content_hash === other.content_hash)
          changed.push(...this.applyMerge(a, b, content, mergedHash!, run));
        this.sql.exec(`INSERT OR IGNORE INTO merge_checked(pair, checked_at) VALUES (?, ?)`, pair, now());
        done();
      } catch (e) { this.retryMerge(id, j.attempts as number, (e as Error).message); }
    }
    if (changed.length) await this.syncIndex(changed);
  }

  private retryMerge(id: string, attempts: number, error: string) {
    if (attempts + 1 >= MERGE_JOB_MAX_ATTEMPTS) {
      this.sql.exec(`DELETE FROM merge_jobs WHERE memory_id = ?`, id);
      this.audit("merge_gave_up", id, "system", { error });
    } else this.sql.exec(`UPDATE merge_jobs SET attempts = ?, next_at = ?, last_error = ? WHERE memory_id = ?`,
      attempts + 1, new Date(Date.now() + indexRetryMs(attempts + 1)).toISOString(), error, id);
  }

  /** Ask MERGE_MODEL whether two memories repeat one fact, and for the memory that replaces both (null: keep both). */
  private async askMerge(a: MergeRow, b: MergeRow): Promise<string | null> {
    const ask = async (content: string, max: number) => chatText(await withTimeout(this.env.AI.run(MERGE_MODEL as any, {
      messages: [{ role: "user", content }], max_tokens: max, temperature: 0,
    }), AI_TIMEOUT_MS, "merge model"));
    const same = await ask(sameFactPrompt(a.type, a.content, b.content), 5);
    if (!same) throw new Error("merge model gave no answer");
    if (!isYes(same)) return null;
    // Second lock: never merge two versions of a fact that changed. Without Clef, Llama's answer decides alone.
    const conflict = await this.judgeConflicts([{ a: a.content, b: b.content }]);
    if (conflict && conflict[0] >= CLEF_MIN_CONFLICT) {
      this.audit("merge_refused", b.id, "system", { with: a.id, reason: "contradiction", conflict: Number(conflict[0].toFixed(4)) });
      return null;
    }
    // The fuller memory as it is, if it already holds everything; otherwise a merged one.
    const [short, long] = a.content.length <= b.content.length ? [a, b] : [b, a];
    if (!lostDetails(short.content, long.content).length && isNothingMissing(await ask(mergeCheckPrompt(a.content, b.content, long.content), 600)))
      return long.content;
    const merged = cleanMerged(await ask(mergePrompt(a.content, b.content), 600));
    if (!merged || merged.length > MAX_CONTENT_LEN || looksLikeSecret(merged)) return null;
    if (lostDetails(a.content, merged).length || lostDetails(b.content, merged).length) return null;
    return isNothingMissing(await ask(mergeCheckPrompt(a.content, b.content, merged), 600)) ? merged : null;
  }

  /** Replace two repeats with one: the fuller memory as it is, or a new merged one. Returns the ids to re-index. */
  private applyMerge(a: MergeRow, b: MergeRow, content: string, hash: string, run: string): string[] {
    const kept = content === a.content ? a : content === b.content ? b : null;
    if (kept) {
      const other = kept === a ? b : a;
      if (!kept.supersedes) this.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, other.id, kept.id);
      this.markSuperseded(other.id, kept.id, "system");
      this.audit("merge", kept.id, "system", { run, into: kept.id, from: [other.id], kept: true });
      return [other.id];
    }
    if (this.findByHash(hash) || this.isExcluded(hash)) return [];
    const [older, newer] = a.created_at <= b.created_at ? [a, b] : [b, a];
    const id = newId(); const t = now();
    const sourceDate = [a.source_date, b.source_date].filter(Boolean).sort().pop() ?? null;
    // It replaces the older one (so it keeps that one's area, which both share) and retires the newer one too.
    this.sql.exec(`INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?, NULL, ?, NULL, ?, ?)`, id, content, a.type, older.id, `merged from ${older.id} and ${newer.id}`, hash, sourceDate, t, t);
    this.markSuperseded(older.id, id, "system");
    this.markSuperseded(newer.id, id, "system");
    this.labelArea(id, { run });
    this.audit("merge", id, "system", { run, into: id, from: [older.id, newer.id] });
    this.queueIndex([id]);
    // The merged memory may repeat a third one.
    this.queueMerge(id);
    return [id, older.id, newer.id];
  }

  /** Recent automatic merges, newest first, with the memories involved. */
  async listMerges(limit = 20) {
    const text = (id: string) => (this.sql.exec(`SELECT content FROM memories WHERE id = ?`, id).toArray()[0]?.content as string | undefined) ?? null;
    return this.sql.exec(`SELECT id, details, timestamp FROM audit WHERE action = 'merge' ORDER BY id DESC LIMIT ?`, limit).toArray().map((r) => {
      const d = JSON.parse(r.details as string) as { into: string; from: string[]; kept?: boolean; undone?: string };
      return {
        id: r.id as number, at: r.timestamp as string, kept: !!d.kept, undone: d.undone ?? null,
        into: { id: d.into, content: text(d.into) }, from: d.from.map((id) => ({ id, content: text(id) })),
      };
    });
  }

  /**
   * Undo an automatic merge: the replaced memories become active again and a merged memory is removed, unless any of
   * them changed since. The pair stays checked, so it isn't merged again.
   */
  async undoMerge(mergeId: number, actor = "ui") {
    const r = this.sql.exec(`SELECT details FROM audit WHERE id = ? AND action = 'merge'`, mergeId).toArray()[0];
    if (!r) return { ok: false, error: "merge not found" };
    const d = JSON.parse(r.details as string) as { into: string; from: string[]; kept?: boolean; undone?: string };
    if (d.undone) return { ok: false, error: "this merge was already undone" };
    if (this.get(d.into)?.status !== "active" || d.from.some((id) => this.get(id)?.status !== "superseded"))
      return { ok: false, error: "these memories changed after the merge, so it can't be undone automatically" };
    const t = now();
    for (const id of d.from) this.sql.exec(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?`, t, id);
    if (d.kept) this.sql.exec(`UPDATE memories SET supersedes = NULL WHERE id = ? AND supersedes IN (${d.from.map(() => "?").join(",")})`, d.into, ...d.from);
    else this.sql.exec(`DELETE FROM memories WHERE id = ?`, d.into);
    this.sql.exec(`DELETE FROM merge_jobs WHERE memory_id = ?`, d.into);
    this.sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, t, mergeId);
    this.audit("merge_undo", d.into, actor, { merge: mergeId, restored: d.from });
    return { ok: true, restored: d.from.length, ...(await this.indexNow([d.into, ...d.from])) };
  }

  // ---------- internals ----------
  /** Automatic merges not undone, from the audit log (so ones older than its retention are unknown). */
  private automaticMerges(): { into: string; from: string[]; kept: boolean }[] {
    return this.sql.exec(`SELECT details FROM audit WHERE action = 'merge'`).toArray()
      .map((r) => JSON.parse(r.details as string) as { into: string; from: string[]; kept?: boolean; undone?: string })
      .filter((d) => !d.undone).map((d) => ({ into: d.into, from: d.from, kept: !!d.kept }));
  }
  private audit(action: string, memoryId: string | null, actor = "system", details?: unknown) {
    this.sql.exec(`INSERT INTO audit(action, memory_id, actor, details, timestamp) VALUES (?, ?, ?, ?, ?)`,
      action, memoryId, actor, details === undefined ? null : JSON.stringify(details), now());
  }
  private get(id: string): Memory | null {
    return (this.sql.exec(`SELECT ${COLS} FROM memories WHERE id = ?`, id).toArray()[0] as unknown as Memory) ?? null;
  }
  private isExcluded(hash: string) {
    return this.sql.exec(`SELECT 1 FROM exclusions WHERE pattern_hash = ? LIMIT 1`, hash).toArray().length > 0;
  }
  private findByHash(hash: string): Memory | null {
    // Copies can exist (a restated fact next to its superseded original), so prefer the current one.
    return (this.sql.exec(`SELECT ${COLS} FROM memories WHERE content_hash = ? AND status != 'rejected'
      ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END LIMIT 1`, hash).toArray()[0] as unknown as Memory) ?? null;
  }

  private embed(texts: string[]) { return embedTexts(this.env, texts); }
  private queueIndex(ids: string[], reembed = false) { queueIndexJobs(this.sql, ids, reembed); }
  private syncIndex(ids?: string[]) { return syncIndexJobs(this.sql, this.env, this.indexing, () => this.scheduleAlarm(), ids); }

  /** Queue and sync in one step; the result is what write responses report. */
  private async indexNow(ids: string[]) {
    this.queueIndex(ids);
    return this.indexReport(await this.syncIndex(ids));
  }
  private indexReport(r: { indexed: number; pending: number; error?: string }) {
    return r.pending
      ? { index_pending: r.pending, warning: `search index update pending (${r.error ?? "busy"}); it retries automatically, and keyword search works meanwhile` }
      : { indexed: r.indexed };
  }

  /** Alarm at the earlier of the next daily cleanup and the next due index, area, merge or summary job. */
  private async scheduleAlarm() {
    const cleanupAt = this.nextCleanupAt();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const jobAt = this.sql.exec(`SELECT MIN(t) AS t FROM (SELECT MIN(next_at) AS t FROM index_jobs UNION ALL SELECT MIN(next_at) FROM area_jobs
        UNION ALL SELECT MIN(next_at) FROM merge_jobs
        UNION ALL SELECT CASE WHEN EXISTS (SELECT 1 FROM areas WHERE embedding IS NULL) THEN ? END
        UNION ALL SELECT CASE WHEN EXISTS (SELECT 1 FROM areas a WHERE a.summary_dirty = 1 AND (SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) >= ?) THEN ? END)`,
      soon, AREA_SUMMARY_MIN_MEMORIES, soon).one().t as string | null;
    const at = jobAt ? Math.min(cleanupAt, Math.max(Date.parse(jobAt), Date.now() + 1000)) : cleanupAt;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }
  private nextCleanupAt(): number {
    const r = this.sql.exec(`SELECT value FROM settings WHERE key = 'next_cleanup_at'`).toArray()[0];
    if (r) return Number(r.value);
    const at = Date.now() + 60_000;
    this.sql.exec(`INSERT INTO settings(key, value) VALUES ('next_cleanup_at', ?)`, String(at));
    return at;
  }

  private approvalMode(): "review" | "auto" {
    const r = this.sql.exec(`SELECT value FROM settings WHERE key = 'approval_mode'`).toArray()[0];
    return r?.value === "auto" ? "auto" : "review";
  }

  // ---------- writes ----------
  async remember(input: {
    content: string; type?: string; source?: string; status?: string; supersedes?: string;
    source_date?: string; area?: string; actor?: string; owner_requested?: boolean;
  }) {
    const actor = input.actor ?? "agent";
    const content = (input.content ?? "").trim();
    if (!content) return { ok: false, error: "content is empty" };
    if (content.length > MAX_CONTENT_LEN) return { ok: false, error: `content too long (max ${MAX_CONTENT_LEN} chars); split into separate memories` };
    if (looksLikeSecret(content)) {
      this.audit("reject_secret", null, actor, { reason: "looks like a secret; content not stored" });
      return { ok: false, status: "rejected", error: "Content looks like a secret/credential and was NOT stored." };
    }
    const meta = metadataProblem(input);
    if (meta?.kind === "secret") {
      this.audit("reject_secret", null, actor, { reason: "metadata looks like a secret; not stored" });
      return { ok: false, status: "rejected", error: meta.error };
    }
    if (meta) return { ok: false, error: meta.error };
    const hash = await contentHash(content);
    if (this.isExcluded(hash)) return { ok: false, status: "excluded", error: "Content matches a forget/exclusion record and was not stored." };

    let supersedes: string | null = null;
    if (input.supersedes) {
      const old = this.get(input.supersedes);
      if (!old) return { ok: false, error: `supersedes: memory ${input.supersedes} not found` };
      supersedes = old.id;
    }
    const type: MemoryType = isMemoryType(input.type) ? input.type : "note";
    let status: MemoryStatus = this.approvalMode() === "auto" ? "active" : "proposed";
    if (input.status === "proposed") status = "proposed";
    if (input.status === "active" && actor === "ui") status = "active"; // only the owner (UI) may force active
    // In review mode a superseding write waits for approval; in auto mode it takes effect and the old one becomes history.

    // Identical wording already stored. A plain repeat is a no-op, but a replacement or a restated old fact
    // is a lifecycle change, so it still has to happen.
    const dup = this.findByHash(hash);
    let note: string | undefined;
    if (dup) {
      const existing = { ok: true, duplicate: true, id: dup.id, status: dup.status, message: "Identical memory already exists." };
      if (supersedes === dup.id) return existing;
      if (dup.status === "superseded") {
        // Restating wording that was replaced makes it current again, replacing whatever replaced it.
        supersedes ??= this.currentReplacement(dup.id);
        if (!supersedes) return existing;
        note = `This wording was replaced earlier (${dup.id}); stored again so it replaces ${supersedes}.`;
      } else if (!supersedes) {
        return existing;
      } else if (dup.status === "proposed") {
        // Already waiting for approval: approving it will also retire the old memory.
        if (dup.supersedes && dup.supersedes !== supersedes)
          return { ok: false, duplicate: true, id: dup.id, status: dup.status, error: `Identical memory ${dup.id} is pending approval and already set to replace ${dup.supersedes}.` };
        this.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, supersedes, dup.id);
        this.audit("link_supersedes", dup.id, actor, { supersedes });
        return { ...existing, supersedes, message: `Identical memory is already pending approval; approving it will also replace ${supersedes}.` };
      } else if (status === "active") {
        this.markSuperseded(supersedes, dup.id, actor);
        const idx = await this.indexNow([supersedes]);
        return { ...existing, supersedes, message: `Identical memory is already active; ${supersedes} is now superseded by it.`, ...idx };
      } else {
        // Review mode: store a proposed copy that carries the replacement; approving it merges into the active one.
        note = `Identical memory ${dup.id} is already active; approving this proposal makes it replace ${supersedes}.`;
      }
    }

    // Agents' new wording is checked first; the owner's own writes, and memories the owner asked for, are not.
    if (!dup && actor !== "ui" && !input.owner_requested) {
      const reason = await this.qualityProblem(content, type);
      if (reason) {
        this.audit("quality_reject", null, actor, { type });
        return {
          ok: false, status: "not_stored", reason,
          error: fillOwner(`Not stored: ${reason.replace(/\.?$/, ".")} Save the lasting part instead, standalone and with calendar dates: a decision and its reason, a preference, a fact, or where the project stands. If {owner} explicitly asked you to save this as written, call again with owner_requested: true.`, this.env.OWNER_NAME),
        };
      }
    }

    const id = newId(); const t = now();
    this.sql.exec(
      `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      id, content, type, status, supersedes, input.source ?? null, hash, input.source_date ?? null,
      status === "active" && actor === "ui" ? t : null, t, t);
    if (supersedes && status === "active") this.markSuperseded(supersedes, id, actor);
    this.audit("remember", id, actor, { type, status, supersedes });
    this.labelArea(id, { explicit: input.area });
    this.queueMerge(id);
    this.promoteAreas();
    const area = this.get(id)?.area ?? null;
    const idx = await this.indexNow(supersedes ? [id, supersedes] : [id]);
    await this.scheduleAlarm();
    return { ok: true, id, status, type, supersedes, ...(area ? { area } : {}), ...(note ? { note } : {}), ...idx };
  }

  /**
   * Why a memory an agent wants to save isn't worth keeping as written (a work log, temporary progress, or wording
   * that needs this chat to make sense), or null to store it. When QUALITY_MODEL is unavailable or its answer is
   * unusable, the memory is stored as written: a missed check costs less than a lost memory.
   */
  private async qualityProblem(content: string, type: string): Promise<string | null> {
    if (namesNoOne(content)) return "It opens with a pronoun and names no one, so later readers can't tell who or what it is about.";
    try {
      const r = await withTimeout(this.env.AI.run(QUALITY_MODEL as any, {
        messages: [{ role: "user", content: qualityPrompt({ content, type }, this.env.OWNER_NAME?.trim() || "the vault owner") }],
        max_tokens: 120, temperature: 0,
      }), QUALITY_TIMEOUT_MS, "quality check");
      const v = parseQuality(chatText(r));
      return v?.verdict === "reject" ? v.reason : null;
    } catch { return null; }
  }

  /** The active memory that (directly or through a chain of replacements) replaced this one, if any. */
  private currentReplacement(id: string): string | null {
    let cur = id;
    for (let i = 0; i < 50; i++) {
      const next = this.sql.exec(`SELECT id, status FROM memories WHERE supersedes = ? AND status IN ('active','superseded') ORDER BY updated_at DESC LIMIT 1`, cur).toArray()[0];
      if (!next) return null;
      if (next.status === "active") return next.id as string;
      cur = next.id as string;
    }
    return null;
  }

  private markSuperseded(oldId: string, byId: string, actor: string) {
    this.sql.exec(`UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ? AND status != 'rejected'`, now(), oldId);
    this.queueIndex([oldId]);
    this.audit("supersede", oldId, actor, { by: byId });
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
  async bulkRemember(input: { items?: unknown[]; text?: string; source?: string; actor?: string }) {
    const actor = input.actor ?? "import";
    const batchMeta = metadataProblem({ source: input.source });
    if (batchMeta) return { ok: false, error: batchMeta.error };
    if ((input.items?.length ?? 0) > MAX_IMPORT_ITEMS) return { ok: false, error: `too many items: at most ${MAX_IMPORT_ITEMS} per import; split it into batches` };
    if (typeof input.text === "string" && input.text.length > MAX_IMPORT_TEXT) return { ok: false, error: `text too long: at most ${MAX_IMPORT_TEXT} characters per import; split it into batches` };
    const items: ImportItem[] = input.items ? coerceItems(input.items) : splitImportText(typeof input.text === "string" ? input.text : "");
    if (items.length > MAX_IMPORT_ITEMS) return { ok: false, error: `too many items: the text splits into ${items.length}, at most ${MAX_IMPORT_ITEMS} per import; split it into batches` };
    const batchId = newId("batch"); const t = now();
    const auto = this.approvalMode() === "auto";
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
      if (seen.has(hash) || this.findByHash(hash)) { duplicates++; continue; }
      if (this.isExcluded(hash)) { excluded++; continue; }
      seen.add(hash);
      candidates.push({ ...it, content, hash });
    }

    const vecs = candidates.length ? await this.embed(candidates.map((c) => c.content)) : null;
    type PoolItem = { id: string; content: string; vec: Float32Array };
    const pool: PoolItem[] = [];
    if (vecs) {
      for (const r of this.sql.exec(`SELECT id, content, embedding FROM memories WHERE status IN ('active','proposed','superseded') AND embedding IS NOT NULL AND embedded_hash = content_hash`))
        pool.push({ id: r.id as string, content: r.content as string, vec: unitVector(new Float32Array(r.embedding as ArrayBuffer)) });
    }

    const nearDuplicates: { content: string; matches_id: string; matches: string; similarity: number }[] = [];
    const areas = this.areaDefs();
    const inserted: { id: string; type: string; status: string; content: string }[] = [];
    const review: { id: string; similar_to: string; similarity: number }[] = [];
    candidates.forEach((c, i) => {
      // Check again: a forget or an identical save may have landed while we waited for embeddings.
      // From here to the inserts nothing awaits, so no other request can interleave.
      if (this.isExcluded(c.hash)) { excluded++; return; }
      if (this.findByHash(c.hash)) { duplicates++; return; }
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
      this.sql.exec(
        `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, embedding, embedded_hash)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        id, c.content, type, status, c.source ?? input.source ?? null, c.hash, batchId, c.source_date ?? null, t, t, similarTo,
        vecs ? new Float32Array(vecs[i]).buffer : null, vecs ? c.hash : null);
      if (similarTo) review.push({ id, similar_to: similarTo, similarity });
      this.labelArea(id, { areas, run: batchId });
      this.queueMerge(id);
      inserted.push({ id, type, status, content: c.content });
      // Later items in the same batch are compared against this one too.
      if (unit) pool.push({ id, content: c.content, vec: unit });
    });

    // In auto mode a similar item is flagged as a possible conflict only if Clef finds a contradiction (without Clef, all stay flagged).
    if (auto && review.length) {
      const text = (id: string) => (this.sql.exec(`SELECT content FROM memories WHERE id = ?`, id).toArray()[0]?.content as string) ?? "";
      const conflict = await this.judgeConflicts(review.map((r) => ({ a: text(r.similar_to), b: text(r.id) })));
      if (conflict) for (let i = review.length - 1; i >= 0; i--) {
        if (conflict[i] >= CLEF_MIN_CONFLICT) continue;
        this.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, review[i].id);
        review.splice(i, 1);
      }
    }
    if (inserted.length) {
      this.sql.exec(`INSERT INTO batches(id, source, added, created_at) VALUES (?, ?, ?, ?)`, batchId, input.source ?? null, inserted.length, t);
      this.promoteAreas(batchId);
    }
    this.audit("bulk_remember", null, actor, {
      batch_id: batchId, added: inserted.length, needs_review: auto ? 0 : review.length, possible_conflicts: auto ? review.length : 0, near_duplicates: nearDuplicates.length,
      duplicates, excluded, secrets, invalid,
    });
    const idx = await this.indexNow(inserted.map((m) => m.id));
    await this.scheduleAlarm();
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
  async undoBatch(batchId: string, actor = "ui") {
    const rows = this.sql.exec(`SELECT id, status, supersedes FROM memories WHERE batch_id = ?`, batchId).toArray();
    const removed = new Set(rows.map((r) => r.id as string));
    const replaced = new Set(rows.filter((r) => r.status === "active" && r.supersedes).map((r) => r.supersedes as string));
    // A memory written by merging one of them holds its text, so it goes too (and so on). What a removed memory
    // was merged with comes back.
    const merges = this.automaticMerges();
    for (let grew = true; grew; ) {
      grew = false;
      for (const m of merges)
        if (!m.kept && !removed.has(m.into) && m.from.some((f) => removed.has(f))) { removed.add(m.into); grew = true; }
    }
    for (const m of merges) if (removed.has(m.into)) m.from.forEach((f) => replaced.add(f));
    const ids = [...removed];
    for (const id of ids) this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
    const t = now();
    const restored: string[] = [];
    for (const id of replaced) {
      const stillReplaced = this.sql.exec(`SELECT 1 FROM memories WHERE supersedes = ? AND status IN ('active','superseded') LIMIT 1`, id).toArray().length > 0 ||
        merges.some((m) => !removed.has(m.into) && m.from.includes(id) && this.get(m.into));
      if (stillReplaced || this.get(id)?.status !== "superseded") continue;
      this.sql.exec(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?`, t, id);
      restored.push(id);
    }
    this.sql.exec(`UPDATE batches SET undone_at = ? WHERE id = ?`, t, batchId);
    this.audit("undo_batch", null, actor, { batch_id: batchId, removed: ids.length, restored });
    await this.indexNow([...ids, ...restored]);
    return { ok: true, removed: ids.length, restored: restored.length };
  }

  async listBatches() {
    return this.sql.exec(`SELECT b.*, (SELECT COUNT(*) FROM memories m WHERE m.batch_id = b.id) AS remaining FROM batches b ORDER BY created_at DESC LIMIT 100`).toArray();
  }

  // ---------- reads ----------
  /**
   * Hybrid search, with hits in the question's area ranked higher. The area is `input.area`, else the one area
   * the query names. With `complete` (agent recall), the results also hold that whole area (within
   * AREA_ALL_BUDGET_TOKENS) and all general memories (within GENERAL_ALL_BUDGET_TOKENS, else just the general
   * preferences, or as many of those as fit); `complete` lists what was included in full ("general" or "general
   * preferences") and `partial` what was cut to fit.
   */
  async recall(input: { query: string; limit?: number; type?: string; status?: string; area?: string; complete?: boolean; explain?: boolean }) {
    return recallMemories({
      sql: this.sql, env: this.env,
      areaDefs: () => this.areaDefs(),
      get: (id) => this.get(id),
      embed: (texts) => this.embed(texts),
      staleDays: () => this.projectStaleDays(),
    }, input);
  }

  private judgeConflicts(pairs: { a: string; b: string }[]) {
    return judgeConflicts(this.env, pairs);
  }

  async listMemories(filters: ListFilters = {}, limit = 50, offset = 0) {
    const where: string[] = []; const args: unknown[] = [];
    if (filters.type) { where.push("type = ?"); args.push(filters.type); }
    if (filters.status) { where.push("status = ?"); args.push(filters.status); }
    if (filters.batch_id) { where.push("batch_id = ?"); args.push(filters.batch_id); }
    if (filters.q) { where.push(PHRASE_MATCH); args.push(filters.q); }
    if (filters.area === "general") where.push("area IS NULL");
    else if (filters.area) { where.push("area = ?"); args.push(normalizeArea(filters.area)); }
    if (filters.conflicts) where.push(`status = 'active' AND similar_to IS NOT NULL AND EXISTS (SELECT 1 FROM memories s WHERE s.id = memories.similar_to AND s.status = 'active')`);
    if (filters.flagged) where.push(`status IN ('active','proposed') AND harmful_count > 0 AND harmful_count * 4 > helpful_count`);
    if (filters.stale) {
      const days = this.projectStaleDays();
      if (days <= 0) where.push("1 = 0");
      else {
        where.push(`type = 'project' AND status = 'active' AND evergreen = 0 AND updated_at < ?`);
        args.push(new Date(Date.now() - days * 86_400_000).toISOString());
      }
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.sql.exec(`SELECT COUNT(*) AS n FROM memories ${w}`, ...args).one().n as number;
    const rows = this.sql.exec(`SELECT ${COLS} FROM memories ${w} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      ...args, Math.min(limit, 500), Math.max(offset, 0)).toArray() as unknown as Memory[];
    return { total, limit, offset, memories: rows };
  }

  async getMemory(id: string) { return this.get(id); }

  /** Walk a memory's replacement chain (oldest -> newest) plus any linked similar memory. */
  async getHistory(id: string) {
    const start = this.get(id);
    if (!start) return { ok: false, error: "not found" };
    const seen = new Set<string>([start.id]);
    const before: Memory[] = [];
    let cur: Memory | null = start;
    while (cur?.supersedes && before.length < 25 && !seen.has(cur.supersedes)) {
      const prev = this.get(cur.supersedes);
      if (!prev) break;
      seen.add(prev.id);
      before.unshift(prev);
      cur = prev;
    }
    const after: Memory[] = [];
    let nextId = start.id;
    while (after.length < 25) {
      const next = this.sql.exec(`SELECT ${COLS} FROM memories WHERE supersedes = ? ORDER BY created_at DESC LIMIT 1`, nextId).toArray()[0] as unknown as Memory | undefined;
      if (!next || seen.has(next.id)) break;
      seen.add(next.id);
      after.push(next);
      nextId = next.id;
    }
    const similar = start.similar_to && !seen.has(start.similar_to) ? this.get(start.similar_to) : null;
    return { ok: true, id: start.id, chain: [...before, start, ...after], ...(similar ? { similar } : {}) };
  }

  /** Confirm a memory is still current (refreshes updated_at and confirmed_at without re-embedding). */
  async touchMemory(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    const t = now();
    this.sql.exec(`UPDATE memories SET confirmed_at = COALESCE(confirmed_at, ?), updated_at = ? WHERE id = ?`, t, t, id);
    this.audit("confirm", id, actor);
    return { ok: true, id, updated_at: t };
  }

  /** Mark or unmark a memory as evergreen (never flagged as stale). */
  async setEvergreen(id: string, evergreen: boolean, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`UPDATE memories SET evergreen = ? WHERE id = ?`, evergreen ? 1 : 0, id);
    this.audit("set_evergreen", id, actor, { evergreen: !!evergreen });
    return { ok: true, id, evergreen: !!evergreen };
  }

  /**
   * Record outcome feedback on a memory:
   * - helpful: increments helpful_count; also refreshes updated_at on active project memories so useful state stays fresh.
   * - harmful: increments harmful_count (weighted 4x vs helpful) and records flagged_reason for Inbox review.
   * - clear: owner clears harmful flags after reviewing.
   */
  async reportOutcome(id: string, signal: "helpful" | "harmful" | "clear", opts: { reason?: string; actor?: string } = {}) {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    const actor = opts.actor ?? "agent";
    if (signal === "clear") {
      this.sql.exec(`UPDATE memories SET harmful_count = 0, flagged_reason = NULL WHERE id = ?`, id);
      this.audit("outcome_cleared", id, actor);
      return { ok: true, id, signal, helpful_count: m.helpful_count, harmful_count: 0 };
    }
    if (signal === "helpful") {
      const nextHelpful = Number(m.helpful_count ?? 0) + 1;
      const t = now();
      if (m.type === "project" && m.status === "active") {
        this.sql.exec(`UPDATE memories SET helpful_count = ?, updated_at = ? WHERE id = ?`, nextHelpful, t, id);
      } else {
        this.sql.exec(`UPDATE memories SET helpful_count = ? WHERE id = ?`, nextHelpful, id);
      }
      this.audit("outcome_helpful", id, actor, { helpful_count: nextHelpful });
      return { ok: true, id, signal, helpful_count: nextHelpful, harmful_count: m.harmful_count };
    }
    if (signal === "harmful") {
      const reason = typeof opts.reason === "string" ? opts.reason.trim().slice(0, 300) : "";
      if (reason && looksLikeSecret(reason)) return { ok: false, error: "Reason looks like a secret/credential; not stored." };
      const nextHarmful = Number(m.harmful_count ?? 0) + 1;
      this.sql.exec(`UPDATE memories SET harmful_count = ?, flagged_reason = ? WHERE id = ?`, nextHarmful, reason || m.flagged_reason || null, id);
      this.audit("outcome_harmful", id, actor, { harmful_count: nextHarmful, ...(reason ? { reason } : {}) });
      return { ok: true, id, signal, helpful_count: m.helpful_count, harmful_count: nextHarmful, flagged_reason: reason || m.flagged_reason || null };
    }
    return { ok: false, error: "signal must be helpful, harmful, or clear" };
  }

  /** Resolve an active conflict flagged via `similar_to`: keep this memory, keep the other, or dismiss the flag. */
  async resolveConflict(id: string, action: "keep_this" | "keep_other" | "dismiss", actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    if (!m.similar_to) return { ok: false, error: "this memory has no linked conflict" };
    const otherId = m.similar_to;
    const other = this.get(otherId);
    const t = now();
    if (action === "dismiss") {
      this.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, id);
      this.audit("conflict_dismissed", id, actor, { other: otherId });
      return { ok: true, action };
    }
    if (!other) return { ok: false, error: "the linked memory no longer exists" };
    if (action === "keep_this") {
      this.sql.exec(`UPDATE memories SET similar_to = NULL, supersedes = ?, confirmed_at = CASE WHEN ? = 'ui' THEN COALESCE(confirmed_at, ?) ELSE confirmed_at END, updated_at = ? WHERE id = ?`,
        otherId, actor, t, t, id);
      this.markSuperseded(otherId, id, actor);
      this.markAreaSummaryDirty(m.area);
      this.markAreaSummaryDirty(other.area);
      this.audit("conflict_resolved", id, actor, { action, superseded: otherId });
      await this.indexNow([id, otherId]);
      return { ok: true, action, kept: id, superseded: otherId };
    }
    if (action === "keep_other") {
      this.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, id);
      if (actor === "ui") this.sql.exec(`UPDATE memories SET confirmed_at = COALESCE(confirmed_at, ?), updated_at = ? WHERE id = ?`, t, t, otherId);
      this.markSuperseded(id, otherId, actor);
      this.markAreaSummaryDirty(m.area);
      this.markAreaSummaryDirty(other.area);
      this.audit("conflict_resolved", otherId, actor, { action, superseded: id });
      await this.indexNow([id, otherId]);
      return { ok: true, action, kept: otherId, superseded: id };
    }
    return { ok: false, error: "action must be keep_this, keep_other, or dismiss" };
  }

  // ---------- review / edit ----------
  /** Approve a memory. With supersedeSimilar, the memory it was flagged as similar to becomes superseded by it. */
  async approve(id: string, actor = "ui", opts: { supersedeSimilar?: boolean } = {}) {
    let m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    if (opts.supersedeSimilar) {
      if (!m.similar_to || !this.get(m.similar_to)) return { ok: false, error: "this memory has no similar memory to replace" };
      this.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, m.similar_to, id);
      m = { ...m, supersedes: m.similar_to };
    }
    // A proposal whose wording is already active (see remember) only carries a replacement: apply it to
    // the active memory and drop the copy.
    const twin = this.sql.exec(`SELECT id FROM memories WHERE content_hash = ? AND status = 'active' AND id != ? LIMIT 1`, m.content_hash, id).toArray()[0]?.id as string | undefined;
    if (twin) {
      if (m.supersedes && m.supersedes !== twin) this.markSuperseded(m.supersedes, twin, actor);
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
      this.audit("approve_merge", twin, actor, { proposal: id, supersedes: m.supersedes });
      await this.indexNow([id]); // also syncs m.supersedes, queued by markSuperseded
      return { ok: true, merged_into: twin };
    }
    const t = now();
    this.sql.exec(`UPDATE memories SET status = 'active', confirmed_at = ?, updated_at = ? WHERE id = ?`, t, t, id);
    if (m.supersedes) this.markSuperseded(m.supersedes, id, actor);
    this.markAreaSummaryDirty(m.area);
    this.audit("approve", id, actor);
    await this.indexNow(m.supersedes ? [id, m.supersedes] : [id]);
    return { ok: true };
  }
  async reject(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`UPDATE memories SET status = 'rejected', updated_at = ? WHERE id = ?`, now(), id);
    this.markAreaSummaryDirty(m.area);
    this.audit("reject", id, actor);
    await this.indexNow([id]); // removes its vector: rejected items never surface semantically
    return { ok: true };
  }
  async deleteMemory(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
    this.markAreaSummaryDirty(m.area);
    this.audit("delete", id, actor);
    await this.indexNow([id]);
    return { ok: true };
  }
  async updateMemory(id: string, patch: { content?: string; type?: string }, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    const content = (patch.content ?? m.content).trim();
    if (!content) return { ok: false, error: "content is empty" };
    // Only new text is held to the length limit, so an older long memory can still change type.
    if (content !== m.content.trim() && content.length > MAX_CONTENT_LEN) return { ok: false, error: `content too long (max ${MAX_CONTENT_LEN} chars); split into separate memories` };
    if (looksLikeSecret(content)) return { ok: false, error: "Content looks like a secret; not saved." };
    const hash = await contentHash(content);
    if (hash !== m.content_hash) {
      if (this.isExcluded(hash)) return { ok: false, error: "That text matches a forgotten memory and can't be saved." };
      const dup = this.findByHash(hash);
      if (dup && dup.id !== id) return { ok: false, error: `Identical memory already exists (${dup.id}).`, duplicate_of: dup.id };
    }
    const type = isMemoryType(patch.type) ? patch.type : m.type;
    if (actor === "ui") {
      this.sql.exec(`UPDATE memories SET content = ?, type = ?, content_hash = ?, harmful_count = 0, flagged_reason = NULL, updated_at = ? WHERE id = ?`,
        content, type, hash, now(), id);
    } else {
      this.sql.exec(`UPDATE memories SET content = ?, type = ?, content_hash = ?, updated_at = ? WHERE id = ?`,
        content, type, hash, now(), id);
    }
    this.markAreaSummaryDirty(m.area);
    this.audit("update", id, actor, { type });
    this.labelArea(id, { reset: true });
    this.promoteAreas();
    await this.scheduleAlarm();
    // The stored embedding no longer matches content_hash, so it is treated as stale until re-embedded.
    return { ok: true, ...(await this.indexNow([id])) };
  }

  /**
   * Hard delete + content-free exclusion (sha256 of normalized content) so the
   * same text is never re-imported. By id, or by exact phrase (case-insensitive substring).
   * A phrase forgets at most FORGET_PAGE memories per call, oldest first, so a dry run previews exactly
   * what the next call deletes; `remaining` says how many more matches a further call would reach.
   */
  async forget(input: { id?: string; query?: string; dry_run?: boolean; actor?: string }) {
    const actor = input.actor ?? "agent";
    let targets: Memory[] = [];
    let total = 0;
    if (input.id) { const m = this.get(input.id); if (m) targets = [m]; total = targets.length; }
    else if (input.query && input.query.trim().length >= 3) {
      const q = input.query.trim();
      total = this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${PHRASE_MATCH}`, q).one().n as number;
      targets = this.sql.exec(`SELECT ${COLS} FROM memories WHERE ${PHRASE_MATCH} ORDER BY created_at, id LIMIT ?`, q, FORGET_PAGE).toArray() as unknown as Memory[];
    } else return { ok: false, error: "provide id, or a query of at least 3 characters" };
    const remaining = total - targets.length;
    if (input.dry_run) return {
      ok: true, dry_run: true, total_matches: total, remaining_after: remaining,
      would_forget: targets.map((m) => ({ id: m.id, content: m.content, status: m.status })),
    };
    const t = now();
    for (const m of targets) {
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, m.id);
      this.markAreaSummaryDirty(m.area);
      this.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`,
        newId("excl"), m.content_hash, `forgotten ${m.type} (${input.id ? "by id" : "by phrase"})`, t);
      this.audit("forget", m.id, actor); // content-free on purpose
    }
    await this.indexNow(targets.map((m) => m.id));
    return { ok: true, forgotten: targets.length, remaining, ids: targets.map((m) => m.id) };
  }
  async listExclusions() {
    return this.sql.exec(`SELECT id, description, created_at FROM exclusions ORDER BY created_at DESC`).toArray();
  }
  async deleteExclusion(id: string, actor = "ui") {
    const row = this.sql.exec(`SELECT id, description FROM exclusions WHERE id = ?`, id).toArray()[0];
    if (!row) return { ok: false, error: "exclusion not found" };
    this.sql.exec(`DELETE FROM exclusions WHERE id = ?`, id);
    this.audit("exclusion_removed", null, actor, { id, description: row.description });
    return { ok: true };
  }

  // ---------- guide / settings ----------
  async getOperatingGuide() {
    return this.sql.exec(`SELECT content, version, updated_at FROM operating_guide WHERE id = 1`).one() as { content: string; version: number; updated_at: string };
  }
  async updateOperatingGuide(content: string, actor = "ui") {
    if (!content.trim()) return { ok: false, error: "guide cannot be empty" };
    if (content.length > MAX_GUIDE_LEN) return { ok: false, error: `guide too long (max ${MAX_GUIDE_LEN} chars)` };
    // Agents read the guide every session, so it must never carry a credential.
    if (looksLikeSecret(content)) return { ok: false, error: "Guide text looks like it contains a secret/credential; not saved." };
    const cur = await this.getOperatingGuide();
    const defaultHash = await sha256Hex(defaultGuide(this.env.OWNER_NAME));
    const version = cur.version + 1; const t = now();
    this.sql.exec(`UPDATE operating_guide SET content = ?, version = ?, updated_at = ? WHERE id = 1`, content, version, t);
    // Saving from the dashboard, where a newer default is pointed out, counts as having seen the current default.
    if (actor === "ui") this.sql.exec(`INSERT INTO settings(key, value) VALUES ('guide_default_seen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, defaultHash);
    this.sql.exec(`INSERT INTO guide_history(version, content, updated_at, actor) VALUES (?, ?, ?, ?)`, version, content, t, actor);
    this.audit("update_guide", null, actor, { version });
    return { ok: true, version };
  }
  /**
   * True when the deployed code ships a default guide that differs from the saved one and that the owner
   * hasn't seen yet (no dashboard save since it shipped). Agents mention it; the dashboard points to it.
   */
  async newerDefaultGuide(): Promise<boolean> {
    const defaultHash = await sha256Hex(defaultGuide(this.env.OWNER_NAME));
    if (await sha256Hex((await this.getOperatingGuide()).content) === defaultHash) return false;
    return this.sql.exec(`SELECT value FROM settings WHERE key = 'guide_default_seen'`).toArray()[0]?.value !== defaultHash;
  }
  async getApprovalMode() { return this.approvalMode(); }
  async guideHistory() {
    return this.sql.exec(`SELECT version, updated_at, actor, length(content) AS chars FROM guide_history ORDER BY version DESC`).toArray();
  }
  async getGuideVersion(version: number) {
    const row = this.sql.exec(`SELECT version, content, updated_at, actor FROM guide_history WHERE version = ?`, version).toArray()[0];
    return row ? { ok: true, ...row } : { ok: false, error: "version not found" };
  }
  private projectStaleDays(): number {
    const raw = this.sql.exec(`SELECT value FROM settings WHERE key = 'project_stale_days'`).toArray()[0]?.value;
    const n = raw !== undefined ? parseRetentionDays(raw) : null;
    return n !== null ? n : PROJECT_STALE_DAYS;
  }
  async getProjectStaleDays(): Promise<number> { return this.projectStaleDays(); }
  async setProjectStaleDays(days: unknown, actor = "ui") {
    const n = parseRetentionDays(days);
    if (n === null) return { ok: false, error: "project_stale_days must be a whole number of days from 0 to 3650 (0 = disabled)" };
    this.sql.exec(`INSERT INTO settings(key, value) VALUES ('project_stale_days', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(n));
    this.audit("set_stale_days", null, actor, { project_stale_days: n });
    return { ok: true, project_stale_days: n };
  }
  async getSettings() {
    const counts = Object.fromEntries(this.sql.exec(`SELECT status, COUNT(*) AS n FROM memories GROUP BY status`).toArray().map((r) => [r.status, r.n]));
    const conflicts = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND similar_to IS NOT NULL AND EXISTS (SELECT 1 FROM memories s WHERE s.id = memories.similar_to AND s.status = 'active')`).one().n);
    const flagged = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE status IN ('active','proposed') AND harmful_count > 0 AND harmful_count * 4 > helpful_count`).one().n);
    const staleDays = this.projectStaleDays();
    const stale_projects = staleDays <= 0 ? 0 : Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM memories WHERE type = 'project' AND status = 'active' AND evergreen = 0 AND updated_at < ?`,
      new Date(Date.now() - staleDays * 86_400_000).toISOString(),
    ).one().n);
    const last = this.sql.exec(`SELECT value FROM settings WHERE key = 'last_cleanup'`).toArray()[0];
    return {
      approval_mode: this.approvalMode(),
      retention: this.retention(),
      project_stale_days: staleDays,
      last_cleanup: last ? JSON.parse(last.value as string) : null,
      counts, conflicts, flagged, stale_projects,
      index: await this.indexStatus(),
    };
  }
  private retention(): Retention {
    const out = { ...RETENTION_DEFAULTS };
    for (const r of this.sql.exec(`SELECT key, value FROM settings WHERE key LIKE 'retention_%'`)) {
      const k = (r.key as string).slice("retention_".length) as keyof Retention;
      const n = parseRetentionDays(r.value);
      if (k in out && n !== null) out[k] = n;
    }
    return out;
  }
  async setRetention(patch: Record<string, unknown>, actor = "ui") {
    const changed: Partial<Retention> = {};
    for (const k of RETENTION_KEYS) {
      if (patch[k] === undefined) continue;
      const n = parseRetentionDays(patch[k]);
      if (n === null) return { ok: false, error: `${k} must be a whole number of days from 0 to 3650 (0 = keep forever)` };
      changed[k] = n;
    }
    for (const [k, v] of Object.entries(changed))
      this.sql.exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, `retention_${k}`, String(v));
    if (Object.keys(changed).length) this.audit("set_retention", null, actor, changed);
    return { ok: true, retention: this.retention() };
  }

  /**
   * Remove history past its retention period: superseded memories, rejected memories (their content hash is kept
   * as an exclusion so the same text isn't re-imported, like forget), and old audit entries. Active and proposed
   * memories are never touched.
   */
  async cleanup(actor = "system", nowMs = Date.now()) {
    const ret = this.retention();
    const supCut = retentionCutoff(ret.superseded_days, nowMs);
    const rejCut = retentionCutoff(ret.rejected_days, nowMs);
    const audCut = retentionCutoff(ret.audit_days, nowMs);
    const t = now();
    const superseded = supCut ? this.sql.exec(`SELECT id FROM memories WHERE status = 'superseded' AND updated_at < ?`, supCut).toArray().map((r) => r.id as string) : [];
    const rejected = rejCut ? this.sql.exec(`SELECT id, type, content_hash FROM memories WHERE status = 'rejected' AND updated_at < ?`, rejCut).toArray() : [];
    // Same predicate as the SELECT above (no await in between), so this deletes exactly those rows.
    if (supCut) this.sql.exec(`DELETE FROM memories WHERE status = 'superseded' AND updated_at < ?`, supCut);
    for (const r of rejected) {
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, r.id);
      if (!this.isExcluded(r.content_hash as string))
        this.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`,
          newId("excl"), r.content_hash, `expired rejected ${r.type}`, t);
    }
    let audit = 0;
    if (audCut) {
      audit = this.sql.exec(`SELECT COUNT(*) AS n FROM audit WHERE timestamp < ?`, audCut).one().n as number;
      this.sql.exec(`DELETE FROM audit WHERE timestamp < ?`, audCut);
    }
    this.queueIndex(superseded); // rejected rows already have no vectors
    await this.syncIndex(superseded);
    const result = { at: t, superseded: superseded.length, rejected: rejected.length, audit };
    this.sql.exec(`INSERT INTO settings(key, value) VALUES ('last_cleanup', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(result));
    if (superseded.length || rejected.length || audit) this.audit("cleanup", null, actor, result);
    return { ok: true, ...result };
  }
  async setApprovalMode(mode: string, actor = "ui") {
    if (mode !== "review" && mode !== "auto") return { ok: false, error: "mode must be review or auto" };
    this.sql.exec(`INSERT INTO settings(key, value) VALUES ('approval_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, mode);
    this.audit("set_approval_mode", null, actor, { mode });
    return { ok: true, approval_mode: mode };
  }
  /** Remember that these OAuth grants are revoked, before the library deletes them from KV. Grant ids are never reused. */
  async recordRevokedGrants(grants: { grant_id: string; client_id?: string | null }[]) {
    const t = now();
    for (const g of grants)
      this.sql.exec(`INSERT OR IGNORE INTO revoked_grants(grant_id, client_id, revoked_at) VALUES (?, ?, ?)`, g.grant_id, g.client_id ?? null, t);
    return { ok: true };
  }
  async isGrantRevoked(grantId: string) {
    return this.sql.exec(`SELECT 1 FROM revoked_grants WHERE grant_id = ? LIMIT 1`, grantId).toArray().length > 0;
  }
  async revokedGrantIds() {
    return this.sql.exec(`SELECT grant_id FROM revoked_grants`).toArray().map((r) => r.grant_id as string);
  }
  /** Record an audit entry from the Worker (e.g. OAuth grant/revoke). Content-free details only. */
  async logAudit(action: string, actor: string, details?: unknown) {
    this.audit(action, null, actor, details);
    return { ok: true };
  }
  async recentAudit(limit = 50) {
    return this.sql.exec(`SELECT * FROM audit ORDER BY id DESC LIMIT ?`, limit).toArray();
  }

  private backupDeps() {
    return {
      sql: this.sql, ctx: this.ctx,
      getOperatingGuide: () => this.getOperatingGuide(),
      getSettings: () => this.getSettings(),
      queueIndex: (ids: string[], reembed?: boolean) => this.queueIndex(ids, reembed),
      audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => this.audit(action, memoryId, actor, details),
      areaDefs: () => this.areaDefs(),
      refreshAreaTerms: (area: string) => this.refreshAreaTerms(area),
      relabelAreas: (run: string) => this.relabelAreas(run),
      scheduleAlarm: () => this.scheduleAlarm(),
    };
  }

  async export(format: "md" | "json" = "md") { return exportVault(this.backupDeps(), format); }
  async backup(opts: { embeddings?: boolean } = {}): Promise<Backup> { return backupVault(this.backupDeps(), opts); }
  async restore(input: unknown, opts: { replace?: boolean } = {}, actor = "ui") { return restoreVault(this.backupDeps(), input, opts, actor); }

  /** Retries due index jobs, runs background labeling/merging/summaries and daily cleanup, then schedules the next alarm. */
  async alarm() {
    const runStage = async (name: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (e) { console.warn(`alarm stage ${name} failed:`, (e as Error).message); }
    };
    try {
      await runStage("syncIndex", () => this.syncIndex());
      let labeled = false;
      await runStage("labelAreas", async () => { labeled = await this.labelAreasInBackground(); });
      await runStage("merge", () => this.mergeInBackground());
      if (!labeled) await runStage("summarizeAreas", () => this.summarizeAreas());
      if (Date.now() >= this.nextCleanupAt()) {
        this.sql.exec(`UPDATE settings SET value = ? WHERE key = 'next_cleanup_at'`, String(Date.now() + CLEANUP_EVERY_MS));
        await runStage("cleanup", () => this.cleanup());
      }
    } finally { await this.scheduleAlarm(); }
  }

  /**
   * Queue every live memory for indexing, so Vectorize is rebuilt from SQLite (the source of truth).
   * With reembed, embeddings are recomputed too (e.g. after an embedding-model change). The alarm works
   * through the queue in batches; recall keeps using stored embeddings meanwhile.
   */
  async rebuildIndex(opts: { reembed?: boolean } = {}, actor = "ui") {
    const ids = this.sql.exec(`SELECT id FROM memories WHERE status != 'rejected'`).toArray().map((r) => r.id as string);
    this.queueIndex(ids, !!opts.reembed);
    this.audit("rebuild_index", null, actor, { queued: ids.length, reembed: !!opts.reembed });
    await this.scheduleAlarm();
    return { ok: true, queued: ids.length };
  }
  /** Index backlog, for the dashboard. */
  async indexStatus() {
    return getIndexStatus(this.sql);
  }

  /** Operational health & background queue summary, for /api/health and external monitors. */
  async healthStatus() {
    const s = await this.getSettings();
    const area_jobs = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM area_jobs`).one().n);
    const merge_jobs = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM merge_jobs`).one().n);
    const dirty_summaries = Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM areas a WHERE a.summary_dirty = 1 AND (SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) >= ?`,
      AREA_SUMMARY_MIN_MEMORIES,
    ).one().n);
    const ok = s.index.failing === 0;
    return {
      ok,
      counts: s.counts,
      conflicts: s.conflicts,
      flagged: s.flagged,
      stale_projects: s.stale_projects,
      index: s.index,
      queues: { area_jobs, merge_jobs, dirty_summaries },
      last_cleanup: s.last_cleanup,
    };
  }

  /** Deep vault diagnostics for /api/doctor: background queues, embedding drift, stale summaries, and content debt. */
  async doctor() {
    const s = await this.getSettings();
    const jobStats = (table: "area_jobs" | "merge_jobs", maxAttempts: number) => {
      const r = this.sql.exec(
        `SELECT COUNT(*) AS pending, SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS failing,
         SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS stuck FROM ${table}`, maxAttempts,
      ).one();
      return { pending: Number(r.pending ?? 0), failing: Number(r.failing ?? 0), stuck: Number(r.stuck ?? 0) };
    };
    const area_jobs = jobStats("area_jobs", AREA_JOB_MAX_ATTEMPTS);
    const merge_jobs = jobStats("merge_jobs", MERGE_JOB_MAX_ATTEMPTS);
    const embedding_drift = Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM memories WHERE status IN ('active','proposed') AND (embedding IS NULL OR embedded_hash IS NULL OR embedded_hash != content_hash)`,
    ).one().n);
    const dirty_summaries = Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM areas a WHERE (a.summary_dirty = 1 OR a.summary IS NULL) AND (SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) >= ?`,
      AREA_SUMMARY_MIN_MEMORIES,
    ).one().n);
    const ok = s.index.failing === 0 && area_jobs.stuck === 0 && merge_jobs.stuck === 0 && embedding_drift === 0;
    return {
      ok,
      checked_at: now(),
      index: s.index,
      area_jobs,
      merge_jobs,
      embedding_drift,
      dirty_summaries,
      content_debt: {
        proposed: Number(s.counts.proposed ?? 0),
        conflicts: s.conflicts,
        flagged: s.flagged,
        stale_projects: s.stale_projects,
      },
    };
  }

  /** Safe one-click repairs for /api/doctor/repair. */
  async repairDoctor(action: "retry_jobs" | "reembed_missing" | "refresh_summaries", actor = "ui") {
    const t = now();
    if (action === "retry_jobs") {
      const idx = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM index_jobs WHERE attempts > 0`).one().n);
      const area = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM area_jobs WHERE attempts > 0`).one().n);
      const merge = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM merge_jobs WHERE attempts > 0`).one().n);
      this.sql.exec(`UPDATE index_jobs SET attempts = 0, next_at = ?, last_error = NULL WHERE attempts > 0`, t);
      this.sql.exec(`UPDATE area_jobs SET attempts = 0, next_at = ?, last_error = NULL WHERE attempts > 0`, t);
      this.sql.exec(`UPDATE merge_jobs SET attempts = 0, next_at = ?, last_error = NULL WHERE attempts > 0`, t);
      this.audit("doctor_repair", null, actor, { action, reset: { index: idx, area, merge } });
      await this.scheduleAlarm();
      return { ok: true, action, reset: { index: idx, area, merge } };
    }
    if (action === "reembed_missing") {
      const ids = this.sql.exec(
        `SELECT id FROM memories WHERE status IN ('active','proposed') AND (embedding IS NULL OR embedded_hash IS NULL OR embedded_hash != content_hash)`,
      ).toArray().map((r) => r.id as string);
      this.queueIndex(ids, true);
      this.audit("doctor_repair", null, actor, { action, queued: ids.length });
      await this.scheduleAlarm();
      return { ok: true, action, queued: ids.length };
    }
    if (action === "refresh_summaries") {
      const eligible = this.sql.exec(
        `SELECT name FROM areas a WHERE (SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) >= ?`,
        AREA_SUMMARY_MIN_MEMORIES,
      ).toArray().map((r) => r.name as string);
      for (const name of eligible) this.sql.exec(`UPDATE areas SET summary_dirty = 1 WHERE name = ?`, name);
      this.audit("doctor_repair", null, actor, { action, marked: eligible.length });
      await this.scheduleAlarm();
      return { ok: true, action, marked: eligible.length };
    }
    return { ok: false, error: "action must be retry_jobs, reembed_missing, or refresh_summaries" };
  }
}

export { isMemoryStatus };
