// Who is calling the owner routes (UI, /api/*, /authorize). Cloudflare Access is the only way in:
//  - a person Access signed in with an allowed email -> owner
//  - a script presenting an allowed Access service token -> script (can call /api/*, can't approve apps)
//  - local development only: DEV_OWNER_EMAIL on a localhost request -> owner (Access can't front localhost)
// /mcp is separate: the OAuth provider authenticates it with per-app tokens.
import { accessConfigured, accessIdentity } from "./access";
import type { Env } from "./env";

export type Caller = { kind: "owner" | "script"; name: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
function isLocal(url: string, env?: Env): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (LOCAL_HOSTS.has(host)) return true;
    const extra = env?.DEV_ALLOWED_HOSTS?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
    return extra.includes(host);
  } catch { return false; }
}

/**
 * DEV_OWNER_EMAIL, when this is a localhost (or DEV_ALLOWED_HOSTS, e.g. private Tailscale Serve) request
 * to a local configuration. A deployed Worker is only reached through its real hostname, never localhost;
 * as a second guard it's ignored when PUBLIC_URL names a non-local origin.
 */
export function devOwner(req: Request, env: Env): string | null {
  const email = env.DEV_OWNER_EMAIL?.trim();
  if (!email || !isLocal(req.url, env)) return null;
  if (env.PUBLIC_URL?.trim() && !isLocal(env.PUBLIC_URL.trim(), env)) return null;
  return email;
}

/**
 * Local development only: allow localhost /mcp calls without OAuth when LOCAL_MCP_NO_AUTH is "1" or "true".
 * Guarded by devOwner(), so it never applies off localhost or when PUBLIC_URL names a real domain.
 */
export function localMcpNoAuth(req: Request, env: Env): boolean {
  const flag = env.LOCAL_MCP_NO_AUTH?.trim().toLowerCase();
  return (flag === "1" || flag === "true") && !!devOwner(req, env);
}

/** True when some sign-in method is available for this request (otherwise the owner routes refuse to serve). */
export function signInConfigured(req: Request, env: Env): boolean {
  return accessConfigured(env) || !!devOwner(req, env);
}

export async function resolveCaller(req: Request, env: Env): Promise<Caller | null> {
  const id = await accessIdentity(req, env);
  if (id) return "email" in id ? { kind: "owner", name: id.email } : { kind: "script", name: `service token ${id.serviceToken}` };
  const dev = devOwner(req, env);
  return dev ? { kind: "owner", name: dev } : null;
}
