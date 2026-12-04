/**
 * muse-cloudflare-webhook — Worker inbox with an endpoint registry.
 *
 * An ENDPOINT is a first-class object:
 *   { name, token_sha256, enabled, instructions, created_at, updated_at }
 * - `instructions` are the playbook bound to the endpoint. They are set only
 *   through the admin API (control plane) — never by a webhook payload.
 * - `enabled` is the on/off toggle. A disabled endpoint queues nothing.
 * - Every accepted event creates a RUN record so the endpoint has a history:
 *   received -> delivered -> processing -> succeeded | failed.
 *
 * Routes:
 *   GET   /health                          -> {"ok":true}
 *   POST  /hooks/<name>                    -> receive an event (endpoint token)
 *   GET   /inbox                           -> list queued event keys   (admin)
 *   GET   /inbox/<key>                     -> fetch one event          (admin)
 *   POST  /inbox/<key>/ack                 -> delete one event         (admin)
 *   POST  /admin/endpoints                 -> create endpoint, returns token ONCE (admin)
 *   GET   /admin/endpoints                 -> list endpoints (no tokens)         (admin)
 *   PATCH /admin/endpoints/<name>          -> set enabled and/or instructions    (admin)
 *   DELETE /admin/endpoints/<name>         -> delete endpoint                    (admin)
 *   GET   /admin/endpoints/<name>/runs     -> run history for an endpoint        (admin)
 *   POST  /admin/runs/<id>/status          -> update a run (bridge / agent)      (admin)
 *   GET   /admin                           -> tiny read-only dashboard (HTML)
 *
 * Secrets (wrangler secret put):
 *   ADMIN_TOKEN  - protects /inbox and /admin
 *   HOOK_TOKENS  - OPTIONAL bootstrap JSON {"name":"token"} for endpoints not
 *                  yet created via the admin API (enabled, no instructions)
 *
 * Binding:
 *   EVENTS       - KV namespace: event queue, endpoint configs, run records
 */

export interface Env {
  EVENTS: KVNamespace;
  ADMIN_TOKEN: string;
  HOOK_TOKENS?: string;
  /** Optional override for the across-all-endpoints hourly run cap. */
  GLOBAL_HOURLY_LIMIT?: string;
}

const MAX_BODY_BYTES = 256 * 1024;
const EVENT_TTL_SECONDS = 7 * 24 * 60 * 60;
const RUN_TTL_SECONDS = 90 * 24 * 60 * 60;
// Grok-parity defaults: 200 runs/hour per routine, 300/hour across routines.
// The per-endpoint value can be overridden per endpoint (see rate_limit_per_hour).
const DEFAULT_ENDPOINT_HOURLY_LIMIT = 200;
const DEFAULT_GLOBAL_HOURLY_LIMIT = 300;
const EVT = "evt:";
const CFG = "cfg:endpoint:";
const RUN = "run:";

interface Endpoint {
  name: string;
  token_sha256?: string; // admin-created endpoints store only the hash
  token_plain?: string; // bootstrap endpoints from HOOK_TOKENS only
  enabled: boolean;
  instructions: string;
  /** Max accepted events per hour for this endpoint; null/absent = default. */
  rate_limit_per_hour?: number | null;
  created_at: string;
  updated_at: string;
}

interface Run {
  id: string;
  hook: string;
  status: "received" | "delivered" | "processing" | "succeeded" | "failed";
  received_at: string;
  updated_at: string;
  finished_at?: string;
  summary?: string;
  error?: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function tokenEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearer(request: Request): string {
  const auth = request.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isAdmin(request: Request, env: Env): boolean {
  return tokenEquals(bearer(request), env.ADMIN_TOKEN ?? "");
}

async function getEndpoint(env: Env, name: string): Promise<Endpoint | null> {
  const raw = await env.EVENTS.get(CFG + name);
  if (raw) {
    try {
      return JSON.parse(raw) as Endpoint;
    } catch {
      return null;
    }
  }
  // Bootstrap fallback: HOOK_TOKENS secret (enabled, no bound instructions).
  try {
    const map = JSON.parse(env.HOOK_TOKENS ?? "{}") as Record<string, string>;
    if (map[name]) {
      const now = new Date().toISOString();
      return {
        name,
        token_plain: map[name],
        enabled: true,
        instructions: "",
        created_at: now,
        updated_at: now,
      };
    }
  } catch {
    /* ignore malformed bootstrap secret */
  }
  return null;
}

async function saveEndpoint(env: Env, ep: Endpoint): Promise<void> {
  const { token_plain, ...stored } = ep; // never persist a plaintext token to KV
  await env.EVENTS.put(CFG + ep.name, JSON.stringify(stored));
}

function publicEndpoint(ep: Endpoint) {
  return {
    name: ep.name,
    enabled: ep.enabled,
    instructions: ep.instructions,
    rate_limit_per_hour: ep.rate_limit_per_hour ?? DEFAULT_ENDPOINT_HOURLY_LIMIT,
    created_at: ep.created_at,
    updated_at: ep.updated_at,
  };
}

// ------------------------------------------------------------ rate limiting
// Hourly fixed-window counters in KV ("cnt:<scope>:<YYYY-MM-DDTHH>").
// KV read-modify-write is not atomic, so under heavy concurrency the counts
// are approximate — acceptable for a run cap. Use a Durable Object if you
// need exact accounting.

function hourWindow(): string {
  return new Date().toISOString().slice(0, 13);
}

async function peekCount(env: Env, key: string): Promise<number> {
  return Number((await env.EVENTS.get(key)) ?? "0") || 0;
}

async function bumpCount(env: Env, key: string): Promise<void> {
  const next = (await peekCount(env, key)) + 1;
  await env.EVENTS.put(key, String(next), { expirationTtl: 2 * 60 * 60 });
}

async function listRuns(env: Env, hook?: string, limit = 50): Promise<Run[]> {
  const runs: Run[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.EVENTS.list({ prefix: RUN, cursor });
    for (const k of page.keys) {
      const raw = await env.EVENTS.get(k.name);
      if (!raw) continue;
      try {
        const run = JSON.parse(raw) as Run;
        if (!hook || run.hook === hook) runs.push(run);
      } catch {
        /* skip corrupt record */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  runs.sort((a, b) => b.received_at.localeCompare(a.received_at));
  return runs.slice(0, limit);
}

async function saveRun(env: Env, run: Run): Promise<void> {
  await env.EVENTS.put(RUN + run.id, JSON.stringify(run), {
    expirationTtl: RUN_TTL_SECONDS,
  });
}

// ---------------------------------------------------------------- receive

async function receive(request: Request, env: Env, name: string): Promise<Response> {
  const ep = await getEndpoint(env, name);
  if (!ep) return json({ error: "unknown endpoint" }, 404);

  const presented = bearer(request);
  const ok = ep.token_sha256
    ? tokenEquals(await sha256Hex(presented), ep.token_sha256)
    : tokenEquals(presented, ep.token_plain ?? "");
  if (!ok) return json({ error: "unauthorized" }, 401);

  if (!ep.enabled) return json({ error: "endpoint disabled" }, 410);

  // Run limits (Grok parity): per-endpoint default 200/hour, global default
  // 300/hour. Over the limit: 429, nothing queued, no run record.
  const win = hourWindow();
  const epLimit = ep.rate_limit_per_hour ?? DEFAULT_ENDPOINT_HOURLY_LIMIT;
  const globalLimit =
    Number(env.GLOBAL_HOURLY_LIMIT ?? "") || DEFAULT_GLOBAL_HOURLY_LIMIT;
  const epCount = await peekCount(env, `cnt:${name}:${win}`);
  const allCount = await peekCount(env, `cnt:__all__:${win}`);
  if (epCount >= epLimit || allCount >= globalLimit) {
    return json({ error: "rate limit exceeded", limit_per_hour: epLimit }, 429);
  }

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return json({ error: "payload too large" }, 413);
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: "payload too large" }, 413);

  let body: unknown = raw;
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }

  const id = crypto.randomUUID();
  const receivedAt = new Date().toISOString();
  const key = `${EVT}${name}:${receivedAt}:${id}`;
  // The bound instructions travel WITH the event so the agent sees the
  // endpoint's playbook next to the data. They come from the control plane
  // (admin API), never from the payload.
  const event = {
    id,
    hook: name,
    received_at: receivedAt,
    content_type: contentType,
    instructions: ep.instructions,
    body,
  };
  await env.EVENTS.put(key, JSON.stringify(event), {
    expirationTtl: EVENT_TTL_SECONDS,
  });
  await bumpCount(env, `cnt:${name}:${win}`);
  await bumpCount(env, `cnt:__all__:${win}`);
  await saveRun(env, {
    id,
    hook: name,
    status: "received",
    received_at: receivedAt,
    updated_at: receivedAt,
  });
  return json({ status: "received", id }, 202);
}

// ---------------------------------------------------------------- inbox (bridge)

async function inbox(request: Request, env: Env, rest: string): Promise<Response> {
  if (!isAdmin(request, env)) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && rest === "") {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.EVENTS.list({ prefix: EVT, cursor });
      keys.push(...page.keys.map((k) => k.name));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return json({ keys });
  }

  const key = decodeURIComponent(rest.replace(/^\//, ""));
  if (!key.startsWith(EVT)) return json({ error: "bad key" }, 400);

  if (request.method === "GET") {
    const value = await env.EVENTS.get(key);
    if (value === null) return json({ error: "not found" }, 404);
    return new Response(value, { headers: { "content-type": "application/json" } });
  }

  if (request.method === "POST" && key.endsWith("/ack")) {
    const eventKey = key.slice(0, -"/ack".length);
    const raw = await env.EVENTS.get(eventKey);
    await env.EVENTS.delete(eventKey);
    if (raw) {
      try {
        const event = JSON.parse(raw) as { id: string };
        const runRaw = await env.EVENTS.get(RUN + event.id);
        if (runRaw) {
          const run = JSON.parse(runRaw) as Run;
          run.status = "delivered";
          run.updated_at = new Date().toISOString();
          await saveRun(env, run);
        }
      } catch {
        /* ack still succeeds */
      }
    }
    return json({ status: "acked" });
  }

  return json({ error: "not found" }, 404);
}

// ---------------------------------------------------------------- admin (control plane)

async function admin(request: Request, env: Env, path: string): Promise<Response> {
  if (!isAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const now = new Date().toISOString();

  // Create endpoint. Returns the token exactly once; only its hash is stored.
  if (request.method === "POST" && path === "/admin/endpoints") {
    const body = (await request.json().catch(() => ({}))) as {
      name?: string;
      instructions?: string;
      enabled?: boolean;
      rate_limit_per_hour?: number;
    };
    const name = (body.name ?? "").trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      return json({ error: "name must be 1-64 chars of A-Z a-z 0-9 _ -" }, 400);
    }
    if (
      body.rate_limit_per_hour !== undefined &&
      (!Number.isInteger(body.rate_limit_per_hour) || body.rate_limit_per_hour < 1)
    ) {
      return json({ error: "rate_limit_per_hour must be a positive integer" }, 400);
    }
    if (await getEndpoint(env, name)) {
      return json({ error: "endpoint already exists" }, 409);
    }
    const token = randomToken();
    const ep: Endpoint = {
      name,
      token_sha256: await sha256Hex(token),
      enabled: body.enabled !== false,
      instructions: body.instructions ?? "",
      rate_limit_per_hour: body.rate_limit_per_hour ?? null,
      created_at: now,
      updated_at: now,
    };
    await saveEndpoint(env, ep);
    return json({ ...publicEndpoint(ep), token }, 201);
  }

  // List endpoints.
  if (request.method === "GET" && path === "/admin/endpoints") {
    const endpoints: ReturnType<typeof publicEndpoint>[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.EVENTS.list({ prefix: CFG, cursor });
      for (const k of page.keys) {
        const raw = await env.EVENTS.get(k.name);
        if (raw) endpoints.push(publicEndpoint(JSON.parse(raw) as Endpoint));
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return json({ endpoints });
  }

  const epMatch = path.match(/^\/admin\/endpoints\/([A-Za-z0-9_-]+)$/);
  if (epMatch && request.method === "PATCH") {
    const ep = await getEndpoint(env, epMatch[1]);
    if (!ep) return json({ error: "unknown endpoint" }, 404);
    const body = (await request.json().catch(() => ({}))) as {
      enabled?: boolean;
      instructions?: string;
      rate_limit_per_hour?: number | null;
    };
    if (typeof body.enabled === "boolean") ep.enabled = body.enabled;
    if (typeof body.instructions === "string") ep.instructions = body.instructions;
    if (body.rate_limit_per_hour !== undefined) {
      if (
        body.rate_limit_per_hour !== null &&
        (!Number.isInteger(body.rate_limit_per_hour) || body.rate_limit_per_hour < 1)
      ) {
        return json({ error: "rate_limit_per_hour must be a positive integer or null" }, 400);
      }
      ep.rate_limit_per_hour = body.rate_limit_per_hour; // null resets to the default
    }
    ep.updated_at = now;
    if (ep.token_plain && !ep.token_sha256) {
      ep.token_sha256 = await sha256Hex(ep.token_plain);
      delete ep.token_plain;
    }
    await saveEndpoint(env, ep);
    return json(publicEndpoint(ep));
  }
  if (epMatch && request.method === "DELETE") {
    await env.EVENTS.delete(CFG + epMatch[1]);
    return json({ status: "deleted" });
  }

  const runsMatch = path.match(/^\/admin\/endpoints\/([A-Za-z0-9_-]+)\/runs$/);
  if (runsMatch && request.method === "GET") {
    return json({ runs: await listRuns(env, runsMatch[1]) });
  }

  const statusMatch = path.match(/^\/admin\/runs\/([0-9a-f-]{36})\/status$/);
  if (statusMatch && request.method === "POST") {
    const raw = await env.EVENTS.get(RUN + statusMatch[1]);
    if (!raw) return json({ error: "unknown run" }, 404);
    const run = JSON.parse(raw) as Run;
    const body = (await request.json().catch(() => ({}))) as {
      status?: Run["status"];
      summary?: string;
      error?: string;
    };
    if (body.status) run.status = body.status;
    if (typeof body.summary === "string") run.summary = body.summary;
    if (typeof body.error === "string") run.error = body.error;
    run.updated_at = now;
    if (run.status === "succeeded" || run.status === "failed") run.finished_at = now;
    await saveRun(env, run);
    return json(run);
  }

  return json({ error: "not found" }, 404);
}

// ---------------------------------------------------------------- dashboard

const DASHBOARD = `<!doctype html>
<meta charset="utf-8"><title>muse-cloudflare-webhook</title>
<style>body{font-family:system-ui;margin:2rem;max-width:60rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}code{background:#f3f3f3;padding:.1rem .3rem}</style>
<h1>muse-cloudflare-webhook</h1>
<p>Read-only view. Paste the ADMIN_TOKEN to load endpoints and run history.</p>
<input id="t" type="password" placeholder="ADMIN_TOKEN" size="48">
<button onclick="load()">Load</button>
<h2>Endpoints</h2><div id="eps"></div>
<h2>Recent runs</h2><div id="runs"></div>
<script>
async function load(){
  const t=document.getElementById('t').value;
  const h={authorization:'Bearer '+t};
  const eps=await (await fetch('/admin/endpoints',{headers:h})).json();
  document.getElementById('eps').innerHTML='<table><tr><th>Name</th><th>On</th><th>Instructions</th><th>Updated</th></tr>'+
    eps.endpoints.map(e=>'<tr><td><code>'+e.name+'</code></td><td>'+(e.enabled?'✅':'⏸')+'</td><td>'+e.instructions.replace(/</g,'&lt;').slice(0,120)+'</td><td>'+e.updated_at+'</td></tr>').join('')+'</table>';
  let rows='';
  for(const e of eps.endpoints){
    const r=await (await fetch('/admin/endpoints/'+e.name+'/runs',{headers:h})).json();
    rows+=r.runs.map(x=>'<tr><td><code>'+x.hook+'</code></td><td>'+x.status+'</td><td>'+x.received_at+'</td><td>'+(x.summary||x.error||'').replace(/</g,'&lt;').slice(0,120)+'</td></tr>').join('');
  }
  document.getElementById('runs').innerHTML='<table><tr><th>Endpoint</th><th>Status</th><th>Received</th><th>Summary</th></tr>'+rows+'</table>';
}
</script>`;

// ---------------------------------------------------------------- router

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/health") return json({ ok: true });
    if (request.method === "GET" && path === "/admin") {
      return new Response(DASHBOARD, { headers: { "content-type": "text/html" } });
    }

    const hookMatch = path.match(/^\/hooks\/([A-Za-z0-9_-]+)$/);
    if (request.method === "POST" && hookMatch) {
      return receive(request, env, hookMatch[1]);
    }

    if (path === "/inbox" || path.startsWith("/inbox/")) {
      return inbox(request, env, path.slice("/inbox".length));
    }

    if (path.startsWith("/admin/")) return admin(request, env, path);

    return json({ error: "not found" }, 404);
  },
};
