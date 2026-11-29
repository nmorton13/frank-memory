#!/usr/bin/env bash
# Check local frank-memory configuration and, when FM_URL is set, verify a live deployment's
# Cloudflare Access, OAuth discovery, MCP protection, and (with a service token) /api/health.
#
# Usage:
#   scripts/doctor.sh
#   FM_URL=https://memory.example.com scripts/doctor.sh
#   FM_URL=https://memory.example.com CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... scripts/doctor.sh
set -euo pipefail

fail=0
pass() { printf '  ✓ %s\n' "$1"; }
warn() { printf '  ! %s\n' "$1"; }
err()  { printf '  ✗ %s\n' "$1"; fail=1; }

echo "Local checks"
if [[ -f wrangler.jsonc ]]; then
  if grep -q '"workers_dev": false' wrangler.jsonc; then
    pass "wrangler.jsonc disables workers.dev"
  else
    warn "wrangler.jsonc does not set workers_dev: false (custom domain + Access is recommended)"
  fi
  if grep -q '"MEMORY_VAULT"' wrangler.jsonc && grep -q '"VECTORIZE"' wrangler.jsonc && grep -q '"OAUTH_KV"' wrangler.jsonc; then
    pass "wrangler.jsonc declares MEMORY_VAULT, VECTORIZE, and OAUTH_KV bindings"
  else
    err "wrangler.jsonc is missing one or more required bindings"
  fi
else
  err "wrangler.jsonc not found (run from repo root)"
fi

if npm run --silent typecheck >/dev/null 2>&1; then
  pass "TypeScript typecheck passes"
else
  err "TypeScript typecheck failed (run npm run typecheck)"
fi

if [[ -z "${FM_URL:-}" ]]; then
  echo ""
  echo "Skipping live checks (set FM_URL=https://your-host to check a deployed vault)."
  exit "$fail"
fi

base="${FM_URL%/}"
echo ""
echo "Live checks ($base)"

code=$(curl -sS -o /tmp/fm-doctor-health.json -w '%{http_code}' "$base/health" || echo 000)
if [[ "$code" == "200" ]] && grep -q '"ok":true' /tmp/fm-doctor-health.json; then
  pass "GET /health -> 200 ok"
else
  err "GET /health -> HTTP $code (expected 200 {\"ok\":true})"
fi

code=$(curl -sS -o /tmp/fm-doctor-connect.md -w '%{http_code}' "$base/connect" || echo 000)
if [[ "$code" == "200" ]] && grep -q "Connect to frank-memory" /tmp/fm-doctor-connect.md; then
  pass "GET /connect -> 200 markdown (Access bypass active)"
else
  err "GET /connect -> HTTP $code (check Access bypass rule for /connect)"
fi

code=$(curl -sS -o /tmp/fm-doctor-wellknown.json -w '%{http_code}' "$base/.well-known/oauth-protected-resource/mcp" || echo 000)
if [[ "$code" == "200" ]] && grep -q "$base/mcp" /tmp/fm-doctor-wellknown.json; then
  pass "GET /.well-known/oauth-protected-resource/mcp -> 200 with resource $base/mcp"
else
  err "GET /.well-known/oauth-protected-resource/mcp -> HTTP $code (check Access bypass and PUBLIC_URL)"
fi

code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/" || echo 000)
if [[ "$code" == "302" || "$code" == "401" || "$code" == "403" ]]; then
  pass "GET / (unauthenticated) -> HTTP $code (dashboard protected)"
else
  err "GET / (unauthenticated) -> HTTP $code (expected 302 Access login or 401/403!)"
fi

hdrs=$(curl -sS -D - -o /dev/null -X POST "$base/mcp" -H 'content-type: application/json' --data '{}' || true)
code=$(printf '%s' "$hdrs" | awk 'NR==1{print $2}')
if [[ "$code" == "401" ]] && printf '%s' "$hdrs" | grep -qi '^www-authenticate:.*bearer'; then
  pass "POST /mcp (unauthenticated) -> 401 with WWW-Authenticate Bearer (Access bypass + OAuth active)"
else
  err "POST /mcp (unauthenticated) -> HTTP ${code:-000} (expected 401 Bearer; check Access bypass for /mcp)"
fi

if [[ -n "${CF_ACCESS_CLIENT_ID:-}" && -n "${CF_ACCESS_CLIENT_SECRET:-}" ]]; then
  code=$(printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" | \
    curl -sS -o /tmp/fm-doctor-api-health.json -w '%{http_code}' "$base/api/health" -H @- || echo 000)
  if [[ "$code" == "200" ]]; then
    pass "GET /api/health -> 200: $(cat /tmp/fm-doctor-api-health.json)"
  else
    err "GET /api/health -> HTTP $code (check ACCESS_SERVICE_TOKENS and Access Service Auth policy)"
  fi
else
  warn "Skipping /api/health (set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to check backlog/queues)"
fi

rm -f /tmp/fm-doctor-health.json /tmp/fm-doctor-connect.md /tmp/fm-doctor-wellknown.json /tmp/fm-doctor-api-health.json
exit "$fail"
