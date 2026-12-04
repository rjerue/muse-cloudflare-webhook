#!/usr/bin/env node
/**
 * muse-cloudflare-webhook — bridge.
 *
 * Polls the Worker's /inbox API and writes each event to a local inbox
 * directory as INBOX_DIR/<hook>/<event-id>.json, acknowledging the event at
 * the Worker only after the file is on disk. The agent watches INBOX_DIR.
 *
 * Environment:
 *   WORKER_URL  (required)  e.g. https://muse-cloudflare-webhook.example.workers.dev
 *   ADMIN_TOKEN (required)  must match the Worker's ADMIN_TOKEN secret
 *   INBOX_DIR   (default ~/muse-webhook-inbox)
 *   POLL_MS     (default 15000)
 *   NODE_USE_ENV_PROXY=1    required when http_proxy/https_proxy are set:
 *                           Node's fetch otherwise ignores the proxy and
 *                           every poll fails with a bare "fetch failed".
 *
 * Run reporting (used by the agent after processing an event):
 *   muse-cloudflare-webhook report <event-id> <processing|succeeded|failed> [summary]
 * The bridge itself marks runs "delivered" (via the Worker's ack); the agent
 * marks processing/succeeded/failed with this command, which is what makes
 * the endpoint's run history complete.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const WORKER_URL = (process.env.WORKER_URL ?? "").replace(/\/$/, "");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";
const INBOX_DIR = process.env.INBOX_DIR ?? join(homedir(), "muse-webhook-inbox");
const POLL_MS = Number(process.env.POLL_MS ?? "15000");

if (!WORKER_URL || !ADMIN_TOKEN) {
  console.error("bridge: WORKER_URL and ADMIN_TOKEN are required");
  process.exit(1);
}

const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${WORKER_URL}${path}`, { ...init, headers });
}

async function writeEvent(event: {
  id: string;
  hook: string;
}): Promise<void> {
  const dir = join(INBOX_DIR, event.hook);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${event.id}.tmp`);
  const dest = join(dir, `${event.id}.json`);
  await writeFile(tmp, JSON.stringify(event, null, 2) + "\n", "utf8");
  await rename(tmp, dest); // atomic: the agent never sees a partial file
}

async function pollOnce(): Promise<void> {
  const listRes = await api("/inbox");
  if (!listRes.ok) throw new Error(`list failed: HTTP ${listRes.status}`);
  const { keys } = (await listRes.json()) as { keys: string[] };

  for (const key of keys) {
    const res = await api(`/inbox/${encodeURIComponent(key)}`);
    if (!res.ok) continue; // expired or acked by someone else; next poll resyncs
    const event = (await res.json()) as { id: string; hook: string };
    await writeEvent(event);
    await api(`/inbox/${encodeURIComponent(key)}/ack`, { method: "POST" });
    console.log(`bridge: delivered ${event.hook}/${event.id}`);
  }
}

if (process.argv[2] === "report") {
  const [, , , id, status, ...rest] = process.argv;
  if (!id || !status) {
    console.error("usage: muse-cloudflare-webhook report <event-id> <status> [summary]");
    process.exit(1);
  }
  const res = await api(`/admin/runs/${encodeURIComponent(id)}/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status, summary: rest.join(" ") || undefined }),
  });
  console.log(await res.text());
  process.exit(res.ok ? 0 : 1);
}

// Node's fetch ignores http_proxy/https_proxy unless NODE_USE_ENV_PROXY=1
// is set in the process environment. Behind a proxy, polls then fail with a
// bare "fetch failed" — warn loudly at startup instead of failing silently.
const proxyVar = ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"].find(
  (name) => process.env[name],
);
if (proxyVar && process.env.NODE_USE_ENV_PROXY !== "1") {
  console.warn(
    `bridge: warning: ${proxyVar} is set but NODE_USE_ENV_PROXY is not "1"; ` +
      "Node's fetch will ignore the proxy and polls may fail with \"fetch failed\". " +
      "Set NODE_USE_ENV_PROXY=1 in the bridge's environment (e.g. its systemd EnvironmentFile).",
  );
}

console.log(`bridge: polling ${WORKER_URL} every ${POLL_MS}ms -> ${INBOX_DIR}`);
for (;;) {
  try {
    await pollOnce();
  } catch (err) {
    console.error(`bridge: poll failed: ${(err as Error).message}`);
  }
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}
