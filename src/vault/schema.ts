// Durable Object SQLite schema and idempotent v1..v18 migrations.
import type { Env } from "../env";
import { defaultGuide } from "../guide";
import { collapseVia, ownerTagBlocklist, parseStoredTags } from "../helpers";
import { now } from "./types";

export interface MigrationHooks {
  relabelAreas: (run: string) => void;
  clearArea: (id: string) => void;
}

export function migrateVault(sql: SqlStorage, env: Env, hooks: MigrationHooks) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'note' CHECK (type IN ('fact','preference','avoid','decision','task','note','project')),
      status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('active','proposed','superseded','rejected')),
      supersedes TEXT, source TEXT, content_hash TEXT NOT NULL, batch_id TEXT,
      source_date TEXT, confirmed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mem_upd ON memories(updated_at);
    CREATE INDEX IF NOT EXISTS idx_mem_hash ON memories(content_hash);
    CREATE INDEX IF NOT EXISTS idx_mem_status ON memories(status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_mem_batch ON memories(batch_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, content='memories', content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TABLE IF NOT EXISTS operating_guide (id INTEGER PRIMARY KEY CHECK (id = 1), content TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS guide_history (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, actor TEXT);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS exclusions (id TEXT PRIMARY KEY, pattern_hash TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_excl_hash ON exclusions(pattern_hash);
    CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, source TEXT, added INTEGER NOT NULL, created_at TEXT NOT NULL, undone_at TEXT);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, memory_id TEXT, actor TEXT, details TEXT, timestamp TEXT NOT NULL);
  `);
  // v2: keep a copy of each embedding so freshly written rows are searchable before Vectorize ingests them.
  const cols = sql.exec(`PRAGMA table_info(memories)`).toArray().map((r) => r.name);
  if (!cols.includes("embedding")) sql.exec(`ALTER TABLE memories ADD COLUMN embedding BLOB`);
  // v3: near-duplicate link from bulk import.
  if (!cols.includes("similar_to")) sql.exec(`ALTER TABLE memories ADD COLUMN similar_to TEXT`);
  // v4..v14: unified background jobs table (replaces index_jobs, area_jobs, merge_jobs).
  sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
    kind TEXT NOT NULL CHECK (kind IN ('index','area','merge','tag','session_digest')),
    target_id TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 1,
    reembed INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT NOT NULL,
    last_error TEXT,
    PRIMARY KEY (kind, target_id)
  )`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(kind, next_at)`);
  const existingTables = new Set(sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => r.name as string));
  if (existingTables.has("index_jobs")) {
    sql.exec(`INSERT OR IGNORE INTO jobs(kind, target_id, seq, reembed, attempts, next_at, last_error)
      SELECT 'index', memory_id, seq, reembed, attempts, next_at, last_error FROM index_jobs`);
    sql.exec(`DROP TABLE index_jobs`);
  }
  if (existingTables.has("area_jobs")) {
    sql.exec(`INSERT OR IGNORE INTO jobs(kind, target_id, content_hash, attempts, next_at, last_error)
      SELECT 'area', memory_id, content_hash, attempts, next_at, last_error FROM area_jobs`);
    sql.exec(`DROP TABLE area_jobs`);
  }
  if (existingTables.has("merge_jobs")) {
    sql.exec(`INSERT OR IGNORE INTO jobs(kind, target_id, content_hash, attempts, next_at, last_error)
      SELECT 'merge', memory_id, content_hash, attempts, next_at, last_error FROM merge_jobs`);
    sql.exec(`DROP TABLE merge_jobs`);
  }
  // v5: revoked OAuth grants (strongly consistent).
  sql.exec(`CREATE TABLE IF NOT EXISTS revoked_grants (grant_id TEXT PRIMARY KEY, client_id TEXT, revoked_at TEXT NOT NULL)`);
  // v6: areas.
  sql.exec(`CREATE TABLE IF NOT EXISTS areas (name TEXT PRIMARY KEY, aliases TEXT NOT NULL DEFAULT '[]',
    description TEXT NOT NULL DEFAULT '', embedding BLOB, created_by TEXT NOT NULL, created_at TEXT NOT NULL)`);
  const addAreas = !cols.includes("area");
  if (addAreas) {
    sql.exec(`ALTER TABLE memories ADD COLUMN area TEXT`);
    sql.exec(`ALTER TABLE memories ADD COLUMN area_source TEXT`);
    sql.exec(`ALTER TABLE memories ADD COLUMN area_hint TEXT`);
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_mem_area ON memories(area, status)`);
  // v7 + v9: area terms in FTS + porter stemming.
  if (!cols.includes("area_terms")) sql.exec(`ALTER TABLE memories ADD COLUMN area_terms TEXT`);
  const ftsSql = String(sql.exec(`SELECT sql FROM sqlite_master WHERE name = 'memories_fts'`).one().sql);
  if (!ftsSql.includes("area_terms") || !ftsSql.includes("porter")) {
    sql.exec(`DROP TRIGGER IF EXISTS memories_ai; DROP TRIGGER IF EXISTS memories_ad; DROP TRIGGER IF EXISTS memories_au; DROP TABLE memories_fts;
      CREATE VIRTUAL TABLE memories_fts USING fts5(content, area_terms, content='memories', content_rowid='rowid', tokenize='porter unicode61');
      CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, area_terms) VALUES (new.rowid, new.content, new.area_terms);
      END;
      CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, area_terms) VALUES ('delete', old.rowid, old.content, old.area_terms);
      END;
      CREATE TRIGGER memories_au AFTER UPDATE OF content, area_terms ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, area_terms) VALUES ('delete', old.rowid, old.content, old.area_terms);
        INSERT INTO memories_fts(rowid, content, area_terms) VALUES (new.rowid, new.content, new.area_terms);
      END;
      INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');`);
  }
  if (!cols.includes("embedded_hash")) {
    sql.exec(`ALTER TABLE memories ADD COLUMN embedded_hash TEXT`);
    sql.exec(`UPDATE memories SET embedded_hash = content_hash WHERE embedding IS NOT NULL`);
    sql.exec(`INSERT OR IGNORE INTO jobs(kind, target_id, next_at)
      SELECT 'index', id, ? FROM memories WHERE embedding IS NULL AND status != 'rejected'`, now());
  }
  const t = now();
  sql.exec(`INSERT OR IGNORE INTO settings(key, value) VALUES ('approval_mode', 'review')`);
  if (sql.exec(`SELECT 1 FROM operating_guide WHERE id = 1`).toArray().length === 0) {
    const guide = defaultGuide(env.OWNER_NAME);
    sql.exec(`INSERT INTO operating_guide(id, content, version, updated_at) VALUES (1, ?, 1, ?)`, guide, t);
    sql.exec(`INSERT INTO guide_history(version, content, updated_at, actor) VALUES (1, ?, ?, 'system')`, guide, t);
  }
  // v10: repeat-merging pair dedupe cache.
  sql.exec(`CREATE TABLE IF NOT EXISTS merge_checked (pair TEXT PRIMARY KEY, checked_at TEXT NOT NULL)`);
  // v11: collapse repeated "(via App)" suffixes.
  for (const r of sql.exec(`SELECT id, source FROM memories WHERE source LIKE '%(via %(via %'`).toArray()) {
    const fixed = collapseVia(r.source as string);
    if (fixed !== r.source) sql.exec(`UPDATE memories SET source = ? WHERE id = ?`, fixed, r.id);
  }
  // v12: living area summaries.
  const areaCols = sql.exec(`PRAGMA table_info(areas)`).toArray().map((r) => r.name);
  if (!areaCols.includes("summary")) {
    sql.exec(`ALTER TABLE areas ADD COLUMN summary TEXT`);
    sql.exec(`ALTER TABLE areas ADD COLUMN summary_updated_at TEXT`);
    sql.exec(`ALTER TABLE areas ADD COLUMN summary_dirty INTEGER NOT NULL DEFAULT 1`);
  }
  // v13: outcome feedback counters, evergreen flag, and 'avoid' memory type.
  if (!cols.includes("helpful_count")) sql.exec(`ALTER TABLE memories ADD COLUMN helpful_count INTEGER NOT NULL DEFAULT 0`);
  if (!cols.includes("harmful_count")) sql.exec(`ALTER TABLE memories ADD COLUMN harmful_count INTEGER NOT NULL DEFAULT 0`);
  if (!cols.includes("flagged_reason")) sql.exec(`ALTER TABLE memories ADD COLUMN flagged_reason TEXT`);
  if (!cols.includes("evergreen")) sql.exec(`ALTER TABLE memories ADD COLUMN evergreen INTEGER NOT NULL DEFAULT 0`);
  const memSql = String(sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories'`).one().sql);
  if (!memSql.includes("'avoid'")) {
    sql.exec(`
      DROP TRIGGER IF EXISTS memories_ai;
      DROP TRIGGER IF EXISTS memories_ad;
      DROP TRIGGER IF EXISTS memories_au;
      CREATE TABLE memories_v13 (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'note' CHECK (type IN ('fact','preference','avoid','decision','task','note','project')),
        status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('active','proposed','superseded','rejected')),
        supersedes TEXT, source TEXT, content_hash TEXT NOT NULL, batch_id TEXT,
        source_date TEXT, confirmed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        embedding BLOB, similar_to TEXT, area TEXT, area_source TEXT, area_hint TEXT,
        area_terms TEXT, embedded_hash TEXT,
        helpful_count INTEGER NOT NULL DEFAULT 0, harmful_count INTEGER NOT NULL DEFAULT 0,
        flagged_reason TEXT, evergreen INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO memories_v13(id, content, type, status, supersedes, source, content_hash, batch_id,
        source_date, confirmed_at, created_at, updated_at, embedding, similar_to, area, area_source, area_hint,
        area_terms, embedded_hash, helpful_count, harmful_count, flagged_reason, evergreen)
      SELECT id, content, type, status, supersedes, source, content_hash, batch_id,
        source_date, confirmed_at, created_at, updated_at, embedding, similar_to, area, area_source, area_hint,
        area_terms, embedded_hash, helpful_count, harmful_count, flagged_reason, evergreen FROM memories;
      DROP TABLE memories;
      ALTER TABLE memories_v13 RENAME TO memories;
      CREATE INDEX IF NOT EXISTS idx_mem_upd ON memories(updated_at);
      CREATE INDEX IF NOT EXISTS idx_mem_hash ON memories(content_hash);
      CREATE INDEX IF NOT EXISTS idx_mem_status ON memories(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_mem_batch ON memories(batch_id);
      CREATE INDEX IF NOT EXISTS idx_mem_area ON memories(area, status);
      CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, area_terms) VALUES (new.rowid, new.content, new.area_terms);
      END;
      CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, area_terms) VALUES ('delete', old.rowid, old.content, old.area_terms);
      END;
      CREATE TRIGGER memories_au AFTER UPDATE OF content, area_terms ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, area_terms) VALUES ('delete', old.rowid, old.content, old.area_terms);
        INSERT INTO memories_fts(rowid, content, area_terms) VALUES (new.rowid, new.content, new.area_terms);
      END;
      INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');
    `);
  }
  if (addAreas) hooks.relabelAreas("backfill");
  // v8: labels from an area named in the text are no longer a rule; those memories go to the model instead.
  const named = sql.exec(`SELECT id FROM memories WHERE area_source = 'content'`).toArray();
  if (named.length) {
    for (const r of named) hooks.clearArea(r.id as string);
    hooks.relabelAreas("relabel-named");
  }
  // v15: lightweight cross-area entity tags + indexed join table.
  const curCols = sql.exec(`PRAGMA table_info(memories)`).toArray().map((r) => r.name);
  const addTags = !curCols.includes("tags");
  if (addTags) {
    sql.exec(`ALTER TABLE memories ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`);
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS memory_tags (
    memory_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (memory_id, tag)
  )`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag)`);
  if (addTags) {
    sql.exec(`INSERT OR IGNORE INTO jobs(kind, target_id, content_hash, attempts, next_at)
      SELECT 'tag', id, content_hash, 0, ? FROM memories WHERE status IN ('active','proposed')`, now());
  }
  // v16: session learning — raw sessions, staged candidates, session_digest jobs, provenance on memories.
  sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    source TEXT,
    content_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','digested','failed')),
    created_at TEXT NOT NULL,
    digested_at TEXT
  )`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status, created_at)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS staged_candidates (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'note' CHECK (type IN ('fact','preference','avoid','decision','task','note','project')),
    provenance TEXT NOT NULL CHECK (provenance IN ('explicit_user','observed_pattern','inferred','tool_result')),
    score INTEGER NOT NULL CHECK (score >= 0 AND score <= 8),
    seen_count INTEGER NOT NULL DEFAULT 1,
    session_id TEXT,
    content_hash TEXT NOT NULL UNIQUE,
    embedding BLOB,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_staged_hash ON staged_candidates(content_hash)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_staged_updated ON staged_candidates(updated_at)`);
  const memCols16 = sql.exec(`PRAGMA table_info(memories)`).toArray().map((r) => r.name);
  if (!memCols16.includes("provenance")) sql.exec(`ALTER TABLE memories ADD COLUMN provenance TEXT`);
  if (!memCols16.includes("seen_count")) sql.exec(`ALTER TABLE memories ADD COLUMN seen_count INTEGER`);
  // Widen jobs.kind CHECK to include session_digest (SQLite cannot ALTER CHECK).
  const jobsSql = String(sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`).one().sql ?? "");
  if (jobsSql && !jobsSql.includes("'session_digest'")) {
    sql.exec(`
      CREATE TABLE jobs_v16 (
        kind TEXT NOT NULL CHECK (kind IN ('index','area','merge','tag','session_digest')),
        target_id TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 1,
        reembed INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at TEXT NOT NULL,
        last_error TEXT,
        PRIMARY KEY (kind, target_id)
      );
      INSERT INTO jobs_v16(kind, target_id, seq, reembed, content_hash, attempts, next_at, last_error)
        SELECT kind, target_id, seq, reembed, content_hash, attempts, next_at, last_error FROM jobs;
      DROP TABLE jobs;
      ALTER TABLE jobs_v16 RENAME TO jobs;
      CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(kind, next_at);
    `);
  }
  // v17: strip owner-name and newly-blocked generic tags (e.g. "agent") from existing memories.
  const ownerExcl = ownerTagBlocklist(env.OWNER_NAME);
  const badTags = [...ownerExcl, "agent", "agents", "assistant"];
  if (badTags.length) {
    const ph = badTags.map(() => "?").join(",");
    const affected = sql.exec(`SELECT DISTINCT memory_id FROM memory_tags WHERE tag IN (${ph})`, ...badTags).toArray();
    if (affected.length) {
      sql.exec(`DELETE FROM memory_tags WHERE tag IN (${ph})`, ...badTags);
      for (const r of affected) {
        const id = r.memory_id as string;
        const m = sql.exec(`SELECT tags FROM memories WHERE id = ?`, id).toArray()[0];
        if (!m) continue;
        const cleaned = parseStoredTags(m.tags, ownerExcl);
        sql.exec(`UPDATE memories SET tags = ? WHERE id = ?`, JSON.stringify(cleaned), id);
      }
    }
  }
  // v18: owner-curated and agent-proposed reusable skills (isolated from memories).
  sql.exec(`CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','proposed','rejected')),
    enabled INTEGER NOT NULL DEFAULT 1,
    source_url TEXT,
    source TEXT,
    reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_active_slug ON skills(slug) WHERE status = 'active'`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_skills_status ON skills(status, updated_at)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_skills_slug ON skills(slug, status)`);
}
