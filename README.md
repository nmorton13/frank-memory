# Frank (File Repository for Archival Network Knowledge)

One self-hosted, long-term memory and skills vault for all your AI agents. Claude, ChatGPT, Cursor, Codex, Antigravity, and anything else that speaks MCP connect to the same vault — so what one agent learns about you and your projects, and the reusable skills you curate, every other agent can use.

You own it: run it **in your own Cloudflare account** behind Cloudflare Access, or **100% locally** with SQLite vector search and local models (Ollama, LM Studio, `llama-server`, or any OpenAI-compatible server) — with the same web dashboard to review, edit, export, back up, or delete everything.

- **For agents:** 14 MCP tools (`recall`, `remember`, `propose_memory`, `log_session`, `bulk_remember`, `forget`, `get_skill`, `propose_skill`, …), MCP resources (`memory://guide`, `memory://areas`), MCP Prompts for enabled skills, and an Operating Guide you control.
- **Shared skills across agents:** curate `SKILL.md` playbooks once (paste, import/re-fetch from GitHub or HTTPS, or review agent-proposed skills via `propose_skill`). Enabled skills surface at the top of `get_operating_guide`, load on demand via `get_skill`, and register as MCP Prompts for slash-command pickers.
- **For you:** an approval queue (or auto mode), undoable imports, near-duplicate and conflict detection, secret rejection, full backup/restore (portable between Cloudflare and local), and revocable per-app OAuth 2.1 connections.
- **Automatic organization:** hybrid semantic + keyword search judged by Workers AI (Clef) or a local reranker/LLM, with background area labeling, living area summaries, cross-area entity tags, and safe repeat merging.
- **Cost:** personal cloud use fits within Cloudflare's free tiers (Workers, SQLite Durable Objects, Vectorize, Workers AI, KV, and Access for up to 50 users), or run it completely free and offline on your own machine.

Originally inspired by [Notion's agent memory setup](https://developers.notion.com/prompts/setup), built as a self-hosted vault you fully own and can run on Cloudflare or locally. For deep internals (models, recall scoring, local backends, skills, areas, thresholds, background jobs, and the full HTTP API), see [ARCHITECTURE.md](ARCHITECTURE.md).

## Agent prompt

```text
Help me install and configure Frank from https://github.com/nmorton13/frank.
Walk me through choosing between local and Cloudflare deployment,
configure my AI clients, and verify that memory works across them.
```

![Frank dashboard — Inbox showing pending memory and skill approvals](assets/dashboard-inbox.png)

<details>
<summary>More screenshots: Memories &amp; Skills tabs</summary>

![Frank dashboard — Memories tab with hybrid search, areas, and tags](assets/dashboard-memories.png)

![Frank dashboard — Skills tab with reusable SKILL.md playbooks](assets/dashboard-skills.png)

</details>

## Setup

Choose either **Cloudflare** (accessible from anywhere, including web apps like ChatGPT and claude.ai) or **[100% local mode](#option-b-100-local-mode-no-cloudflare-account)** (offline on your own machine, or private across your devices via Tailscale Serve).

### Option A: Cloudflare (recommended for cloud + local agents)

Requires Node.js, a Cloudflare account (free tier is enough for personal use), and a domain on Cloudflare for Cloudflare Access sign-in. Clone the repo and deploy it to your own Cloudflare account:

```bash
git clone https://github.com/nmorton13/frank.git
cd frank
npm install
npx wrangler login

# Create the Vectorize index (matches index_name in wrangler.jsonc; edit wrangler.jsonc if you pick a different name)
npx wrangler vectorize create frank-memory-index --dimensions=768 --metric=cosine

# Create the OAuth KV namespace and paste its printed id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV

# Deploy to your custom domain (or attach one later under Worker → Settings → Domains & Routes)
npx wrangler deploy --domain memory.example.com
```

### 1. Sign-in (Cloudflare Access)

The UI (`/`), JSON API (`/api/*`), and OAuth approval page sit behind Cloudflare Access (Google, GitHub, or emailed code). The Worker verifies the Access JWT itself and refuses unauthenticated requests.

1. Zero Trust → Access → Applications → **Add** → **Self-hosted**. Name it `frank-memory`, set the domain to your custom domain with no path, and add an **Allow** policy for your email.
2. Add a second self-hosted application with a **Bypass** → Everyone policy for the agent/public paths (add one public hostname per path on the same app): `mcp`, `token`, `register`, `.well-known`, `health`, and `connect`. (`/mcp` stays protected by OAuth in the Worker; the others hold no vault content.)
3. Copy the first app's **Application Audience (AUD) tag** and your team domain (`https://<team>.cloudflareaccess.com`) for the secrets below.
4. *(Optional, for scripts)* Zero Trust → Access → **Service credentials** → create a service token, add a **Service Auth** policy for it on the first app, and keep its Client ID for `ACCESS_SERVICE_TOKENS`.

### 2. Worker secrets

Per-deployment settings are stored as **Worker secrets** (`npx wrangler secret put <NAME>`), so nothing personal is committed:

| Secret | Required | Description |
|---|---|---|
| `PUBLIC_URL` | Recommended | Canonical origin, e.g. `https://memory.example.com`. OAuth issuer, MCP resource id, and the only host `/mcp` accepts. |
| `ACCESS_TEAM_DOMAIN` | Required | Your Cloudflare Access team domain, e.g. `https://<team>.cloudflareaccess.com`. |
| `ACCESS_AUD` | Required | Application Audience (AUD) tag from your first Access application above. |
| `ACCESS_ALLOWED_EMAILS` | Required | Your email address (or comma-separated emails) allowed to open the dashboard and approve apps. |
| `OWNER_NAME` | Optional | Your name shown to agents and on the approval page (defaults to `"the vault owner"`). |
| `ACCESS_SERVICE_TOKENS` | Optional | Comma-separated Access service token Client IDs allowed on `/api/*` for scripts (`backup.sh`, `fm.mjs`, `doctor.sh`). Cannot approve apps or open the dashboard. |
| `MCP_ALLOWED_HOSTNAMES` | Optional | Extra hostnames for `/mcp` (comma list). |

```bash
npx wrangler secret put PUBLIC_URL
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ACCESS_ALLOWED_EMAILS
# Optional:
npx wrangler secret put OWNER_NAME
```

### 3. Verify your deployment

Run `scripts/doctor.sh` against your custom domain to verify `/health`, `/connect`, OAuth discovery, Access protection on `/`, and OAuth enforcement on `/mcp`:

```bash
FM_URL=https://memory.example.com scripts/doctor.sh
```

`wrangler.jsonc` disables `workers.dev` and preview URLs by default so all traffic goes through your Access-protected custom domain.

### Option B: 100% local mode (no Cloudflare account)

Requires Node.js and a local OpenAI-compatible model server (Ollama, LM Studio, `llama-server`, vLLM, etc.). Uses SQLite cosine vector search instead of Vectorize, persists state locally under `.wrangler/state-local`, and leaves production `wrangler.jsonc` untouched.

```bash
git clone https://github.com/nmorton13/frank.git
cd frank
npm install
cp .dev.vars.example .dev.vars

# Example with Ollama (any OpenAI-compatible server works)
ollama pull qwen3-embedding:0.6b
ollama pull qwen3:8b
```

Edit `.dev.vars` to set your local email and model endpoint:

```env
DEV_OWNER_EMAIL=you@example.com
VECTOR_BACKEND=sqlite
AI_BASE_URL=http://127.0.0.1:11434/v1
EMBED_MODEL=qwen3-embedding:0.6b
CHAT_MODEL=qwen3:8b
# Optional: disable thinking tokens on reasoning models for short classification calls
AI_REASONING_EFFORT=none
# Optional: allow localhost MCP clients to connect without OAuth (omit to use local OAuth 2.1)
LOCAL_MCP_NO_AUTH=1
```

Start local Frank on `http://localhost:8787`:

```bash
npm run dev:local
# Or store the SQLite/KV state outside the repo (recommended for daily use):
FRANK_STATE_DIR="$HOME/.frank/state" npm run dev:local
```

- **Mix & match servers:** Override `EMBED_BASE_URL`, `CHAT_BASE_URL`, `QUALITY_BASE_URL`, `MERGE_BASE_URL`, or `JUDGE_BASE_URL` (and matching `*_MODEL` vars) independently if you run different models on different ports. See [.dev.vars.example](.dev.vars.example).
- **Fast local reranker (~500 ms recall):** Run a small cross-encoder like `bge-reranker-v2-m3` with `llama-server --reranking` and set `JUDGE_BACKEND=reranker`, `JUDGE_BASE_URL=http://127.0.0.1:8081/v1`, `JUDGE_MODEL=bge-reranker-v2-m3`. (Or use `JUDGE_BACKEND=llm` for chat-model judging, or `off` for pure hybrid cosine + BM25.)
- **Private Tailscale access (`tailscale serve`):** To reach local Frank over HTTPS from your phone or other Tailscale devices (including full local OAuth 2.1), set `DEV_ALLOWED_HOSTS`, `MCP_ALLOWED_HOSTNAMES`, and `PUBLIC_URL` in `.dev.vars` to your `.ts.net` hostname and run `tailscale serve --bg http://127.0.0.1:8787`.
- **Standard Wrangler dev (against Cloudflare config):** Run `npm run dev` with `DEV_OWNER_EMAIL` in `.dev.vars`. `DEV_OWNER_EMAIL` and `LOCAL_MCP_NO_AUTH` only apply to `localhost`/`127.0.0.1` (and any hostname explicitly listed in `DEV_ALLOWED_HOSTS`) and are ignored when `PUBLIC_URL` names a public domain.

## Installing & connecting your agents

**Easiest way:** ask your favorite agent to help you install and connect Frank—just hand it `https://memory.example.com/connect` and tell it to follow the instructions there. It's a plain-markdown setup guide covering MCP installation (Claude, ChatGPT, Codex, Cursor, and other clients), standing instructions for memory and skills, and importing that app's saved memories. It holds no vault content, and connecting still requires your OAuth approval.

- **Endpoint:** `https://memory.example.com/mcp` (Streamable HTTP; for stdio-only clients, use `npx mcp-remote https://memory.example.com/mcp`)
- **Auth:** OAuth 2.1 + PKCE (auto-discovered via `/.well-known/oauth-protected-resource/mcp`; 1-hour access tokens, 90-day refresh tokens). Leave OAuth client ID/secret blank—clients register themselves. Every connected app can be revoked individually under **Connected apps** in the dashboard.

### Seeding

The easiest way to seed your vault is to ask your favorite connected agent to help—it can pull your existing saved memories or notes and import them for you with `bulk_remember` (with your OK first). You can also paste memories into the dashboard's **Import & Backup** tab, or import from a script with an Access service token:

```bash
# Imports a local file (e.g. memories.md) using an Access service token (requires python3)
PAYLOAD=$(python3 -c '
import json, sys
print(json.dumps({"text": open(sys.argv[1]).read(), "source": "chatgpt-export"}))
' memories.md)

printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' \
  "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  curl -X POST "https://memory.example.com/api/bulk" \
    -H @- -H 'content-type: application/json' --data "$PAYLOAD"
```

Accepts markdown/plain text in `text` (split on `---`, blank lines, or bullets) or `items` (strings or `{content, type?, source?, source_date?}`).

## Day-to-day basics

- **Approval mode:** `review` (default) queues agent writes as `proposed` in your **Inbox**; `auto` stores writes as `active` immediately (`propose_memory` and `propose_skill` still queue for review). Secret-looking content is rejected in both modes.
- **Skills:** manage reusable `SKILL.md` workflows in the **Skills** tab (paste directly or import/re-fetch from a GitHub or HTTPS URL). Enabled skills appear at the top of `get_operating_guide`, load on demand via `get_skill(slug)`, and expose slash-command MCP Prompts. Agent-proposed skills (`propose_skill`) always wait in your **Inbox** for approval, even in `auto` mode.
- **Backup & restore:** **Download backup** (`GET /api/backup`, or `?embeddings=0` for a smaller file) saves the complete vault as one JSON file, stamped with the active embedding model. **Restore from file** (`POST /api/restore`, `?replace=1` to overwrite a non-empty vault) restores everything in one transaction and rebuilds the search index (Vectorize or SQLite) in the background—automatically re-embedding if you move a backup between Cloudflare and a local model (reconnect OAuth apps afterward since grants live in KV).
- **Local off-Cloudflare backups:** run `scripts/backup.sh` with an Access service token (`FM_URL=… CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… scripts/backup.sh ~/backups`, optional `FM_INCLUDE_EMBEDDINGS=0`), and pair it with `scripts/prune-backups.sh ~/backups 30` in a local cron or `launchd` job.

## Scripts

Shell scripts (`backup.sh`, `prune-backups.sh`, `claude-session-hook.sh`) also use `python3` (and `curl` for `backup.sh`/`doctor.sh`).

- `npm run dev` / `npm run dev:local` / `npm run deploy` / `npm run deploy:dry` — Wrangler dev, 100% local mode (`wrangler.local-only.jsonc`), and Cloudflare Workers deploy
- `npm run typecheck` / `npm test` / `npm run test:stress` / `npm run doctor` — typecheck, unit/integration suite, ~840-memory stress test, and local/live doctor checks
- `scripts/fm.mjs` — zero-dep `--json` CLI for `recall`, `remember`, `session -`, and `doctor` (uses `FM_URL` + Access service token)
- `scripts/claude-session-hook.sh` — optional async, fail-open Claude Code `SessionEnd` hook piping stripped transcripts to `fm session -`
- `scripts/backup.sh` — download and validate a full backup (`FM_INCLUDE_EMBEDDINGS=0` omits embeddings)
- `scripts/prune-backups.sh` — delete `frank-memory-backup-*.json{,.gz,.enc}` files past a retention window (default 30 days, minimum 1)
- `scripts/doctor.sh` — run local config/typecheck checks and, when `FM_URL` is set, live deployment diagnostics

## License

[MIT](LICENSE)
