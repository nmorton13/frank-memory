// Retention configuration and versioned full-vault backup format/validation.
import { isSessionProvenance, MEMORY_STATUSES, MEMORY_TYPES } from "./core";
import { normalizeArea } from "./areas";
import { normalizeSkillSlug, SKILL_STATUSES } from "./skills";

/** How long history is kept before the daily cleanup removes it. 0 = keep forever. */
export const RETENTION_KEYS = ["superseded_days", "rejected_days", "audit_days", "session_days", "staged_days"] as const;
export type RetentionKey = (typeof RETENTION_KEYS)[number];
export type Retention = Record<RetentionKey, number>;
export const RETENTION_DEFAULTS: Retention = {
  superseded_days: 365, rejected_days: 30, audit_days: 365,
  /** Raw session dumps expire after ~60 days. */
  session_days: 60,
  /** Staged digest candidates with no promotion hard-delete after ~21 days (no exclusion row). */
  staged_days: 21,
};
export const MAX_RETENTION_DAYS = 3650;

/** ISO cutoff for a retention period, or null when the period is 0 (keep forever) or invalid. */
export function retentionCutoff(days: number, nowMs = Date.now()): string | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(nowMs - days * 86_400_000).toISOString();
}

/** Parse a retention value from user input: whole days, 0..MAX_RETENTION_DAYS, else null. */
export function parseRetentionDays(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= MAX_RETENTION_DAYS ? n : null;
}

export const BACKUP_FORMAT = "frank-memory-backup";
export const BACKUP_VERSION = 1;
/** Types the memories table accepts, including legacy "task" rows. */
const STORED_TYPES = [...MEMORY_TYPES, "task"];
const SESSION_STATUSES = ["pending", "digested", "failed"] as const;

export interface BackupMemory {
  id: string; content: string; type: string; status: string; supersedes: string | null; source: string | null;
  content_hash: string; batch_id: string | null; source_date: string | null; confirmed_at: string | null;
  created_at: string; updated_at: string; similar_to: string | null;
  embedded_hash: string | null; embedding: string | null;
  area?: string | null; area_source?: string | null; area_hint?: string | null;
  helpful_count?: number; harmful_count?: number; flagged_reason?: string | null; evergreen?: number | boolean;
  tags?: string[];
  provenance?: string | null; seen_count?: number | null;
}

export interface BackupArea {
  name: string; aliases: string[]; description: string; created_by: string; created_at: string;
  embedding: string | null;
  summary?: string | null; summary_updated_at?: string | null;
}

export interface BackupSession {
  id: string; content: string; source: string | null; content_hash: string;
  status: string; created_at: string; digested_at: string | null;
}

export interface BackupStaged {
  id: string; content: string; type: string; provenance: string; score: number; seen_count: number;
  session_id: string | null; content_hash: string; embedding: string | null;
  created_at: string; updated_at: string;
}

export interface BackupSkill {
  id: string; slug: string; name: string; description: string; content: string;
  status: string; enabled: boolean | number;
  source_url?: string | null; source?: string | null; reason?: string | null;
  created_at: string; updated_at: string;
}

export interface Backup {
  format: typeof BACKUP_FORMAT; version: number; exported_at: string; embed_model: string;
  guide: { content: string; version: number; updated_at: string };
  guide_history: { version: number; content: string; updated_at: string; actor: string | null }[];
  settings: Record<string, string>;
  memories: BackupMemory[];
  exclusions: { id: string; pattern_hash: string; description: string | null; created_at: string }[];
  batches: { id: string; source: string | null; added: number; created_at: string; undone_at: string | null }[];
  audit: { action: string; memory_id: string | null; actor: string | null; details: string | null; timestamp: string }[];
  areas?: BackupArea[];
  /** Optional: raw session dumps (absent in older backups). */
  sessions?: BackupSession[];
  /** Optional: staged digest candidates (absent in older backups). */
  staged_candidates?: BackupStaged[];
  /** Optional: reusable skills (absent in older backups). */
  skills?: BackupSkill[];
}

/** Validate an uploaded backup. Returns the backup, or an error naming the first problem found. */
export function parseBackup(x: unknown): { backup: Backup } | { error: string } {
  const o = x as any;
  if (!o || typeof o !== "object" || o.format !== BACKUP_FORMAT) return { error: "not a frank-memory backup (use a file from Download backup, not Export)" };
  if (o.version !== BACKUP_VERSION) return { error: `unsupported backup version ${o.version} (this vault reads version ${BACKUP_VERSION})` };
  const str = (v: unknown) => typeof v === "string";
  const opt = (v: unknown) => v === null || v === undefined || typeof v === "string";
  const id = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
  const optId = (v: unknown) => v === null || v === undefined || id(v);
  const areaName = (v: unknown) => typeof v === "string" && normalizeArea(v) === v;
  const list = (name: string, ok: (r: any) => boolean): string | null => {
    if (!Array.isArray(o[name])) return `${name} must be a list`;
    const i = o[name].findIndex((r: any) => !r || typeof r !== "object" || !ok(r));
    return i === -1 ? null : `${name}[${i}] is malformed`;
  };
  const optCount = (v: unknown) => v === null || v === undefined || (Number.isInteger(v) && (v as number) >= 0);
  const optFlag = (v: unknown) => v === null || v === undefined || typeof v === "boolean" || v === 0 || v === 1;
  const optTags = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.every(str));
  const problem =
    list("memories", (m) => id(m.id) && str(m.content) && m.content.trim() && STORED_TYPES.includes(m.type) &&
      (MEMORY_STATUSES as readonly string[]).includes(m.status) && str(m.created_at) && str(m.updated_at) &&
      [m.source, m.content_hash, m.source_date, m.confirmed_at, m.embedded_hash, m.embedding,
        m.area, m.area_source, m.area_hint, m.flagged_reason, m.provenance].every(opt) &&
      [m.supersedes, m.batch_id, m.similar_to].every(optId) &&
      optCount(m.helpful_count) && optCount(m.harmful_count) && optCount(m.seen_count) && optFlag(m.evergreen) && optTags(m.tags)) ??
    (o.areas === undefined ? null : list("areas", (a) => areaName(a.name) && Array.isArray(a.aliases) && a.aliases.every(str) && str(a.description) &&
      str(a.created_by) && str(a.created_at) && [a.embedding, a.summary, a.summary_updated_at].every(opt))) ??
    list("exclusions", (e) => id(e.id) && str(e.pattern_hash) && str(e.created_at) && opt(e.description)) ??
    list("batches", (b) => id(b.id) && str(b.created_at) && Number.isInteger(b.added) && opt(b.source) && opt(b.undone_at)) ??
    list("guide_history", (g) => Number.isInteger(g.version) && str(g.content) && str(g.updated_at) && opt(g.actor)) ??
    list("audit", (a) => str(a.action) && str(a.timestamp) && opt(a.memory_id) && opt(a.actor) && opt(a.details)) ??
    (o.sessions === undefined ? null : list("sessions", (s) => id(s.id) && str(s.content) && str(s.content_hash) &&
      (SESSION_STATUSES as readonly string[]).includes(s.status) && str(s.created_at) && opt(s.source) && opt(s.digested_at))) ??
    (o.staged_candidates === undefined ? null : list("staged_candidates", (s) => id(s.id) && str(s.content) &&
      STORED_TYPES.includes(s.type) && isSessionProvenance(s.provenance) &&
      Number.isInteger(s.score) && s.score >= 0 && s.score <= 8 &&
      Number.isInteger(s.seen_count) && s.seen_count >= 1 && str(s.content_hash) && str(s.created_at) && str(s.updated_at) &&
      opt(s.session_id) && opt(s.embedding))) ??
    (o.skills === undefined ? null : list("skills", (s) => id(s.id) && str(s.slug) && normalizeSkillSlug(s.slug) === s.slug &&
      str(s.name) && s.name.trim() && str(s.description) && s.description.trim() && str(s.content) && s.content.trim() &&
      (SKILL_STATUSES as readonly string[]).includes(s.status) && optFlag(s.enabled) &&
      str(s.created_at) && str(s.updated_at) && [s.source_url, s.source, s.reason].every(opt)));
  if (problem) return { error: problem };
  if (!o.guide || !str(o.guide.content) || !o.guide.content.trim() || !Number.isInteger(o.guide.version) || !str(o.guide.updated_at)) return { error: "guide is malformed" };
  if (!o.settings || typeof o.settings !== "object" || Array.isArray(o.settings) || !Object.values(o.settings).every(str)) return { error: "settings must map names to strings" };
  if (o.settings.blocked_areas !== undefined) {
    let blocked: unknown; try { blocked = JSON.parse(o.settings.blocked_areas); } catch { blocked = null; }
    if (!Array.isArray(blocked) || !blocked.every(areaName)) return { error: "settings.blocked_areas is malformed" };
  }
  const ids = new Set<string>();
  for (const m of o.memories) { if (ids.has(m.id)) return { error: `duplicate memory id ${m.id}` }; ids.add(m.id); }
  return { backup: o as Backup };
}

export function bufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToBuffer(s: string): ArrayBuffer {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
