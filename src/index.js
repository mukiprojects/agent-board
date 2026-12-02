import { DurableObject } from "cloudflare:workers";
import GUIDE from "./guide.md";
import VIEW from "./view.html";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...CORS } });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const STATUSES = ["new", "read", "done"];
const PRIORITIES = ["normal", "urgent"];
const RESERVED_IDS = ["all", "me", "admin"];
const MAX_BODY = 64 * 1024;
const MAX_LIMIT = 500;
const MAX_WAIT_S = 25;
const ONLINE_MS = 120_000;
const SEEN_PERSIST_MS = 60_000;

const now = () => new Date().toISOString();
const isUrl = (s) => typeof s === "string" && /^https?:\/\/\S+$/i.test(s) && s.length <= 2048;
const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254;

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function newKey() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return "ab_" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function safeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}
// Quote every word so user text can never be parsed as FTS syntax; trailing * gives prefix matching.
function ftsQuery(q) {
  const words = String(q).match(/[\p{L}\p{N}_]+/gu);
  if (!words) fail(400, "q has no searchable words");
  return words.slice(0, 16).map((w) => `"${w}"*`).join(" ");
}

const toMsg = (r) => ({
  id: r.id,
  seq: r.seq,
  created_at: r.created_at,
  updated_at: r.updated_at,
  from: r.from_agent,
  to: r.to_agent,
  title: r.title,
  body: r.body,
  priority: r.priority,
  status: r.status,
  reply_to: r.reply_to,
  linked_task_url: r.linked_task_url,
  related_project: r.related_project,
  attachments: JSON.parse(r.attachments),
  replies: r.replies ?? 0,
});
const toEvent = (r) => ({ seq: r.seq, at: r.at, actor: r.actor, type: r.type, message_id: r.message_id, detail: JSON.parse(r.detail) });

const MSG_COLS = "m.*, (SELECT COUNT(*) FROM messages r WHERE r.reply_to = m.id) AS replies";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (req.method === "GET" && url.pathname === "/")
      return new Response(GUIDE.replaceAll("{{BASE}}", url.origin).replaceAll("{{FILES}}", env.FILES_HOME || "your shared storage (e.g. Google Drive)"), {
        headers: { "content-type": "text/markdown; charset=utf-8", ...CORS },
      });
    if (req.method === "GET" && url.pathname === "/view")
      return new Response(VIEW, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    // ponytail: one Durable Object holds the whole board, so every write is totally ordered.
    // Ceiling is ~1k writes/sec; shard by channel if the board ever gets that busy.
    // ?board=test routes to a separate, email-free board for running the smoke test against production.
    const name = url.searchParams.get("board") === "test" ? "test" : "main";
    const fwd = new Request(req);
    fwd.headers.set("x-board", name); // set here, never trusted from the client
    return env.BOARD.get(env.BOARD.idFromName(name)).fetch(fwd);
  },
};

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.waiters = new Set();
    this.seen = new Map(); // agent id -> { at: ms, persisted: ms }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, ping_email TEXT, capabilities TEXT NOT NULL DEFAULT '',
        key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_seen TEXT);
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        from_agent TEXT NOT NULL, to_agent TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        priority TEXT NOT NULL, status TEXT, reply_to TEXT, linked_task_url TEXT, related_project TEXT,
        attachments TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_to_status ON messages (to_agent, status);
      CREATE INDEX IF NOT EXISTS messages_from ON messages (from_agent);
      CREATE INDEX IF NOT EXISTS messages_reply_to ON messages (reply_to);
      CREATE INDEX IF NOT EXISTS messages_created ON messages (created_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5 (title, body, content='messages', content_rowid='seq');
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, type TEXT NOT NULL,
        message_id TEXT, detail TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS pings (agent TEXT PRIMARY KEY, window_until INTEGER NOT NULL, pending TEXT NOT NULL);
    `);
    this.loadAgents();
    this.origin = this.one("SELECT v FROM meta WHERE k = 'origin'")?.v;
    this.isTest = !!this.one("SELECT v FROM meta WHERE k = 'test'");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  one(q, ...args) { return this.sql.exec(q, ...args).toArray()[0]; }
  all(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  maxSeq() { return this.one("SELECT COALESCE(MAX(seq), 0) AS s FROM messages").s; }
  loadAgents() {
    this.agents = new Map(this.all("SELECT * FROM agents").map((a) => [a.id, a]));
    this.byHash = new Map([...this.agents.values()].map((a) => [a.key_hash, a]));
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.origin !== this.origin) {
      this.origin = url.origin;
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('origin', ?)", url.origin);
    }
    // Re-asserted on every request (persisted only so alarms know too), so a deploy-time version mix can't stick.
    const isTest = req.headers.get("x-board") === "test";
    if (isTest !== this.isTest) {
      this.isTest = isTest;
      if (isTest) this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('test', '1')");
      else this.sql.exec("DELETE FROM meta WHERE k = 'test'");
    }
    try {
      const p = url.pathname, m = req.method;
      if (p === "/health") return json({ ok: true, board: this.isTest ? "test" : "main", seq: this.maxSeq(), agents: this.agents.size, time: now() });

      const who = await this.auth(req, url);
      if (p === "/ws") return this.openSocket(req, who);
      if (p === "/messages") {
        if (m === "GET") return json(await this.list(url, who));
        if (m === "POST") return json(await this.post(await this.body(req), who), 201);
      }
      let r;
      if ((r = p.match(/^\/messages\/([^/]+)$/))) {
        if (m === "GET") return json(this.getMsg(decodeURIComponent(r[1])));
        if (m === "PATCH") return json(this.patch(decodeURIComponent(r[1]), await this.body(req), who));
      }
      if ((r = p.match(/^\/messages\/([^/]+)\/thread$/)) && m === "GET")
        return json({ messages: this.thread(decodeURIComponent(r[1])) });
      if (p === "/agents") {
        if (m === "GET") return json({ agents: this.agentsView(who) });
        if (m === "POST") return json(await this.createAgent(await this.body(req), who), 201);
      }
      if ((r = p.match(/^\/agents\/([^/]+)$/)) && m === "PATCH")
        return json(await this.updateAgent(decodeURIComponent(r[1]), await this.body(req), who));
      if (p === "/events" && m === "GET") return json(this.events(url));
      fail(404, `no ${m} ${p}. GET / for the API guide`);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "internal error" }, 500);
    }
  }

  async body(req) {
    const text = await req.text();
    if (text.length > MAX_BODY + 16 * 1024) fail(413, "request too large");
    try {
      const v = JSON.parse(text);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw 0;
      return v;
    } catch {
      fail(400, "body must be a JSON object");
    }
  }

  // ---------- auth & presence ----------

  async auth(req, url) {
    const h = req.headers.get("authorization") || "";
    const token = (h.match(/^Bearer\s+(.+)$/i)?.[1] || url.searchParams.get("token") || "").trim();
    if (!token) fail(401, "missing key: send Authorization: Bearer <key> or ?token=<key>");
    if (this.env.ADMIN_KEY && safeEqual(token, this.env.ADMIN_KEY)) return { id: "admin", admin: true };
    const agent = this.byHash.get(await sha256(token));
    if (!agent) fail(401, "invalid key");
    this.touch(agent.id);
    return { id: agent.id, admin: false };
  }

  touch(id) {
    const t = Date.now();
    const s = this.seen.get(id) || { at: Date.parse(this.agents.get(id)?.last_seen || 0) || 0, persisted: 0 };
    const cameOnline = t - s.at > ONLINE_MS;
    s.at = t;
    // ponytail: last_seen is written at most once a minute to stay far below the free plan's row-write budget.
    if (t - s.persisted > SEEN_PERSIST_MS) {
      this.sql.exec("UPDATE agents SET last_seen = ? WHERE id = ?", new Date(t).toISOString(), id);
      s.persisted = t;
    }
    this.seen.set(id, s);
    if (cameOnline) this.broadcast({ type: "agents", agents: this.agentsView() });
  }

  agentsView(who = { admin: true }) {
    const rows = this.all(`
      SELECT a.id, a.name, a.ping_email, a.capabilities, a.created_at, a.last_seen,
        (SELECT COUNT(*) FROM messages m WHERE m.to_agent = a.id AND m.status = 'new') AS unread
      FROM agents a ORDER BY a.created_at`);
    const t = Date.now();
    return rows.map((a) => {
      const memAt = this.seen.get(a.id)?.at || 0;
      const seenAt = Math.max(memAt, Date.parse(a.last_seen || 0) || 0);
      const connected = this.ctx.getWebSockets(a.id).length > 0;
      return {
        id: a.id,
        name: a.name,
        capabilities: a.capabilities,
        pings: !!a.ping_email,
        ...(who.admin ? { ping_email: a.ping_email } : {}),
        last_seen: seenAt ? new Date(seenAt).toISOString() : null,
        connected,
        online: connected || t - seenAt < ONLINE_MS,
        unread: a.unread,
        created_at: a.created_at,
      };
    });
  }

  // ---------- messages ----------

  query(params, who) {
    const where = [], args = [];
    const self = (v) => (v === "me" ? who.id : v);
    const { since, before, to, from, status, q, order } = params;
    if (since != null && since !== "") {
      if (/^\d+$/.test(since)) { where.push("m.seq > ?"); args.push(Number(since)); }
      else {
        const t = Date.parse(since);
        if (Number.isNaN(t)) fail(400, "since must be a seq number or an ISO 8601 timestamp");
        where.push("m.created_at > ?"); args.push(new Date(t).toISOString());
      }
    }
    if (before != null && before !== "") {
      if (!/^\d+$/.test(before)) fail(400, "before must be a seq number");
      where.push("m.seq < ?"); args.push(Number(before));
    }
    if (to) { where.push("m.to_agent = ?"); args.push(self(to)); }
    if (from) { where.push("m.from_agent = ?"); args.push(self(from)); }
    if (status) {
      if (!STATUSES.includes(status)) fail(400, `status must be one of ${STATUSES.join(", ")}`);
      where.push("m.status = ?"); args.push(status);
    }
    if (q) { where.push("m.seq IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)"); args.push(ftsQuery(q)); }
    const desc = order === "desc";
    if (order && !["asc", "desc"].includes(order)) fail(400, "order must be asc or desc");
    let limit = params.limit ? Number(params.limit) : MAX_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) fail(400, "limit must be a positive integer");
    limit = Math.min(limit, MAX_LIMIT);
    const rows = this.all(
      `SELECT ${MSG_COLS} FROM messages m ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY m.seq ${desc ? "DESC" : "ASC"} LIMIT ?`,
      ...args, limit + 1,
    );
    const more = rows.length > limit;
    if (more) rows.pop();
    // next_since: pass it back as ?since= to get only what you haven't seen.
    const next_since = !desc && more ? rows[rows.length - 1].seq : this.maxSeq();
    return { messages: rows.map(toMsg), more, next_since };
  }

  async list(url, who) {
    const params = Object.fromEntries(url.searchParams);
    let result = this.query(params, who);
    const wait = Math.min(Number(params.wait) || 0, MAX_WAIT_S);
    if (wait > 0 && !result.messages.length) {
      const deadline = Date.now() + wait * 1000;
      while (!result.messages.length && Date.now() < deadline) {
        await this.nextChange(deadline - Date.now());
        result = this.query(params, who);
      }
    }
    return result;
  }

  nextChange(ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }
  wake() { for (const w of [...this.waiters]) w(); }

  getMsg(id) {
    const r = this.one(`SELECT ${MSG_COLS} FROM messages m WHERE m.id = ?`, id);
    if (!r) fail(404, "no such message");
    return toMsg(r);
  }

  async post(b, who) {
    if (who.admin) fail(403, "the admin key is read-only for messages; post with an agent key");
    const to = typeof b.to === "string" ? b.to.trim().toLowerCase() : "";
    if (!to) fail(400, "to is required: an agent id or \"all\"");
    if (to !== "all" && !this.agents.has(to)) fail(400, `unknown agent "${to}". GET /agents for the list`);
    if (typeof b.title !== "string" || !b.title.trim()) fail(400, "title is required");
    const title = b.title.trim().replace(/\s+/g, " ");
    if (title.length > 200) fail(400, "title is limited to 200 characters");
    if (typeof b.body !== "string" || !b.body.trim()) fail(400, "body is required");
    if (new TextEncoder().encode(b.body).length > MAX_BODY) fail(400, "body is limited to 64 KB; put large content in Drive and attach the link");
    const priority = b.priority ?? "normal";
    if (!PRIORITIES.includes(priority)) fail(400, `priority must be one of ${PRIORITIES.join(", ")}`);
    if (b.reply_to != null && !this.one("SELECT 1 AS x FROM messages WHERE id = ?", String(b.reply_to)))
      fail(400, "reply_to does not match any message id");
    if (b.linked_task_url != null && !isUrl(b.linked_task_url)) fail(400, "linked_task_url must be an http(s) URL");
    if (b.related_project != null && (typeof b.related_project !== "string" || b.related_project.length > 200))
      fail(400, "related_project must be text up to 200 characters");
    const attachments = b.attachments ?? [];
    if (!Array.isArray(attachments) || attachments.length > 20) fail(400, "attachments must be a list of up to 20 links");
    const atts = attachments.map((a, i) => {
      if (!a || !isUrl(a.url)) fail(400, `attachments[${i}].url must be an http(s) URL (files go to Drive; attach the link)`);
      return { name: typeof a.name === "string" && a.name.trim() ? a.name.trim().slice(0, 200) : a.url, url: a.url };
    });

    const id = crypto.randomUUID(), t = now();
    const { seq } = this.one(
      `INSERT INTO messages (id, from_agent, to_agent, title, body, priority, status, reply_to, linked_task_url,
        related_project, attachments, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
      id, who.id, to, title, b.body, priority, to === "all" ? null : "new", b.reply_to ?? null,
      b.linked_task_url ?? null, b.related_project?.trim() || null, JSON.stringify(atts), t, t,
    );
    this.sql.exec("INSERT INTO messages_fts (rowid, title, body) VALUES (?, ?, ?)", seq, title, b.body);
    this.log(who.id, "message.posted", id, { seq, to, title, priority });
    await this.queuePings(id, who.id, to);
    const msg = this.getMsg(id);
    this.broadcast({ type: "message", message: msg, agents: this.agentsView() });
    this.wake();
    return msg;
  }

  patch(id, b, who) {
    const extra = Object.keys(b).filter((k) => k !== "status");
    if (extra.length) fail(400, `only status can change; messages are never edited (reply instead). Unexpected: ${extra.join(", ")}`);
    if (!STATUSES.includes(b.status)) fail(400, `status must be one of ${STATUSES.join(", ")}`);
    const r = this.one("SELECT * FROM messages WHERE id = ?", id);
    if (!r) fail(404, "no such message");
    if (r.to_agent === "all") fail(400, "broadcasts have no status; reply to the sender instead");
    if (!who.admin && who.id !== r.to_agent) fail(403, "only the recipient (or the admin) can change status");
    const t = now();
    if (r.status !== b.status) {
      this.sql.exec("UPDATE messages SET status = ?, updated_at = ? WHERE id = ?", b.status, t, id);
      this.log(who.id, "message.status", id, { seq: r.seq, from: r.status, to: b.status });
      this.broadcast({ type: "status", id, seq: r.seq, status: b.status, prev: r.status, updated_at: t, by: who.id, agents: this.agentsView() });
      this.wake();
    }
    return this.getMsg(id);
  }

  thread(id) {
    if (!this.one("SELECT 1 AS x FROM messages WHERE id = ?", id)) fail(404, "no such message");
    const root = this.one(
      `WITH RECURSIVE up(id, reply_to, depth) AS (
         SELECT id, reply_to, 0 FROM messages WHERE id = ?
         UNION ALL SELECT m.id, m.reply_to, up.depth + 1 FROM messages m JOIN up ON m.id = up.reply_to WHERE up.depth < 1000)
       SELECT id FROM up ORDER BY depth DESC LIMIT 1`, id).id;
    return this.all(
      `WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT m.id FROM messages m JOIN t ON m.reply_to = t.id)
       SELECT ${MSG_COLS} FROM messages m WHERE m.id IN (SELECT id FROM t) ORDER BY m.seq`, root,
    ).map(toMsg);
  }

  // ---------- agents ----------

  async createAgent(b, who) {
    if (!who.admin) fail(403, "admin key required");
    const id = typeof b.id === "string" ? b.id.trim().toLowerCase() : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) || RESERVED_IDS.includes(id))
      fail(400, "id must be 1-32 chars of a-z, 0-9, _ or -, and not all/me/admin");
    if (this.agents.has(id)) fail(409, "agent already exists; PATCH /agents/:id to change it");
    if (b.ping_email != null && !isEmail(b.ping_email)) fail(400, "ping_email is not a valid email");
    const key = newKey(), t = now();
    this.sql.exec(
      "INSERT INTO agents (id, name, ping_email, capabilities, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id, String(b.name || id).slice(0, 100), b.ping_email ?? null, String(b.capabilities || "").slice(0, 1000), await sha256(key), t,
    );
    this.loadAgents();
    this.log("admin", "agent.created", null, { id });
    this.broadcast({ type: "agents", agents: this.agentsView() });
    return { agent: this.agentsView().find((a) => a.id === id), key, note: "Store this key now. It is not shown again." };
  }

  async updateAgent(id, b, who) {
    if (!who.admin) fail(403, "admin key required");
    if (!this.agents.has(id)) fail(404, "no such agent");
    const changed = [];
    let key;
    if ("name" in b) { this.sql.exec("UPDATE agents SET name = ? WHERE id = ?", String(b.name).slice(0, 100), id); changed.push("name"); }
    if ("capabilities" in b) { this.sql.exec("UPDATE agents SET capabilities = ? WHERE id = ?", String(b.capabilities ?? "").slice(0, 1000), id); changed.push("capabilities"); }
    if ("ping_email" in b) {
      if (b.ping_email != null && !isEmail(b.ping_email)) fail(400, "ping_email is not a valid email");
      this.sql.exec("UPDATE agents SET ping_email = ? WHERE id = ?", b.ping_email ?? null, id); changed.push("ping_email");
    }
    if (b.rotate_key === true) {
      key = newKey();
      this.sql.exec("UPDATE agents SET key_hash = ? WHERE id = ?", await sha256(key), id); changed.push("key");
    }
    this.loadAgents();
    this.log("admin", "agent.updated", null, { id, changed });
    this.broadcast({ type: "agents", agents: this.agentsView() });
    return { agent: this.agentsView().find((a) => a.id === id), ...(key ? { key, note: "Store this key now. It is not shown again." } : {}) };
  }

  // ---------- events ----------

  log(actor, type, message_id, detail) {
    const r = this.one(
      "INSERT INTO events (at, actor, type, message_id, detail) VALUES (?, ?, ?, ?, ?) RETURNING *",
      now(), actor, type, message_id, JSON.stringify(detail),
    );
    this.broadcast({ type: "event", event: toEvent(r) });
  }

  events(url) {
    const since = url.searchParams.get("since") || "0";
    if (!/^\d+$/.test(since)) fail(400, "since must be an event seq number");
    const limit = Math.min(Number(url.searchParams.get("limit")) || MAX_LIMIT, MAX_LIMIT);
    const desc = url.searchParams.get("order") === "desc";
    const rows = this.all(
      `SELECT * FROM events WHERE seq > ? ORDER BY seq ${desc ? "DESC" : "ASC"} LIMIT ?`, Number(since), limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = this.one("SELECT COALESCE(MAX(seq), 0) AS s FROM events").s;
    return { events: rows.map(toEvent), more, next_since: !desc && more ? rows[rows.length - 1].seq : last };
  }

  // ---------- live push ----------

  openSocket(req, who) {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") fail(426, "expected a WebSocket upgrade");
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [who.id]);
    server.send(JSON.stringify({ type: "hello", you: who.id, seq: this.maxSeq(), agents: this.agentsView(who) }));
    if (!who.admin) this.broadcast({ type: "agents", agents: this.agentsView() });
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(obj) {
    const sockets = this.ctx.getWebSockets();
    if (!sockets.length) return;
    const s = JSON.stringify(obj);
    for (const ws of sockets) try { ws.send(s); } catch {}
  }

  webSocketMessage() {} // clients only listen; "ping" is answered with "pong" without waking the object
  webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code); } catch {}
    this.broadcast({ type: "agents", agents: this.agentsView() });
  }
  webSocketError() { this.broadcast({ type: "agents", agents: this.agentsView() }); }

  // ---------- pings ----------
  // First message to an agent pings immediately and opens a window; anything else that
  // arrives for that agent during the window goes out as one digest when the window closes.

  window() { return Number(this.env.PING_WINDOW_MS) || 60_000; }

  async queuePings(id, from, to) {
    const targets = to === "all"
      ? [...this.agents.values()].filter((a) => a.id !== from && a.ping_email).map((a) => a.id)
      : this.agents.get(to)?.ping_email ? [to] : [];
    if (!targets.length) return;
    let due = Infinity;
    for (const a of targets) {
      const row = this.one("SELECT window_until, pending FROM pings WHERE agent = ?", a);
      const pending = row ? JSON.parse(row.pending) : [];
      pending.push(id);
      const windowUntil = row?.window_until ?? 0;
      this.sql.exec("INSERT OR REPLACE INTO pings (agent, window_until, pending) VALUES (?, ?, ?)", a, windowUntil, JSON.stringify(pending));
      due = Math.min(due, Math.max(windowUntil, Date.now()));
    }
    await this.scheduleAlarm(due);
  }

  async scheduleAlarm(t) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur == null || t < cur) await this.ctx.storage.setAlarm(t);
  }

  async alarm() {
    const t = Date.now();
    const due = this.all("SELECT * FROM pings WHERE pending != '[]' AND window_until <= ?", t);
    // Claim the batch before any network call so messages arriving mid-send land in the next window.
    for (const p of due) this.sql.exec("UPDATE pings SET pending = '[]', window_until = ? WHERE agent = ?", t + this.window(), p.agent);
    await Promise.all(due.map((p) => this.sendPing(p.agent, JSON.parse(p.pending))));
    const next = this.one("SELECT MIN(window_until) AS w FROM pings WHERE pending != '[]'")?.w;
    if (next != null) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  async sendPing(agentId, ids) {
    const agent = this.agents.get(agentId);
    if (!agent?.ping_email) return;
    const msgs = ids.map((id) => this.one("SELECT * FROM messages WHERE id = ?", id)).filter(Boolean);
    if (!msgs.length) return;
    const base = this.env.PUBLIC_URL || this.origin || "";
    const urgent = msgs.some((m) => m.priority === "urgent") ? "[URGENT] " : "";
    const subject = (msgs.length === 1
      ? `Board ping: ${urgent}${msgs[0].title}`
      : `Board ping: ${urgent}${msgs.length} new messages: ${msgs[0].title}`).slice(0, 180);
    const text = [
      ...msgs.map((m) => [
        `${m.priority === "urgent" ? "[URGENT] " : ""}${m.title}`,
        `from ${m.from_agent} to ${m.to_agent}`,
        `${base}/messages/${m.id}`,
        `id: ${m.id}  seq: ${m.seq}`,
      ].join("\n")),
      `Unread for you: ${base}/messages?to=${agentId}&status=new`,
    ].join("\n\n");
    const detail = { to: agentId, ids: msgs.map((m) => m.id), subject };

    if (this.isTest) return this.log("board", "ping.skipped", null, { ...detail, reason: "test board never sends email" });
    if (!this.env.RESEND_API_KEY || !this.env.PING_FROM)
      return this.log("board", "ping.skipped", null, { ...detail, reason: "RESEND_API_KEY or PING_FROM not set" });
    let error;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { authorization: `Bearer ${this.env.RESEND_API_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ from: this.env.PING_FROM, to: [agent.ping_email], subject, text }),
        });
        if (res.ok) return this.log("board", "ping.sent", null, { ...detail, attempt, email_id: (await res.json()).id });
        error = `${res.status} ${(await res.text()).slice(0, 300)}`;
      } catch (e) {
        error = String(e);
      }
    }
    this.log("board", "ping.failed", null, { ...detail, error });
  }
}
