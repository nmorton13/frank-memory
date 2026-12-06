// Skills storage, owner CRUD, and agent proposal/approval workflow.
// Skills are completely separate from memories (no embeddings, Clef, or merge jobs).
import {
  findSkillMatch, looksLikeSecret, MAX_SKILL_CONTENT_LEN, MAX_SKILL_DESC_LEN,
  MAX_SKILL_NAME_LEN, MAX_SKILL_REASON_LEN, normalizeSkillSlug, SkillStatus,
} from "../helpers";
import { newId, now } from "./types";

export interface Skill {
  id: string;
  slug: string;
  name: string;
  description: string;
  content: string;
  status: SkillStatus;
  enabled: boolean;
  source_url: string | null;
  source: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
  existing_active?: { id: string; name: string; description: string; content: string; updated_at: string } | null;
}

export interface ActiveSkillSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  updated_at: string;
}

export interface SkillDeps {
  sql: SqlStorage;
  audit: (action: string, memoryId: string | null, actor?: string, details?: unknown) => void;
}

const SKILL_COLS = "id, slug, name, description, content, status, enabled, source_url, source, reason, created_at, updated_at";

function hydrateSkill(r: Record<string, unknown> | undefined): Skill | null {
  if (!r) return null;
  return {
    id: r.id as string,
    slug: r.slug as string,
    name: r.name as string,
    description: r.description as string,
    content: r.content as string,
    status: r.status as SkillStatus,
    enabled: Boolean(r.enabled),
    source_url: (r.source_url as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  };
}

function validateSkillFields(input: { slug?: string; name?: string; description?: string; content?: string; reason?: string | null }) {
  const slug = normalizeSkillSlug(input.slug || input.name);
  if (!slug) return { error: "slug must be 1–60 lowercase letters, numbers, or hyphens" } as const;
  const name = (input.name?.trim() || slug);
  if (name.length > MAX_SKILL_NAME_LEN) return { error: `name exceeds ${MAX_SKILL_NAME_LEN} characters` } as const;
  const description = (input.description ?? "").replace(/\s+/g, " ").trim();
  if (!description) return { error: "description is required (one-line summary of when to use this skill)" } as const;
  if (description.length > MAX_SKILL_DESC_LEN) return { error: `description exceeds ${MAX_SKILL_DESC_LEN} characters` } as const;
  const content = (input.content ?? "").trim();
  if (!content) return { error: "content is required" } as const;
  if (content.length > MAX_SKILL_CONTENT_LEN) return { error: `content exceeds ${MAX_SKILL_CONTENT_LEN} characters` } as const;
  const reason = input.reason ? input.reason.trim().slice(0, MAX_SKILL_REASON_LEN) : null;
  return { slug, name, description, content, reason } as const;
}

export function listSkills(sql: SqlStorage, opts: { status?: SkillStatus; enabledOnly?: boolean } = {}): Skill[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status) { where.push("status = ?"); params.push(opts.status); }
  if (opts.enabledOnly) where.push("enabled = 1");
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = sql.exec(`SELECT ${SKILL_COLS} FROM skills ${clause} ORDER BY slug ASC, updated_at DESC`, ...params)
    .toArray().map((r) => hydrateSkill(r)!);

  if (rows.some((r) => r.status === "proposed")) {
    const activeBySlug = new Map<string, Skill>();
    for (const a of sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE status = 'active'`).toArray().map((r) => hydrateSkill(r)!))
      activeBySlug.set(a.slug, a);
    for (const r of rows) {
      if (r.status === "proposed") {
        const cur = activeBySlug.get(r.slug);
        r.existing_active = cur ? { id: cur.id, name: cur.name, description: cur.description, content: cur.content, updated_at: cur.updated_at } : null;
      }
    }
  }
  return rows;
}

export function listActiveSkills(sql: SqlStorage): Skill[] {
  return sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE status = 'active' AND enabled = 1 ORDER BY slug ASC`)
    .toArray().map((r) => hydrateSkill(r)!);
}

export function listActiveSkillSummaries(sql: SqlStorage): ActiveSkillSummary[] {
  return sql.exec(`SELECT id, slug, name, description, updated_at FROM skills WHERE status = 'active' AND enabled = 1 ORDER BY slug ASC`)
    .toArray().map((r) => ({
      id: r.id as string,
      slug: r.slug as string,
      name: r.name as string,
      description: r.description as string,
      updated_at: r.updated_at as string,
    }));
}

export function getSkillById(sql: SqlStorage, id: string): Skill | null {
  return hydrateSkill(sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE id = ?`, id).toArray()[0]);
}

export function getActiveSkillByQuery(sql: SqlStorage, query: string): { skill: Skill | null; suggestions: ActiveSkillSummary[] } {
  const summaries = listActiveSkillSummaries(sql);
  const { exact, suggestions } = findSkillMatch(summaries, query);
  return { skill: exact ? getSkillById(sql, exact.id) : null, suggestions };
}

export function createSkill(
  deps: SkillDeps,
  input: { slug?: string; name?: string; description: string; content: string; enabled?: boolean; source_url?: string | null; source?: string | null; replace?: boolean },
  actor = "ui",
) {
  const v = validateSkillFields(input);
  if ("error" in v) return { ok: false as const, error: v.error };
  const t = now();
  const enabled = input.enabled === false ? 0 : 1;
  const sourceUrl = input.source_url?.trim() || null;
  const source = input.source?.trim() || (actor === "ui" ? "dashboard" : actor);

  const existing = hydrateSkill(deps.sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE slug = ? AND status = 'active'`, v.slug).toArray()[0]);
  if (existing) {
    if (!input.replace) return { ok: false as const, error: `An active skill with slug "${v.slug}" already exists.` };
    // Replacing keeps the owner's on/off choice unless the caller sets `enabled` explicitly.
    const keepEnabled = input.enabled === undefined ? (existing.enabled ? 1 : 0) : enabled;
    deps.sql.exec(
      `UPDATE skills SET name = ?, description = ?, content = ?, enabled = ?, source_url = ?, source = ?, updated_at = ? WHERE id = ?`,
      v.name, v.description, v.content, keepEnabled, sourceUrl ?? existing.source_url, source, t, existing.id,
    );
    deps.audit("skill_update", existing.id, actor, { slug: v.slug, replaced: true });
    return { ok: true as const, replaced: true, skill: getSkillById(deps.sql, existing.id)! };
  }

  const id = newId("skl");
  deps.sql.exec(
    `INSERT INTO skills(id, slug, name, description, content, status, enabled, source_url, source, reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?)`,
    id, v.slug, v.name, v.description, v.content, enabled, sourceUrl, source, t, t,
  );
  deps.audit("skill_add", id, actor, { slug: v.slug, source_url: sourceUrl });
  return { ok: true as const, replaced: false, skill: getSkillById(deps.sql, id)! };
}

/**
 * Agent-proposed skill. Always lands as `proposed` regardless of vault approval_mode,
 * because skills are trusted instructions that require explicit owner review.
 */
export function proposeSkill(
  deps: SkillDeps,
  input: { slug?: string; name?: string; description: string; content: string; reason?: string; source?: string | null; source_url?: string | null },
  actor = "mcp",
) {
  const v = validateSkillFields(input);
  if ("error" in v) return { ok: false as const, error: v.error };
  if (looksLikeSecret(v.content) || looksLikeSecret(v.description)) {
    deps.audit("skill_secret_reject", null, actor, { slug: v.slug });
    return { ok: false as const, rejected: "secret" as const, error: "Skill looks like it contains a secret or credential and was not stored." };
  }

  const t = now();
  const source = input.source?.trim() || actor;
  const sourceUrl = input.source_url?.trim() || null;
  const activeExisting = hydrateSkill(deps.sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE slug = ? AND status = 'active'`, v.slug).toArray()[0]);

  // If a pending proposal for this slug already exists, update it in place instead of piling up duplicates.
  const pendingExisting = hydrateSkill(deps.sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE slug = ? AND status = 'proposed'`, v.slug).toArray()[0]);
  if (pendingExisting) {
    deps.sql.exec(
      `UPDATE skills SET name = ?, description = ?, content = ?, source = ?, source_url = ?, reason = ?, updated_at = ? WHERE id = ?`,
      v.name, v.description, v.content, source, sourceUrl, v.reason, t, pendingExisting.id,
    );
    deps.audit("skill_propose", pendingExisting.id, actor, { slug: v.slug, updated_pending: true, updates_active: !!activeExisting });
    return { ok: true as const, status: "proposed" as const, updated_pending: true, updates_active: !!activeExisting, skill: getSkillById(deps.sql, pendingExisting.id)! };
  }

  const id = newId("skl");
  deps.sql.exec(
    `INSERT INTO skills(id, slug, name, description, content, status, enabled, source_url, source, reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'proposed', 1, ?, ?, ?, ?, ?)`,
    id, v.slug, v.name, v.description, v.content, sourceUrl, source, v.reason, t, t,
  );
  deps.audit("skill_propose", id, actor, { slug: v.slug, updates_active: !!activeExisting });
  return { ok: true as const, status: "proposed" as const, updated_pending: false, updates_active: !!activeExisting, skill: getSkillById(deps.sql, id)! };
}

export function updateSkill(
  deps: SkillDeps,
  id: string,
  patch: { slug?: string; name?: string; description?: string; content?: string; enabled?: boolean; source_url?: string | null },
  actor = "ui",
) {
  const cur = getSkillById(deps.sql, id);
  if (!cur) return { ok: false as const, error: "skill not found" };
  const v = validateSkillFields({
    slug: patch.slug ?? cur.slug,
    name: patch.name ?? cur.name,
    description: patch.description ?? cur.description,
    content: patch.content ?? cur.content,
  });
  if ("error" in v) return { ok: false as const, error: v.error };

  if (cur.status === "active" && v.slug !== cur.slug) {
    const conflict = deps.sql.exec(`SELECT id FROM skills WHERE slug = ? AND status = 'active' AND id != ?`, v.slug, id).toArray()[0];
    if (conflict) return { ok: false as const, error: `An active skill with slug "${v.slug}" already exists.` };
  }

  const enabled = patch.enabled === undefined ? (cur.enabled ? 1 : 0) : (patch.enabled ? 1 : 0);
  const sourceUrl = patch.source_url === undefined ? cur.source_url : (patch.source_url?.trim() || null);
  const t = now();
  deps.sql.exec(
    `UPDATE skills SET slug = ?, name = ?, description = ?, content = ?, enabled = ?, source_url = ?, updated_at = ? WHERE id = ?`,
    v.slug, v.name, v.description, v.content, enabled, sourceUrl, t, id,
  );
  deps.audit("skill_update", id, actor, { slug: v.slug, enabled: Boolean(enabled) });
  return { ok: true as const, skill: getSkillById(deps.sql, id)! };
}

export function approveSkill(
  deps: SkillDeps,
  id: string,
  overrides: { slug?: string; name?: string; description?: string; content?: string } = {},
  actor = "ui",
) {
  const cur = getSkillById(deps.sql, id);
  if (!cur) return { ok: false as const, error: "skill not found" };
  if (cur.status !== "proposed") return { ok: false as const, error: `skill is already ${cur.status}` };

  const v = validateSkillFields({
    slug: overrides.slug ?? cur.slug,
    name: overrides.name ?? cur.name,
    description: overrides.description ?? cur.description,
    content: overrides.content ?? cur.content,
  });
  if ("error" in v) return { ok: false as const, error: v.error };

  const t = now();
  const existing = hydrateSkill(deps.sql.exec(`SELECT ${SKILL_COLS} FROM skills WHERE slug = ? AND status = 'active'`, v.slug).toArray()[0]);
  if (existing) {
    deps.sql.exec(
      `UPDATE skills SET name = ?, description = ?, content = ?, source_url = ?, source = ?, reason = NULL, updated_at = ? WHERE id = ?`,
      v.name, v.description, v.content, cur.source_url ?? existing.source_url, cur.source ?? existing.source, t, existing.id,
    );
    deps.sql.exec(`DELETE FROM skills WHERE id = ?`, id);
    deps.audit("skill_approve", existing.id, actor, { slug: v.slug, replaced_from: id });
    return { ok: true as const, replaced: true, skill: getSkillById(deps.sql, existing.id)! };
  }

  deps.sql.exec(
    `UPDATE skills SET slug = ?, name = ?, description = ?, content = ?, status = 'active', enabled = 1, updated_at = ? WHERE id = ?`,
    v.slug, v.name, v.description, v.content, t, id,
  );
  deps.audit("skill_approve", id, actor, { slug: v.slug, replaced: false });
  return { ok: true as const, replaced: false, skill: getSkillById(deps.sql, id)! };
}

export function rejectSkill(deps: SkillDeps, id: string, actor = "ui") {
  const cur = getSkillById(deps.sql, id);
  if (!cur) return { ok: false as const, error: "skill not found" };
  deps.sql.exec(`UPDATE skills SET status = 'rejected', enabled = 0, updated_at = ? WHERE id = ?`, now(), id);
  deps.audit("skill_reject", id, actor, { slug: cur.slug });
  return { ok: true as const, skill: getSkillById(deps.sql, id)! };
}

export function deleteSkill(deps: SkillDeps, id: string, actor = "ui") {
  const cur = getSkillById(deps.sql, id);
  if (!cur) return { ok: false as const, error: "skill not found" };
  deps.sql.exec(`DELETE FROM skills WHERE id = ?`, id);
  deps.audit("skill_delete", id, actor, { slug: cur.slug });
  return { ok: true as const, deleted: id };
}
