# frank-memory

One long-term memory for all your AI agents. Claude, ChatGPT, Cursor, Codex, and anything else that speaks MCP connect to the same vault, so what one agent learns about you and your projects, the next one can recall. You own it: it runs in your own Cloudflare account, you sign in with Cloudflare Access, and you can review, edit, export, back up, or delete every memory from a web dashboard.

- **For agents:** fourteen MCP tools (recall, remember, log_session, report_outcome, set_memory_area, refresh_area_summary, bulk import, history, forget, get_skill, propose_skill, …), two MCP resources (`memory://guide`, `memory://areas`), MCP Prompts for enabled skills, and an Operating Guide you control, which tells every agent when to recall, what's worth saving, and what never to save.
- **For you:** an approval queue (or auto mode), undoable imports, near-duplicate and conflict detection, secret rejection, full backup and restore, and per-app OAuth connections you can revoke.
- **Areas:** every memory is sorted into an area (a project, or a part of your life like "career" or "home network") automatically, in the background. Agents get the area their question is about, plus everything general about you, instead of the whole vault or a handful of search hits. See [Areas](#areas).
- **Cost:** personal use should fit within Cloudflare's free tiers (Workers, SQLite Durable Objects, Vectorize, Workers AI, KV, and Access for up to 50 users). Check current limits for your account.

The design follows [Notion's agent memory setup](https://developers.notion.com/prompts/setup), as a self-hosted vault. Quick start: [Setup](#setup), then give each agent `https://<your-host>/connect`.

## How it works

It runs on Cloudflare:

- **OAuth 2.1** (`@cloudflare/workers-oauth-provider`, state in KV `OAUTH_KV`) protects `/mcp`: every app gets its own revocable tokens.
- **Cloudflare Access** is the only way into the UI at `/`, JSON at `/api/*`, and the app-approval page. There is no shared vault password or static token.
- **Worker** (TypeScript) handles routing; the UI at `/`, JSON at `/api/*`, and MCP at `/mcp`.
- **Durable Object** `MemoryVault` (SQLite backend) is one vault (`getByName("personal")`). It holds memories, an FTS5 index, skills, the Operating Guide and its history, settings, exclusions, import batches, and an audit log.
- **Vectorize** `frank-memory-index` (768 dims, cosine) plus **Workers AI** `@cf/baai/bge-base-en-v1.5` provide embeddings.
- **Workers AI** `@cf/mistralai/mistral-small-3.1-24b-instruct` sorts memories into areas and extracts 0–4 concrete cross-area entity tags (tools, devices, services, people, projects) in the background (see [Areas](#areas)).
- **Workers AI** `@cf/cloudflare/clef`, a decision model that returns probabilities instead of text, judges which memories answer an agent's recall and whether similar memories contradict each other.
- **Workers AI** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` merges memories that repeat the same fact, in the background (see [Imports and duplicates](#imports-and-duplicates)).
- **MCP**: a stateless Streamable HTTP server via the Agents SDK `createMcpHandler` (`agents/mcp/server`, MCP SDK v2 `@modelcontextprotocol/server`).

Recall is hybrid. Vectorize returns the 20 best eligible semantic matches (from 100 candidates), and FTS5 bm25 returns the 20 best eligible keyword matches (words are stemmed, so "live" also finds "lives", and stopwords like "what" and "at" are ignored). Each hit is scored by its actual cosine similarity (75%) and its keyword strength relative to the best keyword hit (25%), with an asymmetric penalty if agents have reported the memory `harmful` (4:1 against `helpful`; old memories are never decayed by age alone). Active status and recency only nudge near-ties, so a strongly matching *proposed* memory still outranks a weak *active* one. Superseded and rejected items are excluded unless you ask for them. **Agent recall** (MCP `recall`, or `complete=1`) then has Workers AI's decision model Clef (`@cf/cloudflare/clef`) judge a looser candidate set, the 30 closest memories by meaning with no cutoff plus the keyword hits and up to 10 cross-area 1-hop candidates sharing entity tags with the query or top hits, asking for each "does this memory help answer the question?" in one call. Matches it gives at least 0.3 are returned, ranked by that probability (`relevance`, minus any harmful penalty) and diversified with **Maximal Marginal Relevance (MMR)** over cached embeddings so near-redundant hits don't crowd out distinct facts; the result says `judged: true`. On a real vault this put the right memory first for 34 of 34 test questions (scoring alone: 30), including "what laptop do I use?" against a memory that only says "MacBook", and returned nothing for questions the vault can't answer (scoring alone: 15 unrelated matches on 8 such questions), for about a second and $0.0014 per recall. If Clef fails or takes over 8 seconds, recall uses the scoring above. Dashboard search always uses the scoring. **If Workers AI or Vectorize is unavailable (for example in local dev), writes still succeed and recall falls back to keyword-only** (`mode: "keyword-only"`).

Agent recall (the MCP `recall` tool) adds whole areas to the search hits: matches in the question's area rank higher, and the results also include that area's memories and all general memories in full while they fit a budget. See [Areas](#areas). The dashboard search box only searches.

## MCP tools & resources
Tools: `get_operating_guide`, `recall`, `remember`, `propose_memory`, `log_session`, `bulk_remember`, `list_memories`, `get_history`, `report_outcome`, `set_memory_area`, `refresh_area_summary`, `forget`, `get_skill`, `propose_skill`.
Resources: `memory://guide` (Operating Guide + mode + areas + enabled skills) and `memory://areas` (areas with descriptions, living summaries, and counts).
Prompts: every active, enabled skill is also registered as an MCP Prompt (with an optional `context` argument) for clients with slash-command prompt pickers.

`recall`, `remember`, `propose_memory` and `list_memories` take an optional `area`. Agents don't need it: the vault labels memories itself and works out a question's area. `set_memory_area` and `refresh_area_summary` let agents re-file misfiled memories or refresh an area's living summary (and description) when you ask. `log_session` accepts rough session recaps (up to 16 KB, no write-time quality gate, secrets still rejected) for background digestion into a quiet `staged_candidates` table; candidates promote to your Inbox (`proposed`) only when `explicit_user` with score ≥ 6, when seen ≥ 2 times across sessions (hash or cosine ≥ 0.85), or when Clef flags a contradiction against an active memory. `get_operating_guide` ends with the vault's list of areas and enabled skills. **Skills** are stored separately from memories (never embedded, merged, or auto-activated): manage them in the **Skills** tab (paste `SKILL.md` or import from a GitHub URL), while agent-proposed skills via `propose_skill` always wait in your **Inbox** for review even in `auto` mode.

**Quality check on agent writes.** Before `remember` or `propose_memory` stores new wording, Workers AI (`QUALITY_MODEL`, Llama 3.3 70B) asks whether it is worth keeping. A memory that is mainly a log of work just done (commits, deploys, test counts), temporary progress or a to-do, small talk, or wording a later reader couldn't place (a bare pronoun as the subject, "yesterday" instead of a date) comes back `not_stored` with the reason, so the agent can save the lasting part instead. A memory that opens with a pronoun and names no one is turned away without asking the model. The vault never rewrites a memory itself: in testing, the model's rewrites made up dates. Your own dashboard writes, exact duplicates, and writes with `owner_requested: true` (you asked for that exact memory) skip the check, and if the model fails or takes over 8 seconds the memory is stored as written. Rejections are logged as `quality_reject`, without the content. On the live vault (158 memories) it would have turned away 2 (a commit-and-version changelog and an audit summary pinned to a commit), and it turned away 9 of 10 typical bad agent writes while keeping all 4 good ones, adding about 1.3 seconds to a write. The `remember` description also shows agents good and bad examples.

## Areas
Each memory can belong to one **area**: a project or product (a repo, an app, a website) or a part of your life ("career", "running", "home network"). A memory with no area is **general**: who you are, your tools, how you like to work. Nobody has to maintain areas; it all happens in the background.

**How a memory gets its area**, in order:
1. The agent passed `area` (optional; it sticks).
2. It replaces a memory that had an area (it inherits it).
3. Its `source` names a repo (`cursor: repo my-app`) that is an area.
4. Otherwise a background job (on the Durable Object alarm) asks Workers AI (`AREA_MODEL`, Mistral Small 3.1) which area it is about. An answer naming an existing area is checked with a second yes/no question before it is used. A new name counts toward creating that area.

**New areas** are created once 3 memories point to the same name (a repo name or the model's suggestion), and the model writes a one-line description. Generic names ("project", "work", "personal") are refused, and suggestions that contain an area's name (`my-app-blog`) become aliases. **Preferences** only join an existing area, after a check that they apply only there, because a general preference filed under one project would stop loading elsewhere. When unsure, a memory stays general.

**Recall:** a question's area is the area it names, or else the area of most of its top matches (3 of the top 5). When the question targets a known area, recall also runs an area-scoped second pass for keyword and semantic candidates so out-of-area memories can't crowd out in-area hits. When Clef judges the matches, it ranks them by how well they answer; on the scoring fallback, matches in the question's area get a small ranking bonus. Nothing is hidden either way. Agent recall returns the search hits, then the question's whole area while it is 20 memories or fewer and fits 1,500 tokens (otherwise that area's `preference` and `avoid` anti-pattern memories plus its background **living summary** `area_summary`, generated automatically for areas with 5+ memories), then all general memories while they are 20 or fewer and fit 2,000 tokens (otherwise all general `preference` and `avoid` memories while they are 40 or fewer and fit 4,000 tokens, or, past that, as many as fit, confirmed ones first and then the newest, which the result reports under `partial`; the rest by search). Non-evergreen active `project` memories untouched past the configurable stale window (default 60 days, 0 = off; refreshed automatically on `helpful` outcome feedback) carry `stale: true`. The result's `complete` lists what was included in full. Area names and aliases are also searchable by keyword.

**In the dashboard:** organized into tabs (**Inbox**, **Memories**, **Areas**, **Skills**, **Import & Backup**, **Activity**, **Settings & Guide**) with dark mode and keyboard triage (`j`/`k`/`a`/`r`/`e`) on the Inbox. **Inbox** brings together pending memory and skill approvals, active conflicts (Keep this / Keep old / Not a conflict), agent-flagged memories (**Flagged by agents** with Dismiss flag), and stale `project` memories (Still current / Evergreen). **Memories** adds pagination, inline replacement-chain **History**, clickable `#tag` chips (filtering by cross-area entity tag), and an **Agent view** search toggle (`explain=1`) to preview Clef judging, inferred area, `area_summary`, per-item inclusion reasons (`why` + token estimates, including `tag` matches), and total packed tokens. Every memory shows its area as a chip; click it to choose an area, "general", or a new name, and your choice is never changed automatically. **Areas** lists each area with its description, aliases, living summary (with Refresh), and memory count, plus rename/merge/remove and Undo for recent labeling runs and merges. **Skills** lets you add, paste (`SKILL.md`), import/re-fetch from a GitHub or HTTPS URL, edit, enable/disable, or delete reusable skills. **Import & Backup** also lets you view and remove forget exclusions; **Activity** shows the filterable audit log; **Settings & Guide** includes **Vault Health (Doctor)** diagnostics with one-click repairs, configurable project staleness, guide version history, and an inline diff against the latest default guide.

**Cost and tuning:** one model call per memory the rules can't place, plus one for the check when it lands in an existing area, so a few thousand Workers AI neurons for an initial run over about 100 memories, then a call or two per new memory. The model, prompts and thresholds are in `src/helpers/areas.ts`. They were chosen by testing on a real vault, where a smaller model (`llama-3.1-8b-instruct`) invented generic areas and embedding similarity to area descriptions put memories into the wrong area too often to use.

## Approval mode
- `review` (default): agent writes are stored as `proposed` and wait in the UI queue.
- `auto`: agent writes are stored as `active`, including superseding writes (the old memory becomes `superseded` history). `propose_memory` still queues for review.
- In review mode superseding writes stay `proposed`. In both modes, secret-looking content is rejected and **not stored**.

## History retention
A daily Durable Object alarm removes history past its retention period, set in the dashboard's **History** section (0 = keep forever):
- **Superseded** memories: 365 days after they were replaced.
- **Rejected** memories and skills: 30 days. For rejected memories, the content hash is kept as an exclusion so the same text isn't re-imported.
- **Audit log** entries: 365 days.
- **Raw session dumps** (`sessions`): 60 days.
- **Staged session candidates** (`staged_candidates`): 21 days (hard-deleted with no exclusion, so recurring topics can re-enter later).

Active and proposed memories are never removed. **Clean up now** runs it immediately.

## Backup and restore
**Download backup** (dashboard, or `GET /api/backup`) saves the whole vault as one JSON file: every memory, including rejected and superseded ones, with its id, timestamps, replacement links, import batch, area, entity tags, and embedding; the areas with their descriptions and aliases; skills; forget exclusions; import batches; the guide and its version history; settings; and the audit log. `?embeddings=0` leaves embeddings out (smaller file; they are recomputed on restore). **Export MD/JSON** is a readable copy, not a backup.

**Restore from file** (`POST /api/restore`) fills an empty vault in one transaction: either all of it is restored or nothing changes. A vault that already has owner data (memories, skills, sessions, areas, or anything else restore would delete other than derived index rows and logs) is only replaced with `?replace=1` (the dashboard asks first). Content hashes are recomputed; an embedding is kept only if it matches the content and the current embedding model, otherwise that memory is re-embedded. Vectorize is rebuilt in the background through the index queue. OAuth grants live in KV and are not in the backup, so reconnect apps after restoring to a new deployment.

Keep backups outside Cloudflare. `scripts/backup.sh` downloads one with an Access service token (setup step 4 above) and checks it is complete: `FM_URL=… CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… scripts/backup.sh ~/backups`. Cloudflare's 30-day SQLite point-in-time recovery is a second line of defense, but it doesn't cover Vectorize or the OAuth KV.

### Automated off-Cloudflare backups
A scheduled GitHub Actions workflow does this for you daily: `.github/workflows/backup.yml` downloads a full backup with `scripts/backup.sh`, compresses it (or encrypts it with `BACKUP_PASSPHRASE` if you set that secret), verifies via the GitHub API that `BACKUP_REPO` is private and separate, pushes it with `scripts/push-backup.sh`, and removes files past the retention window. Backups are never uploaded as workflow artifacts. The workflow is gated on a repository variable `BACKUP_ENABLED=true`, so forks and unconfigured repos skip quietly, while an enabled repo fails loudly if any required secret is missing.

To enable it:
1. Create a **private** repository for the backups, e.g. `your-user/frank-memory-backups` (never public; it holds the entire vault).
2. Create a fine-grained PAT scoped to *only* that repository with **Contents: Read and write** (and **Metadata: Read-only**, which GitHub includes automatically).
3. In this repository, under **Settings → Secrets and variables → Actions → Secrets**, add:

   | Secret | |
   |---|---|
   | `FM_URL` | Vault origin, e.g. `https://memory.example.com` |
   | `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | Access service token for `/api/*` (setup step 4 above) |
   | `BACKUP_REPO` | `your-user/frank-memory-backups` |
   | `BACKUP_REPO_TOKEN` | The fine-grained PAT from step 2 |
   | `BACKUP_PASSPHRASE` (optional, recommended) | If set, backups are encrypted with `openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt` before upload |

4. Under **Settings → Secrets and variables → Actions → Variables**, set `BACKUP_ENABLED` to `true` (and optionally `BACKUP_RETENTION_DAYS`, default 30, minimum 1).
5. Run **Actions → Off-Cloudflare backup → Run workflow** once to verify the first backup lands.

Note: pruning removes old files from the repository's working tree, but git history in `BACKUP_REPO` retains older commits — another good reason to set `BACKUP_PASSPHRASE`.

To restore on a new machine, download the file from `BACKUP_REPO`, then decrypt or decompress it before using **Restore from file** (or `POST /api/restore`):

```bash
# gzip (default):
gunzip -c frank-memory-backup-<timestamp>.json.gz > frank-memory-backup-<timestamp>.json

# encrypted (if you set BACKUP_PASSPHRASE):
export BACKUP_PASSPHRASE='…'
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE \
  -in frank-memory-backup-<timestamp>.json.enc -out frank-memory-backup-<timestamp>.json
```

## Imports and duplicates
Imports (`bulk_remember`, `POST /api/bulk`, UI paste) go in under one undoable `batch_id`. Importing the same memories from several agents is expected, so each item is checked in turn:
1. **Exact duplicates** (ignoring case and whitespace), **forgotten** items, and **secret-like** items are skipped.
2. Each item is embedded and compared with existing active, proposed, and superseded memories, and with earlier items in the same import:
   - **Near-duplicate:** skipped. This needs cosine ≥ 0.93 *and* the same numbers, versions, IPs, dates, and negations.
   - **Similar:** cosine ≥ 0.80. These may be an update or a contradiction, so they're linked (`similar_to`) and stored `proposed` in review mode. In auto mode they're stored `active` and, if Clef finds that the two contradict each other (a different date, number, name or choice), flagged: `recall` shows `may_conflict_with` while both are active, and agents settle it with the guide's conflict rules. Without Clef every similar item is flagged; with it, a real import went from 16 flags to 1. The review queue shows both memories, with **Approve**, **Approve & replace old** (the old one becomes superseded), or **Reject**.
   - **Everything else:** stored `active`.

The thresholds are in `src/helpers/recall.ts`. They were calibrated on the live vault: rewordings scored 0.90–0.98; contradictions such as "1 Gbps" vs "2 Gbps" scored 0.85–0.89; a changed date scored 0.99. That last case is why number and negation changes always go to review. If Workers AI is unavailable, only exact duplicates are caught, and the result says so.

**Merging repeats.** Agents often save the same fact in different words (one says "Systems Analyst 2023–2026", another adds the exact dates). After each active write or import, a background job (on the alarm) looks for the most similar other active memory of the same type and area (cosine ≥ 0.68) and asks Workers AI (`MERGE_MODEL`, Llama 3.3 70B) whether the two repeat the same fact. If they do, it keeps the fuller one as it is when that already holds everything, or writes one merged memory. A merge is refused when the merged text drops a URL, number, name or scope word ("public", "only", "never", "no") from either memory, or when a final check, which has to list anything missing or changed, finds something. Pairs that disagree (a different date or amount) and pairs of separate rules or decisions are never merged; as a second lock, a pair Clef judges contradicting (probability ≥ 0.5) is refused even if the merge model says yes, and the refusal is logged as `merge_refused`. Both originals stay in history (superseded), and **Recent automatic merges** in the dashboard lists each merge with an Undo button. Undoing an import also removes any memory merged from it and brings back what it was merged with. Memories you confirmed, edited, or placed in an area yourself are never merged. Tested on 25 pairs from a real vault, it merged 6 of 9 true repeats and none of 16 look-alikes (two mesh nodes, a router and its DNS setting, two decisions from the same code review, a hard job filter and a softer preference, a public writing rule and a job-application one); missed repeats simply stay as they are. The smaller area model glued separate facts together.

## Setup

```bash
npm install
npx wrangler login
npx wrangler vectorize create frank-memory-index --dimensions=768 --metric=cosine
npx wrangler kv namespace create OAUTH_KV  # replace the id in wrangler.jsonc with the one it prints
npx wrangler deploy                         # then set up Cloudflare Access (below); until then the UI refuses to serve
```

Per-deployment settings are **Worker secrets**, so nothing personal is committed:

| Secret | |
|---|---|
| `PUBLIC_URL` | Canonical origin, e.g. `https://memory.example.com`. It's the OAuth issuer and MCP resource id, and the only host `/mcp` accepts. If unset, each request's own origin is used. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_ALLOWED_EMAILS` | Required. Cloudflare Access sign-in (below). |
| `ACCESS_SERVICE_TOKENS` | Optional. Client IDs of Access service tokens that scripts (such as `scripts/backup.sh`) may use on `/api/*` (comma list). A service token can call the API but can't approve apps or open the dashboard. |
| `OWNER_NAME` | Your name as agents and the approval page show it ("Sam's memory vault"). Defaults to "the vault owner". The default Operating Guide uses it only when a new vault is created; after that, edit the guide in the UI. When a deploy ships a newer default guide, `get_operating_guide` tells agents to mention it and the dashboard points to **Load latest default**, until you save a guide from the dashboard. |
| `MCP_ALLOWED_HOSTNAMES` | Optional extra hostnames for `/mcp` (comma list). |

**Custom domain:** run `npx wrangler deploy --domain memory.example.com` once, or add it in the dashboard: Worker → Settings → Domains & Routes. Then run `npx wrangler secret put PUBLIC_URL` with `https://memory.example.com`. `wrangler.jsonc` turns off `workers.dev` and preview URLs, so the Worker is reachable only on your domain. To deploy on `workers.dev` instead, set `"workers_dev": true` and skip `PUBLIC_URL`.

### Sign-in (Cloudflare Access)
The UI, `/api/*`, and the OAuth approval page sit behind Access, so you sign in with Google, GitHub, or an emailed code. The Worker verifies the Access JWT itself (signature, issuer, audience, expiry, allowed email or service token), so requests that skip Access, for example via `workers.dev`, are refused. Without the Access secrets, the Worker serves only `/mcp`, OAuth metadata, `/health` and `/connect`. Setup:
1. Zero Trust → Access → Applications → **Add** → **Self-hosted**. Name it `frank-memory`, and set the domain to your custom domain with no path. Add a policy: **Allow** → Emails → your email.
2. Add a second self-hosted application for the agent endpoints, with a **Bypass** → Everyone policy. Its paths are `mcp`, `token`, `register`, `.well-known`, `health`, and `connect`. `/mcp` stays protected by OAuth in the Worker; the others hold no vault content.
3. Copy the first app's **Application Audience (AUD) tag**, then set the secrets: `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`), `ACCESS_AUD`, and `ACCESS_ALLOWED_EMAILS` (your email).
4. Optional, for scripts: Zero Trust → Access → **Service credentials** → create a service token. On the first app, add a **Service Auth** policy that includes it, and put its client ID in `ACCESS_SERVICE_TOKENS`.

**Sign out** in the dashboard ends the Access session (`/cdn-cgi/access/logout`).

### Local dev
```bash
cp .dev.vars.example .dev.vars   # set DEV_OWNER_EMAIL
npm run dev                      # http://localhost:8787, signed in as DEV_OWNER_EMAIL
```
Access can't sit in front of localhost, so `DEV_OWNER_EMAIL` signs localhost requests in as the owner. It only applies to requests addressed to `localhost`/`127.0.0.1`, and is ignored when `PUBLIC_URL` names a real domain, so it can't open a deployed vault. Don't set it as a Worker secret.
Vectorize is not supported locally, so recall runs keyword-only unless you set `"remote": true` on the `vectorize` binding. Workers AI runs remotely when wrangler is logged in, so bulk-import duplicate detection works locally.

### Seeding
Import a file from the dashboard's paste box, through an agent's `bulk_remember`, or from a script with an Access service token:
```bash
printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  curl -X POST "https://memory.example.com/api/bulk" -H @- -H 'content-type: application/json' \
    --data "$(python3 -c 'import json,sys;print(json.dumps({"text":open(sys.argv[1]).read(),"source":"chatgpt-export"}))' memories.md)"
```
Accepted formats: markdown or plain text in `text` (split on `---`, blank-line paragraphs, or bullet lines), or `items`: a list of strings or `{content,type?,source?,source_date?}` objects.

## Connecting MCP clients

**Quickest:** give the agent `https://memory.example.com/connect` and ask it to follow the instructions there. That page is plain markdown written for agents. It covers connecting the MCP server in its app, saving standing instructions, and importing the app's saved memories (the guide points agents back there for reruns). It holds no vault content, and connecting still needs you to sign in and approve on the OAuth page. With Cloudflare Access, add `connect` to the bypass app so agents can read it.

Endpoint: **`https://memory.example.com/mcp`** (Streamable HTTP).

Apps authenticate with **OAuth 2.1 + PKCE**. Paste the URL into the client, then sign in and approve. Clients discover everything automatically from the 401 `WWW-Authenticate` header → `/.well-known/oauth-protected-resource/mcp` → `/.well-known/oauth-authorization-server`. They register with dynamic client registration (`/register`) or a Client ID Metadata Document, and then use `/authorize` and `/token` with S256 PKCE. Access tokens last 1 hour; refresh tokens last 90 days.
The **approval page** names the client and the host its tokens are sent to. You're signed in through Access, so you just click Approve or Deny. There is no static token: a client that can't do OAuth can use `npx mcp-remote` (below).

Memories written over OAuth are tagged with the client's name: the `source` becomes `"<source> (via Claude)"` and the audit actor becomes `mcp:Claude`. Grants, denials, and revocations are recorded in the audit log. **Connected apps** in the UI lists OAuth grants and lets you revoke them.

### Claude (claude.ai / Claude Desktop)
Settings → **Connectors** → **Add custom connector** → Name `frank-memory`, URL `https://memory.example.com/mcp` → **Add** → **Connect**. A browser tab opens the frank-memory approval page (sign in through Access if asked), then click **Approve**. Leave OAuth client ID/secret blank; Claude registers itself. Custom connectors added on claude.ai also show up in Claude Desktop.

### Claude Code
```bash
claude mcp add --transport http --scope user frank-memory https://memory.example.com/mcp
```
Then run `/mcp` inside Claude Code → select **frank-memory** → **Authenticate** → approve in the browser.

### OpenAI Codex (CLI, IDE extension, ChatGPT desktop app share `~/.codex/config.toml`)
```toml
[mcp_servers.frank-memory]
url = "https://memory.example.com/mcp"
```
then:
```bash
codex mcp login frank-memory      # opens the browser → approve
codex mcp list                    # should show frank-memory as authenticated
```
Or run `codex mcp add frank-memory --url https://memory.example.com/mcp` followed by `codex mcp login frank-memory`. Codex uses the CIMD client `https://chatgpt.com/oauth/codex/client.json` (shown as "Codex", verified domain chatgpt.com) or falls back to DCR. Loopback callbacks with variable ports are accepted. In the IDE extension or ChatGPT desktop app, go to MCP servers → Add server → Streamable HTTP → URL → **Authenticate**.

### Cursor (`~/.cursor/mcp.json`)
OAuth: `{ "mcpServers": { "frank-memory": { "url": "https://memory.example.com/mcp" } } }`. Cursor shows a "Needs login" button that runs the OAuth flow.

### Other clients (Muse, MCP Inspector, mcp-remote, …)
Any client that implements the MCP authorization spec should work with just the URL. For clients that only support stdio, or only a fixed header, use `npx mcp-remote https://memory.example.com/mcp`, which does the OAuth flow in a browser.

**ChatGPT (web):** custom MCP connectors depend on the ChatGPT plan and developer mode.

### Verifying OAuth
Connect an app (for example `claude mcp add …` then `/mcp` → Authenticate), check its tools work, then revoke it under **Connected apps** and confirm it's asked to sign in again.

## HTTP API (Access identity: you, or an allowed service token)
`GET /api/health` (`?strict=1`) · `GET/PUT /api/guide` · `GET /api/guide/default` · `GET /api/guide/versions/:version` · `GET/PUT /api/settings` · `GET /api/doctor` · `POST /api/doctor/repair` · `POST /api/cleanup` · `GET/POST /api/memories` (`?area=`, `general` for no area, `?tag=`, `?conflicts=1`, `?flagged=1`, `?stale=1`) · `PATCH/DELETE /api/memories/:id` · `GET /api/memories/:id/history` · `POST /api/memories/:id/{approve,reject,forget,touch,evergreen,outcome,conflict}` (`approve?supersede_similar=1` replaces the similar memory) · `POST /api/memories/:id/area` · `GET/POST /api/sessions` · `GET /api/staged` · `POST /api/staged/:id/promote` · `GET /api/recall?q=` (`&area=`, `&complete=1` for agent-style results, `&explain=1` for score/token breakdown) · `GET /api/areas` · `POST /api/areas/:name/{merge,summarize,unblock}` · `DELETE /api/areas/:name` · `POST /api/areas/undo-run` · `GET /api/merges` · `POST /api/merges/undo` (`{id}`) · `GET/POST /api/skills` (`?status=`, `?enabled=1`) · `POST /api/skills/import-url` · `PATCH/DELETE /api/skills/:id` · `POST /api/skills/:id/{approve,reject}` · `POST /api/bulk` · `GET /api/batches` · `POST /api/batches/:id/undo` · `GET /api/exclusions` · `DELETE /api/exclusions/:id` · `GET /api/audit` · `GET /api/export?format=md|json` · `GET /api/backup` · `POST /api/restore?replace=1` · `POST /api/reindex?reembed=1` · `GET /api/oauth/grants` · `DELETE /api/oauth/grants/:id` · `GET /api/oauth/clients` · `DELETE /api/oauth/clients/:id` · `GET /health` and `GET /connect` (public).

## Scripts
`npm run dev` · `npm run deploy` · `npm run deploy:dry` · `npm run typecheck` · `npm test` (includes `test/stress.test.ts`, which grows one vault to ~840 memories through MCP and checks imports, background labeling and merging costs, recall budgets and restore step by step; run it alone with `npm run test:stress`) · `scripts/fm.mjs` (thin zero-dep `--json` CLI for `recall`, `remember`, `session -`, `doctor` using `FM_URL` + Access service token) · `scripts/claude-session-hook.sh` (optional async, fail-open Claude Code `SessionEnd` hook piping stripped transcripts to `fm session -`) · `scripts/backup.sh` (download a verified backup with an Access service token; `FM_INCLUDE_EMBEDDINGS=0` omits embeddings) · `scripts/push-backup.sh` (verify privacy, push a backup file to a private repo, and prune old backups) · `scripts/prune-backups.sh` (delete backup files past a retention window in a backup directory) · `scripts/doctor.sh`

## Notes / future
- `MemoryVault.alarm()` works through a unified `jobs` table (`index`, `area`, `merge`, `tag`, `session_digest`) with exponential backoff: retrying queued index jobs, background area labeling (10 per run, max 5 attempts), repeat merge checks (5 per run; each waits until embedded and area-labeled, up to a day), cross-area entity tagging (10 per run, excluding `OWNER_NAME`, once area labeling settles), session digest (3 per run, once area labeling settles), living area summaries, and the daily history cleanup.
- Search indexing is durable. Every change to a memory queues an `index` job in `jobs` in the same step; the write then tries to index it right away, and the alarm retries failures with backoff (1 min doubling to 1 h). Each memory keeps its embedding in SQLite with `embedded_hash`, the content hash it was made from, so a stale or out-of-order embedding is never used as current. Status changes reuse the stored embedding. "Rebuild search index" in the dashboard (`POST /api/reindex`, `?reembed=1` to recompute embeddings) re-sends every memory from SQLite.
- Vectorize ingests asynchronously (observed 1–3+ min before `vectorCount` moves). Rows updated in the last 30 min, or still queued for indexing, are scored from their stored embedding instead of Vectorize, so new writes are semantically recallable immediately and stale vectors are ignored. In scoring (dashboard search, and agent recall when Clef is unavailable), semantic hits below cosine 0.6 (`MIN_SEMANTIC_SIM`) are dropped; when Clef judges agent recall there is no cutoff, because Clef decides what is relevant.
- type/status filtering is done in SQL, not by a Vectorize filter. Metadata indexes for `type` and `status` were created anyway for future use: `npx wrangler vectorize create-metadata-index frank-memory-index --propertyName=type --type=string` (and the same for `status`).
- Vectorize has a single index with no namespace, so it assumes one vault. For multiple vaults, add a Vectorize `namespace` per vault name.
- Secret detection is regex-based (`src/helpers/core.ts`), so it is a safety net, not a guarantee.

## License
[MIT](LICENSE)
