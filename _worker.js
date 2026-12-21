// Last Country backend: Cloudflare Pages advanced mode (_worker.js) + D1.
// _worker.js is deployed as-is with no compilation, so this works with the
// dashboard drag-and-drop zip upload, Git integration, and Wrangler alike.
// (A functions/ folder would NOT work with dashboard zip uploads.)
// API: POST /actions. Everything else is served from static assets.
// Implements exactly the records contract the frontend already calls, so
// the frontend needs zero changes:
//   records.list    {collection, limit, cursor?}         -> {records, next_cursor}
//   records.create  {collection, value, idempotency_key?} -> {id}
//   records.replace {collection, id, value}               -> {id}
// Success: {data: ...}   Failure: {error: "..."} with a non-2xx status.

const COLLECTIONS = new Set([
  "round1_seed_snapshots",
  "contributions",
  "ranking_reveals",
  "ranking_ballots",
  "season_final_rankings",
  "season4_roulette_finale_ballots",
  "device_country_state",
  "global_change_lock",
  "champion_results",
]);
const MAX_LIMIT = 100;
const MAX_VALUE_BYTES = 256 * 1024;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const fail = (msg, status = 400) => json({ error: msg }, status);

const validCollection = (c) => typeof c === "string" && COLLECTIONS.has(c);

function encodeValue(v) {
  if (v === null || typeof v !== "object") return null;
  const s = JSON.stringify(v);
  return new TextEncoder().encode(s).length <= MAX_VALUE_BYTES ? s : null;
}

const rowToRecord = (r) => ({
  id: r.id,
  value: JSON.parse(r.value),
  created_at: r.created_at,
  updated_at: r.updated_at,
});

async function handleActionsPost({ request, env }) {
  if (!env.DB) return fail("Database binding DB is not configured", 500);
  let body;
  try {
    body = await request.json();
  } catch {
    return fail("Invalid JSON");
  }
  // The compiled frontend sends {action: "records_list", collection, ...}
  // (underscores, args spread at top level); accept that and the
  // {action: "records.list", args: {...}} shape too.
  const rawAction = body?.action;
  const action =
    typeof rawAction === "string" ? rawAction.replace(/_/g, ".") : rawAction;
  const args =
    body && typeof body.args === "object" && body.args !== null
      ? body.args
      : (body ?? {});
  try {
    switch (action) {
      case "records.list":
        return await list(env.DB, args);
      case "records.create":
        return await create(env.DB, args);
      case "records.replace":
        return await replace(env.DB, args);
      default:
        return fail(`Unknown action: ${action}`);
    }
  } catch (e) {
    console.error(e);
    return fail("Server error", 500);
  }
}

const handleActionsGet = () =>
  new Response("lastcountry actions endpoint: POST only", {
    status: 405,
    headers: { "content-type": "text/plain" },
  });

async function list(db, { collection, limit, cursor }) {
  if (!validCollection(collection)) return fail("Unknown collection");
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), MAX_LIMIT);
  const after = parseInt(cursor, 10);
  const stmt = Number.isFinite(after)
    ? db
        .prepare(
          "SELECT seq, id, value, created_at, updated_at FROM records " +
            "WHERE collection = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
        )
        .bind(collection, after, lim + 1)
    : db
        .prepare(
          "SELECT seq, id, value, created_at, updated_at FROM records " +
            "WHERE collection = ? ORDER BY seq ASC LIMIT ?",
        )
        .bind(collection, lim + 1);
  const { results } = await stmt.all();
  const page = results.slice(0, lim);
  return json({
    data: {
      records: page.map(rowToRecord),
      next_cursor: results.length > lim ? String(page[page.length - 1].seq) : null,
    },
  });
}

async function create(db, { collection, value, idempotency_key }) {
  if (!validCollection(collection)) return fail("Unknown collection");
  const encoded = encodeValue(value);
  if (encoded === null) return fail("Invalid or oversized value");
  const key =
    typeof idempotency_key === "string" && idempotency_key.length <= 200
      ? idempotency_key
      : null;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  // INSERT OR IGNORE: a retried create with the same idempotency key
  // inserts nothing, and we return the original row's id below.
  await db
    .prepare(
      "INSERT OR IGNORE INTO records " +
        "(id, collection, value, idempotency_key, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id, collection, encoded, key, now, now)
    .run();
  if (key) {
    const row = await db
      .prepare("SELECT id FROM records WHERE collection = ? AND idempotency_key = ?")
      .bind(collection, key)
      .first();
    return json({ data: { id: row.id } });
  }
  return json({ data: { id } });
}

async function replace(db, { collection, id, value }) {
  if (!validCollection(collection)) return fail("Unknown collection");
  if (typeof id !== "string" || !id || id.length > 200) return fail("Invalid id");
  const encoded = encodeValue(value);
  if (encoded === null) return fail("Invalid or oversized value");
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      "UPDATE records SET value = ?, updated_at = ? WHERE collection = ? AND id = ?",
    )
    .bind(encoded, now, collection, id)
    .run();
  if (!res.meta?.changes) return fail("Record not found", 404);
  return json({ data: { id } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The app fetches relative "actions"; match any path ending in /actions
    // so it still works if the page was opened from a subpath.
    if (url.pathname === "/actions" || url.pathname.endsWith("/actions")) {
      if (request.method === "POST") return handleActionsPost({ request, env });
      return handleActionsGet();
    }
    const asset = await env.ASSETS.fetch(request);
    if (asset.status === 404 && request.method === "GET" && !url.pathname.includes(".")) {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
    }
    return asset;
  },
};
