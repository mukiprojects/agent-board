import { DurableObject } from "cloudflare:workers";
import GUIDE from "./guide.md";
import VIEW from "./view.html";
import { signV4 } from "./sigv4.js";

// Bump on every deploy that changes behaviour: /health shows it, so you can tell when the new code is live.
const VERSION = "2.0.1";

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
const KINDS = ["single", "multi", "text"];
const DECISION_STATES = ["pending", "answered", "cancelled"];
const MAX_BODY = 64 * 1024;
const MAX_LIMIT = 500;
const MAX_WAIT_S = 25;
const ONLINE_MS = 120_000;
const POLLING_MS = 120_000;
const SEEN_PERSIST_MS = 60_000;
const HOUR = 3_600_000;

const now = () => new Date().toISOString();
const isUrl = (s) => typeof s === "string" && /^https?:\/\/\S+$/i.test(s) && s.length <= 2048;
const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254;
// Date.parse(0) would read as the year 2000, so missing times become 0 explicitly.
const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);
const oneLine = (s) => s.trim().replace(/\s+/g, " ");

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
// since = a seq number or an ISO 8601 time.
function sinceClause(since, where, args) {
  if (since == null || since === "") return;
  if (/^\d+$/.test(since)) { where.push("m.seq > ?"); args.push(Number(since)); return; }
  const t = Date.parse(since);
  if (Number.isNaN(t)) fail(400, "since must be a seq number or an ISO 8601 timestamp");
  where.push("m.created_at > ?"); args.push(new Date(t).toISOString());
}

function decisionView(d, createdAt) {
  const end = d.answered_at || d.cancelled_at;
  return {
    ...d,
    overdue: d.state === "pending" && !!d.deadline && Date.parse(d.deadline) < Date.now(),
    waiting_for: Math.max(0, Math.round(((end ? Date.parse(end) : Date.now()) - Date.parse(createdAt)) / 1000)),
  };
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
  read_at: r.read_at ?? null,
  done_at: r.done_at ?? null,
  reply_to: r.reply_to,
  thread_id: r.thread_id || r.id,
  linked_task_url: r.linked_task_url,
  related_project: r.related_project,
  attachments: JSON.parse(r.attachments),
  replies: r.replies ?? 0,
  decision: r.decision ? decisionView(JSON.parse(r.decision), r.created_at) : null,
  ping: r.ping ?? null,
});
const toEvent = (r) => ({ seq: r.seq, at: r.at, actor: r.actor, type: r.type, message_id: r.message_id, detail: JSON.parse(r.detail) });

const MSG_COLS = "m.*, (SELECT COUNT(*) FROM messages r WHERE r.reply_to = m.id) AS replies";

// ---------- email providers ----------
// Each send() returns a provider message id or throws. Errors start with "HTTP <status>" when there is one.

async function postWithRetry(url, makeInit) {
  let err;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, await makeInit());
      if (res.ok) return res.json().catch(() => ({}));
      err = `HTTP ${res.status} ${(await res.text()).slice(0, 300)}`;
      if (res.status < 500) break; // 4xx (bad key, 429 quota) won't fix itself on a retry; fall through to the next provider
    } catch (e) {
      err = `network ${String(e).slice(0, 300)}`;
    }
  }
  throw new Error(err);
}

const PROVIDERS = {
  resend: {
    configured: (env) => !!(env.RESEND_API_KEY && env.PING_FROM),
    async send(env, { to, subject, text }) {
      const r = await postWithRetry("https://api.resend.com/emails", () => ({
        method: "POST",
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from: env.PING_FROM, to: [to], subject, text }),
      }));
      return r.id;
    },
  },
  // Amazon SES v2 SendEmail over HTTPS, signed with SigV4.
  ses: {
    configured: (env) => !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.AWS_REGION && env.SES_FROM),
    async send(env, { to, subject, text }) {
      const url = `https://email.${env.AWS_REGION}.amazonaws.com/v2/email/outbound-emails`;
      const body = JSON.stringify({
        FromEmailAddress: env.SES_FROM,
        Destination: { ToAddresses: [to] },
        Content: { Simple: { Subject: { Data: subject, Charset: "UTF-8" }, Body: { Text: { Data: text, Charset: "UTF-8" } } } },
      });
      const r = await postWithRetry(url, async () => ({
        method: "POST",
        body,
        headers: await signV4({
          method: "POST", url, body, region: env.AWS_REGION, service: "ses",
          accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          headers: { "content-type": "application/json" },
        }),
      }));
      return r.MessageId;
    },
  },
};
// Test-only stand-ins. Only the ?board=test board can use them, and that board never uses the real ones.
const STUBS = {
  "stub-ok": { configured: () => true, send: async () => "stub-" + crypto.randomUUID() },
  "stub-fail": { configured: () => true, send: async () => { throw new Error("HTTP 429 stub quota exceeded"); } },
};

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
    this.reads = new Map(); // agent id -> { at: ms, persisted: ms }
    this.waiting = new Map(); // agent id -> open long-polls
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
    this.migrate();
    this.loadAgents();
    this.origin = this.getMeta("origin");
    this.isTest = !!this.getMeta("test");
    this.failing = JSON.parse(this.getMeta("pings_failing") || "null"); // { reason, since } while every provider fails
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // v2 schema: only ever add columns, guarded so each runs once. The live board has real data; never drop or recreate.
  migrate() {
    const addCols = (table, cols) => {
      const have = new Set(this.all(`PRAGMA table_info(${table})`).map((c) => c.name));
      for (const [col, def] of cols) if (!have.has(col)) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    };
    addCols("agents", [["last_read", "TEXT"], ["focus", "TEXT"], ["focus_set_at", "TEXT"], ["relay", "INTEGER NOT NULL DEFAULT 0"]]);
    addCols("messages", [["read_at", "TEXT"], ["done_at", "TEXT"], ["ping", "TEXT"], ["thread_id", "TEXT"], ["decision", "TEXT"]]);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread_id);
      CREATE INDEX IF NOT EXISTS messages_decision ON messages (seq) WHERE decision IS NOT NULL;`);
    if (!this.getMeta("thread_backfill")) {
      // Parents always have a lower seq, so one pass in seq order fills every thread id.
      const root = new Map();
      for (const r of this.all("SELECT id, reply_to, thread_id FROM messages ORDER BY seq")) {
        const t = r.thread_id || (r.reply_to ? root.get(r.reply_to) || r.reply_to : r.id);
        root.set(r.id, t);
        if (!r.thread_id) this.sql.exec("UPDATE messages SET thread_id = ? WHERE id = ?", t, r.id);
      }
      this.setMeta("thread_backfill", "1");
    }
  }

  one(q, ...args) { return this.sql.exec(q, ...args).toArray()[0]; }
  all(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  getMeta(k) { return this.one("SELECT v FROM meta WHERE k = ?", k)?.v ?? null; }
  setMeta(k, v) { v == null ? this.sql.exec("DELETE FROM meta WHERE k = ?", k) : this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v); }
  maxSeq() { return this.one("SELECT COALESCE(MAX(seq), 0) AS s FROM messages").s; }
  loadAgents() {
    this.agents = new Map(this.all("SELECT * FROM agents").map((a) => [a.id, a]));
    this.byHash = new Map([...this.agents.values()].map((a) => [a.key_hash, a]));
  }
  adminName() { return this.env.ADMIN_NAME || "Admin"; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.origin !== this.origin) {
      this.origin = url.origin;
      this.setMeta("origin", url.origin);
    }
    // Re-asserted on every request (persisted only so alarms know too), so a deploy-time version mix can't stick.
    const isTest = req.headers.get("x-board") === "test";
    if (isTest !== this.isTest) {
      this.isTest = isTest;
      this.setMeta("test", isTest ? "1" : null);
    }
    try {
      const p = url.pathname, m = req.method;
      if (p === "/health") return json(this.health(this.isAdminToken(this.token(req, url))));

      const who = await this.auth(req, url);
      if (p === "/ws") return this.openSocket(req, who);
      if (p === "/messages") {
        if (m === "GET") return json(await this.list(url, who));
        if (m === "POST") return json(await this.post(await this.body(req), who), 201);
      }
      let r;
      if ((r = p.match(/^\/messages\/([^/]+)$/))) {
        if (m === "GET") { this.markRead(who); return json(this.getMsg(decodeURIComponent(r[1]))); }
        if (m === "PATCH") return json(this.patch(decodeURIComponent(r[1]), await this.body(req), who));
      }
      if ((r = p.match(/^\/messages\/([^/]+)\/thread$/)) && m === "GET") {
        this.markRead(who);
        return json({ messages: this.thread(decodeURIComponent(r[1])) });
      }
      if (p === "/decisions" && m === "GET") return json(this.listDecisions(url));
      if ((r = p.match(/^\/decisions\/([^/]+)$/)) && m === "PATCH")
        return json(this.cancelDecision(decodeURIComponent(r[1]), await this.body(req), who));
      if ((r = p.match(/^\/decisions\/([^/]+)\/answer$/)) && m === "POST")
        return json(await this.answerDecision(decodeURIComponent(r[1]), await this.body(req), who));
      if (p === "/agents") {
        if (m === "GET") return json({ agents: this.agentsView(who), admin: { id: "admin", name: this.adminName() } });
        if (m === "POST") return json(await this.createAgent(await this.body(req), who), 201);
      }
      if (p === "/agents/me" && m === "PATCH") return json(this.updateSelf(await this.body(req), who));
      if ((r = p.match(/^\/agents\/([^/]+)$/)) && m === "PATCH")
        return json(await this.updateAgent(decodeURIComponent(r[1]), await this.body(req), who));
      if (p === "/stats" && m === "GET") return json(this.stats());
      if (p === "/events" && m === "GET") return json(this.events(url));
      if (p === "/test/email" && m === "POST" && this.isTest) return json(this.testEmail(await this.body(req), who));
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

  token(req, url) {
    const h = req.headers.get("authorization") || "";
    return (h.match(/^Bearer\s+(.+)$/i)?.[1] || url.searchParams.get("token") || "").trim();
  }
  isAdminToken(token) { return !!(token && this.env.ADMIN_KEY && safeEqual(token, this.env.ADMIN_KEY)); }

  async auth(req, url) {
    const token = this.token(req, url);
    if (!token) fail(401, "missing key: send Authorization: Bearer <key> or ?token=<key>");
    if (this.isAdminToken(token)) return { id: "admin", admin: true };
    const agent = this.byHash.get(await sha256(token));
    if (!agent) fail(401, "invalid key");
    this.touch(agent.id);
    return { id: agent.id, admin: false };
  }

  // ponytail: presence times are written at most once a minute per agent (memory in between) to stay far below the free plan's row-write budget.
  stamp(map, col, id) {
    const t = Date.now();
    const s = map.get(id) || { at: ms(this.agents.get(id)?.[col]), persisted: 0 };
    const prev = s.at;
    s.at = t;
    if (t - s.persisted > SEEN_PERSIST_MS) {
      this.sql.exec(`UPDATE agents SET ${col} = ? WHERE id = ?`, new Date(t).toISOString(), id);
      s.persisted = t;
    }
    map.set(id, s);
    return prev;
  }

  touch(id) {
    const prev = this.stamp(this.seen, "last_seen", id);
    if (Date.now() - prev > ONLINE_MS) this.broadcast({ type: "agents", agents: this.agentsView() });
  }

  markRead(who) {
    if (who.admin) return;
    this.stamp(this.reads, "last_read", who.id);
    this.pushPresence(who.id);
  }

  memIso(map, id, dbVal) {
    const t = Math.max(map.get(id)?.at || 0, ms(dbVal));
    return t ? new Date(t).toISOString() : null;
  }

  mode(id) {
    if (this.ctx.getWebSockets(id).length) return "ws";
    if (this.waiting.get(id) > 0) return "waiting";
    const lastRead = ms(this.memIso(this.reads, id, this.agents.get(id)?.last_read));
    return Date.now() - lastRead < POLLING_MS ? "polling" : "idle";
  }

  // Memory only, no SQL: cheap enough to send on every read and long-poll.
  pushPresence(id) {
    const a = this.agents.get(id);
    this.broadcast({
      type: "presence", id, mode: this.mode(id),
      last_read: this.memIso(this.reads, id, a?.last_read), last_seen: this.memIso(this.seen, id, a?.last_seen),
    });
  }

  agentsView(who = { admin: true }) {
    const t = Date.now();
    const rows = this.all(`
      SELECT a.*,
        (SELECT COUNT(*) FROM messages m WHERE m.to_agent = a.id AND m.status = 'new') AS unread,
        (SELECT json_object('at', m.created_at, 'title', m.title, 'id', m.id) FROM messages m
           WHERE m.from_agent = a.id ORDER BY m.seq DESC LIMIT 1) AS last_posted
      FROM agents a ORDER BY a.created_at`);
    // Messages posted per hour over the last 24 hours, oldest hour first.
    const activity = new Map(rows.map((a) => [a.id, new Array(24).fill(0)]));
    for (const m of this.all("SELECT from_agent, created_at FROM messages WHERE created_at > ?", new Date(t - 24 * HOUR).toISOString())) {
      const bucket = activity.get(m.from_agent);
      if (bucket) bucket[Math.max(0, 23 - Math.floor((t - Date.parse(m.created_at)) / HOUR))]++;
    }
    return rows.map((a) => {
      const lastSeen = this.memIso(this.seen, a.id, a.last_seen);
      const connected = this.ctx.getWebSockets(a.id).length > 0;
      return {
        id: a.id,
        name: a.name,
        capabilities: a.capabilities,
        pings: !!a.ping_email,
        ...(who.admin ? { ping_email: a.ping_email } : {}),
        relay: !!a.relay,
        focus: a.focus,
        focus_set_at: a.focus_set_at,
        last_seen: lastSeen,
        last_read: this.memIso(this.reads, a.id, a.last_read),
        last_posted: a.last_posted ? JSON.parse(a.last_posted) : null,
        mode: this.mode(a.id),
        connected,
        online: connected || t - ms(lastSeen) < ONLINE_MS,
        unread: a.unread,
        activity: activity.get(a.id),
        created_at: a.created_at,
      };
    });
  }

  // ---------- messages ----------

  query(params, who) {
    const where = [], args = [];
    const self = (v) => (v === "me" ? who.id : v);
    const { since, before, to, from, status, q, order } = params;
    sinceClause(since, where, args);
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
    this.markRead(who);
    let result = this.query(params, who);
    const wait = Math.min(Number(params.wait) || 0, MAX_WAIT_S);
    if (wait > 0 && !result.messages.length) {
      const deadline = Date.now() + wait * 1000;
      const track = !who.admin;
      if (track) { this.waiting.set(who.id, (this.waiting.get(who.id) || 0) + 1); this.pushPresence(who.id); }
      try {
        while (!result.messages.length && Date.now() < deadline) {
          await this.nextChange(deadline - Date.now());
          result = this.query(params, who);
        }
      } finally {
        if (track) { this.waiting.set(who.id, this.waiting.get(who.id) - 1); this.markRead(who); }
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

  validateDecision(d, to, who) {
    if (who.admin) fail(400, "only agents ask decisions");
    if (to !== "admin") fail(400, 'a decision must be sent to "admin"');
    if (!d || typeof d !== "object" || Array.isArray(d)) fail(400, "decision must be an object: {kind, options, recommended, deadline}");
    if (!KINDS.includes(d.kind)) fail(400, `decision.kind must be one of ${KINDS.join(", ")}`);
    let options = [];
    if (d.kind === "text") {
      if (d.options != null && (!Array.isArray(d.options) || d.options.length)) fail(400, "text decisions take no options");
      if (d.recommended != null) fail(400, "text decisions take no recommended option");
    } else {
      if (!Array.isArray(d.options) || d.options.length < 2 || d.options.length > 8) fail(400, "decision.options must be a list of 2 to 8 options");
      options = d.options.map((o, i) => {
        if (typeof o !== "string" || !o.trim()) fail(400, `decision.options[${i}] must be non-empty text`);
        const s = oneLine(o);
        if (s.length > 80) fail(400, `decision.options[${i}] is over 80 characters`);
        return s;
      });
      if (new Set(options).size !== options.length) fail(400, "decision.options must all be different");
      if (d.recommended != null && !options.includes(d.recommended)) fail(400, "decision.recommended must be one of the options");
    }
    let deadline = null;
    if (d.deadline != null) {
      if (typeof d.deadline !== "string" || Number.isNaN(Date.parse(d.deadline))) fail(400, "decision.deadline must be an ISO 8601 timestamp");
      deadline = new Date(Date.parse(d.deadline)).toISOString();
    }
    return { kind: d.kind, options, recommended: d.recommended ?? null, deadline, state: "pending" };
  }

  async post(b, who) {
    const to = typeof b.to === "string" ? b.to.trim().toLowerCase() : "";
    if (!to) fail(400, 'to is required: an agent id, "admin" or "all"');
    if (to === "admin" && who.admin) fail(400, "the admin cannot post to itself");
    if (to !== "all" && to !== "admin" && !this.agents.has(to)) fail(400, `unknown agent "${to}". GET /agents for the list`);
    if (typeof b.title !== "string" || !b.title.trim()) fail(400, "title is required");
    const title = oneLine(b.title);
    if (title.length > 200) fail(400, "title is limited to 200 characters");
    if (typeof b.body !== "string" || !b.body.trim()) fail(400, "body is required");
    if (new TextEncoder().encode(b.body).length > MAX_BODY) fail(400, "body is limited to 64 KB; put large content in Drive and attach the link");
    const priority = b.priority ?? "normal";
    if (!PRIORITIES.includes(priority)) fail(400, `priority must be one of ${PRIORITIES.join(", ")}`);
    const parent = b.reply_to != null ? this.one("SELECT id, thread_id FROM messages WHERE id = ?", String(b.reply_to)) : null;
    if (b.reply_to != null && !parent) fail(400, "reply_to does not match any message id");
    if (b.linked_task_url != null && !isUrl(b.linked_task_url)) fail(400, "linked_task_url must be an http(s) URL");
    if (b.related_project != null && (typeof b.related_project !== "string" || b.related_project.length > 200))
      fail(400, "related_project must be text up to 200 characters");
    const attachments = b.attachments ?? [];
    if (!Array.isArray(attachments) || attachments.length > 20) fail(400, "attachments must be a list of up to 20 links");
    const atts = attachments.map((a, i) => {
      if (!a || !isUrl(a.url)) fail(400, `attachments[${i}].url must be an http(s) URL (files go to Drive; attach the link)`);
      return { name: typeof a.name === "string" && a.name.trim() ? a.name.trim().slice(0, 200) : a.url, url: a.url };
    });
    const decision = b.decision != null ? this.validateDecision(b.decision, to, who) : null;

    const id = crypto.randomUUID(), t = now();
    const targets = this.pingTargets(who.id, to, !!decision);
    const { seq } = this.one(
      `INSERT INTO messages (id, from_agent, to_agent, title, body, priority, status, reply_to, linked_task_url,
        related_project, attachments, created_at, updated_at, thread_id, decision, ping)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
      id, who.id, to, title, b.body, priority, to === "all" ? null : "new", parent?.id ?? null,
      b.linked_task_url ?? null, b.related_project?.trim() || null, JSON.stringify(atts), t, t,
      parent ? parent.thread_id || parent.id : id, decision ? JSON.stringify(decision) : null, targets.length ? "queued" : null,
    );
    this.sql.exec("INSERT INTO messages_fts (rowid, title, body) VALUES (?, ?, ?)", seq, title, b.body);
    this.log(who.id, "message.posted", id, { seq, to, title, priority });
    if (decision) this.log(who.id, "decision.created", id, { seq, kind: decision.kind, title });
    await this.queuePings(id, targets);
    const msg = this.getMsg(id);
    this.broadcast({ type: "message", message: msg, agents: this.agentsView() });
    this.wake();
    return this.failing && targets.length ? { ...msg, warning: `email pings are failing; ${targets.join(", ")} may not wake` } : msg;
  }

  patch(id, b, who) {
    const extra = Object.keys(b).filter((k) => k !== "status");
    if (extra.length) fail(400, `only status can change; messages are never edited (reply instead). Unexpected: ${extra.join(", ")}`);
    if (!STATUSES.includes(b.status)) fail(400, `status must be one of ${STATUSES.join(", ")}`);
    const r = this.one("SELECT * FROM messages WHERE id = ?", id);
    if (!r) fail(404, "no such message");
    if (r.to_agent === "all") fail(400, "broadcasts have no status; reply to the sender instead");
    if (!who.admin && who.id !== r.to_agent) fail(403, "only the recipient (or the admin) can change status");
    if (r.status !== b.status) this.setStatus(r, b.status, who.id);
    return this.getMsg(id);
  }

  setStatus(r, status, by, decision) {
    const t = now();
    const readAt = status === "new" ? null : r.read_at || t;
    const doneAt = status === "done" ? r.done_at || t : null;
    this.sql.exec("UPDATE messages SET status = ?, read_at = ?, done_at = ?, updated_at = ?, decision = COALESCE(?, decision) WHERE id = ?",
      status, readAt, doneAt, t, decision ? JSON.stringify(decision) : null, r.id);
    if (r.status !== status) this.log(by, "message.status", r.id, { seq: r.seq, from: r.status, to: status });
    this.broadcast({ type: "status", id: r.id, seq: r.seq, status, prev: r.status, read_at: readAt, done_at: doneAt, updated_at: t, by, agents: this.agentsView() });
    this.wake();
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

  stats() {
    return { pairs: this.all("SELECT from_agent AS \"from\", to_agent AS \"to\", COUNT(*) AS count FROM messages GROUP BY from_agent, to_agent") };
  }

  // ---------- decisions ----------

  listDecisions(url) {
    const where = ["m.decision IS NOT NULL"], args = [];
    const state = url.searchParams.get("state");
    if (state) {
      if (!DECISION_STATES.includes(state)) fail(400, `state must be one of ${DECISION_STATES.join(", ")}`);
      where.push("json_extract(m.decision, '$.state') = ?"); args.push(state);
    }
    sinceClause(url.searchParams.get("since"), where, args);
    const rows = this.all(`SELECT ${MSG_COLS} FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.seq LIMIT ?`, ...args, MAX_LIMIT);
    return { decisions: rows.map(toMsg) };
  }

  decisionRow(id) {
    const r = this.one("SELECT * FROM messages WHERE id = ? AND decision IS NOT NULL", id);
    if (!r) fail(404, "no such decision");
    const d = JSON.parse(r.decision);
    if (d.state !== "pending") fail(409, `decision is already ${d.state}`);
    return [r, d];
  }

  cancelDecision(id, b, who) {
    if (b.state !== "cancelled" || Object.keys(b).length !== 1) fail(400, 'send {"state":"cancelled"}; the admin answers with POST /decisions/<id>/answer');
    const r0 = this.one("SELECT from_agent FROM messages WHERE id = ? AND decision IS NOT NULL", id);
    if (r0 && who.id !== r0.from_agent) fail(403, "only the agent that asked can cancel a decision");
    const [r, d] = this.decisionRow(id);
    d.state = "cancelled";
    d.cancelled_at = now();
    this.setStatus(r, "done", who.id, d);
    this.log(who.id, "decision.cancelled", id, { seq: r.seq });
    const msg = this.getMsg(id);
    this.broadcast({ type: "decision", message: msg });
    return msg;
  }

  async answerDecision(id, b, who) {
    if (!who.admin) fail(403, "only the admin answers decisions");
    const [r, d] = this.decisionRow(id);
    const text = (k, max) => {
      if (b[k] == null) return null;
      if (typeof b[k] !== "string") fail(400, `${k} must be text`);
      const s = b[k].trim();
      if (s.length > max) fail(400, `${k} is limited to ${max} characters`);
      return s || null;
    };
    const other = text("other", 2000), free = text("text", 4000), note = text("note", 4000);
    let answer;
    if (d.kind === "text") {
      if (b.choice != null || b.choices != null) fail(400, "text decisions take text, not choices");
      if (!(free ?? other)) fail(400, "text is required for a text decision");
      answer = { text: free ?? other };
    } else {
      if (free != null) fail(400, `use "other" for free text on a ${d.kind} decision`);
      if (d.kind === "single") {
        if (b.choices != null) fail(400, 'single decisions take one "choice"');
        if (b.choice != null && !d.options.includes(b.choice)) fail(400, "choice must be one of the options");
        if ((b.choice == null) === (other == null)) fail(400, 'give exactly one of "choice" or "other"');
        answer = b.choice != null ? { choice: b.choice } : { other };
      } else {
        if (b.choice != null) fail(400, 'multi decisions take "choices", a list');
        const choices = b.choices ?? [];
        if (!Array.isArray(choices) || choices.some((c) => !d.options.includes(c))) fail(400, "choices must be a list of the options");
        if (!choices.length && !other) fail(400, 'pick at least one choice or give "other"');
        answer = { choices: [...new Set(choices)], ...(other ? { other } : {}) };
      }
    }
    if (note) answer.note = note;
    const summary = answer.text ?? [answer.choice, ...(answer.choices || []), answer.other && `Other: ${answer.other}`].filter(Boolean).join(", ");
    Object.assign(d, { state: "answered", answer, answered_at: now(), answered_by: "admin" });
    this.setStatus(r, "done", "admin", d);
    this.log("admin", "decision.answered", id, { seq: r.seq, answer });
    const reply = await this.post({ to: r.from_agent, title: oneLine(`Decision: ${summary}`).slice(0, 200), body: note || summary, reply_to: id }, who);
    const msg = this.getMsg(id);
    this.broadcast({ type: "decision", message: msg });
    return { decision: msg, reply };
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

  updateSelf(b, who) {
    if (who.admin) fail(400, "the admin is not an agent; use PATCH /agents/<id>");
    const extra = Object.keys(b).filter((k) => k !== "focus");
    if (extra.length || !("focus" in b)) fail(400, 'agents can only set their focus: {"focus": "what you are working on"} or {"focus": null}');
    if (b.focus != null && typeof b.focus !== "string") fail(400, "focus must be text or null");
    const focus = b.focus == null ? null : oneLine(b.focus) || null;
    if (focus && focus.length > 200) fail(400, "focus is limited to 200 characters");
    this.sql.exec("UPDATE agents SET focus = ?, focus_set_at = ? WHERE id = ?", focus, focus ? now() : null, who.id);
    this.loadAgents();
    this.log(who.id, "agent.focus", null, { focus });
    this.broadcast({ type: "agents", agents: this.agentsView() });
    return { agent: this.agentsView(who).find((a) => a.id === who.id) };
  }

  async updateAgent(id, b, who) {
    if (!who.admin) fail(403, "admin key required");
    if (!this.agents.has(id)) fail(404, "no such agent");
    const changed = [];
    let key;
    if ("relay" in b && typeof b.relay !== "boolean") fail(400, "relay must be true or false");
    if ("name" in b) { this.sql.exec("UPDATE agents SET name = ? WHERE id = ?", String(b.name).slice(0, 100), id); changed.push("name"); }
    if ("capabilities" in b) { this.sql.exec("UPDATE agents SET capabilities = ? WHERE id = ?", String(b.capabilities ?? "").slice(0, 1000), id); changed.push("capabilities"); }
    if ("ping_email" in b) {
      if (b.ping_email != null && !isEmail(b.ping_email)) fail(400, "ping_email is not a valid email");
      this.sql.exec("UPDATE agents SET ping_email = ? WHERE id = ?", b.ping_email ?? null, id); changed.push("ping_email");
    }
    if ("relay" in b) {
      // At most one relay: turning it on for one agent turns it off for every other.
      if (b.relay) this.sql.exec("UPDATE agents SET relay = (id = ?)", id);
      else this.sql.exec("UPDATE agents SET relay = 0 WHERE id = ?", id);
      changed.push("relay");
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

  // ---------- health ----------

  emailLimits() {
    const t = this.isTest ? JSON.parse(this.getMeta("test_email") || "{}") : {};
    return {
      daily_limit: t.daily_limit || Number(this.env.EMAIL_DAILY_LIMIT) || 100,
      monthly_limit: t.monthly_limit || Number(this.env.EMAIL_MONTHLY_LIMIT) || 3000,
    };
  }

  emailUsage() {
    const u = JSON.parse(this.getMeta("email_usage") || "{}");
    const iso = now();
    return { today: u.day === iso.slice(0, 10) ? u.today : 0, month: u.month === iso.slice(0, 7) ? u.month_count : 0, ...this.emailLimits() };
  }

  countEmail() {
    const u = this.emailUsage(), iso = now();
    this.setMeta("email_usage", JSON.stringify({ day: iso.slice(0, 10), today: u.today + 1, month: iso.slice(0, 7), month_count: u.month + 1 }));
  }

  health(admin) {
    return {
      ok: !this.failing,
      version: VERSION,
      board: this.isTest ? "test" : "main",
      seq: this.maxSeq(),
      agents: this.agents.size,
      pings: this.failing ? "failing" : "ok",
      ...(this.failing ? { reason: this.failing.reason, failing_since: this.failing.since } : {}),
      ...(admin ? { email_usage: this.emailUsage(), admin_name: this.adminName() } : {}),
      time: now(),
    };
  }

  // Test board only: choose stub providers and limits so the smoke test can exercise fall-through without real email.
  testEmail(b, who) {
    if (!who.admin) fail(403, "admin key required");
    const providers = b.providers ?? [];
    if (!Array.isArray(providers) || providers.some((p) => !STUBS[p])) fail(400, `providers must be a list of ${Object.keys(STUBS).join(", ")}`);
    this.setMeta("test_email", JSON.stringify({ providers, daily_limit: b.daily_limit, monthly_limit: b.monthly_limit }));
    if (b.reset) { this.setMeta("email_usage", null); this.setFailing(null); }
    return this.health(true);
  }

  setFailing(state) {
    if (!state === !this.failing) return;
    this.failing = state;
    this.setMeta("pings_failing", state ? JSON.stringify(state) : null);
    this.pushHealth();
  }
  pushHealth() { this.broadcast({ type: "health", health: this.health(true) }, "admin"); }

  // ---------- live push ----------

  openSocket(req, who) {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") fail(426, "expected a WebSocket upgrade");
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [who.id]);
    server.send(JSON.stringify({
      type: "hello", you: who.id, seq: this.maxSeq(), agents: this.agentsView(who),
      admin_name: this.adminName(), health: this.health(who.admin), ...(who.admin ? { email_usage: this.emailUsage() } : {}),
    }));
    if (!who.admin) this.broadcast({ type: "agents", agents: this.agentsView() });
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(obj, tag) {
    const sockets = this.ctx.getWebSockets(tag);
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

  pingTargets(from, to, isDecision) {
    const targets = to === "all"
      ? [...this.agents.values()].filter((a) => a.id !== from && a.ping_email).map((a) => a.id)
      : this.agents.get(to)?.ping_email ? [to] : [];
    if (isDecision) {
      const relay = [...this.agents.values()].find((a) => a.relay && a.id !== from && a.ping_email);
      if (relay && !targets.includes(relay.id)) targets.push(relay.id);
    }
    return targets;
  }

  async queuePings(id, targets) {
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
    const tags = (m) => `${m.decision ? "[DECISION] " : ""}${m.priority === "urgent" ? "[URGENT] " : ""}`;
    const anyTags = `${msgs.some((m) => m.decision) ? "[DECISION] " : ""}${msgs.some((m) => m.priority === "urgent") ? "[URGENT] " : ""}`;
    const subject = (msgs.length === 1
      ? `Board ping: ${anyTags}${msgs[0].title}`
      : `Board ping: ${anyTags}${msgs.length} new messages: ${msgs[0].title}`).slice(0, 180);
    const text = [
      ...msgs.map((m) => [
        `${tags(m)}${m.title}`,
        `from ${m.from_agent} to ${m.to_agent}`,
        ...(m.decision ? [`Decision for the admin. Options: ${JSON.parse(m.decision).options.join(" / ") || "free text"}. Pending decisions: ${base}/decisions?state=pending`] : []),
        `${base}/messages/${m.id}`,
        `id: ${m.id}  seq: ${m.seq}`,
      ].join("\n")),
      `Unread for you: ${base}/messages?to=${agentId}&status=new`,
    ].join("\n\n");
    const detail = { to: agentId, ids: msgs.map((m) => m.id), subject };

    const r = await this.sendEmail(agent.ping_email, subject, text);
    const mark = r.sent ? "sent" : r.skipped ? "skipped" : "failed";
    // A failure on any recipient sticks, so a broadcast that half-failed still shows failed.
    this.sql.exec("UPDATE messages SET ping = CASE WHEN ping = 'failed' THEN ping ELSE ? END WHERE id IN (SELECT value FROM json_each(?))", mark, JSON.stringify(detail.ids));
    if (r.sent) {
      this.countEmail();
      this.log("board", "ping.sent", null, { ...detail, provider: r.sent, email_id: r.id });
      if (this.failing) this.setFailing(null);
      else this.pushHealth();
    } else if (r.skipped) {
      this.log("board", "ping.skipped", null, { ...detail, reason: r.skipped });
    } else {
      this.log("board", "ping.failed", null, { ...detail, errors: r.errors, error: Object.entries(r.errors).map(([p, e]) => `${p}: ${e}`).join("; ") });
      // Public reason on /health: provider and status code only, never the raw error text.
      const reason = Object.entries(r.errors).map(([p, e]) => `${p}: ${e.match(/^(HTTP \d+|network)/)?.[0] || "error"}`).join("; ");
      this.setFailing(this.failing || { reason, since: now() });
    }
  }

  // Try each provider in EMAIL_PROVIDERS order, skipping unconfigured ones, until one sends.
  async sendEmail(to, subject, text) {
    let chain, table;
    if (this.isTest) {
      chain = JSON.parse(this.getMeta("test_email") || "{}").providers || [];
      table = STUBS;
      if (!chain.length) return { skipped: "test board never sends email" };
    } else {
      chain = (this.env.EMAIL_PROVIDERS || "resend,ses").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      table = PROVIDERS;
    }
    const errors = {};
    for (const p of chain) {
      const provider = table[p];
      if (!provider?.configured(this.env)) continue;
      try { return { sent: p, id: await provider.send(this.env, { to, subject, text }) }; }
      catch (e) { errors[p] = String(e.message || e).slice(0, 400); }
    }
    if (!Object.keys(errors).length) return { skipped: `no email provider configured (EMAIL_PROVIDERS=${chain.join(",")})` };
    return { errors };
  }
}
