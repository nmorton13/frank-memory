// Area management: rule-based & background labeling, alias learning, living summaries, and owner actions.
import type { Env } from "../env";
import {
  AI_TIMEOUT_MS, aliasOf, AREA_ALIAS_SIM, AREA_MIN_MEMORIES, AREA_MODEL, AREA_SUMMARY_MIN_MEMORIES,
  areaConfirmPrompt, AreaDef, areaDescriptionPrompt, areaLabelPrompt, areaPreferencePrompt,
  areaSummaryPrompt, chatText, cleanAreaSummary, closestArea, normalizeArea, parseAreaNames,
  pickArea, resolveArea, SUMMARY_MODEL, withTimeout,
} from "../helpers";
import { deleteJob, enqueueHashJob, failJob, hasJob } from "./jobs";
import { AREA_JOB_BATCH, AREA_JOB_MAX_ATTEMPTS, Memory, now } from "./types";

export interface AreaDeps {
  sql: SqlStorage;
  env: Env;
  get: (id: string) => Memory | null;
  embed: (texts: string[]) => Promise<number[][] | null>;
  audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => void;
  scheduleAlarm: () => Promise<void>;
}

export function areaDefs(sql: SqlStorage): AreaDef[] {
  return sql.exec(`SELECT name, aliases FROM areas ORDER BY name`).toArray()
    .map((r) => ({ name: r.name as string, aliases: JSON.parse(r.aliases as string) as string[] }));
}

export function markAreaSummaryDirty(sql: SqlStorage, area: string | null | undefined) {
  if (area) sql.exec(`UPDATE areas SET summary_dirty = 1 WHERE name = ?`, area);
}

export function areaTerms(sql: SqlStorage, area: string | null, areas?: AreaDef[]): string | null {
  if (!area) return null;
  const aliases = areas
    ? (areas.find((a) => a.name === area)?.aliases ?? [])
    : (() => {
      const r = sql.exec(`SELECT aliases FROM areas WHERE name = ?`, area).toArray()[0];
      return r ? (JSON.parse(r.aliases as string) as string[]) : [];
    })();
  return [area, ...aliases].map((t) => t.replace(/-/g, " ")).join(" ");
}

export function writeArea(
  sql: SqlStorage,
  id: string,
  area: string | null,
  source: string | null,
  hint: string | null,
  prevArea?: string | null,
  skipDirty = false,
  areas?: AreaDef[],
) {
  const prev = prevArea !== undefined ? prevArea : (sql.exec(`SELECT area FROM memories WHERE id = ?`, id).toArray()[0]?.area as string | null | undefined);
  sql.exec(`UPDATE memories SET area = ?, area_source = ?, area_hint = ?, area_terms = ? WHERE id = ?`,
    area, source, hint, areaTerms(sql, area, areas), id);
  if (!skipDirty && prev !== area) {
    markAreaSummaryDirty(sql, prev);
    markAreaSummaryDirty(sql, area);
  }
}

export function refreshAreaTerms(sql: SqlStorage, area: string) {
  sql.exec(`UPDATE memories SET area_terms = ? WHERE area = ?`, areaTerms(sql, area), area);
}

export function blockedAreas(sql: SqlStorage): string[] {
  const r = sql.exec(`SELECT value FROM settings WHERE key = 'blocked_areas'`).toArray()[0];
  return r ? (JSON.parse(r.value as string) as string[]) : [];
}

function setBlockedAreas(sql: SqlStorage, names: string[]) {
  sql.exec(`INSERT INTO settings(key, value) VALUES ('blocked_areas', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    JSON.stringify([...new Set(names)].sort()));
}

export function labelArea(
  deps: Pick<AreaDeps, "sql" | "audit">,
  id: string,
  opts: { explicit?: string | null; areas?: AreaDef[]; run?: string; reset?: boolean; skipDirty?: boolean } = {},
) {
  const { sql } = deps;
  const m = sql.exec(`SELECT content, type, source, status, content_hash, supersedes, area, area_source, area_hint,
      (SELECT o.area FROM memories o WHERE o.id = memories.supersedes) AS inherited FROM memories WHERE id = ?`, id).toArray()[0];
  if (!m) return;
  if (m.area_source === "owner") { deleteJob(sql, "area", id); return; }
  const areas = opts.areas ?? areaDefs(sql);
  const background = !opts.reset && m.area_source === "model";
  if (background && m.area && !opts.explicit) return;
  const explicit = opts.explicit ?? (m.area_source === "agent" ? ((m.area ?? m.area_hint) as string | null) : null);
  let pick: { area: string | null; source: string | null; hint: string | null } = pickArea(
    m as { content: string; type: string; source: string | null }, { explicit, inherited: m.inherited as string | null }, areas);
  if (background && !pick.area && !explicit) {
    const named = m.area_hint ? resolveArea(m.area_hint as string, areas) : null;
    pick = named ? { area: named, source: "model", hint: null } : { area: null, source: "model", hint: m.area_hint as string | null };
  }
  if (pick.hint && blockedAreas(sql).includes(pick.hint)) pick = { ...pick, hint: null };
  if (pick.area !== m.area || pick.source !== m.area_source || pick.hint !== m.area_hint) {
    writeArea(sql, id, pick.area, pick.source, pick.hint, m.area as string | null, opts.skipDirty);
    if (pick.area !== m.area) deps.audit("area", id, "system", { from: m.area, to: pick.area, by: pick.source, run: opts.run ?? id });
  }
  const live = m.status === "active" || m.status === "proposed";
  if (!pick.area && live && pick.source !== "agent" && pick.source !== "model")
    enqueueHashJob(sql, "area", id, m.content_hash as string, true);
  else deleteJob(sql, "area", id);
}

export function promoteAreas(deps: Pick<AreaDeps, "sql" | "audit">, run = `write-${now()}`, relabel = false) {
  const { sql } = deps;
  const ready = sql.exec(`SELECT area_hint AS name FROM memories WHERE area IS NULL AND area_hint IS NOT NULL
      AND status IN ('active','proposed') GROUP BY area_hint HAVING COUNT(*) >= ?`, AREA_MIN_MEMORIES).toArray();
  if (!ready.length && !relabel) return;
  const blocked = blockedAreas(sql);
  for (const r of ready) {
    if (blocked.includes(r.name as string) || sql.exec(`SELECT 1 FROM areas WHERE name = ?`, r.name).toArray().length) continue;
    sql.exec(`INSERT INTO areas(name, created_by, created_at) VALUES (?, 'auto', ?)`, r.name, now());
    deps.audit("area_created", null, "system", { name: r.name, run });
  }
  const areas = areaDefs(sql);
  for (const r of sql.exec(
    `SELECT id FROM memories WHERE area IS NULL AND (area_source IS NULL OR area_hint IS NOT NULL OR supersedes IS NOT NULL OR instr(lower(coalesce(source, '')), 'repo') > 0)`,
  ).toArray())
    labelArea(deps, r.id as string, { areas, run, skipDirty: true });
}

export function relabelAreas(deps: Pick<AreaDeps, "sql" | "audit">, run: string) {
  const areas = areaDefs(deps.sql);
  for (const r of deps.sql.exec(`SELECT id FROM memories ORDER BY created_at`).toArray()) labelArea(deps, r.id as string, { areas, run });
  promoteAreas(deps, run);
}

async function askAreaModel(deps: AreaDeps, m: { content: string; type: string }, areas: AreaDef[]): Promise<string[]> {
  const described = deps.sql.exec(`SELECT name, description FROM areas ORDER BY name`).toArray() as { name: string; description: string }[];
  const r = await withTimeout(deps.env.AI.run(AREA_MODEL as any, {
    messages: [{ role: "user", content: areaLabelPrompt(m, described.length ? described : areas.map((a) => ({ name: a.name, description: "" }))) }],
    max_tokens: 40, temperature: 0,
  }), AI_TIMEOUT_MS, "area model");
  const names = parseAreaNames(chatText(r));
  if (!names) throw new Error("area model gave no usable answer");
  return names;
}

async function confirmArea(deps: AreaDeps, m: { content: string; type: string }, area: string): Promise<boolean> {
  const a = deps.sql.exec(`SELECT name, description FROM areas WHERE name = ?`, area).toArray()[0] as { name: string; description: string };
  const prompt = m.type === "preference" ? areaPreferencePrompt(m.content, a) : areaConfirmPrompt(m.content, a);
  const r = await withTimeout(deps.env.AI.run(AREA_MODEL as any, {
    messages: [{ role: "user", content: prompt }], max_tokens: 5, temperature: 0,
  }), AI_TIMEOUT_MS, "area model");
  const answer = chatText(r).toLowerCase();
  if (!/^(yes|no)\b/.test(answer)) throw new Error("area model gave no usable answer");
  return answer.startsWith("yes");
}

async function learnAlias(
  deps: AreaDeps,
  name: string,
  areas: AreaDef[],
  vecs: { name: string; vec: Float32Array }[],
): Promise<{ area: string; added: boolean } | null> {
  let area = aliasOf(name, areas);
  if (!area && vecs.length) {
    const v = await deps.embed([name.replace(/-/g, " ")]);
    if (v) area = closestArea(v[0], vecs, AREA_ALIAS_SIM, 0);
  }
  if (!area) return null;
  const def = areas.find((a) => a.name === area)!;
  const added = !def.aliases.includes(name);
  if (added) {
    def.aliases.push(name);
    deps.sql.exec(`UPDATE areas SET aliases = ? WHERE name = ?`, JSON.stringify(def.aliases), area);
    refreshAreaTerms(deps.sql, area);
    deps.audit("area_alias", null, "system", { area, alias: name });
  }
  return { area, added };
}

async function describeAreas(deps: AreaDeps) {
  for (const a of deps.sql.exec(`SELECT name, description FROM areas WHERE embedding IS NULL ORDER BY created_at LIMIT 3`).toArray()) {
    const name = a.name as string;
    let description = a.description as string;
    if (!description) {
      const samples = deps.sql.exec(`SELECT content FROM memories WHERE area = ? AND status IN ('active','proposed') ORDER BY updated_at DESC LIMIT 8`, name)
        .toArray().map((r) => r.content as string);
      try {
        const r = await withTimeout(deps.env.AI.run(AREA_MODEL as any, {
          messages: [{ role: "user", content: areaDescriptionPrompt(name, samples) }], max_tokens: 60, temperature: 0,
        }), AI_TIMEOUT_MS, "area model");
        description = chatText(r).split("\n")[0].replace(/^["']|["']$/g, "").slice(0, 200);
      } catch (e) { console.warn("area description failed:", (e as Error).message); }
      if (!description) continue;
    }
    const v = await deps.embed([`${name.replace(/-/g, " ")}: ${description}`]);
    deps.sql.exec(`UPDATE areas SET description = ?, embedding = ? WHERE name = ?`, description, v ? new Float32Array(v[0]).buffer : null, name);
  }
}

function areaVectors(sql: SqlStorage): { name: string; vec: Float32Array }[] {
  return sql.exec(`SELECT name, embedding FROM areas WHERE embedding IS NOT NULL`).toArray()
    .map((r) => ({ name: r.name as string, vec: new Float32Array(r.embedding as ArrayBuffer) }));
}

export async function labelAreasInBackground(deps: AreaDeps): Promise<boolean> {
  await describeAreas(deps);
  const { sql } = deps;
  const jobs = sql.exec(
    `SELECT j.target_id, j.content_hash, j.attempts FROM jobs j LEFT JOIN memories m ON m.id = j.target_id
     WHERE j.kind = 'area' AND j.next_at <= ? ORDER BY (m.type = 'preference'), j.next_at LIMIT ?`,
    now(), AREA_JOB_BATCH,
  ).toArray();
  if (!jobs.length) return false;
  const areas = areaDefs(sql);
  const vecs = areaVectors(sql);
  const blocked = blockedAreas(sql);
  const run = `background-${now()}`;
  let changed = false;
  const touchedAreas = new Set<string>();
  for (const j of jobs) {
    const id = j.target_id as string, hash = j.content_hash as string;
    const m = sql.exec(`SELECT content, type, status, content_hash, area, area_source FROM memories WHERE id = ?`, id).toArray()[0];
    if (!m || m.content_hash !== hash || m.area || m.area_source === "agent" || m.area_source === "owner" || (m.status !== "active" && m.status !== "proposed")) {
      deleteJob(sql, "area", id);
      continue;
    }
    try {
      const names = await askAreaModel(deps, m as { content: string; type: string }, areas);
      let pick: { area: string | null; hint: string | null; source: string } = { area: null, hint: null, source: "model" };
      const suggested = names.length === 1 ? normalizeArea(names[0]) : null;
      const name = suggested && !blocked.includes(suggested) ? suggested : null;
      if (name) {
        const direct = resolveArea(name, areas);
        const learned = direct ? null : await learnAlias(deps, name, areas, vecs);
        const known = direct ?? learned?.area ?? null;
        if (learned?.added) changed = true;
        if (known) {
          if (await confirmArea(deps, m as { content: string; type: string }, known)) pick = { area: known, hint: null, source: "model" };
        } else if (m.type !== "preference") pick = { area: null, hint: name, source: "model" };
      }
      const cur = sql.exec(`SELECT content_hash, area, area_source FROM memories WHERE id = ?`, id).toArray()[0];
      if (cur && cur.content_hash === hash && !cur.area && cur.area_source !== "agent" && cur.area_source !== "owner") {
        writeArea(sql, id, pick.area, pick.source, pick.hint, null, true, areas);
        if (pick.area) {
          touchedAreas.add(pick.area);
          deps.audit("area", id, "system", { from: null, to: pick.area, by: pick.source, run });
        }
      }
      deleteJob(sql, "area", id, { contentHash: hash });
    } catch (e) {
      const { gaveUp } = failJob(sql, "area", id, (j.attempts as number) + 1, (e as Error).message, { maxAttempts: AREA_JOB_MAX_ATTEMPTS });
      if (gaveUp) deps.audit("area_gave_up", id, "system", { error: (e as Error).message });
    }
  }
  if (touchedAreas.size) {
    const list = [...touchedAreas];
    sql.exec(`UPDATE areas SET summary_dirty = 1 WHERE name IN (${list.map(() => "?").join(",")})`, ...list);
  }
  promoteAreas(deps, run, changed);
  return true;
}

export async function summarizeAreas(deps: Pick<AreaDeps, "sql" | "env">, onlyArea?: string): Promise<number> {
  const { sql, env } = deps;
  if (!onlyArea && hasJob(sql, "area")) return 0;
  const rows = (onlyArea
    ? sql.exec(`SELECT name, description FROM areas WHERE name = ?`, onlyArea).toArray()
    : sql.exec(`SELECT name, description FROM areas WHERE summary_dirty = 1 ORDER BY summary_updated_at IS NOT NULL, summary_updated_at LIMIT 2`).toArray()
  ) as { name: string; description: string }[];
  let updated = 0;
  for (const a of rows) {
    const mems = sql.exec(
      `SELECT type, content, updated_at FROM memories WHERE area = ? AND status IN ('active','proposed')
       ORDER BY (status = 'proposed'), (confirmed_at IS NULL), updated_at DESC LIMIT 60`,
      a.name,
    ).toArray() as { type: string; content: string; updated_at: string }[];
    if (mems.length < AREA_SUMMARY_MIN_MEMORIES) {
      sql.exec(`UPDATE areas SET summary = NULL, summary_updated_at = NULL, summary_dirty = 0 WHERE name = ?`, a.name);
      continue;
    }
    try {
      const r = await withTimeout(env.AI.run(SUMMARY_MODEL as any, {
        messages: [{ role: "user", content: areaSummaryPrompt(a.name, a.description, mems) }],
        max_tokens: 450, temperature: 0,
      }), AI_TIMEOUT_MS, "area summary");
      const summary = cleanAreaSummary(chatText(r));
      if (!summary) continue;
      sql.exec(`UPDATE areas SET summary = ?, summary_updated_at = ?, summary_dirty = 0 WHERE name = ?`, summary, now(), a.name);
      updated++;
    } catch (e) { console.warn("area summary failed:", (e as Error).message); }
  }
  return updated;
}

export async function refreshAreaSummary(deps: AreaDeps, name: string, actor = "ui", opts: { refreshDescription?: boolean } = {}) {
  const canonical = normalizeArea(name);
  if (!canonical || !deps.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, canonical).toArray().length)
    return { ok: false, error: "area not found" };
  if (opts.refreshDescription) {
    deps.sql.exec(`UPDATE areas SET description = '', embedding = NULL WHERE name = ?`, canonical);
    await describeAreas(deps);
  }
  markAreaSummaryDirty(deps.sql, canonical);
  const updated = await summarizeAreas(deps, canonical);
  const row = deps.sql.exec(`SELECT description, summary, summary_updated_at FROM areas WHERE name = ?`, canonical).one();
  deps.audit("area_summary_refresh", null, actor, { area: canonical, updated: updated > 0, ...(opts.refreshDescription ? { refresh_description: true } : {}) });
  return {
    ok: true, area: canonical, description: (row.description as string) || null,
    summary: (row.summary as string | null) ?? null, summary_updated_at: (row.summary_updated_at as string | null) ?? null,
  };
}

export async function setMemoryArea(deps: AreaDeps, id: string, area: string | null, actor = "ui") {
  const m = deps.get(id);
  if (!m) return { ok: false, error: "not found" };
  const general = area === null || area.trim().toLowerCase() === "general";
  const name = general ? null : normalizeArea(area);
  if (!general && !name) return { ok: false, error: "that name is too generic or empty for an area" };
  const target = name ? resolveArea(name, areaDefs(deps.sql)) ?? name : null;
  if (target && !deps.sql.exec(`SELECT 1 FROM areas WHERE name = ?`, target).toArray().length) {
    deps.sql.exec(`INSERT INTO areas(name, created_by, created_at) VALUES (?, 'owner', ?)`, target, now());
    setBlockedAreas(deps.sql, blockedAreas(deps.sql).filter((b) => b !== target));
    deps.audit("area_created", null, actor, { name: target });
  }
  writeArea(deps.sql, id, target, "owner", null);
  deleteJob(deps.sql, "area", id);
  deps.audit("area", id, actor, { from: m.area, to: target, by: "owner" });
  await deps.scheduleAlarm();
  return { ok: true, area: target };
}

export async function mergeArea(deps: AreaDeps, from: string, into: string, actor = "ui") {
  const { sql } = deps;
  const src = normalizeArea(from), dst = normalizeArea(into);
  const a = src ? sql.exec(`SELECT * FROM areas WHERE name = ?`, src).toArray()[0] : undefined;
  if (!a) return { ok: false, error: `no area named ${from}` };
  if (!dst) return { ok: false, error: "that name is too generic or empty for an area" };
  const target = resolveArea(dst, areaDefs(sql).filter((d) => d.name !== src)) ?? dst;
  if (target === src) return { ok: false, error: "that is the same area" };
  const aliases = [...(JSON.parse(a.aliases as string) as string[]), src!];
  const existing = sql.exec(`SELECT aliases FROM areas WHERE name = ?`, target).toArray()[0];
  if (existing) {
    const merged = [...new Set([...(JSON.parse(existing.aliases as string) as string[]), ...aliases])].filter((x) => x !== target);
    sql.exec(`UPDATE areas SET aliases = ? WHERE name = ?`, JSON.stringify(merged), target);
  } else {
    sql.exec(`INSERT INTO areas(name, aliases, description, embedding, created_by, created_at) VALUES (?, ?, ?, ?, 'owner', ?)`,
      target, JSON.stringify(aliases.filter((x) => x !== target)), a.description, a.embedding, now());
  }
  const moved = sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE area = ?`, src).one().n as number;
  sql.exec(`UPDATE memories SET area = ? WHERE area = ?`, target, src);
  sql.exec(`DELETE FROM areas WHERE name = ?`, src);
  setBlockedAreas(sql, blockedAreas(sql).filter((b) => b !== target));
  refreshAreaTerms(sql, target);
  deps.audit(existing ? "area_merge" : "area_rename", null, actor, { from: src, into: target, memories: moved });
  return { ok: true, into: target, memories: moved, renamed: !existing };
}

export async function removeArea(deps: AreaDeps, name: string, actor = "ui") {
  const { sql } = deps;
  const n = normalizeArea(name);
  if (!n || !sql.exec(`SELECT 1 FROM areas WHERE name = ?`, n).toArray().length) return { ok: false, error: `no area named ${name}` };
  const ids = sql.exec(`SELECT id FROM memories WHERE area = ?`, n).toArray().map((r) => r.id as string);
  sql.exec(`DELETE FROM areas WHERE name = ?`, n);
  setBlockedAreas(sql, [...blockedAreas(sql), n]);
  for (const id of ids) writeArea(sql, id, null, null, null);
  const areas = areaDefs(sql);
  for (const id of ids) labelArea(deps, id, { areas, run: `remove-${n}` });
  deps.audit("area_removed", null, actor, { name: n, memories: ids.length });
  await deps.scheduleAlarm();
  return { ok: true, memories: ids.length };
}

export async function unblockArea(deps: AreaDeps, name: string, actor = "ui") {
  const { sql } = deps;
  const n = normalizeArea(name);
  setBlockedAreas(sql, blockedAreas(sql).filter((b) => b !== n));
  for (const r of sql.exec(`SELECT id FROM memories WHERE area IS NULL AND (area_source IS NULL OR area_source = 'model')`).toArray())
    writeArea(sql, r.id as string, null, null, null);
  relabelAreas(deps, `unblock-${n}`);
  deps.audit("area_unblocked", null, actor, { name: n });
  await deps.scheduleAlarm();
  return { ok: true };
}

export function areaRuns(sql: SqlStorage, limit = 20) {
  return sql.exec(`SELECT json_extract(details, '$.run') AS run, COUNT(*) AS changes, MIN(timestamp) AS started, MAX(timestamp) AS finished,
      SUM(json_extract(details, '$.undone') IS NOT NULL) AS undone
    FROM audit WHERE action = 'area' AND actor = 'system' AND json_extract(details, '$.run') IS NOT NULL
    GROUP BY run ORDER BY finished DESC LIMIT ?`, limit).toArray();
}

export function undoAreaRun(deps: AreaDeps, run: string, actor = "ui") {
  const { sql } = deps;
  const rows = sql.exec(`SELECT id, memory_id, details FROM audit WHERE action = 'area' AND actor = 'system'
      AND json_extract(details, '$.run') = ? AND json_extract(details, '$.undone') IS NULL ORDER BY id DESC`, run).toArray();
  let restored = 0;
  for (const r of rows) {
    const d = JSON.parse(r.details as string) as { from: string | null; to: string | null };
    const m = deps.get(r.memory_id as string);
    if (m && m.area === d.to) {
      const back = d.from && sql.exec(`SELECT 1 FROM areas WHERE name = ?`, d.from).toArray().length ? d.from : null;
      writeArea(sql, m.id, back, "owner", null);
      deleteJob(sql, "area", m.id);
      restored++;
    }
    sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, now(), r.id);
  }
  deps.audit("area_undo", null, actor, { run, restored });
  return { ok: true, restored };
}

export function listAreas(sql: SqlStorage) {
  return sql.exec(`SELECT a.name, a.aliases, a.description, a.summary, a.summary_updated_at, a.summary_dirty, a.created_by, a.created_at,
      (SELECT COUNT(*) FROM memories m WHERE m.area = a.name AND m.status IN ('active','proposed')) AS memories
    FROM areas a ORDER BY a.name`).toArray()
    .map((r) => ({
      name: r.name as string, aliases: JSON.parse(r.aliases as string) as string[], description: r.description as string,
      summary: (r.summary as string | null) ?? null, summary_updated_at: (r.summary_updated_at as string | null) ?? null,
      summary_dirty: Boolean(r.summary_dirty),
      created_by: r.created_by as string, created_at: r.created_at as string, memories: r.memories as number,
    }));
}
