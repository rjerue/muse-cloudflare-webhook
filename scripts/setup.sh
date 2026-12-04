#!/usr/bin/env bash
# muse-cloudflare-webhook — one-command setup.
#
# Creates the KV namespace, sets the ADMIN_TOKEN secret, deploys the Worker,
# and creates a first endpoint through the admin API. Safe to re-run: each
# step is skipped when its result already exists.
#
# Prerequisites:
#   - Node.js 20+
#   - Cloudflare authentication for wrangler: either CLOUDFLARE_API_TOKEN
#     (permissions: Workers Scripts Edit, Workers KV Storage Edit; plus
#     Zone DNS Edit + Workers Routes Edit on your zone if HOSTNAME is set)
#     or a prior `npx wrangler login`.
#
# Environment:
#   HOSTNAME            Optional custom domain for the Worker,
#                       e.g. hooks.example.com (adds a route to wrangler.toml)
#   ADMIN_TOKEN         Optional; generated and printed once if unset.
#                       Save it — the bridge and every admin call need it.
#   FIRST_ENDPOINT      Name of the first endpoint (default: example)
#   FIRST_INSTRUCTIONS  Instructions to bind to the first endpoint
set -euo pipefail
cd "$(dirname "$0")/.."
WR="npx wrangler"

# --- 1. KV namespace -------------------------------------------------------
if grep -q REPLACE_WITH_YOUR_KV_NAMESPACE_ID wrangler.toml; then
  echo "Creating KV namespace EVENTS…"
  out="$($WR kv namespace create EVENTS)"
  id="$(printf '%s' "$out" | grep -oE '[0-9a-f]{32}' | head -1 || true)"
  [ -n "$id" ] || { echo "ERROR: could not parse the KV namespace id from wrangler output:" >&2; printf '%s\n' "$out" >&2; exit 1; }
  sed -i.bak "s/REPLACE_WITH_YOUR_KV_NAMESPACE_ID/$id/" wrangler.toml
  rm -f wrangler.toml.bak
  echo "KV namespace id written to wrangler.toml: $id"
fi

# --- 2. Optional custom domain --------------------------------------------
if [ -n "${HOSTNAME:-}" ] && ! grep -q "$HOSTNAME" wrangler.toml; then
  printf '\nroutes = [{ pattern = "%s", custom_domain = true }]\n' "$HOSTNAME" >> wrangler.toml
  echo "Custom domain route added for $HOSTNAME"
fi

# --- 3. Admin secret --------------------------------------------------------
if [ -z "${ADMIN_TOKEN:-}" ]; then
  ADMIN_TOKEN="$(openssl rand -hex 32)"
  echo "Generated ADMIN_TOKEN — save it now, it is not stored anywhere else:"
  echo "  $ADMIN_TOKEN"
fi
printf '%s' "$ADMIN_TOKEN" | $WR secret put ADMIN_TOKEN >/dev/null
echo "ADMIN_TOKEN secret set."

# --- 4. Deploy --------------------------------------------------------------
echo "Deploying…"
deploy_out="$($WR deploy 2>&1)"
printf '%s\n' "$deploy_out" | tail -5
if [ -n "${HOSTNAME:-}" ]; then
  WORKER_URL="https://$HOSTNAME"
else
  WORKER_URL="$(printf '%s' "$deploy_out" | grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -1 || true)"
fi
[ -n "$WORKER_URL" ] || { echo "ERROR: could not determine the Worker URL." >&2; exit 1; }

# --- 5. First endpoint ------------------------------------------------------
name="${FIRST_ENDPOINT:-example}"
echo "Creating endpoint '$name'…"
resp="$(curl -s -X POST "$WORKER_URL/admin/endpoints" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$name\",\"instructions\":\"${FIRST_INSTRUCTIONS:-}\"}" || true)"
printf '%s\n' "$resp"
if printf '%s' "$resp" | grep -q '"token"'; then
  echo
  echo "Endpoint created. Its token was shown above exactly once — give it"
  echo "to the caller and store it only in the caller's config."
  echo "Test it:"
  echo "  curl -X POST $WORKER_URL/hooks/$name -H 'Authorization: Bearer <token>' -d '{\"hello\":\"world\"}'"
else
  echo "(Endpoint may already exist — creation response above.)"
fi
echo
echo "Worker URL: $WORKER_URL"
echo "Next: run the bridge next to your agent (see AGENTS.md, Step 2)."
