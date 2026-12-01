// Lightweight cross-area entity/topic tags: normalization, extraction prompt, parsing, and query matching.
import { AREA_MODEL } from "./areas";

export const TAG_MODEL = AREA_MODEL;
export const MAX_TAGS_PER_MEMORY = 4;

/** Generic nouns that don't make useful cross-area links. */
const GENERIC_TAGS = new Set([
  "general", "none", "unknown", "other", "misc", "personal", "life", "work", "home", "project",
  "the-project", "projects", "technology", "tech", "software", "code", "ai", "notes", "note",
  "memory", "memories", "preference", "preferences", "app", "the-app", "system", "tool", "tools",
  "service", "services", "device", "devices", "server", "file", "files", "data", "user", "the-user",
  "owner", "thing", "stuff", "issue", "bug", "feature", "task", "update", "setup", "config",
]);

/** Canonical tag slug: lowercase kebab-case, 2..40 chars, generic words filtered out. */
export function normalizeTag(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const n = s.toLowerCase().trim()
    .replace(/\.(com|net|org|io|ai|app|dev|town|co|xyz)$/, "")
    .replace(/[\s_.]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return n.length >= 2 && n.length <= 40 && !GENERIC_TAGS.has(n) ? n : null;
}

/** Normalize, deduplicate, and cap a list of tags. */
export function normalizeTagList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const t = normalizeTag(item);
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
      if (out.length >= MAX_TAGS_PER_MEMORY) break;
    }
  }
  return out;
}

/** Parse a stored JSON tags column safely into a string array. */
export function parseStoredTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return normalizeTagList(raw);
  if (typeof raw !== "string" || !raw.trim() || raw === "[]") return [];
  try { return normalizeTagList(JSON.parse(raw)); } catch { return []; }
}

/** Prompt asking a small model to extract 0–4 concrete named entities/tools/devices/services/people/projects. */
export function tagExtractPrompt(content: string, existingTags: string[] = []): string {
  const reuse = existingTags.length
    ? `\nExisting tags in this vault (reuse an exact name when it matches): ${existingTags.slice(0, 60).join(", ")}.\n`
    : "\n";
  return `Extract 0 to 4 concrete named entities from this personal memory so related memories across different projects can link together.
Include only specific, named things: tools, services, devices, software, languages, people, organizations, places, or projects (for example: "mac-mini", "tailscale", "cloudflare-access", "vitest", "dr-patel").
Do NOT include generic words like "project", "code", "work", "app", "server", "preference", "setup", or dates/numbers alone.${reuse}
Memory:
"""
${content}
"""

Reply with ONLY a JSON array of lowercase kebab-case strings (or [] if none). Example: ["mac-mini", "tailscale"]`;
}

/** Parse a model's JSON array of tags. Returns null when the output wasn't a usable JSON array. */
export function parseTags(answer: string): string[] | null {
  const m = answer.match(/\[[\s\S]*\]/);
  if (!m) return null;
  try {
    const arr = JSON.parse(m[0]);
    if (!Array.isArray(arr) || !arr.every((x) => typeof x === "string")) return null;
    return normalizeTagList(arr);
  } catch {
    return null;
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Known tags that appear in `text` as whole words ("mac-mini" also matches "mac mini"). */
export function tagsNamedIn(text: string, knownTags: string[]): string[] {
  const found: string[] = [];
  for (const tag of knownTags) {
    if (tag.length < 2) continue;
    if (new RegExp(`(?<![a-z0-9])${tag.split("-").map(escapeRe).join("[-\\s]?")}(?![a-z0-9])`, "i").test(text))
      found.push(tag);
  }
  return found;
}
