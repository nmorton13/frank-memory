// Areas: normalization, rules, background labeling prompts, and living area summaries.
import { cosine } from "./recall";

/**
 * Agent recall returns the question's whole area while it has at most AREA_ALL_MAX_MEMORIES and fits
 * AREA_ALL_BUDGET_TOKENS of slim records (about 4 chars each). Over that, it returns the area's preferences
 * and living summary, relying on hybrid search for the rest.
 */
export const AREA_ALL_MAX_MEMORIES = 20;
export const AREA_ALL_BUDGET_TOKENS = 1_500;
/**
 * General memories (about the owner, how to work with them) matter for every question.
 * Over this budget (or > AREA_ALL_MAX_MEMORIES), recall returns the general preferences in full and finds other general memories by search.
 */
export const GENERAL_ALL_BUDGET_TOKENS = 2_000;
/**
 * The general preferences (how to work with the owner) have their own, larger limits, because an agent needs them
 * for every question and rarely searches for them.
 */
export const GENERAL_PREFS_MAX_MEMORIES = 40;
export const GENERAL_PREFS_BUDGET_TOKENS = 4_000;
/** An area is created once this many memories point to the same name. */
export const AREA_MIN_MEMORIES = 3;

export type AreaSource = "agent" | "inherited" | "source";
export interface AreaDef { name: string; aliases: string[] }

/** Canonical area name: lowercase words joined by "-", without a domain suffix ("BookClub.town" -> "bookclub"). Null for none. */
export function normalizeArea(s: string | null | undefined): string | null {
  if (typeof s !== "string") return null;
  const n = s.toLowerCase().trim()
    .replace(/\.(com|net|org|io|ai|app|dev|town|co|xyz)$/, "")
    .replace(/[\s_.]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return n && n.length <= 40 && !GENERIC_AREA_NAMES.has(n) ? n : null;
}

/** Words that name no particular area; a model or agent suggesting one is treated as "general". */
const GENERIC_AREA_NAMES = new Set(["general", "none", "unknown", "other", "misc", "personal", "life", "work", "home", "project",
  "the-project", "projects", "technology", "tech", "software", "code", "ai", "notes", "memory", "preferences"]);

/** The repo named in a source such as "cursor: repo frank-memory (via Cursor)", normalized. */
export function repoFromSource(source: string | null | undefined): string | null {
  return normalizeArea(source?.match(/\brepo[:\s]+([\w.-]+)/i)?.[1]);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Areas whose name or an alias appears in the text as a whole word; "frank-memory" also matches "frank memory". */
export function areasNamedIn(text: string, areas: AreaDef[]): string[] {
  const found: string[] = [];
  for (const a of areas) {
    const terms = [a.name, ...a.aliases].filter((t) => t.length >= 3);
    if (terms.some((t) => new RegExp(`(?<![a-z0-9])${t.split("-").map(escapeRe).join("[-\\s]?")}(?![a-z0-9])`, "i").test(text)))
      found.push(a.name);
  }
  return found;
}

/** The area a normalized name or alias refers to. */
export function resolveArea(name: string, areas: AreaDef[]): string | null {
  return areas.find((a) => a.name === name || a.aliases.includes(name))?.name ?? null;
}

/**
 * Which area a memory belongs to, by rule: the agent's choice, else the area of the memory it replaces, else the
 * repo in its source. Anything else stays general (area null) for the model to label; `hint` is a name that isn't
 * an area yet, counted toward creating one.
 */
export function pickArea(
  m: { content: string; type: string; source?: string | null },
  opts: { explicit?: string | null; inherited?: string | null },
  areas: AreaDef[],
): { area: string | null; source: AreaSource | null; hint: string | null } {
  const resolve = (n: string) => resolveArea(n, areas);
  const explicit = normalizeArea(opts.explicit);
  if (explicit) return { area: resolve(explicit), source: "agent", hint: resolve(explicit) ? null : explicit };
  if (opts.inherited) return { area: opts.inherited, source: "inherited", hint: null };
  const repo = repoFromSource(m.source);
  const fromRepo = repo ? resolve(repo) : null;
  // Its repo still counts toward creating that area.
  if (m.type === "preference") return { area: null, source: null, hint: fromRepo ? null : repo };
  if (fromRepo) return { area: fromRepo, source: "source", hint: null };
  return { area: null, source: null, hint: repo };
}

/** Small Workers AI model that labels memories the rules can't place and describes new areas. */
export const AREA_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";

/** The area a question is about, judged by its best search matches (at least 3 of top 5). */
export function dominantArea(hits: { area?: string | null }[]): string | null {
  const counts = new Map<string, number>();
  for (const h of hits.slice(0, 5)) if (h.area) counts.set(h.area, (counts.get(h.area) ?? 0) + 1);
  for (const [area, n] of counts) if (n >= 3) return area;
  return null;
}

/** A new name the model suggests becomes an alias of an area whose description it is this similar to. */
export const AREA_ALIAS_SIM = 0.85;

/** The area `vec` clearly belongs to: at least `min` similar to its description and `margin` ahead of the next. */
export function closestArea(vec: ArrayLike<number>, areas: { name: string; vec: ArrayLike<number> }[], min: number, margin: number): string | null {
  const sims = areas.map((a) => ({ name: a.name, sim: cosine(vec, a.vec) })).sort((a, b) => b.sim - a.sim);
  if (!sims.length || sims[0].sim < min) return null;
  return sims.length === 1 || sims[0].sim - sims[1].sim >= margin ? sims[0].name : null;
}

/** An area whose whole name appears in a suggested name ("bookclub-events" -> "bookclub"), so it is an alias, not a new area. */
export function aliasOf(name: string, areas: AreaDef[]): string | null {
  return areas.find((a) => `-${name}-`.includes(`-${a.name}-`))?.name ?? null;
}

export function areaLabelPrompt(m: { content: string; type: string }, areas: { name: string; description: string }[]): string {
  const known = areas.length ? areas.map((a) => `- ${a.name}${a.description ? `: ${a.description}` : ""}`).join("\n") : "(none yet)";
  return `You sort the memories in a personal memory vault into areas. An area is one project or product (such as a named app, website or code repo) or one part of the owner's life (such as "career", "running", "family", "health", "home network").

Known areas:
${known}

Memory (type: ${m.type}):
"""
${m.content}
"""

Which area is this memory about? Answer with only a JSON array:
- [] if the memory is about the owner in general: who they are, their tools, how they like to work or write, or tastes that apply everywhere; or if you are unsure;
- ["<known area name>"] if it is about one of the known areas;
- ["<new area name>"] only if it is clearly about one specific project, product or part of life that is not listed. For a project use its own name; for a part of life use a short common name like "career" (jobs, work history, resumes, job search), "running", "family" or "health". Never use a vague word like "project", "work", "personal" or "technology".
A memory that only mentions a project or place in passing is not about it: living in a city is not about a website named after it, and building one tool is not about another.`;
}

export function areaConfirmPrompt(content: string, area: { name: string; description: string }): string {
  return `A personal memory vault sorts memories into areas.

Area "${area.name}": ${area.description || "(no description yet)"}

Memory:
"""
${content}
"""

Is this memory about the area "${area.name}" itself? Answer "yes" or "no" and nothing else. Answer "no" if it only mentions "${area.name}" in passing, or is about the owner, a different project/repo/app, or something with a similar name, even if the general topics sound similar.`;
}

export function areaPreferencePrompt(content: string, area: { name: string; description: string }): string {
  return `A personal memory vault keeps the owner's preferences. Some apply only to one area of their life; others apply everywhere.

Area "${area.name}": ${area.description || "(no description yet)"}

Preference:
"""
${content}
"""

Does this preference only matter when working on "${area.name}"? Answer "yes" or "no" and nothing else. Answer "no" if it is about the owner in general (their name, taste or way of working) or would also apply elsewhere, even if it mentions "${area.name}".`;
}

export function areaDescriptionPrompt(name: string, samples: string[]): string {
  return `These memories from a personal memory vault belong to the area "${name}":
${samples.map((s) => `- ${s.slice(0, 300)}`).join("\n")}

Write one short line (under 15 words) naming what "${name}" specifically is (its product, app, domain, or purpose), for example "Garden: backyard vegetable beds, watering schedule, pests". Avoid generic phrases like "project management", "feature development", or "deployment decisions" that could match other projects. Don't mention the owner or any person by name. Reply with the line only.`;
}

/** Living summaries are generated in the background for areas with at least this many live memories. */
export const AREA_SUMMARY_MIN_MEMORIES = 5;
export const AREA_SUMMARY_MAX_CHARS = 2_000;
export const SUMMARY_MODEL = AREA_MODEL;

export function areaSummaryPrompt(name: string, description: string, memories: { type: string; content: string; updated_at?: string }[]): string {
  const lines = memories.map((m) => `- [${m.type}${m.updated_at ? `, ${m.updated_at.slice(0, 10)}` : ""}] ${m.content.slice(0, 320)}`).join("\n");
  return `Summarize the active memories for the area "${name}"${description ? ` (${description})` : ""} in a personal memory vault.

Memories:
${lines}

Write 4 to 8 concise bullet points covering the current state, key decisions, important facts, and setup. Keep concrete names, versions, and dates. Do not invent facts or include to-dos. Reply with only the bullet list.`;
}

export function cleanAreaSummary(text: string): string {
  const cleaned = text.trim().replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
  if (cleaned.length <= AREA_SUMMARY_MAX_CHARS) return cleaned;
  // Trim on the last complete line boundary so summaries never cut off mid-sentence.
  const slice = cleaned.slice(0, AREA_SUMMARY_MAX_CHARS);
  const cut = slice.lastIndexOf("\n");
  return (cut > 200 ? slice.slice(0, cut) : slice).trim();
}

/**
 * Area names from a model answer: a JSON array such as `["bookclub"]`, or a bare name (some models drop the brackets);
 * "none" or "general" mean []. Null for an empty answer or anything else, so the job retries.
 */
export function parseAreaNames(text: string): string[] | null {
  const arrays = text.match(/\[[^\]]*\]/g);
  if (arrays) {
    try {
      const v = JSON.parse(arrays[arrays.length - 1]);
      return Array.isArray(v) && v.every((x) => typeof x === "string") ? v.slice(0, 3) : null;
    } catch { return null; }
  }
  const bare = text.trim().replace(/["'`.]/g, "");
  if (!bare) return null;
  if (/^(none|general)$/i.test(bare)) return [];
  return bare.length <= 40 && !bare.includes("\n") ? [bare] : null;
}
