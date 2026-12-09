# Frank (File Repository for Archival Network Knowledge)

One self-hosted, long-term memory and skills vault for all your AI agents. Claude, ChatGPT, Cursor, Codex, Antigravity, and anything else that speaks MCP connect to the same vault — so what one agent learns about you and your projects, and the reusable skills you curate, every other agent can use.

You own it: it runs in your own Cloudflare account behind Cloudflare Access, with a web dashboard to review, edit, export, back up, or delete everything.

- **For agents:** 14 MCP tools (`recall`, `remember`, `propose_memory`, `log_session`, `bulk_remember`, `forget`, `get_skill`, `propose_skill`, …), MCP resources (`memory://guide`, `memory://areas`), MCP Prompts for enabled skills, and an Operating Guide you control.
- **Shared skills across agents:** curate `SKILL.md` playbooks once (paste, import/re-fetch from GitHub or HTTPS, or review agent-proposed skills via `propose_skill`). Enabled skills surface at the top of `get_operating_guide`, load on demand via `get_skill`, and register as MCP Prompts for slash-command pickers.
- **For you:** an approval queue (or auto mode), undoable imports, near-duplicate and conflict detection, secret rejection, full backup/restore, and revocable per-app OAuth 2.1 connections.
- **Automatic organization:** hybrid semantic + keyword search judged by Workers AI (Clef), with background area labeling, living area summaries, cross-area entity tags, and safe repeat merging.
- **Cost:** personal use fits within Cloudflare's free tiers (Workers, SQLite Durable Objects, Vectorize, Workers AI, KV, and Access for up to 50 users). Check current limits for your account.

Inspired by [Notion's agent memory setup](https://developers.notion.com/prompts/setup), built as a self-hosted vault. For deep internals (models, recall scoring, areas, thresholds, background jobs, and the full HTTP API), see [ARCHITECTURE.md](ARCHITECTURE.md).

## Setup

```bash
npm install
npx wrangler login
npx wrangler vectorize create <your-index-name> --dimensions=768 --metric=cosine  # e.g. frank-memory-index (match index_name in wrangler.jsonc)
npx wrangler kv namespace create OAUTH_KV  # replace the id in wrangler.jsonc with the one it prints
npx wrangler deploy                         # then set up Cloudflare Access below
```

Per-deployment settings are **Worker secrets** (`npx wrangler secret put <NAME>`), so nothing personal is committed:

| Secret | Description |
|---|---|
| `PUBLIC_URL` | Canonical origin, e.g. `https://memory.example.com`. OAuth issuer, MCP resource id, and the only host `/mcp` accepts. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_ALLOWED_EMAILS` | Required. Cloudflare Access sign-in (below). |
| `ACCESS_SERVICE_TOKENS` | Optional. Comma-separated Access service token Client IDs allowed on `/api/*` for scripts (`backup.sh`, `fm.mjs`, `doctor.sh`). Cannot approve apps or open the dashboard. |
| `OWNER_NAME` | Your name shown to agents and on the approval page (defaults to `"the vault owner"`). |
| `MCP_ALLOWED_HOSTNAMES` | Optional extra hostnames for `/mcp` (comma list). |

**Custom domain:** run `npx wrangler deploy --domain memory.example.com` once (or add it under Worker → Settings → Domains & Routes), then set `PUBLIC_URL` to `https://memory.example.com`. `wrangler.jsonc` disables `workers.dev` and preview URLs by default; to use `workers.dev` instead, set `"workers_dev": true` and skip `PUBLIC_URL`.

### Sign-in (Cloudflare Access)

The UI (`/`), JSON API (`/api/*`), and OAuth approval page sit behind Cloudflare Access (Google, GitHub, or emailed code). The Worker verifies the Access JWT itself and refuses unauthenticated requests.

1. Zero Trust → Access → Applications → **Add** → **Self-hosted**. Name it `frank-memory`, set the domain to your custom domain with no path, and add an **Allow** policy for your email.
2. Add a second self-hosted application with a **Bypass** → Everyone policy for the agent/public paths: `mcp`, `token`, `register`, `.well-known`, `health`, and `connect`. (`/mcp` stays protected by OAuth in the Worker; the others hold no vault content.)
3. Copy the first app's **Application Audience (AUD) tag**, then set `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`), `ACCESS_AUD`, and `ACCESS_ALLOWED_EMAILS`.
4. *(Optional, for scripts)* Zero Trust → Access → **Service credentials** → create a service token, add a **Service Auth** policy for it on the first app, and put its Client ID in `ACCESS_SERVICE_TOKENS`.

### Local dev

```bash
cp .dev.vars.example .dev.vars   # set DEV_OWNER_EMAIL
npm run dev                      # http://localhost:8787, signed in as DEV_OWNER_EMAIL
```

`DEV_OWNER_EMAIL` only applies to `localhost`/`127.0.0.1` and is ignored when `PUBLIC_URL` names a real domain (never set it as a Worker secret). Vectorize isn't supported locally, so local recall runs keyword-only unless you set `"remote": true` on the `vectorize` binding.

### Seeding

The easiest way to seed your vault is to ask your favorite connected agent to help—it can pull your existing saved memories or notes and import them for you with `bulk_remember` (with your OK first). You can also paste memories into the dashboard's **Import & Backup** tab, or import from a script with an Access service token:

```bash
printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  curl -X POST "https://memory.example.com/api/bulk" -H @- -H 'content-type: application/json' \
    --data "$(python3 -c 'import json,sys;print(json.dumps({"text":open(sys.argv[1]).read(),"source":"chatgpt-export"}))' memories.md)"
```

Accepts markdown/plain text in `text` (split on `---`, blank lines, or bullets) or `items` (strings or `{content, type?, source?, source_date?}`).

## Installing & connecting your agents

**Easiest way:** ask your favorite agent to help you install and connect Frank—just hand it `https://memory.example.com/connect` and tell it to follow the instructions there. It's a plain-markdown setup guide covering MCP installation, standing instructions (for both memory and skills), and importing that app's saved memories (it holds no vault content; connecting still requires your OAuth approval). Or set it up manually below:

- **Endpoint:** `https://memory.example.com/mcp` (Streamable HTTP)
- **Auth:** OAuth 2.1 + PKCE (auto-discovered via `/.well-known/oauth-protected-resource/mcp`; 1-hour access tokens, 90-day refresh tokens). Every connected app can be revoked individually under **Connected apps** in the dashboard.

### Claude (claude.ai / Claude Desktop)
Settings → **Connectors** → **Add custom connector** → Name `frank-memory`, URL `https://memory.example.com/mcp` → **Add** → **Connect** → sign in and **Approve**. Leave OAuth client ID/secret blank.

### Claude Code
```bash
claude mcp add --transport http --scope user frank-memory https://memory.example.com/mcp
```
Then run `/mcp` in Claude Code → **frank-memory** → **Authenticate**.

### OpenAI Codex (CLI, IDE extension, ChatGPT desktop app)
Add to `~/.codex/config.toml` (or run `codex mcp add frank-memory --url https://memory.example.com/mcp`):
```toml
[mcp_servers.frank-memory]
url = "https://memory.example.com/mcp"
```
Then authenticate:
```bash
codex mcp login frank-memory
codex mcp list
```

### Cursor (`~/.cursor/mcp.json`)
```json
{ "mcpServers": { "frank-memory": { "url": "https://memory.example.com/mcp" } } }
```
Click the **Needs login** button to complete OAuth.

### Other clients (`mcp-remote`, MCP Inspector, …)
Any MCP OAuth client works with the URL directly. For stdio-only clients, use `npx mcp-remote https://memory.example.com/mcp`. *(ChatGPT web custom connectors depend on plan and developer mode.)*

**Verifying OAuth:** connect an app, confirm its tools work, then revoke it under **Connected apps** and confirm it's prompted to sign in again.

## Day-to-day basics

- **Approval mode:** `review` (default) queues agent writes as `proposed` in your **Inbox**; `auto` stores writes as `active` immediately (`propose_memory` and `propose_skill` still queue for review). Secret-looking content is rejected in both modes.
- **Skills:** manage reusable `SKILL.md` workflows in the **Skills** tab (paste directly or import/re-fetch from a GitHub or HTTPS URL). Enabled skills appear at the top of `get_operating_guide`, load on demand via `get_skill(slug)`, and expose slash-command MCP Prompts. Agent-proposed skills (`propose_skill`) always wait in your **Inbox** for approval, even in `auto` mode.
- **Backup & restore:** **Download backup** (`GET /api/backup`, or `?embeddings=0` for a smaller file) saves the complete vault as one JSON file. **Restore from file** (`POST /api/restore`, `?replace=1` to overwrite a non-empty vault) restores everything in one transaction and rebuilds Vectorize in the background (reconnect OAuth apps afterward since grants live in KV).
- **Local off-Cloudflare backups:** run `scripts/backup.sh` with an Access service token (`FM_URL=… CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… scripts/backup.sh ~/backups`, optional `FM_INCLUDE_EMBEDDINGS=0`), and pair it with `scripts/prune-backups.sh ~/backups 30` in a local cron or `launchd` job.

## Scripts

- `npm run dev` / `npm run deploy` / `npm run deploy:dry` — local dev and Cloudflare Workers deploy
- `npm run typecheck` / `npm test` / `npm run test:stress` — typecheck, unit/integration suite, and ~840-memory stress test
- `scripts/fm.mjs` — zero-dep `--json` CLI for `recall`, `remember`, `session -`, and `doctor` (uses `FM_URL` + Access service token)
- `scripts/claude-session-hook.sh` — optional async, fail-open Claude Code `SessionEnd` hook piping stripped transcripts to `fm session -`
- `scripts/backup.sh` — download and validate a full backup (`FM_INCLUDE_EMBEDDINGS=0` omits embeddings)
- `scripts/prune-backups.sh` — delete `frank-memory-backup-*.json{,.gz,.enc}` files past a retention window (default 30 days, minimum 1)
- `scripts/doctor.sh` — run vault health diagnostics against a deployed instance

## Architecture & internals

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full technical design: Workers AI models, hybrid recall and Clef judging, MCP tools/resources, write-time quality checks, automatic areas and recall token budgets, deduplication/merge thresholds, history retention, durable indexing, and the HTTP API reference.

## License

[MIT](LICENSE)
