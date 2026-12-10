// Unified AI & vector backend adapter: supports Cloudflare Workers AI + Vectorize (default)
// and local OpenAI-compatible servers (Ollama, LM Studio, llama-server, RapidMLX, Splash, etc.)
// with optional per-role base URLs and SQLite cosine vector search.
import type { Env } from "../env";
import {
  AI_TIMEOUT_MS,
  AREA_MODEL,
  chatText,
  chunk,
  CLEF_MAX,
  CLEF_MODEL,
  CLEF_TIMEOUT_MS,
  conflictQuestion,
  MERGE_MODEL,
  MIN_SEMANTIC_SIM,
  QUALITY_MODEL,
  relevanceQuestion,
  withTimeout,
} from "../helpers";
import { EMBED_MODEL } from "./types";

export type AiRole = "embed" | "chat" | "quality" | "merge" | "judge";
export type ChatRole = Exclude<AiRole, "embed">;
export type JudgeBackend = "clef" | "llm" | "reranker" | "off";

const LOCAL_DEFAULT_EMBED = "bge-base-en-v1.5";
const LOCAL_DEFAULT_CHAT = "qwen3:8b";
const LLM_JUDGE_BATCH = 60;

const trimUrl = (s?: string) => s?.trim().replace(/\/+$/, "") || null;
const trimVal = (s?: string) => s?.trim() || null;

/** Strip <think>...</think> reasoning blocks emitted by Qwen3/4 and other thinking models. */
export function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

/** Resolve timeout in ms, honoring optional env.AI_TIMEOUT_MS override (clamped 1s..120s). */
export function aiTimeoutMs(env: Env, fallback = AI_TIMEOUT_MS): number {
  const raw = trimVal(env.AI_TIMEOUT_MS);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1_000 ? Math.min(Math.trunc(n), 120_000) : fallback;
}

/** True when vector search should run directly against SQLite stored embeddings instead of Vectorize. */
export function useSqliteVectors(env: Env): boolean {
  const mode = trimVal(env.VECTOR_BACKEND)?.toLowerCase();
  if (mode === "sqlite") return true;
  if (mode === "vectorize") return !env.VECTORIZE;
  return !env.VECTORIZE;
}

/** Minimum cosine similarity for semantic recall hits (overrideable for non-BGE local embedding models). */
export function minSemanticSim(env: Env): number {
  const raw = trimVal(env.MIN_SEMANTIC_SIM);
  if (!raw) return MIN_SEMANTIC_SIM;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n < 1 ? n : MIN_SEMANTIC_SIM;
}

/** Resolve the endpoint base URL (null => Cloudflare Workers AI) and model name for a role. */
export function resolveAiTarget(env: Env, role: AiRole): { baseUrl: string | null; model: string } {
  const defaultBase = trimUrl(env.AI_BASE_URL);
  const chatBase = trimUrl(env.CHAT_BASE_URL) ?? defaultBase;
  let baseUrl: string | null;
  if (role === "embed") baseUrl = trimUrl(env.EMBED_BASE_URL) ?? defaultBase;
  else if (role === "chat") baseUrl = chatBase;
  else if (role === "quality") baseUrl = trimUrl(env.QUALITY_BASE_URL) ?? chatBase;
  else if (role === "merge") baseUrl = trimUrl(env.MERGE_BASE_URL) ?? chatBase;
  else baseUrl = trimUrl(env.JUDGE_BASE_URL) ?? chatBase;

  if (baseUrl) {
    const localChat = trimVal(env.CHAT_MODEL) ?? LOCAL_DEFAULT_CHAT;
    if (role === "embed") return { baseUrl, model: trimVal(env.EMBED_MODEL) ?? LOCAL_DEFAULT_EMBED };
    if (role === "chat") return { baseUrl, model: localChat };
    if (role === "quality") return { baseUrl, model: trimVal(env.QUALITY_MODEL) ?? localChat };
    if (role === "merge") return { baseUrl, model: trimVal(env.MERGE_MODEL) ?? localChat };
    return { baseUrl, model: trimVal(env.JUDGE_MODEL) ?? localChat };
  }

  if (role === "embed") return { baseUrl: null, model: trimVal(env.EMBED_MODEL) ?? EMBED_MODEL };
  if (role === "chat") return { baseUrl: null, model: trimVal(env.CHAT_MODEL) ?? AREA_MODEL };
  if (role === "quality") return { baseUrl: null, model: trimVal(env.QUALITY_MODEL) ?? QUALITY_MODEL };
  if (role === "merge") return { baseUrl: null, model: trimVal(env.MERGE_MODEL) ?? MERGE_MODEL };
  return { baseUrl: null, model: trimVal(env.JUDGE_MODEL) ?? CLEF_MODEL };
}

/** Active relevance/conflict judge backend. */
export function resolveJudgeBackend(env: Env): JudgeBackend {
  const explicit = trimVal(env.JUDGE_BACKEND)?.toLowerCase();
  if (explicit === "clef" || explicit === "llm" || explicit === "reranker" || explicit === "off") return explicit;
  if (resolveAiTarget(env, "judge").baseUrl) return "llm";
  if (env.AI) return "clef";
  return "off";
}

/** Summary of active backends for /api/health and /api/doctor. */
export function backendSummary(env: Env) {
  const anyLocal = (["embed", "chat", "quality", "merge", "judge"] as AiRole[]).some((r) => !!resolveAiTarget(env, r).baseUrl);
  return {
    vector: useSqliteVectors(env) ? ("sqlite" as const) : ("vectorize" as const),
    ai: anyLocal ? ("local" as const) : env.AI ? ("cloudflare" as const) : ("none" as const),
    judge: resolveJudgeBackend(env),
  };
}

function authHeaders(env: Env): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  const key = trimVal(env.AI_API_KEY);
  if (key) h.authorization = `Bearer ${key}`;
  return h;
}

async function postJson(url: string, body: unknown, env: Env, timeoutMs: number, label: string): Promise<any> {
  const res = await withTimeout(
    fetch(url, { method: "POST", headers: authHeaders(env), body: JSON.stringify(body) }),
    timeoutMs,
    label,
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`${label} HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ""}`);
  }
  return res.json();
}

/** Run an embedding batch via local OpenAI-compatible /embeddings or Cloudflare Workers AI. */
export async function runEmbed(env: Env, texts: string[]): Promise<number[][] | null> {
  if (!texts.length) return [];
  const { baseUrl, model } = resolveAiTarget(env, "embed");
  const timeout = aiTimeoutMs(env, AI_TIMEOUT_MS);
  try {
    if (baseUrl) {
      const r = await postJson(`${baseUrl}/embeddings`, { model, input: texts }, env, timeout, "embedding");
      const data = Array.isArray(r?.data) ? r.data : null;
      if (!data || data.length !== texts.length) return null;
      const sorted = [...data].sort((a, b) => (Number(a?.index ?? 0) - Number(b?.index ?? 0)));
      const vecs = sorted.map((d) => d?.embedding);
      if (vecs.some((v) => !Array.isArray(v) || !v.length)) return null;
      return vecs as number[][];
    }
    if (!env.AI) return null;
    const r = (await withTimeout(env.AI.run(model as any, { text: texts }), timeout, "embedding")) as { data?: number[][] };
    if (!r?.data || r.data.length !== texts.length) return null;
    return r.data;
  } catch (e) {
    console.warn("embedding unavailable:", (e as Error).message);
    return null;
  }
}

/** Run a single-turn chat completion via local OpenAI-compatible /chat/completions or Cloudflare Workers AI. */
export async function runChat(
  env: Env,
  role: ChatRole,
  opts: { prompt: string; maxTokens: number; timeoutMs?: number; label?: string },
): Promise<string> {
  const { baseUrl, model } = resolveAiTarget(env, role);
  const timeout = aiTimeoutMs(env, opts.timeoutMs ?? AI_TIMEOUT_MS);
  const label = opts.label ?? `${role} model`;
  if (baseUrl) {
    const reasoningEffort = trimVal(env.AI_REASONING_EFFORT);
    const r = await postJson(
      `${baseUrl}/chat/completions`,
      {
        model,
        messages: [{ role: "user", content: opts.prompt }],
        max_tokens: opts.maxTokens,
        temperature: 0,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      },
      env,
      timeout,
      label,
    );
    const content = r?.choices?.[0]?.message?.content;
    return stripThinking(typeof content === "string" ? content : "");
  }
  if (!env.AI) throw new Error(`${label} unavailable: no AI backend configured`);
  const r = await withTimeout(
    env.AI.run(model as any, {
      messages: [{ role: "user", content: opts.prompt }],
      max_tokens: opts.maxTokens,
      temperature: 0,
    }),
    timeout,
    label,
  );
  return stripThinking(chatText(r));
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/** Parse a JSON object { key: 0..1 } or JSON array [0..1, ...] out of an LLM response. */
export function parseScoreMap(raw: string, keys: string[]): number[] | null {
  const cleaned = stripThinking(raw).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      const obj = JSON.parse(objMatch[0]) as Record<string, unknown>;
      const out = keys.map((k) => Number(obj[k]));
      if (out.every((v) => Number.isFinite(v))) return out.map(clamp01);
    } catch {}
  }
  const arrMatch = cleaned.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    try {
      const arr = JSON.parse(arrMatch[0]) as unknown[];
      if (arr.length === keys.length) {
        const out = arr.map((v) => Number(v));
        if (out.every((v) => Number.isFinite(v))) return out.map(clamp01);
      }
    } catch {}
  }
  return null;
}

function llmRelevancePrompt(query: string, items: { key: string; content: string }[]): string {
  const lines = items.map((it) => `${it.key}: ${JSON.stringify(it.content)}`).join("\n");
  return (
    `Rate how much each memory helps answer the question on a scale from 0.0 (irrelevant) to 1.0 (directly answers).\n` +
    `Return ONLY a JSON object mapping each key to a number between 0.0 and 1.0, with no explanation.\n\n` +
    `Question: ${JSON.stringify(query)}\n\nMemories:\n${lines}\n`
  );
}

function llmConflictPrompt(items: { key: string; a: string; b: string }[]): string {
  const lines = items.map((it) => `${it.key}:\n  A: ${JSON.stringify(it.a)}\n  B: ${JSON.stringify(it.b)}`).join("\n");
  return (
    `For each pair, rate the probability from 0.0 (compatible or merely related) to 1.0 (direct contradiction about a date, number, name, amount, or choice).\n` +
    `Return ONLY a JSON object mapping each key to a number between 0.0 and 1.0, with no explanation.\n\n` +
    `Pairs:\n${lines}\n`
  );
}

/**
 * Judge which candidate memories help answer `query`. Returns Map<id, probability in [0, 1]>,
 * or null when judging is disabled or unavailable (caller falls back to hybrid scoring).
 */
export async function runJudgeRelevance(
  env: Env,
  query: string,
  ms: { id: string; content: string }[],
): Promise<Map<string, number> | null> {
  if (!ms.length) return new Map();
  const backend = resolveJudgeBackend(env);
  if (backend === "off") return null;

  if (backend === "clef") {
    if (!env.AI) return null;
    try {
      const { model } = resolveAiTarget(env, "judge");
      const r = (await withTimeout(
        env.AI.run(model as any, {
          model: "clef",
          state: { question: query, memories: Object.fromEntries(ms.map((m, i) => [`m${i}`, m.content])) },
          questions: Object.fromEntries(ms.map((_, i) => [`m${i}`, { type: "noul", instructions: relevanceQuestion(`m${i}`) }])),
        }),
        aiTimeoutMs(env, CLEF_TIMEOUT_MS),
        "clef",
      )) as { answers?: Record<string, { noul?: unknown }> };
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

  if (backend === "reranker") {
    const { baseUrl, model } = resolveAiTarget(env, "judge");
    if (!baseUrl) return null;
    try {
      const r = await postJson(
        `${baseUrl}/rerank`,
        { model, query, documents: ms.map((m) => m.content), top_n: ms.length },
        env,
        aiTimeoutMs(env, CLEF_TIMEOUT_MS),
        "reranker",
      );
      const list = Array.isArray(r?.results) ? r.results : Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : null;
      if (!list) throw new Error("reranker gave no results");
      const parsed: { idx: number; raw: number }[] = [];
      for (const item of list) {
        const idx = Number(item?.index);
        const raw = Number(item?.relevance_score ?? item?.score);
        if (Number.isInteger(idx) && idx >= 0 && idx < ms.length && Number.isFinite(raw)) parsed.push({ idx, raw });
      }
      // Cross-encoders return either [0, 1] probabilities or raw logits; if any score is outside [0, 1], apply sigmoid to the whole batch.
      const isLogits = parsed.some((p) => p.raw < 0 || p.raw > 1);
      const out = new Map<string, number>();
      for (const { idx, raw } of parsed) {
        const prob = isLogits ? 1 / (1 + Math.exp(-raw)) : raw;
        out.set(ms[idx].id, clamp01(prob));
      }
      if (out.size !== ms.length) {
        for (const m of ms) if (!out.has(m.id)) out.set(m.id, 0);
      }
      return out;
    } catch (e) {
      console.warn("reranker unavailable, recall uses scoring:", (e as Error).message);
      return null;
    }
  }

  // backend === "llm"
  try {
    const out = new Map<string, number>();
    for (const part of chunk(ms, LLM_JUDGE_BATCH)) {
      const keyed = part.map((m, i) => ({ key: `m${i}`, content: m.content }));
      const raw = await runChat(env, "judge", {
        prompt: llmRelevancePrompt(query, keyed),
        maxTokens: Math.max(120, part.length * 14),
        timeoutMs: CLEF_TIMEOUT_MS,
        label: "llm judge",
      });
      const scores = parseScoreMap(raw, keyed.map((k) => k.key));
      if (!scores) throw new Error("llm judge gave unusable scores");
      part.forEach((m, i) => out.set(m.id, scores[i]));
    }
    return out;
  } catch (e) {
    console.warn("llm judge unavailable, recall uses scoring:", (e as Error).message);
    return null;
  }
}

/**
 * Judge whether pairs of similar memories contradict each other. Returns probability in [0, 1] per pair,
 * or null when judging is disabled or unavailable.
 */
export async function runJudgeConflicts(env: Env, pairs: { a: string; b: string }[]): Promise<number[] | null> {
  if (!pairs.length) return [];
  const backend = resolveJudgeBackend(env);
  if (backend === "off") return null;

  if (backend === "clef") {
    if (!env.AI) return null;
    try {
      const { model } = resolveAiTarget(env, "judge");
      const out: number[] = [];
      for (const part of chunk(pairs, CLEF_MAX)) {
        const r = (await withTimeout(
          env.AI.run(model as any, {
            model: "clef",
            state: { pairs: Object.fromEntries(part.map((p, i) => [`p${i}`, { memory_a: p.a, memory_b: p.b }])) },
            questions: Object.fromEntries(part.map((_, i) => [`p${i}`, { type: "noul", instructions: conflictQuestion(`p${i}`) }])),
          }),
          aiTimeoutMs(env, CLEF_TIMEOUT_MS),
          "clef",
        )) as { answers?: Record<string, { noul?: unknown }> };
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

  // Both "llm" and "reranker" (rerankers don't do NLI contradictions) use chat LLM for conflicts when available.
  const role: ChatRole = backend === "reranker" ? "chat" : "judge";
  const target = resolveAiTarget(env, role);
  if (!target.baseUrl && !env.AI) return null;
  try {
    const out: number[] = [];
    for (const part of chunk(pairs, LLM_JUDGE_BATCH)) {
      const keyed = part.map((p, i) => ({ key: `p${i}`, a: p.a, b: p.b }));
      const raw = await runChat(env, role, {
        prompt: llmConflictPrompt(keyed),
        maxTokens: Math.max(120, part.length * 14),
        timeoutMs: CLEF_TIMEOUT_MS,
        label: "conflict judge",
      });
      const scores = parseScoreMap(raw, keyed.map((k) => k.key));
      if (!scores) throw new Error("conflict judge gave unusable scores");
      out.push(...scores);
    }
    return out;
  } catch (e) {
    console.warn("conflict judge unavailable, similar import items stay flagged:", (e as Error).message);
    return null;
  }
}
