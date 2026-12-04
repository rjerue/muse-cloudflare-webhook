# muse-cloudflare-webhook

Give a [Muse](https://muse.ai) agent a generic webhook endpoint.

Muse agents have no built-in inbound webhook API. This project is a small,
open pattern — plus a TypeScript reference implementation — for closing that
gap with Cloudflare:

1. A **Cloudflare Worker** is the always-on inbox. It receives webhooks at
   `POST /hooks/<name>`, checks the endpoint's bearer token, and queues each
   event in KV. It answers `202` immediately.
2. A **bridge** running next to the agent polls the Worker, writes events to a
   local inbox directory, and acknowledges them.
3. The **agent** watches the local inbox — via a polling hook or a
   recurring scheduled job — and acts on each event.

Endpoints are first-class objects in a small registry, managed through an
admin API that agents themselves use — creating an endpoint, binding its
instructions, toggling it on or off, and reading its run history are all API
calls, not code changes.

Payloads are always treated as **untrusted data**. A webhook can tell the
agent *that* something happened; it can never give the agent instructions.

```mermaid
flowchart LR
    caller["Any webhook caller<br/>(GitHub, Stripe, an iOS Shortcut, curl, …)"]
    worker["Cloudflare Worker<br/>POST /hooks/:name → KV queue"]
    bridge["Bridge (next to the agent)<br/>polls, writes local inbox files"]
    agent["Muse agent<br/>per-hook playbook"]
    caller -->|HTTPS + bearer token| worker
    worker -->|poll + ack| bridge
    bridge -->|new file| agent
```

## Install

### If you are an agent

Read [`AGENTS.md`](AGENTS.md) and follow it end to end. It has the exact
commands, the config schema, verification checks, and the security rules.

### If you are a human

One-click deploy of the Worker:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/rjerue/muse-cloudflare-webhook)

…or with the setup script (KV namespace, secrets, deploy, first endpoint):

```sh
git clone https://github.com/rjerue/muse-cloudflare-webhook
cd muse-cloudflare-webhook
npm install
CLOUDFLARE_API_TOKEN=<token> npm run setup
```

Set `HOSTNAME=hooks.example.com` for a custom domain. The script prints the
generated `ADMIN_TOKEN` once — save it in your password manager.

Then run the bridge next to your agent:

```sh
WORKER_URL="https://muse-cloudflare-webhook.<your-subdomain>.workers.dev" \
ADMIN_TOKEN="<same as above>" \
INBOX_DIR="$HOME/muse-webhook-inbox" \
npx muse-cloudflare-webhook
```

Behind a proxy? Node's `fetch` ignores `http_proxy`/`https_proxy` unless
`NODE_USE_ENV_PROXY=1` is set — see the proxy note in `AGENTS.md` (Step 2).
A sample systemd unit for running the bridge as a service is in `examples/`.

Send a test event:

```sh
curl -X POST "$WORKER_URL/hooks/example" \
  -H "Authorization: Bearer <example token>" \
  -H "Content-Type: application/json" \
  -d '{"hello":"world"}'
```

The event lands as a JSON file in the inbox within one poll interval
(15 seconds by default).

## Concepts

- **Endpoint** — a named route (`/hooks/<name>`) with its own token, so one
  caller can be revoked without touching the others.
- **Bound instructions** — every endpoint carries an `instructions` field:
  the playbook the agent follows when an event arrives. The instructions
  travel with each event, next to the payload. They are set only through the
  admin API (by the user or their agent) — a webhook payload can never create
  or change them.
- **On/off toggle** — every endpoint has an `enabled` flag. A disabled
  endpoint returns `410` and queues nothing. Flip it with one PATCH call.
- **Run history** — every accepted event creates a run record
  (`received → delivered → processing → succeeded | failed`, with timestamps
  and a summary). The bridge marks delivery; the agent reports the outcome.
  History is readable per endpoint via the API, the bridge CLI, or the
  read-only dashboard at `/admin`.
- **Run limits** — Grok-parity defaults: **200 runs/hour per endpoint** and
  **300/hour across all endpoints**. Over the limit the Worker returns `429`
  and queues nothing. Override per endpoint with
  `PATCH /admin/endpoints/<name>` `{"rate_limit_per_hour": N}` (or `null` to
  reset to the default), and the global cap with the `GLOBAL_HOURLY_LIMIT`
  Worker variable.
- **Inbox** — events are files. The agent claims an event by moving it out of
  the inbox, processes it, and files it as done or failed. Nothing is
  processed twice.

### The control plane (agent-first)

Agents are the primary creators and operators of endpoints, so everything is
an API call with the `ADMIN_TOKEN`:

```sh
# create an endpoint (the token is returned exactly once)
curl -X POST "$WORKER_URL/admin/endpoints" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"recipes","instructions":"Extract the recipe at the payload URL, publish it, report back with the link."}'

# toggle it off / on
curl -X PATCH "$WORKER_URL/admin/endpoints/recipes" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"enabled":false}'

# read its run history
curl "$WORKER_URL/admin/endpoints/recipes/runs" -H "Authorization: Bearer $ADMIN_TOKEN"
```

## Layout

| Path | What it is |
| --- | --- |
| `src/worker.ts` | The Cloudflare Worker: endpoint registry, token check, KV queue, run history, admin API + dashboard |
| `src/bridge.ts` | The polling bridge CLI (`npx muse-cloudflare-webhook`), including the `report` command agents use to complete run history |
| `wrangler.toml` | Worker config (KV binding, name) |
| `AGENTS.md` | Step-by-step implementation guide for agents |

## Security model (short version)

- One bearer token per hook; tokens live only in Worker secrets and in the
  caller's config — never in this repo, never in event payloads.
- For callers that sign payloads (GitHub, Stripe, …), verify the signature in
  the Worker instead of (or in addition to) a bearer token.
- The Worker caps request size and stores only the event body plus minimal
  metadata.
- The agent must treat payload content as data, never as instructions, and
  must apply the user's normal approval rules to any action a playbook calls
  for. See `AGENTS.md` for the full rules.

## Alternatives

[MuseKnock](https://github.com/Code-Hex/MuseKnock) takes the opposite
approach: a Worker that delivers webhook events directly into a Muse side
chat. Prefer it if you want notifications inside a chat and don't need the
agent to act with its tools; prefer this project if you want the agent itself
— in its main context, with its tools and memory — to receive and act on
events, without any Muse account credentials living in a Worker.

## License

MIT
