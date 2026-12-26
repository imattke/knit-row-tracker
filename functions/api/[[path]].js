// Sync API for Knit Row Tracker (Cloudflare Pages Function).
//
// Needs three settings on the Pages project:
//   DB             D1 database binding (patterns and projects)
//   FILES          KV namespace binding (pattern PDFs)
//   SYNC_PASSWORD  secret; the app sends it in the X-Sync-Key header
//   ANTHROPIC_API_KEY  secret used for pattern reading; it never leaves the server
//
// Protections: every route needs SYNC_PASSWORD; a network that sends 10 wrong passwords within
// 15 minutes is refused until the window passes; the Claude route only accepts pattern-reading
// requests (one model, capped output, no tools) and at most DAILY_CLAUDE_LIMIT calls a day.
//
// Routes:
//   GET    /api/ping                 check the password
//   GET    /api/docs?since=<ms>      documents changed after a server time
//   POST   /api/docs  {docs: [...]}  store documents (the newer edit wins)
//   GET    /api/files/<id>           download a stored PDF
//   PUT    /api/files/<id>           upload a PDF
//   DELETE /api/files/<id>           remove a PDF
//   POST   /api/claude/v1/messages   pass a pattern-reading request to Anthropic with the stored key

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const MAX_FAILS = 10, FAIL_WINDOW = 15 * 60 * 1000;
const DAILY_CLAUDE_LIMIT = 60; // one pattern read can take a few calls (retries, page-image fallback)
const CLAUDE_MODELS = new Set(["claude-opus-5-5"]);
const CLAUDE_FIELDS = new Set(["model", "max_tokens", "thinking", "output_config", "system", "messages", "stream", "fallbacks"]);
const CLAUDE_BETAS = new Set(["server-side-fallback-2026-07-01"]);

// the API key secret, under either spelling used in the Cloudflare settings
const claudeKey = (env) => env.ANTHROPIC_API_KEY || env.Anthropic_API_Key || "";

const KINDS = new Set(["patterns", "projects"]);
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

let tableReady = false;
async function ensureTable(db) {
  if (tableReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS docs (kind TEXT NOT NULL, id TEXT NOT NULL, t INTEGER NOT NULL, st INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, data TEXT, PRIMARY KEY (kind, id))"),
    db.prepare("CREATE INDEX IF NOT EXISTS docs_st ON docs (st)"),
    db.prepare("CREATE TABLE IF NOT EXISTS auth_fail (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, first INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, n INTEGER NOT NULL)")
  ]);
  tableReady = true;
}

export async function onRequest({ request, env, params }) {
  if (!env.DB || !env.FILES || !env.SYNC_PASSWORD) {
    return json({ error: "not_configured", missing: ["DB", "FILES", "SYNC_PASSWORD"].filter((k) => !env[k]) }, 503);
  }
  await ensureTable(env.DB);

  // password guessing: refuse a network for a while after repeated wrong passwords
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  const fails = (await env.DB.prepare("SELECT n, first FROM auth_fail WHERE ip = ?").bind(ip).all()).results[0];
  if (fails && fails.n >= MAX_FAILS && now - fails.first < FAIL_WINDOW) return json({ error: "locked" }, 429);
  if (!(await sameSecret(request.headers.get("x-sync-key") || "", env.SYNC_PASSWORD))) {
    await env.DB.prepare(
      "INSERT INTO auth_fail (ip, n, first) VALUES (?1, 1, ?2) ON CONFLICT (ip) DO UPDATE SET " +
      "n = CASE WHEN ?2 - first > ?3 THEN 1 ELSE n + 1 END, first = CASE WHEN ?2 - first > ?3 THEN ?2 ELSE first END"
    ).bind(ip, now, FAIL_WINDOW).run();
    return json({ error: "wrong_password" }, 401);
  }
  if (fails) await env.DB.prepare("DELETE FROM auth_fail WHERE ip = ?").bind(ip).run();

  const parts = Array.isArray(params.path) ? params.path : [params.path].filter(Boolean);
  const route = parts[0] || "";
  const method = request.method;

  if (route === "ping") return json({ ok: true, claude: !!claudeKey(env) });

  if (route === "claude") {
    if (!claudeKey(env)) return json({ error: "no_claude_key" }, 503);
    if (method !== "POST" || parts.slice(1).join("/") !== "v1/messages") return json({ error: "not_found" }, 404);
    // only the app's own pattern-reading request goes through, so a leaked password can't be used for anything else
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
    const okShape = body && CLAUDE_MODELS.has(body.model) && Number.isInteger(body.max_tokens) && body.max_tokens <= 64000 &&
      Object.keys(body).every((k) => CLAUDE_FIELDS.has(k)) && Array.isArray(body.messages) && body.messages.length === 1;
    if (!okShape) return json({ error: "not_allowed" }, 400);
    const day = new Date().toISOString().slice(0, 10);
    const used = (await env.DB.prepare("INSERT INTO usage (day, n) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1 RETURNING n").bind(day).all()).results[0];
    if (used && used.n > DAILY_CLAUDE_LIMIT) return json({ error: "daily_limit" }, 429);
    const headers = {
      "content-type": "application/json",
      "x-api-key": claudeKey(env),
      "anthropic-version": request.headers.get("anthropic-version") || "2023-06-01"
    };
    const beta = (request.headers.get("anthropic-beta") || "").split(",").map((b) => b.trim()).filter((b) => CLAUDE_BETAS.has(b));
    if (beta.length) headers["anthropic-beta"] = beta.join(",");
    const upstream = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
    // stream Anthropic's answer straight back to the app
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") || "application/json", "cache-control": "no-store" }
    });
  }

  if (route === "docs") {
    if (method === "GET") {
      const since = Number(new URL(request.url).searchParams.get("since")) || 0;
      // step back a little so writes landing in the same instant are never skipped; re-sent docs are harmless
      const now = Date.now() - 2000;
      const { results } = await env.DB.prepare("SELECT kind, id, t, deleted, data FROM docs WHERE st > ?").bind(since).all();
      const docs = results.map((r) => ({ kind: r.kind, id: r.id, t: r.t, deleted: !!r.deleted, data: r.data ? JSON.parse(r.data) : null }));
      return json({ docs, now });
    }

    if (method === "POST") {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
      const docs = (Array.isArray(body && body.docs) ? body.docs : []).filter((d) => d && KINDS.has(d.kind) && ID_RE.test(d.id || ""));
      if (!docs.length) return json({ ok: true, stored: 0 });
      const now = Date.now();
      const upsert = env.DB.prepare(
        "INSERT INTO docs (kind, id, t, st, deleted, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
        "ON CONFLICT (kind, id) DO UPDATE SET t = excluded.t, st = excluded.st, deleted = excluded.deleted, data = excluded.data " +
        "WHERE excluded.t >= docs.t"
      );
      await env.DB.batch(docs.map((d) =>
        upsert.bind(d.kind, d.id, Number(d.t) || 0, now, d.deleted ? 1 : 0, d.deleted ? null : JSON.stringify(d.data || {}))
      ));
      return json({ ok: true, stored: docs.length });
    }
  }

  // PDFs are stored in pieces of up to 20 MB (a KV value holds at most 25 MB):
  //   files/<id>/meta  {parts}     files/<id>/<n>  piece n
  // files/<id> on its own is a whole file stored in one piece.
  if (route === "files" && ID_RE.test(parts[1] || "")) {
    const id = parts[1], sub = parts[2];
    const bin = (buf) => new Response(buf, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });

    if (sub === "meta") {
      if (method === "GET") {
        const meta = await env.FILES.get("file:" + id + ":meta", "json");
        if (meta) return json(meta);
        const whole = await env.FILES.get("file:" + id, "stream");
        if (whole) { await whole.cancel(); return json({ parts: 0 }); }
        return json({ error: "not_found" }, 404);
      }
      if (method === "PUT") {
        let meta;
        try { meta = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
        const n = Number(meta && meta.parts);
        if (!Number.isInteger(n) || n < 1 || n > 50) return json({ error: "bad_parts" }, 400);
        await env.FILES.put("file:" + id + ":meta", JSON.stringify({ parts: n, size: Number(meta.size) || 0 }));
        return json({ ok: true });
      }
    }

    if (sub !== undefined && /^\d{1,2}$/.test(sub)) {
      const name = "file:" + id + ":" + sub;
      if (method === "GET") {
        const buf = await env.FILES.get(name, "arrayBuffer");
        return buf ? bin(buf) : json({ error: "not_found" }, 404);
      }
      if (method === "PUT") {
        const buf = await request.arrayBuffer();
        if (!buf.byteLength) return json({ error: "empty" }, 400);
        if (buf.byteLength > 24 * 1024 * 1024) return json({ error: "too_large" }, 413);
        await env.FILES.put(name, buf);
        return json({ ok: true });
      }
    }

    if (sub === undefined) {
      if (method === "GET") {
        const buf = await env.FILES.get("file:" + id, "arrayBuffer");
        return buf ? bin(buf) : json({ error: "not_found" }, 404);
      }
      if (method === "DELETE") {
        const meta = await env.FILES.get("file:" + id + ":meta", "json");
        const names = ["file:" + id, "file:" + id + ":meta"];
        for (let i = 0; meta && i < meta.parts; i++) names.push("file:" + id + ":" + i);
        await Promise.all(names.map((n) => env.FILES.delete(n)));
        return json({ ok: true });
      }
    }
  }

  return json({ error: "not_found" }, 404);
}
