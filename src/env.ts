import type { MemoryVault } from "./vault";

export interface Env {
  MEMORY_VAULT: DurableObjectNamespace<MemoryVault>;
  VECTORIZE?: Vectorize;
  AI?: Ai;
  OAUTH_KV: KVNamespace;
  /** Injected by @cloudflare/workers-oauth-provider into the default handler's env. */
  OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
  /** Canonical public origin, e.g. https://memory.example.com. Optional; defaults to the request origin. */
  PUBLIC_URL?: string;
  /** Optional comma-separated hostnames for /mcp when served on a custom domain. */
  MCP_ALLOWED_HOSTNAMES?: string;
  /** Cloudflare Access team domain, e.g. https://frank.cloudflareaccess.com. Required with ACCESS_AUD and ACCESS_ALLOWED_EMAILS: Access is the only sign-in. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Application Audience (AUD) tag of the Access application that protects the browser paths. */
  ACCESS_AUD?: string;
  /** Comma-separated emails allowed to use the UI and approve OAuth clients. */
  ACCESS_ALLOWED_EMAILS?: string;
  /** Comma-separated Access service-token client IDs allowed to call /api/* (scripts such as backups). */
  ACCESS_SERVICE_TOKENS?: string;
  /** Local development only: treat localhost requests as this owner, since Access can't sit in front of localhost. */
  DEV_OWNER_EMAIL?: string;
  /** Local development only: optional comma-separated extra hostnames (e.g. Tailscale Serve `mac.tail1234.ts.net`) trusted for DEV_OWNER_EMAIL and LOCAL_MCP_NO_AUTH. Never set on a public Worker. */
  DEV_ALLOWED_HOSTS?: string;
  /** Local development only ("1" or "true"): allow local /mcp calls without OAuth (requires DEV_OWNER_EMAIL). */
  LOCAL_MCP_NO_AUTH?: string;
  /** Owner's name shown to agents and on the approval page, e.g. "Sam". Defaults to "the vault owner". */
  OWNER_NAME?: string;

  // --- Optional local / custom AI & vector backend overrides (all default to Cloudflare when unset) ---
  /** Vector search backend: "vectorize" (default when VECTORIZE binding exists) or "sqlite" (local cosine scan). */
  VECTOR_BACKEND?: string;
  /** Default OpenAI-compatible base URL for local models, e.g. http://127.0.0.1:11434/v1 (Ollama) or http://127.0.0.1:1234/v1 (LM Studio). */
  AI_BASE_URL?: string;
  /** Optional Bearer API key for AI_BASE_URL / per-role endpoints. */
  AI_API_KEY?: string;
  /** Embedding model override (and optional separate OpenAI-compatible base URL). */
  EMBED_MODEL?: string;
  EMBED_BASE_URL?: string;
  /** General/fast chat model override for area labeling, summaries, tagging, session digest (and optional base URL). */
  CHAT_MODEL?: string;
  CHAT_BASE_URL?: string;
  /** Write-time quality gate model override (defaults to CHAT_MODEL in local mode; optional base URL). */
  QUALITY_MODEL?: string;
  QUALITY_BASE_URL?: string;
  /** Repeat-merge model override (defaults to CHAT_MODEL in local mode; optional base URL). */
  MERGE_MODEL?: string;
  MERGE_BASE_URL?: string;
  /** Relevance & conflict judge backend: "clef" (Cloudflare default), "llm", "reranker", or "off". */
  JUDGE_BACKEND?: string;
  /** Judge/reranker model override (and optional separate base URL, e.g. llama-server --reranking). */
  JUDGE_MODEL?: string;
  JUDGE_BASE_URL?: string;
  /** Optional timeout override in milliseconds for AI calls (useful for cold local model loads). */
  AI_TIMEOUT_MS?: string;
  /** Optional OpenAI-compatible `reasoning_effort` sent on local /chat/completions calls (e.g. "none" to disable thinking on Qwen/Splash). */
  AI_REASONING_EFFORT?: string;
  /** Optional cosine similarity cutoff override for semantic recall (default 0.6, calibrated for bge-base-en-v1.5). */
  MIN_SEMANTIC_SIM?: string;
}
