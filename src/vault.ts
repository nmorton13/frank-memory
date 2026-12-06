import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { defaultGuide } from "./guide";
import {
  Backup, chatText, contentHash, AREA_SUMMARY_MIN_MEMORIES, fillOwner, isMemoryType, looksLikeSecret,
  MAX_CONTENT_LEN, MAX_GUIDE_LEN, MemoryStatus, MemoryType, metadataProblem, namesNoOne, normalizeArea,
  normalizeTag, parseQuality, parseRetentionDays, PROJECT_STALE_DAYS, QUALITY_MODEL, QUALITY_TIMEOUT_MS,
  qualityPrompt, Retention, RETENTION_DEFAULTS, RETENTION_KEYS, retentionCutoff, sha256Hex, withTimeout,
} from "./helpers";
import {
  CLEANUP_EVERY_MS, COLS, FORGET_PAGE, hydrateMemory, ListFilters, Memory, newId, now, PHRASE_MATCH, setSetting,
} from "./vault/types";
import { migrateVault } from "./vault/schema";
import { earliestJobAt, enqueueIndexJobs } from "./vault/jobs";
import { embedTexts, getIndexStatus, syncIndexJobs } from "./vault/index-sync";
import { clearMemoryTags, queueTag, tagInBackground } from "./vault/tagging";
import {
  areaDefs as listAreaDefs, areaRuns as getAreaRuns, blockedAreas as getBlockedAreas,
  labelArea as labelMemoryArea, labelAreasInBackground, listAreas as queryAreas,
  markAreaSummaryDirty as markAreaDirty, mergeArea as doMergeArea, promoteAreas as doPromoteAreas,
  refreshAreaSummary as doRefreshAreaSummary, refreshAreaTerms as doRefreshAreaTerms,
  relabelAreas as doRelabelAreas, removeArea as doRemoveArea, setMemoryArea as doSetMemoryArea,
  summarizeAreas as doSummarizeAreas, unblockArea as doUnblockArea, undoAreaRun as doUndoAreaRun,
  writeArea as doWriteArea,
} from "./vault/areas";
import { listMerges as queryMerges, mergeInBackground, queueMerge as enqueueMerge, undoMerge as doUndoMerge } from "./vault/merge";
import { judgeConflicts, recallMemories } from "./vault/recall";
import { backupVault, exportVault, restoreVault } from "./vault/backup";
import {
  CONFLICTS_SQL, DiagnosticsDeps, doctorVault, ELIGIBLE_AREA_SQL, FLAGGED_SQL, healthStatus as getHealthStatus,
  repairDoctorVault, STALE_PROJECT_SQL,
} from "./vault/diagnostics";
import { bulkRememberVault, ImportDeps, listBatchesVault, undoBatchVault } from "./vault/import";
import {
  digestSessionsInBackground, expireSessions, expireStaged, listSessions as querySessions,
  listStaged as queryStaged, logSession as doLogSession, promoteStaged,
} from "./vault/sessions";
import {
  approveSkill as doApproveSkill, createSkill as doCreateSkill, deleteSkill as doDeleteSkill,
  getActiveSkillByQuery, getSkillById, listActiveSkills as queryActiveSkills,
  listActiveSkillSummaries as queryActiveSkillSummaries, listSkills as querySkills,
  proposeSkill as doProposeSkill, rejectSkill as doRejectSkill, SkillDeps, updateSkill as doUpdateSkill,
} from "./vault/skills";
import type { SkillStatus } from "./helpers";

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

  // ---------- areas (delegated to ./vault/areas.ts) ----------
  private areaDeps() {
    return {
      sql: this.sql, env: this.env, get: (id: string) => this.get(id), embed: (texts: string[]) => this.embed(texts),
      audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => this.audit(action, memoryId, actor, details),
      scheduleAlarm: () => this.scheduleAlarm(),
    };
  }
  private areaDefs() { return listAreaDefs(this.sql); }
  private markAreaSummaryDirty(area: string | null | undefined) { markAreaDirty(this.sql, area); }
  private writeArea(id: string, area: string | null, source: string | null, hint: string | null) { doWriteArea(this.sql, id, area, source, hint); }
  private refreshAreaTerms(area: string) { doRefreshAreaTerms(this.sql, area); }
  private labelArea(id: string, opts?: { explicit?: string | null; areas?: ReturnType<MemoryVault["areaDefs"]>; run?: string; reset?: boolean; skipDirty?: boolean }) {
    labelMemoryArea(this.areaDeps(), id, opts);
  }
  private promoteAreas(run?: string, relabel = false) { doPromoteAreas(this.areaDeps(), run, relabel); }
  private relabelAreas(run: string) { doRelabelAreas(this.areaDeps(), run); }
  private summarizeAreas(onlyArea?: string) { return doSummarizeAreas({ sql: this.sql, env: this.env }, onlyArea); }
  async refreshAreaSummary(name: string, actor = "ui", opts?: { refreshDescription?: boolean }) { return doRefreshAreaSummary(this.areaDeps(), name, actor, opts); }
  async setMemoryArea(id: string, area: string | null, actor = "ui") { return doSetMemoryArea(this.areaDeps(), id, area, actor); }
  async mergeArea(from: string, into: string, actor = "ui") { return doMergeArea(this.areaDeps(), from, into, actor); }
  async removeArea(name: string, actor = "ui") { return doRemoveArea(this.areaDeps(), name, actor); }
  async removedAreas() { return getBlockedAreas(this.sql); }
  async unblockArea(name: string, actor = "ui") { return doUnblockArea(this.areaDeps(), name, actor); }
  async areaRuns(limit = 20) { return getAreaRuns(this.sql, limit); }
  async undoAreaRun(run: string, actor = "ui") { return doUndoAreaRun(this.areaDeps(), run, actor); }
  async listAreas() { return queryAreas(this.sql); }

  // ---------- merging repeats (delegated to ./vault/merge.ts) ----------
  private mergeDeps() {
    return {
      sql: this.sql, env: this.env,
      get: (id: string) => this.get(id),
      findByHash: (hash: string) => this.findByHash(hash),
      isExcluded: (hash: string) => this.isExcluded(hash),
      markSuperseded: (oldId: string, byId: string, actor: string) => this.markSuperseded(oldId, byId, actor),
      labelArea: (id: string, opts?: { run?: string }) => this.labelArea(id, opts),
      queueIndex: (ids: string[]) => this.queueIndex(ids),
      syncIndex: (ids?: string[]) => this.syncIndex(ids),
      indexNow: (ids: string[]) => this.indexNow(ids),
      judgeConflicts: (pairs: { a: string; b: string }[]) => this.judgeConflicts(pairs),
      audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => this.audit(action, memoryId, actor, details),
    };
  }
  private queueMerge(id: string) { enqueueMerge(this.sql, id); }
  async listMerges(limit = 20) { return queryMerges(this.sql, limit); }
  async undoMerge(mergeId: number, actor = "ui") { return doUndoMerge(this.mergeDeps(), mergeId, actor); }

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
    return hydrateMemory(this.sql.exec(`SELECT ${COLS} FROM memories WHERE id = ?`, id).toArray()[0]);
  }
  private isExcluded(hash: string) {
    return this.sql.exec(`SELECT 1 FROM exclusions WHERE pattern_hash = ? LIMIT 1`, hash).toArray().length > 0;
  }
  private findByHash(hash: string): Memory | null {
    // Copies can exist (a restated fact next to its superseded original), so prefer the current one.
    return hydrateMemory(this.sql.exec(`SELECT ${COLS} FROM memories WHERE content_hash = ? AND status != 'rejected'
      ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END LIMIT 1`, hash).toArray()[0]);
  }

  private embed(texts: string[]) { return embedTexts(this.env, texts); }
  private queueIndex(ids: string[], reembed = false) { enqueueIndexJobs(this.sql, ids, reembed); }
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

  /** Alarm at the earlier of the next daily cleanup and the next due job or summary refresh. */
  private async scheduleAlarm() {
    const cleanupAt = this.nextCleanupAt();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const nextJob = earliestJobAt(this.sql);
    const areaWork = this.sql.exec(`SELECT MIN(t) AS t FROM (
        SELECT CASE WHEN EXISTS (SELECT 1 FROM areas WHERE embedding IS NULL) THEN ? END AS t
        UNION ALL SELECT CASE WHEN EXISTS (SELECT 1 FROM areas a WHERE a.summary_dirty = 1 AND ${ELIGIBLE_AREA_SQL}) THEN ? END)`,
      soon, AREA_SUMMARY_MIN_MEMORIES, soon).one().t as string | null;
    const jobAt = nextJob && areaWork ? (nextJob < areaWork ? nextJob : areaWork) : (nextJob ?? areaWork);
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

  // ---------- session learning ----------
  private sessionDeps() {
    return {
      sql: this.sql, env: this.env,
      embed: (texts: string[]) => this.embed(texts),
      audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => this.audit(action, memoryId, actor, details),
      scheduleAlarm: () => this.scheduleAlarm(),
      insertProposed: (input: {
        content: string; type: string; source?: string | null; similar_to?: string | null;
        provenance?: string | null; seen_count?: number | null; actor: string;
      }) => this.insertSessionProposed(input),
      findByHash: (hash: string) => this.findByHash(hash),
      isExcluded: (hash: string) => this.isExcluded(hash),
    };
  }

  /** Proposed memory from session digest / promotion — no quality LLM gate; still secret/dedupe checked upstream. */
  private async insertSessionProposed(input: {
    content: string; type: string; source?: string | null; similar_to?: string | null;
    provenance?: string | null; seen_count?: number | null; actor: string;
  }) {
    const content = input.content.trim();
    if (!content) return { ok: false, error: "content is empty" };
    if (content.length > MAX_CONTENT_LEN) return { ok: false, error: `content too long (max ${MAX_CONTENT_LEN} chars)` };
    if (looksLikeSecret(content)) return { ok: false, error: "secret" };
    const hash = await contentHash(content);
    if (this.isExcluded(hash)) return { ok: false, error: "excluded" };
    const dup = this.findByHash(hash);
    if (dup) return { ok: true, duplicate: true, id: dup.id };
    const id = newId();
    const t = now();
    const type: MemoryType = isMemoryType(input.type) ? input.type : "note";
    this.sql.exec(
      `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, provenance, seen_count)
       VALUES (?, ?, ?, 'proposed', NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
      id, content, type, input.source ?? null, hash, t, t, input.similar_to ?? null, input.provenance ?? null, input.seen_count ?? null,
    );
    this.audit("remember", id, input.actor, { type, status: "proposed", provenance: input.provenance, seen_count: input.seen_count, session: true });
    await this.afterInsert(id, hash);
    return { ok: true, id };
  }

  /** Queue background labeling, tagging, merge check, area promotion, indexing, and alarm for a newly inserted memory. */
  private async afterInsert(id: string, hash: string, opts?: { area?: string; extraIndexIds?: string[] }) {
    this.labelArea(id, opts?.area !== undefined ? { explicit: opts.area } : undefined);
    queueTag(this.sql, id, hash);
    this.queueMerge(id);
    this.promoteAreas();
    const idx = await this.indexNow(opts?.extraIndexIds ? [id, ...opts.extraIndexIds] : [id]);
    await this.scheduleAlarm();
    return idx;
  }

  async logSession(input: { content: string; source?: string; actor?: string }) {
    return doLogSession(this.sessionDeps(), input);
  }
  async listSessions(limit = 50) { return { sessions: querySessions(this.sql, limit) }; }
  async listStaged(limit = 50) { return { staged: queryStaged(this.sql, limit) }; }
  async promoteStagedCandidate(id: string, actor = "ui") {
    const r = await promoteStaged(this.sessionDeps(), id);
    if (r.ok && r.id) this.audit("session_promote_manual", r.id, actor, { staged_id: id });
    return r;
  }

  // ---------- writes ----------
  async remember(input: {
    content: string; type?: string; source?: string; status?: string; supersedes?: string;
    source_date?: string; area?: string; actor?: string; owner_requested?: boolean;
  }): Promise<{
    ok: boolean; id?: string; status?: MemoryStatus | "not_stored" | "excluded"; type?: MemoryType;
    supersedes?: string | null; area?: string; note?: string; duplicate?: boolean; message?: string;
    error?: string; reason?: string; indexed?: number; index_pending?: number; warning?: string;
  }> {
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
      const handled = await this.handleDuplicate(dup, supersedes, status, actor);
      if (handled.done) return handled.response;
      supersedes = handled.supersedes;
      note = handled.note;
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
    const idx = await this.afterInsert(id, hash, { area: input.area, extraIndexIds: supersedes ? [supersedes] : undefined });
    const area = this.get(id)?.area ?? null;
    return { ok: true, id, status, type, supersedes, ...(area ? { area } : {}), ...(note ? { note } : {}), ...idx };
  }

  private async handleDuplicate(dup: Memory, supersedes: string | null, status: MemoryStatus, actor: string) {
    const existing = { ok: true, duplicate: true, id: dup.id, status: dup.status, message: "Identical memory already exists." };
    if (supersedes === dup.id) return { done: true as const, response: existing };
    if (dup.status === "superseded") {
      // Restating wording that was replaced makes it current again, replacing whatever replaced it.
      const target = supersedes ?? this.currentReplacement(dup.id);
      if (!target) return { done: true as const, response: existing };
      return { done: false as const, supersedes: target, note: `This wording was replaced earlier (${dup.id}); stored again so it replaces ${target}.` };
    }
    if (!supersedes) return { done: true as const, response: existing };
    if (dup.status === "proposed") {
      // Already waiting for approval: approving it will also retire the old memory.
      if (dup.supersedes && dup.supersedes !== supersedes)
        return { done: true as const, response: { ok: false, duplicate: true, id: dup.id, status: dup.status, error: `Identical memory ${dup.id} is pending approval and already set to replace ${dup.supersedes}.` } };
      this.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, supersedes, dup.id);
      this.audit("link_supersedes", dup.id, actor, { supersedes });
      return { done: true as const, response: { ...existing, supersedes, message: `Identical memory is already pending approval; approving it will also replace ${supersedes}.` } };
    }
    if (status === "active") {
      this.markSuperseded(supersedes, dup.id, actor);
      const idx = await this.indexNow([supersedes]);
      return { done: true as const, response: { ...existing, supersedes, message: `Identical memory is already active; ${supersedes} is now superseded by it.`, ...idx } };
    }
    // Review mode: store a proposed copy that carries the replacement; approving it merges into the active one.
    return { done: false as const, supersedes, note: `Identical memory ${dup.id} is already active; approving this proposal makes it replace ${supersedes}.` };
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

  private importDeps(): ImportDeps {
    return {
      sql: this.sql,
      approvalMode: () => this.approvalMode(),
      get: (id) => this.get(id),
      findByHash: (h) => this.findByHash(h),
      isExcluded: (h) => this.isExcluded(h),
      embed: (texts) => this.embed(texts),
      areaDefs: () => this.areaDefs(),
      labelArea: (id, opts) => this.labelArea(id, opts),
      queueMerge: (id) => this.queueMerge(id),
      promoteAreas: (run) => this.promoteAreas(run),
      judgeConflicts: (pairs) => this.judgeConflicts(pairs),
      automaticMerges: () => this.automaticMerges(),
      audit: (a, id, actor, details) => this.audit(a, id, actor, details),
      indexNow: (ids) => this.indexNow(ids),
      scheduleAlarm: () => this.scheduleAlarm(),
    };
  }

  async bulkRemember(input: { items?: unknown[]; text?: string; source?: string; actor?: string }) {
    return bulkRememberVault(this.importDeps(), input);
  }

  async undoBatch(batchId: string, actor = "ui") {
    return undoBatchVault(this.importDeps(), batchId, actor);
  }

  async listBatches() {
    return listBatchesVault(this.sql);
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
    if (filters.tag) {
      const tag = normalizeTag(filters.tag);
      if (tag) { where.push(`id IN (SELECT memory_id FROM memory_tags WHERE tag = ?)`); args.push(tag); }
      else where.push("1 = 0");
    }
    if (filters.conflicts) where.push(CONFLICTS_SQL);
    if (filters.flagged) where.push(FLAGGED_SQL);
    if (filters.stale) {
      const days = this.projectStaleDays();
      if (days <= 0) where.push("1 = 0");
      else {
        where.push(STALE_PROJECT_SQL);
        args.push(new Date(Date.now() - days * 86_400_000).toISOString());
      }
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.sql.exec(`SELECT COUNT(*) AS n FROM memories ${w}`, ...args).one().n as number;
    const rows = this.sql.exec(`SELECT ${COLS} FROM memories ${w} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      ...args, Math.max(1, Math.min(limit, 500)), Math.max(offset, 0)).toArray().map((r) => hydrateMemory(r)!);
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
      const next = hydrateMemory(this.sql.exec(`SELECT ${COLS} FROM memories WHERE supersedes = ? ORDER BY created_at DESC LIMIT 1`, nextId).toArray()[0]);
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
    clearMemoryTags(this.sql, id);
    this.markAreaSummaryDirty(m.area);
    this.audit("reject", id, actor);
    await this.indexNow([id]); // removes its vector: rejected items never surface semantically
    return { ok: true };
  }
  async deleteMemory(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
    clearMemoryTags(this.sql, id);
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
    if (hash !== m.content_hash) queueTag(this.sql, id, hash);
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
      targets = this.sql.exec(`SELECT ${COLS} FROM memories WHERE ${PHRASE_MATCH} ORDER BY created_at, id LIMIT ?`, q, FORGET_PAGE).toArray().map((r) => hydrateMemory(r)!);
    } else return { ok: false, error: "provide id, or a query of at least 3 characters" };
    const remaining = total - targets.length;
    if (input.dry_run) return {
      ok: true, dry_run: true, total_matches: total, remaining_after: remaining,
      would_forget: targets.map((m) => ({ id: m.id, content: m.content, status: m.status })),
    };
    const t = now();
    for (const m of targets) {
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, m.id);
      this.sql.exec(`DELETE FROM staged_candidates WHERE content_hash = ?`, m.content_hash);
      clearMemoryTags(this.sql, m.id);
      this.markAreaSummaryDirty(m.area);
      this.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`,
        newId("excl"), m.content_hash, `forgotten ${m.type} (${input.id ? "by id" : "by phrase"})`, t);
      this.audit("forget", m.id, actor); // content-free on purpose
    }
    if (!input.id && input.query) {
      this.sql.exec(`DELETE FROM staged_candidates WHERE ${PHRASE_MATCH}`, input.query.trim());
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
    if (actor === "ui") setSetting(this.sql, "guide_default_seen", defaultHash);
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
    setSetting(this.sql, "project_stale_days", String(n));
    this.audit("set_stale_days", null, actor, { project_stale_days: n });
    return { ok: true, project_stale_days: n };
  }
  async getSettings() {
    const counts = Object.fromEntries(this.sql.exec(`SELECT status, COUNT(*) AS n FROM memories GROUP BY status`).toArray().map((r) => [r.status, r.n]));
    const conflicts = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${CONFLICTS_SQL}`).one().n);
    const flagged = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${FLAGGED_SQL}`).one().n);
    const staleDays = this.projectStaleDays();
    const stale_projects = staleDays <= 0 ? 0 : Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM memories WHERE ${STALE_PROJECT_SQL}`,
      new Date(Date.now() - staleDays * 86_400_000).toISOString(),
    ).one().n);
    const proposed_skills = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM skills WHERE status = 'proposed'`).one().n);
    const active_skills = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM skills WHERE status = 'active' AND enabled = 1`).one().n);
    const last = this.sql.exec(`SELECT value FROM settings WHERE key = 'last_cleanup'`).toArray()[0];
    return {
      approval_mode: this.approvalMode(),
      retention: this.retention(),
      project_stale_days: staleDays,
      last_cleanup: last ? JSON.parse(last.value as string) : null,
      counts, conflicts, flagged, stale_projects, proposed_skills, active_skills,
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
      setSetting(this.sql, `retention_${k}`, String(v));
    if (Object.keys(changed).length) this.audit("set_retention", null, actor, changed);
    return { ok: true, retention: this.retention() };
  }

  /**
   * Remove history past its retention period: superseded memories, rejected memories (their content hash is kept
   * as an exclusion so the same text isn't re-imported, like forget), old audit entries, raw sessions (~60d), and
   * unpromoted staged candidates (~21d hard-delete, no exclusion). Active and proposed memories are never touched.
   */
  async cleanup(actor = "system", nowMs = Date.now()) {
    const ret = this.retention();
    const supCut = retentionCutoff(ret.superseded_days, nowMs);
    const rejCut = retentionCutoff(ret.rejected_days, nowMs);
    const audCut = retentionCutoff(ret.audit_days, nowMs);
    const sessCut = retentionCutoff(ret.session_days, nowMs);
    const stagedCut = retentionCutoff(ret.staged_days, nowMs);
    const t = now();
    const superseded = supCut ? this.sql.exec(`SELECT id FROM memories WHERE status = 'superseded' AND updated_at < ?`, supCut).toArray().map((r) => r.id as string) : [];
    const rejected = rejCut ? this.sql.exec(`SELECT id, type, content_hash FROM memories WHERE status = 'rejected' AND updated_at < ?`, rejCut).toArray() : [];
    // Same predicate as the SELECT above (no await in between), so this deletes exactly those rows.
    if (supCut) {
      this.sql.exec(`DELETE FROM memories WHERE status = 'superseded' AND updated_at < ?`, supCut);
      for (const id of superseded) clearMemoryTags(this.sql, id);
    }
    for (const r of rejected) {
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, r.id);
      clearMemoryTags(this.sql, r.id as string);
      if (!this.isExcluded(r.content_hash as string))
        this.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`,
          newId("excl"), r.content_hash, `expired rejected ${r.type}`, t);
    }
    let rejected_skills = 0;
    if (rejCut) {
      rejected_skills = this.sql.exec(`SELECT COUNT(*) AS n FROM skills WHERE status = 'rejected' AND updated_at < ?`, rejCut).one().n as number;
      if (rejected_skills) this.sql.exec(`DELETE FROM skills WHERE status = 'rejected' AND updated_at < ?`, rejCut);
    }
    let audit = 0;
    if (audCut) {
      audit = this.sql.exec(`SELECT COUNT(*) AS n FROM audit WHERE timestamp < ?`, audCut).one().n as number;
      this.sql.exec(`DELETE FROM audit WHERE timestamp < ?`, audCut);
    }
    const sessions = sessCut ? expireSessions(this.sql, sessCut, (a, id, act, d) => this.audit(a, id, act, d)) : 0;
    const staged = stagedCut ? expireStaged(this.sql, stagedCut, (a, id, act, d) => this.audit(a, id, act, d)) : 0;
    this.queueIndex(superseded); // rejected rows already have no vectors
    await this.syncIndex(superseded);
    const result = { at: t, superseded: superseded.length, rejected: rejected.length, rejected_skills, audit, sessions, staged };
    setSetting(this.sql, "last_cleanup", JSON.stringify(result));
    if (superseded.length || rejected.length || rejected_skills || audit || sessions || staged) this.audit("cleanup", null, actor, result);
    return { ok: true, ...result };
  }
  async setApprovalMode(mode: string, actor = "ui") {
    if (mode !== "review" && mode !== "auto") return { ok: false, error: "mode must be review or auto" };
    setSetting(this.sql, "approval_mode", mode);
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

  /** Retries due index jobs, runs background labeling/merging/digest/summaries and daily cleanup, then schedules the next alarm. */
  async alarm() {
    const runStage = async (name: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (e) { console.warn(`alarm stage ${name} failed:`, (e as Error).message); }
    };
    try {
      await runStage("syncIndex", () => this.syncIndex());
      let labeled = false;
      await runStage("labelAreas", async () => { labeled = await labelAreasInBackground(this.areaDeps()); });
      await runStage("merge", () => mergeInBackground(this.mergeDeps()));
      // Heavier AI stages wait when labeling did work this tick (!labeled pacing).
      if (!labeled) {
        await runStage("tag", () => tagInBackground({ sql: this.sql, env: this.env, audit: (a, id, actor, d) => this.audit(a, id, actor, d) }));
        await runStage("sessionDigest", () => digestSessionsInBackground(this.sessionDeps()));
        await runStage("summarizeAreas", () => this.summarizeAreas());
      }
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

  private diagnosticsDeps(): DiagnosticsDeps {
    return {
      sql: this.sql,
      getSettings: () => this.getSettings(),
      queueIndex: (ids, reembed) => this.queueIndex(ids, reembed),
      audit: (a, id, actor, details) => this.audit(a, id, actor, details),
      scheduleAlarm: () => this.scheduleAlarm(),
    };
  }

  /** Operational health & background queue summary, for /api/health and external monitors. */
  async healthStatus() { return getHealthStatus(this.diagnosticsDeps()); }

  /** Deep vault diagnostics for /api/doctor: background queues, embedding drift, stale summaries, and content debt. */
  async doctor() { return doctorVault(this.diagnosticsDeps()); }

  /** Safe one-click repairs for /api/doctor/repair. */
  async repairDoctor(action: "retry_jobs" | "reembed_missing" | "refresh_summaries", actor = "ui") {
    return repairDoctorVault(this.diagnosticsDeps(), action, actor);
  }

  // ---------- skills (delegated to ./vault/skills.ts) ----------
  private skillDeps(): SkillDeps {
    return {
      sql: this.sql,
      audit: (action, memoryId, actor, details) => this.audit(action, memoryId, actor, details),
    };
  }
  async listSkills(opts: { status?: SkillStatus; enabledOnly?: boolean } = {}) { return querySkills(this.sql, opts); }
  async listActiveSkills() { return queryActiveSkills(this.sql); }
  async listActiveSkillSummaries() { return queryActiveSkillSummaries(this.sql); }
  async getSkill(id: string) { return getSkillById(this.sql, id); }
  async getActiveSkill(query: string) { return getActiveSkillByQuery(this.sql, query); }
  async createSkill(input: Parameters<typeof doCreateSkill>[1], actor = "ui") { return doCreateSkill(this.skillDeps(), input, actor); }
  async proposeSkill(input: Parameters<typeof doProposeSkill>[1], actor = "mcp") { return doProposeSkill(this.skillDeps(), input, actor); }
  async updateSkill(id: string, patch: Parameters<typeof doUpdateSkill>[2], actor = "ui") { return doUpdateSkill(this.skillDeps(), id, patch, actor); }
  async approveSkill(id: string, overrides?: Parameters<typeof doApproveSkill>[2], actor = "ui") { return doApproveSkill(this.skillDeps(), id, overrides, actor); }
  async rejectSkill(id: string, actor = "ui") { return doRejectSkill(this.skillDeps(), id, actor); }
  async deleteSkill(id: string, actor = "ui") { return doDeleteSkill(this.skillDeps(), id, actor); }
}
