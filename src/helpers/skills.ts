// Pure helpers for skills: slug normalization, SKILL.md frontmatter parsing,
// GitHub URL normalization, and fuzzy skill lookup.

export const SKILL_STATUSES = ["active", "proposed", "rejected"] as const;
export type SkillStatus = (typeof SKILL_STATUSES)[number];

export const MAX_SKILL_SLUG_LEN = 60;
export const MAX_SKILL_NAME_LEN = 80;
export const MAX_SKILL_DESC_LEN = 300;
export const MAX_SKILL_CONTENT_LEN = 32_000;
export const MAX_SKILL_REASON_LEN = 500;
export const MAX_SKILL_FETCH_BYTES = 128_000;

/** Normalize a skill slug into lowercase kebab-case (1..60 chars), or null if invalid. */
export function normalizeSkillSlug(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!s || s.length > MAX_SKILL_SLUG_LEN) return null;
  return /^[a-z0-9][a-z0-9-]*$/.test(s) ? s : null;
}

/** Unquote a simple single- or double-quoted YAML scalar value. */
function unquoteYaml(v: string): string {
  const s = v.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\") : inner.replace(/''/g, "'");
  }
  return s;
}

export interface ParsedSkillMarkdown {
  slug: string | null;
  name: string;
  description: string;
  content: string;
}

/**
 * Parse a standard SKILL.md document with optional YAML frontmatter (`name`, `description`, `slug`).
 * Falls back to the first markdown `# Heading` and `fallbackSlug` when frontmatter is absent.
 */
export function parseSkillMarkdown(raw: string, fallbackSlug?: string): ParsedSkillMarkdown {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  const meta: Record<string, string> = {};
  let body = normalized;

  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split("\n");
    for (let i = 0; i < fmLines.length; i++) {
      const m = fmLines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      let val = m[2].trim();
      if (val === ">" || val === "|" || val === ">-" || val === "|-") {
        const block: string[] = [];
        while (i + 1 < fmLines.length && (/^\s+/.test(fmLines[i + 1]) || fmLines[i + 1].trim() === "")) {
          i++;
          block.push(fmLines[i].trim());
        }
        val = val.startsWith("|") ? block.join("\n").trim() : block.filter(Boolean).join(" ").trim();
      } else {
        val = unquoteYaml(val);
      }
      if (val) meta[key] = val;
    }
    body = fmMatch[2].trim();
  }

  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
  const rawName = (meta.name || heading || fallbackSlug || "").trim();
  const slug = normalizeSkillSlug(meta.slug || meta.name || fallbackSlug || heading);
  const name = (rawName || slug || "").slice(0, MAX_SKILL_NAME_LEN);

  let description = (meta.description || "").replace(/\s+/g, " ").trim();
  if (!description) {
    // Fall back to the first non-heading, non-empty paragraph line.
    const firstPara = body.split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith("#") && !p.startsWith("```"));
    if (firstPara) description = firstPara.replace(/\s+/g, " ").trim();
  }
  description = description.slice(0, MAX_SKILL_DESC_LEN);

  return { slug, name, description, content: body };
}

const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[::1\]|::1|172\.(1[6-9]|2\d|3[01])\.)/i;

/**
 * Validate an external skill URL and rewrite GitHub blob URLs to raw.githubusercontent.com.
 * Blocks non-HTTPS URLs and private/local hostnames.
 */
export function normalizeSkillSourceUrl(raw: string): { fetchUrl: string; sourceUrl: string; fallbackSlug: string | null } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: "URL is required" };
  let u: URL;
  try { u = new URL(trimmed); } catch { return { error: "invalid URL" }; }
  if (u.protocol !== "https:") return { error: "URL must use https://" };
  const host = u.hostname.toLowerCase();
  if (PRIVATE_HOST_RE.test(host) || host.endsWith(".local") || host.endsWith(".internal"))
    return { error: "private or local hostnames are not allowed" };

  let fetchUrl = u.toString();
  const sourceUrl = u.toString();

  // Rewrite https://github.com/<owner>/<repo>/blob/<ref>/<path> -> raw.githubusercontent.com
  if (host === "github.com") {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 5 && parts[2] === "blob") {
      const [owner, repo, , ref, ...rest] = parts;
      fetchUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${rest.join("/")}`;
    }
  }

  // Derive a helpful fallback slug from the path (e.g., .../reframe/SKILL.md -> "reframe").
  const segs = u.pathname.split("/").filter(Boolean);
  let fallbackSlug: string | null = null;
  if (segs.length) {
    const last = segs[segs.length - 1];
    const candidate = /^skill\.md$/i.test(last) && segs.length >= 2
      ? segs[segs.length - 2]
      : last.replace(/\.md$/i, "");
    fallbackSlug = normalizeSkillSlug(candidate);
  }

  return { fetchUrl, sourceUrl, fallbackSlug };
}

export interface SkillSummary {
  slug: string;
  name: string;
  description: string;
}

/**
 * Look up a skill by exact slug, normalized slug, or fuzzy substring match on slug/name/description.
 */
export function findSkillMatch<T extends SkillSummary>(skills: T[], query: string): { exact?: T; suggestions: T[] } {
  const q = query.trim().toLowerCase();
  const norm = normalizeSkillSlug(q);
  const exact = skills.find((s) => s.slug === q || (norm && s.slug === norm) || s.name.toLowerCase() === q);
  if (exact) return { exact, suggestions: [] };

  const tokens = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const scored = skills
    .map((s) => {
      const hay = `${s.slug} ${s.name} ${s.description}`.toLowerCase();
      let score = 0;
      if (norm && s.slug.includes(norm)) score += 3;
      if (s.name.toLowerCase().includes(q)) score += 2;
      for (const tok of tokens) {
        if (s.slug.includes(tok)) score += 2;
        else if (hay.includes(tok)) score += 1;
      }
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((x) => x.s);
  return { suggestions: scored };
}
