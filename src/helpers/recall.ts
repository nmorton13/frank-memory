// Recall scoring, FTS query sanitization, vector math, near-duplicate detection, and Clef relevance/conflict prompts.

/** Words too common to carry meaning in a keyword search ("what URL is it served at"). */
const STOPWORDS = new Set((
  "a an and any are as at be been but by can could did do does for from had has have how i if in into is it its " +
  "me my of on or our should so than that the their them then there these they this those to was we were what " +
  "when where which who whom why will with would you your about tell know"
).split(" "));

/**
 * Turn arbitrary user text into a safe FTS5 MATCH expression: quoted terms joined with OR,
 * stopwords dropped (unless nothing else is left). Returns null when there is nothing searchable.
 */
export function sanitizeFtsQuery(q: string, maxTerms = 16): string | null {
  const terms = (q.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(
    (t) => t.length >= 2 || /\p{N}/u.test(t),
  );
  const content = terms.filter((t) => !STOPWORDS.has(t));
  const uniq = [...new Set(content.length ? content : terms)].slice(0, maxTerms);
  if (!uniq.length) return null;
  return uniq.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** Semantic hits below this cosine are dropped (bge-base-en-v1.5: unrelated short memories score 0.42-0.64). */
export const MIN_SEMANTIC_SIM = 0.6;
/** Similarity at which the semantic part of the score saturates. */
const FULL_SEMANTIC_SIM = 1.0;
export const SEMANTIC_WEIGHT = 0.75;
export const KEYWORD_WEIGHT = 0.25;
/** Tie-breakers only: much smaller than the gap between a strong and a weak match. */
const ACTIVE_BONUS = 0.02, RECENCY_BONUS = 0.01, OTHER_STATUS_PENALTY = 0.05;

/** Score bonus for a hit in the question's area: reorders close matches, can't lift a weak match over a strong one. */
export const AREA_BONUS = 0.1;

export interface RecallSignals {
  /** Cosine similarity, when the memory was a semantic hit (>= MIN_SEMANTIC_SIM). */
  similarity?: number;
  /** Keyword strength in (0, 1]: this hit's bm25 relative to the best keyword hit; undefined if no keyword match. */
  keyword?: number;
  status: string;
  updatedAtMs: number;
  /** The memory is in the area the question is about. */
  inArea?: boolean;
  /** Outcome feedback counts (asymmetric 4:1 penalty when harmful > helpful/4). */
  helpfulCount?: number;
  harmfulCount?: number;
}

/**
 * Asymmetric "trauma" penalty: harmful feedback weighs 4x heavier than helpful feedback.
 * Returns a score penalty in [0, 0.35] when harmful*4 > helpful; 0 otherwise. No time-based decay.
 */
export function outcomePenalty(helpfulCount?: number | null, harmfulCount?: number | null): number {
  const harmful = Math.max(0, Number(harmfulCount ?? 0));
  const helpful = Math.max(0, Number(helpfulCount ?? 0));
  const net = harmful * 4 - helpful;
  if (net <= 0) return 0;
  return Number(Math.min(0.35, 0.15 + 0.05 * Math.min(net / 4, 4)).toFixed(4));
}

/**
 * Relevance score for a recall hit. Driven by how similar the memory actually is (not its rank),
 * plus keyword strength; status and recency only break near-ties, so a strongly matching
 * proposed memory outranks a weakly matching active one.
 */
export function scoreRecallHit(h: RecallSignals, nowMs = Date.now()): number {
  const sem = h.similarity === undefined ? 0
    : Math.min(Math.max((h.similarity - MIN_SEMANTIC_SIM) / (FULL_SEMANTIC_SIM - MIN_SEMANTIC_SIM), 0), 1);
  const kw = Math.min(Math.max(h.keyword ?? 0, 0), 1);
  const ageDays = Math.max(0, (nowMs - h.updatedAtMs) / 86_400_000);
  const status = h.status === "active" ? ACTIVE_BONUS : h.status === "proposed" ? 0 : -OTHER_STATUS_PENALTY;
  const penalty = outcomePenalty(h.helpfulCount, h.harmfulCount);
  return Math.max(0, SEMANTIC_WEIGHT * sem + KEYWORD_WEIGHT * kw + status + RECENCY_BONUS * Math.exp(-ageDays / 180) + (h.inArea ? AREA_BONUS : 0) - penalty);
}

/** bm25 values (lower = better, typically negative) -> strength in (0, 1] relative to the best one. */
export function keywordStrengths(rows: { id: string; bm25: number }[]): Map<string, number> {
  const out = new Map<string, number>();
  if (!rows.length) return out;
  const best = Math.min(...rows.map((r) => r.bm25));
  for (const r of rows) out.set(r.id, best < 0 && r.bm25 < 0 ? r.bm25 / best : 1 / (1 + rows.indexOf(r)));
  return out;
}

/** Cosine similarity of two equal-length vectors (0 when either is zero/mismatched). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Unit-normalize a vector (returns a new Float32Array; zero vectors stay zero). */
export function unitVector(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v as ArrayLike<number>);
  let n = 0;
  for (let i = 0; i < out.length; i++) n += out[i] * out[i];
  n = Math.sqrt(n);
  if (n) for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

/** Best match of a unit vector among unit vectors (dot product = cosine). */
export function bestMatch<T extends { vec: Float32Array }>(q: Float32Array, pool: T[]): { item: T; sim: number } | null {
  let best: T | null = null, bestSim = -Infinity;
  for (const p of pool) {
    if (p.vec.length !== q.length) continue;
    let d = 0;
    for (let i = 0; i < q.length; i++) d += q[i] * p.vec[i];
    if (d > bestSim) { bestSim = d; best = p; }
  }
  return best ? { item: best, sim: bestSim } : null;
}

/** Default MMR trade-off: 0.75 favors relevance while still demoting near-redundant paraphrases. */
export const MMR_LAMBDA = 0.75;

/**
 * Maximal Marginal Relevance selection over score-sorted candidates using cached embeddings.
 * Keeps top relevance first while penalizing candidates that are very similar to already-selected items.
 * Candidates without embeddings keep their relevance score without a diversity penalty.
 */
export function applyMmr<T extends { id: string; score: number }>(
  items: T[],
  embeddings: Map<string, Float32Array>,
  opts: { lambda?: number; limit: number },
): { selected: T[]; reordered: boolean } {
  const { limit } = opts;
  const lambda = opts.lambda ?? MMR_LAMBDA;
  if (items.length <= 1 || limit <= 1 || !embeddings.size) return { selected: items.slice(0, limit), reordered: false };
  const pool = [...items];
  const selected: T[] = [];
  const selectedVecs: Float32Array[] = [];
  let reordered = false;
  const maxScore = Math.max(1, ...pool.map((x) => x.score));
  const norm = (s: number) => Math.max(0, s) / maxScore;

  while (selected.length < limit && pool.length) {
    let bestIdx = 0;
    if (selectedVecs.length > 0) {
      let bestVal = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const rel = norm(pool[i].score);
        const vec = embeddings.get(pool[i].id);
        let maxSim = 0;
        if (vec) {
          for (const sv of selectedVecs) {
            const sim = cosine(vec, sv);
            if (sim > maxSim) maxSim = sim;
          }
        }
        const val = lambda * rel - (1 - lambda) * Math.max(0, maxSim);
        if (val > bestVal) { bestVal = val; bestIdx = i; }
      }
      if (bestIdx !== 0) reordered = true;
    }
    const [picked] = pool.splice(bestIdx, 1);
    selected.push(picked);
    const pv = embeddings.get(picked.id);
    if (pv) selectedVecs.push(pv);
  }
  return { selected, reordered };
}

// ---------- near-duplicate detection (bulk import) ----------

/**
 * Cosine thresholds for memory-vs-memory similarity with bge-base-en-v1.5, calibrated 2026-10-13 against the
 * live vault: rewordings scored 0.904-0.946, contradictions/updates ("1 Gbps" vs "2 Gbps", wired vs wireless)
 * 0.848-0.886, related-but-different facts 0.808-0.840, unrelated 0.61.
 * Skipping a real update is worse than reviewing a duplicate, so the skip bar sits above every contradiction seen.
 */
export const NEAR_DUP_SIM = 0.93;
export const SIMILAR_SIM = 0.8;
/** Session digest vs active memories: drop expected repeats (no Clef conflict) at/above this cosine. */
export const SESSION_DROP_SIM = 0.90;
/** Session digest vs active: Clef contradiction at/above this cosine fast-tracks as proposed + similar_to. */
export const SESSION_CONFLICT_SIM = 0.80;
/** Staged-candidate near-dup: same content_hash OR cosine ≥ this vs a stored staged embedding bumps seen_count. */
export const SESSION_STAGE_SIM = 0.85;

const NEGATION_RE = /\b(?:not|no|never|none|nor|without|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|won't|can't|cannot|no longer|stopped|disabled|removed|declined)\b/gi;

/** Tokens that change meaning without moving the embedding much: numbers, versions, IPs, dates, negations. */
export function meaningTokens(s: string): string {
  const t = s.normalize("NFKC").toLowerCase();
  const nums = t.match(/[\p{L}\p{N}._:/-]*\p{N}[\p{L}\p{N}._:/-]*/gu) ?? [];
  const negs = t.match(NEGATION_RE) ?? [];
  return [...new Set([...nums.map((n) => n.replace(/[.:/-]+$/, "")), ...negs])].sort().join("|");
}

export type DupVerdict = "near_duplicate" | "similar" | "new";

/** near_duplicate only when the vectors are nearly identical AND no number/version/date/negation differs. */
export function classifySimilarity(sim: number, candidate: string, existing: string): DupVerdict {
  if (sim >= NEAR_DUP_SIM && meaningTokens(candidate) === meaningTokens(existing)) return "near_duplicate";
  return sim >= SIMILAR_SIM ? "similar" : "new";
}

// ---------- Clef: relevance and conflict judgments ----------
export const CLEF_MODEL = "@cf/cloudflare/clef";
/** Recall candidates Clef judges: the closest memories by meaning (no cutoff) plus keyword hits, at most CLEF_MAX. */
export const CLEF_SEMANTIC_CANDIDATES = 30;
/** Clef takes at most 64 questions per request. */
export const CLEF_MAX = 60;
/** A memory is returned when Clef gives it at least this probability of helping; on the live vault no unrelated memory scored above 0.18. */
export const CLEF_MIN_RELEVANCE = 0.3;
/** Similar import items are flagged as possible conflicts when Clef gives a contradiction at least this probability (contradictions scored 0.97-0.98, others at most 0.03). */
export const CLEF_MIN_CONFLICT = 0.5;
/** Recall waits this long for Clef, then falls back to embedding-and-keyword scoring. */
export const CLEF_TIMEOUT_MS = 8_000;

export function relevanceQuestion(key: string): string {
  return `Does memory ${key} help answer the question?`;
}

export function conflictQuestion(key: string): string {
  return `Do memory_a and memory_b in pair ${key} contradict each other about any date, number, name, amount or choice?`;
}
