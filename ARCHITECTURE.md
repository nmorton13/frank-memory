# Frank — Architecture & Internals

This document covers how **Frank** (*File Repository for Archival Network Knowledge*) works under the hood — models, recall scoring, areas, deduplication, background jobs, retention, and the HTTP API. For setup and connecting MCP clients, see [README.md](README.md).

## Stack & models

Frank runs in two modes from the same codebase — **Cloudflare** (default, via `wrangler.jsonc`) or **100% local** (via `wrangler.local-only.jsonc` + `.dev.vars`):

### Cloudflare mode (default)
- **OAuth 2.1** (`@cloudflare/workers-oauth-provider`, state in KV `OAUTH_KV`) protects `/mcp`: every app gets its own revocable tokens.
- **Cloudflare Access** is the only way into the UI at `/`, JSON at `/api/*`, and the app-approval page. There is no shared vault password or static token.
- **Worker** (TypeScript) handles routing: the UI at `/`, JSON at `/api/*`, and MCP at `/mcp`.
- **Durable Object** `MemoryVault` (SQLite backend) is one vault (`getByName("personal")`). It holds memories, an FTS5 index, skills, the Operating Guide and its history, settings, exclusions, import batches, and an audit log.
- **Vectorize** `frank-memory-index` (768 dims, cosine) plus **Workers AI** `@cf/baai/bge-base-en-v1.5` provide embeddings.
- **Workers AI** `@cf/mistralai/mistral-small-3.1-24b-instruct` sorts memories into areas, writes living area summaries, digests raw sessions, and extracts 0–4 concrete cross-area entity tags (tools, devices, services, people, projects) in the background.
- **Workers AI** `@cf/cloudflare/clef`, a decision model that returns probabilities instead of text, judges which memories answer an agent's recall and whether similar memories contradict each other.
- **Workers AI** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` runs the write-time quality gate and merges memories that repeat the same fact in the background.
- **MCP**: a stateless Streamable HTTP server via the Agents SDK `createMcpHandler` (`agents/mcp/server`, MCP SDK v2 `@modelcontextprotocol/server`).

### Local mode (`npm run dev:local`)
All AI and vector calls go through [src/vault/ai.ts](src/vault/ai.ts), switching cleanly by environment variables (no Cloudflare account required):
- **Vector search (`VECTOR_BACKEND=sqlite`, auto-enabled when `VECTORIZE` is omitted):** Embeddings are stored in SQLite (any dimension works) and scored directly via in-memory `cosine()` during recall, skipping Vectorize sync.
- **Embeddings & chat (`AI_BASE_URL` + optional per-role `EMBED_BASE_URL`, `CHAT_BASE_URL`, `QUALITY_BASE_URL`, `MERGE_BASE_URL`, `JUDGE_BASE_URL` and `*_MODEL` overrides):** Calls any OpenAI-compatible `/v1/embeddings` and `/v1/chat/completions` server (Ollama, LM Studio, `llama-server`, vLLM, etc.). Strips `<think>...</think>` blocks from reasoning models and forwards optional `AI_REASONING_EFFORT` (e.g. `none`) and `AI_TIMEOUT_MS`.
- **Judge (`JUDGE_BACKEND=clef | llm | reranker | off`):**
  - `reranker` calls `${JUDGE_BASE_URL}/rerank` (e.g. `llama-server --reranking` with `bge-reranker-v2-m3`, applying batch sigmoid normalization when logits fall outside `[0, 1]`) for fast recall relevance, and falls back to `CHAT_MODEL` for contradiction checks.
  - `llm` sends batched JSON probability prompts to `JUDGE_MODEL` (60 candidates/batch) for both relevance and contradictions.
  - `off` skips judging and relies on hybrid cosine + FTS5 BM25 scoring.
- **Local auth & Tailscale Serve:** `DEV_OWNER_EMAIL` signs in `localhost`/`127.0.0.1` (and any hostname explicitly listed in `DEV_ALLOWED_HOSTS`, e.g. a private `tailscale serve` `.ts.net` hostname). Optional `LOCAL_MCP_NO_AUTH=1` bypasses OAuth for `/mcp` on those trusted local hosts only.
- **Portable backups:** `backupVault` stamps the active `embed_model`, and `restoreVault` preserves vectors when models match (enforcing 768 dims only on Vectorize) or automatically queues background re-embedding when moving between Cloudflare and a different local embedding model.

## Hybrid recall & Clef judging

Recall is hybrid:

- **Candidates:** Vectorize returns the 20 best eligible semantic matches (from 100 candidates), and FTS5 `bm25` returns the 20 best eligible keyword matches (words are stemmed, so "live" also finds "lives", and stopwords like "what" and "at" are ignored).
- **Scoring:** Each hit is scored by its cosine similarity (75%) and its keyword strength relative to the best keyword hit (25%), with an asymmetric penalty if agents have reported the memory `harmful` (4:1 against `helpful`; old memories are never decayed by age alone). Active status and recency only nudge near-ties, so a strongly matching *proposed* memory still outranks a weak *active* one. Superseded and rejected items are excluded unless requested.
- **Clef judging (agent recall):** MCP `recall` (or `complete=1`) sends a looser candidate set to `@cf/cloudflare/clef` — the 30 closest memories by meaning with no cutoff, plus the keyword hits, plus up to 10 cross-area 1-hop candidates sharing entity tags with the query or top hits — asking for each *"does this memory help answer the question?"* in one call.
  - Matches with probability ≥ 0.3 are returned, ranked by relevance (minus any harmful penalty) and diversified with **Maximal Marginal Relevance (MMR)** over cached embeddings so near-redundant hits don't crowd out distinct facts (`judged: true`).
  - On a real vault, Clef put the right memory first for 34 of 34 test questions (scoring alone: 30), including `"what laptop do I use?"` against a memory that only says `"MacBook"`, and returned nothing for questions the vault can't answer (scoring alone: 15 unrelated matches on 8 such questions), for ~1 second and ~$0.0014 per recall.
- **Fallbacks:** If Clef fails or takes over 8 seconds, recall falls back to the hybrid scoring above. Dashboard search always uses scoring. If Workers AI or Vectorize is unavailable (for example in local dev), writes still succeed and recall falls back to keyword-only (`mode: "keyword-only"`).

## MCP tools, resources & write quality check

- **Tools (14):** `get_operating_guide`, `recall`, `remember`, `propose_memory`, `log_session`, `bulk_remember`, `list_memories`, `get_history`, `report_outcome`, `set_memory_area`, `refresh_area_summary`, `forget`, `get_skill`, `propose_skill`.
- **Resources (2):** `memory://guide` (Operating Guide + approval mode + enabled skills catalog at the top + areas) and `memory://areas` (areas with descriptions, living summaries, and counts).
- **Prompts:** every active, enabled skill is also registered as an MCP Prompt (with an optional `context` argument) for clients with slash-command prompt pickers.

Notes on specific tools:
- `recall`, `remember`, `propose_memory`, and `list_memories` take an optional `area`, though agents don't need to pass it — the vault labels memories and infers a question's area automatically.
- `set_memory_area` and `refresh_area_summary` let agents re-file misfiled memories or refresh an area's living summary (and description) on request.
- `log_session` accepts rough session recaps (up to 16 KB, no write-time quality gate, secrets still rejected) for background digestion into a quiet `staged_candidates` table. Candidates promote to your Inbox (`proposed`) only when `explicit_user` with score ≥ 6, when seen ≥ 2 times across sessions (hash or cosine ≥ 0.85), or when Clef flags a contradiction against an active memory.
- **Skills** are stored separately from memories (never embedded, merged, or auto-activated): manage them in the **Skills** tab (paste `SKILL.md` or import/re-fetch from a GitHub/HTTPS URL). Enabled skills are cataloged at the top of `get_operating_guide` (and `memory://guide`) so agents check them before starting both personal and general tasks, loaded on demand via `get_skill(slug)` (or listed with no slug), and registered as MCP Prompts. Agent-proposed skills via `propose_skill` always wait in your **Inbox** for review, even in `auto` mode.

### Write-time quality check
Before `remember` or `propose_memory` stores new wording, Workers AI (`QUALITY_MODEL`, Llama 3.3 70B) checks whether it is worth keeping:
- Work logs (commits, deploys, test counts), temporary progress or to-dos, small talk, or wording a later reader couldn't place (bare pronoun subject, `"yesterday"` instead of a date) come back `not_stored` with the reason so the agent can save the lasting part instead.
- A memory opening with a bare pronoun and naming no one is turned away without calling the model.
- The vault never rewrites a memory itself (in testing, model rewrites fabricated dates).
- Dashboard writes, exact duplicates, and writes with `owner_requested: true` skip the check. If the model fails or takes over 8 seconds, the memory is stored as written. Rejections are logged as `quality_reject` without the content.
- Calibration: on a live vault of 158 memories it would have turned away 2 (a commit-and-version changelog and a commit-pinned audit summary), and turned away 9 of 10 typical bad agent writes while keeping all 4 good ones (~1.3 s added per write).

## Areas & living summaries

Each memory can belong to one **area**: a project or product (a repo, app, or website) or a part of your life (`career`, `running`, `home-network`). A memory with no area is **general** (who you are, your tools, how you like to work). Area maintenance runs automatically in the background.

### How a memory gets its area (in order)
1. The agent passed `area` (optional; it sticks).
2. It replaces a memory that had an area (it inherits it).
3. Its `source` names a repo (`cursor: repo my-app`) that is an area.
4. Otherwise a background job asks Workers AI (`AREA_MODEL`, Mistral Small 3.1) which area it belongs to. An answer naming an existing area is verified with a second yes/no check before it is applied. A new name counts toward creating that area.

**New areas** are created once 3 memories point to the same name (a repo name or model suggestion), and the model writes a one-line description. Generic names (`project`, `work`, `personal`) are refused, and suggestions containing an existing area's name (`my-app-blog`) become aliases. **Preferences** only join an existing area after a check that they apply only there, so general preferences never stop loading elsewhere. When unsure, a memory stays general.

### Area-aware recall budgets
A question's area is the area it names, or else the area of most of its top matches (3 of the top 5). When targeting a known area, recall also runs an area-scoped second pass for keyword and semantic candidates so out-of-area memories can't crowd out in-area hits.

Agent recall returns:
1. The search hits (Clef-judged, or hybrid-scored with a small bonus for the question's area).
2. The question's **whole area** while it has ≤ 20 memories and fits 1,500 tokens — otherwise that area's `preference` and `avoid` memories plus its background **living summary** (`area_summary`, generated automatically for areas with 5+ memories).
3. All **general** memories while ≤ 20 and 2,000 tokens — otherwise all general `preference` and `avoid` memories while ≤ 40 and 4,000 tokens (or past that, as many as fit, confirmed ones first and then newest, reported under `partial`).

Non-evergreen active `project` memories untouched past the configurable stale window (default 60 days, 0 = off; refreshed automatically on `helpful` outcome feedback) carry `stale: true`. The result's `complete` lists what was included in full. Area names and aliases are also searchable by keyword.

### Dashboard tabs
- **Inbox:** pending memory and skill approvals, active conflicts (*Keep this* / *Keep old* / *Not a conflict*), agent-flagged memories (*Dismiss flag*), and stale `project` memories (*Still current* / *Evergreen*), with dark mode and keyboard triage (`j`/`k`/`a`/`r`/`e`).
- **Memories:** pagination, inline replacement-chain **History**, clickable `#tag` chips, area chips (manual choices are never overwritten automatically), and an **Agent view** search toggle (`explain=1`) showing Clef judging, inferred area, `area_summary`, per-item inclusion reasons (`why` + token estimates), and total packed tokens.
- **Areas:** descriptions, aliases, living summaries (with Refresh), memory counts, rename/merge/remove, and Undo for recent labeling runs and merges.
- **Skills:** add, paste `SKILL.md`, import/re-fetch from a GitHub or HTTPS URL, edit, enable/disable, or delete.
- **Import & Backup:** bulk paste/import, undoable batches, download/restore backups, and forget exclusions.
- **Activity:** filterable audit log.
- **Settings & Guide:** **Vault Health (Doctor)** diagnostics with one-click repairs, configurable project staleness, retention settings, guide version history, and an inline diff against the latest default guide.

**Cost and tuning:** one model call per memory the rules can't place, plus one check when landing in an existing area (a few thousand Workers AI neurons for an initial ~100-memory run, then 1–2 calls per new memory). Model, prompts, and thresholds live in `src/helpers/areas.ts`. A smaller model (`llama-3.1-8b-instruct`) invented generic areas, and embedding similarity to area descriptions misfiled too often.

## Imports, deduplication & automatic merging

Imports (`bulk_remember`, `POST /api/bulk`, UI paste) go in under one undoable `batch_id`. Each item is checked in turn:
1. **Exact duplicates** (ignoring case and whitespace), **forgotten** items, and **secret-like** items are skipped.
2. Each item is embedded and compared against existing active, proposed, and superseded memories and earlier items in the same import:
   - **Near-duplicate (skipped):** cosine ≥ 0.93 *and* the same numbers, versions, IPs, dates, and negations.
   - **Similar (cosine ≥ 0.80):** linked via `similar_to` and stored `proposed` in review mode. In auto mode, stored `active` and — if Clef judges them contradictory — flagged (`may_conflict_with`) so agents resolve them via the guide's conflict rules. Without Clef every similar item is flagged; with Clef, a real import dropped from 16 flags to 1.
   - **Everything else:** stored `active`.

Thresholds live in `src/helpers/recall.ts` (calibrated on a live vault: rewordings scored 0.90–0.98; contradictions like `"1 Gbps"` vs `"2 Gbps"` scored 0.85–0.89; a changed date scored 0.99 — which is why number/negation changes always go to review). If Workers AI is unavailable, only exact duplicates are caught.

### Automatic merging of repeats
After each active write or import, a background job looks for the most similar other active memory of the same type and area (cosine ≥ 0.68) and asks Workers AI (`MERGE_MODEL`, Llama 3.3 70B) whether they repeat the same fact:
- If they do, it keeps the fuller one when that already covers everything, or writes one merged memory.
- A merge is refused if it drops a URL, number, name, or scope word (`public`, `only`, `never`, `no`) from either memory, or if a final verification pass finds anything missing or changed.
- As a second lock, any pair Clef judges contradicting (probability ≥ 0.5) is refused (`merge_refused`).
- Both originals stay in history (`superseded`), and **Recent automatic merges** in the dashboard provides an Undo button. Undoing an import also undoes any merge derived from it.
- Owner-confirmed, edited, or manually area-placed memories are never merged.
- Calibration: on 25 real vault pairs, Llama 3.3 70B merged 6 of 9 true repeats and 0 of 16 look-alikes (the smaller area model glued separate facts together).

## History retention

A daily Durable Object alarm removes history past its configured retention period in the dashboard's **Settings & Guide → History, Staleness & Search Index** section (`0` = keep forever; **Clean up now** runs immediately):
- **Superseded** memories: 365 days after replacement.
- **Rejected** memories and skills: 30 days (for rejected memories, the content hash is kept as an exclusion so the same text isn't re-imported).
- **Audit log** entries: 365 days.
- **Raw session dumps** (`sessions`): 60 days.
- **Staged session candidates** (`staged_candidates`): 21 days (hard-deleted with no exclusion, so recurring topics can re-enter later).

Active and proposed memories are never removed.

## Background jobs & durable indexing

- **Unified job queue:** `MemoryVault.alarm()` drains a `jobs` table (`index`, `area`, `merge`, `tag`, `session_digest`) with exponential backoff: queued index retries, background area labeling (10/run, max 5 attempts), repeat merge checks (5/run; waits until embedded and area-labeled, up to a day), cross-area entity tagging (10/run, excluding `OWNER_NAME`, once area labeling settles), session digests (3/run, once area labeling settles), living area summaries, and daily history cleanup.
- **Durable search indexing:** Every memory mutation queues an `index` job in the same SQLite transaction, attempts immediate Vectorize sync, and retries failures via alarm backoff (1 min doubling to 1 h). Embeddings are stored in SQLite with `embedded_hash` so stale or out-of-order embeddings are never used. Status changes reuse the stored embedding. **Rebuild search index** (`POST /api/reindex`, `?reembed=1` to recompute embeddings) re-sends everything from SQLite.
- **Async Vectorize ingestion:** Vectorize ingests asynchronously (observed 1–3+ min). Rows updated in the last 30 minutes or still queued for indexing are scored locally from their stored SQLite embedding instead of Vectorize, so new writes are semantically recallable immediately and stale vectors are ignored. In scoring mode, semantic hits below cosine 0.6 (`MIN_SEMANTIC_SIM`) are dropped; Clef judging has no cosine cutoff.
- **Metadata indexes:** `type`/`status` filtering is done in SQL rather than Vectorize filters. Metadata indexes were created for future use: `npx wrangler vectorize create-metadata-index frank-memory-index --propertyName=type --type=string` (and `status`).
- **Single-vault assumption:** Vectorize uses a single index without namespaces. Multi-vault support would add a Vectorize `namespace` per vault.
- **Secret detection:** Regex-based (`src/helpers/core.ts`) — a safety net, not a guarantee.

## HTTP API reference

All `/api/*` routes require Cloudflare Access identity (your browser session or an allowed `ACCESS_SERVICE_TOKENS` service token). `/health` and `/connect` are public.

- **Health & diagnostics:** `GET /health` · `GET /connect` · `GET /api/health` (`?strict=1`, includes active `backend: { vector, ai, judge }`) · `GET /api/doctor` · `POST /api/doctor/repair` · `POST /api/cleanup`
- **Guide & settings:** `GET/PUT /api/guide` · `GET /api/guide/default` · `GET /api/guide/versions/:version` · `GET/PUT /api/settings`
- **Memories:** `GET/POST /api/memories` (`?area=`, `general`, `?tag=`, `?conflicts=1`, `?flagged=1`, `?stale=1`) · `PATCH/DELETE /api/memories/:id` · `GET /api/memories/:id/history` · `POST /api/memories/:id/{approve,reject,forget,touch,evergreen,outcome,conflict}` (`approve?supersede_similar=1`) · `POST /api/memories/:id/area` · `GET /api/recall?q=` (`&area=`, `&complete=1`, `&explain=1`)
- **Sessions & staging:** `GET/POST /api/sessions` · `GET /api/staged` · `POST /api/staged/:id/promote`
- **Areas & merges:** `GET /api/areas` · `POST /api/areas/:name/{merge,summarize,unblock}` · `DELETE /api/areas/:name` · `POST /api/areas/undo-run` · `GET /api/merges` · `POST /api/merges/undo` (`{id}`)
- **Skills:** `GET/POST /api/skills` (`?status=`, `?enabled=1`) · `POST /api/skills/import-url` · `PATCH/DELETE /api/skills/:id` · `POST /api/skills/:id/{approve,reject}`
- **Imports, backups & audit:** `POST /api/bulk` · `GET /api/batches` · `POST /api/batches/:id/undo` · `GET /api/exclusions` · `DELETE /api/exclusions/:id` · `GET /api/audit` · `GET /api/export?format=md|json` · `GET /api/backup` (`?embeddings=0`) · `POST /api/restore?replace=1` · `POST /api/reindex?reembed=1`
- **OAuth:** `GET /api/oauth/grants` · `DELETE /api/oauth/grants/:id` · `GET /api/oauth/clients` · `DELETE /api/oauth/clients/:id`
