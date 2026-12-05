// Hybrid semantic + keyword recall, Clef relevance/conflict judging, MMR diversity, and area/general budget loading.
import type { Env } from "../env";
import {
  applyMmr, AREA_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, AREA_BONUS, AreaDef, areasNamedIn, chunk,
  CLEF_MAX, CLEF_MIN_RELEVANCE, CLEF_MODEL, CLEF_SEMANTIC_CANDIDATES, CLEF_TIMEOUT_MS, conflictQuestion, cosine,
  dominantArea, GENERAL_ALL_BUDGET_TOKENS, GENERAL_PREFS_BUDGET_TOKENS, GENERAL_PREFS_MAX_MEMORIES,
  keywordStrengths, MIN_SEMANTIC_SIM, normalizeArea, outcomePenalty, parseStoredTags, PROJECT_STALE_DAYS,
  relevanceQuestion, repoFromSource, resolveArea, sanitizeFtsQuery, scoreRecallHit, slimMemory, tagsNamedIn, TYPE_ORDER,
  VECTORIZE_TIMEOUT_MS, withTimeout,
} from "../helpers";
import { listKnownTags } from "./tagging";
import { COLS, FRESH_WINDOW_MS, hydrateMemory, Memory, RecallHit, RecallWhy, TAG_EXPANSION_MAX } from "./types";

export interface RecallDeps {
  sql: SqlStorage;
  env: Env;
  areaDefs: () => AreaDef[];
  get: (id: string) => Memory | null;
  embed: (texts: string[]) => Promise<number[][] | null>;
  staleDays?: () => number;
}

const estTokens = (m: Memory | RecallHit, staleDays: number) => Math.ceil(JSON.stringify(slimMemory(m, { staleDays })).length / 4);

function loadEmbeddings(sql: SqlStorage, ids: string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  if (!ids.length) return out;
  const placeholders = ids.map(() => "?").join(",");
  for (const r of sql.exec(
    `SELECT id, embedding FROM memories WHERE id IN (${placeholders}) AND embedding IS NOT NULL AND embedded_hash = content_hash`,
    ...ids,
  )) {
    out.set(r.id as string, new Float32Array(r.embedding as ArrayBuffer));
  }
  return out;
}

export async function recallMemories(
  deps: RecallDeps,
  input: { query: string; limit?: number; type?: string; status?: string; area?: string; complete?: boolean; explain?: boolean },
) {
  const staleDays = deps.staleDays ? deps.staleDays() : PROJECT_STALE_DAYS;
  const areas = deps.areaDefs();
  const asked = normalizeArea(input.area);
  const named = areasNamedIn(input.query ?? "", areas);
  const explicitArea = asked ? resolveArea(asked, areas) : named.length === 1 ? named[0] : null;
  // Agent recall has Clef judge the matches; dashboard search stays on embedding-and-keyword scoring.
  const found = await searchMemories(deps, { ...input, area: explicitArea, judge: !!input.complete });
  const area = found.area;
  const attachWhy = (m: Memory | RecallHit, bucket: RecallWhy["bucket"]): Memory | RecallHit => {
    if (!input.explain) return m;
    const h = m as RecallHit;
    const why: RecallWhy = {
      bucket,
      ...(bucket === "search" && h.matched ? { matched: h.matched } : {}),
      ...(bucket === "search" && h.similarity !== undefined ? { similarity: h.similarity } : {}),
      ...(bucket === "search" && h.keyword !== undefined ? { keyword: h.keyword } : {}),
      ...(bucket === "search" && h.relevance !== undefined ? { relevance: h.relevance } : {}),
      ...(bucket === "search" && h.harmful_penalty ? { harmful_penalty: h.harmful_penalty } : {}),
      ...(bucket === "search" && found.mmr ? { mmr: true } : {}),
      est_tokens: estTokens(m, staleDays),
    };
    return { ...m, why } as RecallHit;
  };
  if (!input.complete) {
    const results = found.results.map((h) => attachWhy(h, "search")) as RecallHit[];
    return {
      mode: found.mode,
      ...(area ? { area } : {}),
      ...(input.explain ? { total_est_tokens: results.reduce((n, r) => n + (r.why?.est_tokens ?? 0), 0) } : {}),
      results,
    };
  }
  const results: (Memory | RecallHit)[] = found.results.map((h) => attachWhy(h, "search"));
  const seen = new Set(results.map((h) => h.id));
  const complete: string[] = [];
  const add = (label: string, bucket: RecallWhy["bucket"], rows: Memory[] | null) => {
    if (!rows) return;
    complete.push(label);
    for (const m of rows) if (!seen.has(m.id)) { seen.add(m.id); results.push(attachWhy(m, bucket)); }
  };
  let area_summary: { area: string; summary: string; updated_at: string | null } | undefined;
  if (area) {
    const whole = wholeArea(deps.sql, input, area, AREA_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, staleDays);
    if (whole || input.type) add(area, "area", whole);
    else {
      // Include both preferences and 'avoid' anti-patterns when an area overflows its full budget.
      const prefs = wholeArea(deps.sql, { ...input, types: ["preference", "avoid"] }, area, AREA_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, staleDays);
      if (prefs?.length) add(`${area} preferences`, "area_prefs", prefs);
      const srow = deps.sql.exec(`SELECT summary, summary_updated_at FROM areas WHERE name = ? AND summary IS NOT NULL`, area).toArray()[0];
      if (srow?.summary) area_summary = { area, summary: srow.summary as string, updated_at: (srow.summary_updated_at as string | null) ?? null };
    }
  }
  const partial: string[] = [];
  const general = wholeArea(deps.sql, input, null, GENERAL_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, staleDays);
  if (general || input.type) add("general", "general", general);
  else {
    const prefs = wholeArea(deps.sql, { ...input, types: ["preference", "avoid"] }, null, GENERAL_PREFS_BUDGET_TOKENS, GENERAL_PREFS_MAX_MEMORIES, staleDays, area);
    if (prefs) add("general preferences", "general_prefs", prefs);
    else {
      const some = preferencesThatFit(deps.sql, input, GENERAL_PREFS_BUDGET_TOKENS, GENERAL_PREFS_MAX_MEMORIES, staleDays, area);
      for (const m of some.rows) if (!seen.has(m.id)) { seen.add(m.id); results.push(attachWhy(m, "general_prefs")); }
      partial.push(`general preferences: ${some.rows.length} of ${some.total} (confirmed first, then newest)`);
    }
  }
  return {
    mode: found.mode,
    ...("judged" in found ? { judged: true } : {}),
    ...(area ? { area } : {}),
    ...(area_summary ? { area_summary } : {}),
    complete,
    ...(partial.length ? { partial } : {}),
    ...(input.explain ? { total_est_tokens: results.reduce((n, r) => n + ((r as RecallHit).why?.est_tokens ?? 0), 0) } : {}),
    results,
  };
}

/** True when a general preference's source explicitly names a different repo than the recall's target area. */
function isOtherRepoPref(m: Memory, targetArea?: string | null): boolean {
  if (!targetArea) return false;
  const repo = repoFromSource(m.source);
  return !!repo && repo !== targetArea;
}

function preferencesThatFit(sql: SqlStorage, input: { status?: string }, budgetTokens: number, maxRows: number, staleDays: number, targetArea?: string | null): { rows: Memory[]; total: number } {
  const w = `${input.status ? "status = ?" : "status IN ('active','proposed')"} AND area IS NULL AND type IN ('preference','avoid')`;
  const args: unknown[] = input.status ? [input.status] : [];
  const all = sql.exec(`SELECT ${COLS} FROM memories WHERE ${w} ORDER BY (confirmed_at IS NULL), updated_at DESC`, ...args).toArray()
    .map((r) => hydrateMemory(r)!)
    .filter((m) => !isOtherRepoPref(m, targetArea));
  const total = all.length;
  const rows: Memory[] = [];
  let used = 0;
  for (const m of all.slice(0, maxRows)) {
    used += JSON.stringify(slimMemory(m, { staleDays })).length;
    if (used > budgetTokens * 4) break;
    rows.push(m);
  }
  return { rows, total };
}

function wholeArea(
  sql: SqlStorage,
  input: { type?: string; types?: string[]; status?: string },
  area: string | null,
  budgetTokens: number,
  maxRows = AREA_ALL_MAX_MEMORIES,
  staleDays = PROJECT_STALE_DAYS,
  targetArea?: string | null,
): Memory[] | null {
  const where = [input.status ? "status = ?" : "status IN ('active','proposed')", area ? "area = ?" : "area IS NULL"];
  const args: unknown[] = input.status ? [input.status] : [];
  if (area) args.push(area);
  if (input.types?.length) {
    where.push(`type IN (${input.types.map(() => "?").join(",")})`);
    args.push(...input.types);
  } else if (input.type) {
    where.push("type = ?");
    args.push(input.type);
  }
  const w = where.join(" AND ");
  const budget = budgetTokens * 4;
  if (!targetArea) {
    const stat = sql.exec(`SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(content)), 0) AS n FROM memories WHERE ${w}`, ...args).one();
    if (Number(stat.c) > maxRows || Number(stat.n) > budget) return null;
  }
  const raw = sql.exec(`SELECT ${COLS} FROM memories WHERE ${w} ORDER BY updated_at DESC`, ...args).toArray().map((r) => hydrateMemory(r)!);
  const rows = area === null && targetArea ? raw.filter((m) => !isOtherRepoPref(m, targetArea)) : raw;
  if (rows.length > maxRows) return null;
  if (rows.reduce((n, m) => n + JSON.stringify(slimMemory(m, { staleDays })).length, 0) > budget) return null;
  const rank = (t: string) => (TYPE_ORDER.includes(t) ? TYPE_ORDER.indexOf(t) : TYPE_ORDER.length);
  return rows.sort((a, b) => rank(a.type) - rank(b.type));
}

export async function searchMemories(
  deps: RecallDeps,
  input: { query: string; limit?: number; type?: string; status?: string; area?: string | null; judge?: boolean },
) {
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
  const query = (input.query ?? "").trim();
  if (!query) return { mode: "none", results: [] as RecallHit[] };
  const allowed = (m: Memory) =>
    (input.type ? m.type === input.type : true) &&
    (input.status ? m.status === input.status : m.status === "active" || m.status === "proposed");
  const rows = new Map<string, Memory>();
  const eligible = (id: string) => {
    const m = rows.get(id) ?? deps.get(id);
    if (m) rows.set(id, m);
    return !!m && allowed(m);
  };

  let semantic: string[] = []; let semanticOk = false;
  const sims = new Map<string, number>();
  const qv = await deps.embed([query]);
  if (qv) {
    try {
      const res = await withTimeout(deps.env.VECTORIZE.query(qv[0], { topK: 100, returnMetadata: "none" }), VECTORIZE_TIMEOUT_MS, "vectorize query");
      for (const m of res.matches) sims.set(m.id, m.score);
      semanticOk = true;
    } catch (e) { console.warn("vectorize query failed:", (e as Error).message); }
    const since = new Date(Date.now() - FRESH_WINDOW_MS).toISOString();
    for (const r of deps.sql.exec(`SELECT id, embedding, content_hash, embedded_hash FROM memories
        WHERE updated_at >= ? OR id IN (SELECT target_id FROM jobs WHERE kind = 'index') LIMIT 2000`, since)) {
      const id = r.id as string;
      if (r.embedding && r.embedded_hash === r.content_hash) sims.set(id, cosine(qv[0], new Float32Array(r.embedding as ArrayBuffer)));
      else sims.delete(id);
    }
    if (input.area) {
      const areaWhere = ["area = ?", "embedding IS NOT NULL", "embedded_hash = content_hash"];
      const areaArgs: unknown[] = [input.area];
      if (input.type) { areaWhere.push("type = ?"); areaArgs.push(input.type); }
      if (input.status) { areaWhere.push("status = ?"); areaArgs.push(input.status); }
      else areaWhere.push("status IN ('active','proposed')");
      for (const r of deps.sql.exec(`SELECT id, embedding FROM memories WHERE ${areaWhere.join(" AND ")} ORDER BY updated_at DESC LIMIT 500`, ...areaArgs)) {
        const id = r.id as string;
        if (!sims.has(id)) sims.set(id, cosine(qv[0], new Float32Array(r.embedding as ArrayBuffer)));
      }
    }
    semantic = [...sims.entries()].filter(([id, v]) => v >= MIN_SEMANTIC_SIM && eligible(id))
      .sort((a, b) => b[1] - a[1]).slice(0, 20).map(([id]) => id);
  }
  let keywordRows: { id: string; bm25: number }[] = [];
  const match = sanitizeFtsQuery(query);
  if (match) {
    const where = ["memories_fts MATCH ?"]; const args: unknown[] = [match];
    if (input.type) { where.push("m.type = ?"); args.push(input.type); }
    if (input.status) { where.push("m.status = ?"); args.push(input.status); }
    else where.push("m.status IN ('active','proposed')");
    keywordRows = deps.sql.exec(
      `SELECT m.id AS id, bm25(memories_fts, 1.0, 0.3) AS bm25 FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE ${where.join(" AND ")} ORDER BY bm25(memories_fts, 1.0, 0.3) LIMIT 20`, ...args).toArray()
      .map((r) => ({ id: r.id as string, bm25: Number(r.bm25) }));
    if (input.area) {
      const seenKw = new Set(keywordRows.map((r) => r.id));
      const areaKw = deps.sql.exec(
        `SELECT m.id AS id, bm25(memories_fts, 1.0, 0.3) AS bm25 FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE ${where.join(" AND ")} AND m.area = ? ORDER BY bm25(memories_fts, 1.0, 0.3) LIMIT 10`, ...args, input.area).toArray()
        .map((r) => ({ id: r.id as string, bm25: Number(r.bm25) }));
      for (const r of areaKw) if (!seenKw.has(r.id)) keywordRows.push(r);
    }
  }
  const keyword = keywordStrengths(keywordRows);
  if (input.judge) {
    const loose = [...sims.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).filter(eligible).slice(0, CLEF_SEMANTIC_CANDIDATES);
    const baseIds = [...new Set([...loose, ...[...keyword.keys()].filter(eligible)])];
    // 1-hop cross-area tag expansion: pull memories sharing tags named in the query or on the top hits into Clef's pool.
    // Skip overly broad tags (>25% of live memories once the vault has >=20) so universal tags (e.g. owner nicknames) don't add noise.
    const liveCount = Number(deps.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE status IN ('active','proposed')`).one().n);
    const maxTagFreq = liveCount >= 20 ? Math.max(5, Math.floor(liveCount * 0.25)) : Number.MAX_SAFE_INTEGER;
    const rawSeedTags = new Set<string>(tagsNamedIn(query, listKnownTags(deps.sql, 200)));
    for (const id of baseIds.slice(0, 5)) {
      const m = rows.get(id);
      if (m) for (const t of parseStoredTags(m.tags)) rawSeedTags.add(t);
    }
    const seedTags = new Set<string>();
    if (rawSeedTags.size) {
      const rawList = [...rawSeedTags].slice(0, 20);
      const ph = rawList.map(() => "?").join(",");
      for (const r of deps.sql.exec(
        `SELECT mt.tag, COUNT(*) AS n FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
         WHERE mt.tag IN (${ph}) AND m.status IN ('active','proposed') GROUP BY mt.tag`,
        ...rawList,
      )) {
        if (Number(r.n) <= maxTagFreq) seedTags.add(r.tag as string);
      }
    }
    const tagExpanded = new Set<string>();
    const tagMatched = new Set<string>();
    if (seedTags.size) {
      const tagList = [...seedTags].slice(0, 12);
      const baseSet = new Set(baseIds);
      const placeholders = tagList.map(() => "?").join(",");
      for (const r of deps.sql.exec(
        `SELECT mt.memory_id AS id, COUNT(*) AS shared, m.area AS area
         FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
         WHERE mt.tag IN (${placeholders}) AND m.status IN ('active','proposed')
         GROUP BY mt.memory_id
         ORDER BY (m.area IS NOT ? AND m.area IS NOT NULL) DESC, shared DESC, m.updated_at DESC
         LIMIT ?`,
        ...tagList, input.area ?? null, TAG_EXPANSION_MAX + baseSet.size,
      )) {
        const id = r.id as string;
        if (!eligible(id)) continue;
        tagMatched.add(id);
        if (!baseSet.has(id) && tagExpanded.size < TAG_EXPANSION_MAX) tagExpanded.add(id);
      }
    }
    const ids = [...baseIds.slice(0, Math.max(0, CLEF_MAX - tagExpanded.size)), ...tagExpanded].slice(0, CLEF_MAX);
    const relevance = await judgeRelevance(deps.env, query, ids.map((id) => rows.get(id)!));
    if (relevance) {
      const scoredHits: RecallHit[] = ids.filter((id) => relevance.get(id)! >= CLEF_MIN_RELEVANCE)
        .map((id) => {
          const m = rows.get(id)!, p = relevance.get(id)!;
          const penalty = outcomePenalty(m.helpful_count, m.harmful_count);
          const adjusted = Math.max(0, p - penalty);
          const matched: RecallHit["matched"] = [];
          if ((sims.get(id) ?? 0) >= MIN_SEMANTIC_SIM) matched.push("semantic");
          if (keyword.has(id)) matched.push("keyword");
          if (tagMatched.has(id)) matched.push("tag");
          const similarity = sims.has(id) ? Number(sims.get(id)!.toFixed(4)) : undefined;
          const kw = keyword.has(id) ? Number(keyword.get(id)!.toFixed(4)) : undefined;
          return {
            ...m, matched, similarity, keyword: kw, relevance: Number(p.toFixed(4)),
            ...(penalty ? { harmful_penalty: penalty } : {}),
            score: Number(adjusted.toFixed(4)),
          };
        })
        .sort((a, b) => b.score - a.score);
      const { selected: hits, reordered } = scoredHits.length > 1
        ? applyMmr(scoredHits, loadEmbeddings(deps.sql, scoredHits.map((h) => h.id)), { limit })
        : { selected: scoredHits.slice(0, limit), reordered: false };
      return { mode: semanticOk ? "hybrid" : "keyword-only", judged: true, mmr: reordered, area: input.area ?? dominantArea(hits), results: hits };
    }
  }
  const semanticSet = new Set(semantic);
  const candidates: { m: Memory; matched: RecallHit["matched"]; similarity?: number; keyword?: number; penalty: number; baseScore: number }[] = [];
  for (const id of new Set([...semantic, ...keyword.keys()])) {
    if (!eligible(id)) continue;
    const m = rows.get(id)!;
    const matched: RecallHit["matched"] = [];
    if (semanticSet.has(id)) matched.push("semantic");
    if (keyword.has(id)) matched.push("keyword");
    const similarity = sims.has(id) ? Number(sims.get(id)!.toFixed(4)) : undefined;
    const kw = keyword.has(id) ? Number(keyword.get(id)!.toFixed(4)) : undefined;
    const penalty = outcomePenalty(m.helpful_count, m.harmful_count);
    const baseScore = scoreRecallHit({
      similarity: semanticSet.has(id) ? sims.get(id) : undefined, keyword: keyword.get(id),
      status: m.status, updatedAtMs: Date.parse(m.updated_at), inArea: false,
      helpfulCount: m.helpful_count, harmfulCount: m.harmful_count,
    });
    candidates.push({ m, matched, similarity, keyword: kw, penalty, baseScore });
  }
  candidates.sort((a, b) => b.baseScore - a.baseScore);
  const area = input.area ?? dominantArea(candidates.slice(0, limit).map((c) => c.m));
  const ranked: RecallHit[] = candidates.map(({ m, matched, similarity, keyword: kw, penalty, baseScore }) => {
    const score = area && m.area === area ? baseScore + AREA_BONUS : baseScore;
    return {
      ...m, matched, similarity, keyword: kw,
      ...(penalty ? { harmful_penalty: penalty } : {}),
      score: Number(score.toFixed(6)),
    };
  });
  ranked.sort((a, b) => b.score - a.score);
  const { selected: hits, reordered } = ranked.length > 1
    ? applyMmr(ranked, loadEmbeddings(deps.sql, ranked.map((h) => h.id)), { limit })
    : { selected: ranked.slice(0, limit), reordered: false };
  return { mode: semanticOk ? "hybrid" : "keyword-only", mmr: reordered, area, results: hits };
}

export async function judgeRelevance(env: Env, query: string, ms: Memory[]): Promise<Map<string, number> | null> {
  if (!ms.length) return new Map();
  try {
    const r = (await withTimeout(env.AI.run(CLEF_MODEL as any, {
      model: "clef",
      state: { question: query, memories: Object.fromEntries(ms.map((m, i) => [`m${i}`, m.content])) },
      questions: Object.fromEntries(ms.map((_, i) => [`m${i}`, { type: "noul", instructions: relevanceQuestion(`m${i}`) }])),
    }), CLEF_TIMEOUT_MS, "clef")) as { answers?: Record<string, { noul?: unknown }> };
    const out = new Map<string, number>();
    for (const [i, m] of ms.entries()) {
      const p = r?.answers?.[`m${i}`]?.noul;
      if (typeof p !== "number") throw new Error("clef gave no answer");
      out.set(m.id, p);
    }
    return out;
  } catch (e) {
    console.warn("clef unavailable, recall uses scoring:", (e as Error).message);
    return null;
  }
}

export async function judgeConflicts(env: Env, pairs: { a: string; b: string }[]): Promise<number[] | null> {
  try {
    const out: number[] = [];
    for (const part of chunk(pairs, CLEF_MAX)) {
      const r = (await withTimeout(env.AI.run(CLEF_MODEL as any, {
        model: "clef",
        state: { pairs: Object.fromEntries(part.map((p, i) => [`p${i}`, { memory_a: p.a, memory_b: p.b }])) },
        questions: Object.fromEntries(part.map((_, i) => [`p${i}`, { type: "noul", instructions: conflictQuestion(`p${i}`) }])),
      }), CLEF_TIMEOUT_MS, "clef")) as { answers?: Record<string, { noul?: unknown }> };
      for (const i of part.keys()) {
        const p = r?.answers?.[`p${i}`]?.noul;
        if (typeof p !== "number") throw new Error("clef gave no answer");
        out.push(p);
      }
    }
    return out;
  } catch (e) {
    console.warn("clef unavailable, similar import items stay flagged:", (e as Error).message);
    return null;
  }
}
