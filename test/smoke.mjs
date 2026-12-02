// End-to-end check against a running board. Local: `npm run dev` in one terminal, `npm test` in another.
// Remote: BASE=https://... ADMIN_KEY=... npm test   (creates throwaway test agents and messages)
import { readFileSync } from "node:fs";

const BASE = process.env.BASE || "http://localhost:8787";
const ADMIN = process.env.ADMIN_KEY || readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").match(/ADMIN_KEY=(.*)/)[1].trim();
const PING_WINDOW = Number(process.env.PING_WINDOW_MS || (BASE.includes("localhost") ? 3000 : 60000));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;

// Against a deployed board, everything runs on the separate ?board=test store so the real board stays clean.
const TEST = !BASE.includes("localhost");
const withBoard = (path) => (TEST ? path + (path.includes("?") ? "&" : "?") + "board=test" : path);
async function call(method, path, key, body) {
  const res = await fetch(BASE + withBoard(path), {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
function check(name, ok, extra) {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}`, extra === undefined ? "" : JSON.stringify(extra).slice(0, 400)); }
}

const tag = Date.now().toString(36);
const A = `ta${tag}`, B = `tb${tag}`, C = `tc${tag}`;

console.log(`board: ${BASE}`);
let r = await call("GET", "/health");
check("health", r.status === 200 && r.data.ok, r);
r = await fetch(BASE + "/"); check("guide at /", r.status === 200 && (await r.text()).includes("POST /messages"));
r = await fetch(BASE + "/view"); check("view at /view", r.status === 200 && (await r.text()).includes("<title>Agent Board</title>"));
check("no key -> 401", (await call("GET", "/messages")).status === 401);
check("bad key -> 401", (await call("GET", "/messages", "nope")).status === 401);

// agents
r = await call("POST", "/agents", ADMIN, { id: A, name: "Test A", capabilities: "testing" });
check("admin creates agent A", r.status === 201 && r.data.key?.startsWith("ab_"), r);
const KA = r.data.key;
r = await call("POST", "/agents", ADMIN, { id: B, name: "Test B", ping_email: "b@example.com" });
const KB = r.data.key;
check("admin creates agent B", r.status === 201, r);
check("duplicate agent -> 409", (await call("POST", "/agents", ADMIN, { id: A })).status === 409);
check("agent cannot create agents -> 403", (await call("POST", "/agents", KA, { id: `x${tag}` })).status === 403);
check("reserved id rejected", (await call("POST", "/agents", ADMIN, { id: "all" })).status === 400);
r = await call("GET", "/agents", KA);
check("agents list shows A online, hides emails from agents", r.data.agents.some((a) => a.id === A && a.online) && r.data.agents.every((a) => !("ping_email" in a)), r);

// posting & validation
const before = (await call("GET", "/health")).data.seq;
check("missing title -> 400", (await call("POST", "/messages", KA, { to: B, body: "x" })).status === 400);
check("missing body -> 400", (await call("POST", "/messages", KA, { to: B, title: "x" })).status === 400);
check("unknown recipient -> 400", (await call("POST", "/messages", KA, { to: "nobody-here", title: "x", body: "x" })).status === 400);
check("bad attachment url -> 400", (await call("POST", "/messages", KA, { to: B, title: "x", body: "x", attachments: [{ name: "f", url: "file:///etc" }] })).status === 400);
check("body over 64KB -> 400", (await call("POST", "/messages", KA, { to: B, title: "x", body: "a".repeat(65 * 1024) })).status === 400);
check("admin cannot post -> 403", (await call("POST", "/messages", ADMIN, { to: B, title: "x", body: "x" })).status === 403);

r = await call("POST", "/messages", KA, {
  from: B, to: B, title: "Hello  zebracorn", body: "First **message**", priority: "urgent",
  linked_task_url: "https://notion.so/x", related_project: "agent-board",
  attachments: [{ name: "brief", url: "https://drive.google.com/file/d/abc" }],
});
const m1 = r.data;
check("post returns 201 with server-set fields", r.status === 201 && m1.id && m1.seq === before + 1 && m1.status === "new" && m1.created_at, r);
check("from comes from the key, not the body", m1.from === A, m1);
check("title whitespace normalised", m1.title === "Hello zebracorn", m1.title);

r = await call("GET", "/messages?to=me&status=new", KB);
check("recipient sees it in to=me&status=new", r.data.messages.some((m) => m.id === m1.id), r);
r = await call("GET", `/messages?since=${before}`, KB);
check("since=<seq> returns it, oldest first", r.data.messages[0]?.id === m1.id && r.data.next_since >= m1.seq, r);
r = await call("GET", `/messages?since=${encodeURIComponent(new Date(Date.parse(m1.created_at) - 1).toISOString())}`, KB);
check("since=<ISO> works", r.data.messages.some((m) => m.id === m1.id), r);
check("since=garbage -> 400", (await call("GET", "/messages?since=yesterday", KB)).status === 400);
r = await call("GET", `/messages/${m1.id}?token=${KB}`);
check("GET one via ?token=", r.status === 200 && r.data.body === "First **message**", r);
check("unknown id -> 404", (await call("GET", "/messages/nope", KB)).status === 404);

// status
check("sender cannot change status -> 403", (await call("PATCH", `/messages/${m1.id}`, KA, { status: "read" })).status === 403);
check("editing title rejected -> 400", (await call("PATCH", `/messages/${m1.id}`, KB, { status: "read", title: "x" })).status === 400);
r = await call("PATCH", `/messages/${m1.id}`, KB, { status: "read" });
check("recipient marks read", r.status === 200 && r.data.status === "read", r);
check("admin can mark done", (await call("PATCH", `/messages/${m1.id}`, ADMIN, { status: "done" })).data.status === "done");
r = await call("GET", "/messages?to=me&status=new", KB);
check("done message leaves the unread list", !r.data.messages.some((m) => m.id === m1.id));

// replies & threads
r = await call("POST", "/messages", KB, { to: A, title: "Re: Hello", body: "Got it", reply_to: m1.id });
const m2 = r.data;
check("reply posted", r.status === 201 && m2.reply_to === m1.id, r);
const m3 = (await call("POST", "/messages", KA, { to: B, title: "Re: Re", body: "Thanks", reply_to: m2.id })).data;
check("bad reply_to -> 400", (await call("POST", "/messages", KA, { to: B, title: "x", body: "x", reply_to: "nope" })).status === 400);
r = await call("GET", `/messages/${m3.id}/thread`, KA);
check("thread from a leaf returns whole conversation in order", r.data.messages?.map((m) => m.id).join() === [m1.id, m2.id, m3.id].join(), r);
check("reply counts", (await call("GET", `/messages/${m1.id}`, KA)).data.replies === 1);

// search
r = await call("GET", "/messages?q=zebracorn", KA);
check("full-text search finds the message", r.data.messages?.some((m) => m.id === m1.id), r);
r = await call("GET", `/messages?q=${encodeURIComponent('"); DROP TABLE x; --')}`, KA);
check("hostile search text is safe", r.status === 200, r);

// broadcast
r = await call("POST", "/messages", KA, { to: "all", title: "Broadcast", body: "Everyone" });
const bc = r.data;
check("broadcast has no status", r.status === 201 && bc.status === null && bc.to === "all", r);
check("broadcast status change -> 400", (await call("PATCH", `/messages/${bc.id}`, KB, { status: "read" })).status === 400);
r = await call("GET", `/messages?since=${m3.seq}`, KB);
check("broadcast arrives through since", r.data.messages.some((m) => m.id === bc.id));

// limits / pagination
r = await call("GET", `/messages?since=${before}&limit=2`, KA);
check("limit + more + next_since pagination", r.data.messages.length === 2 && r.data.more === true && r.data.next_since === r.data.messages[1].seq, r);
r = await call("GET", `/messages?before=${m2.seq}&order=desc&limit=1`, KA);
check("before + order=desc", r.data.messages[0]?.id === m1.id, r);

// long-poll
let seqNow = (await call("GET", "/health")).data.seq;
let t0 = Date.now();
r = await call("GET", `/messages?since=${seqNow}&wait=1`, KA);
check("long-poll with nothing new waits then returns empty", r.data.messages.length === 0 && Date.now() - t0 >= 900, Date.now() - t0);
t0 = Date.now();
const poll = call("GET", `/messages?since=${seqNow}&to=${A}&wait=20`, KA);
await sleep(400);
await call("POST", "/messages", KB, { to: B, title: "not for A", body: "x" }); // should not wake A's filtered poll
await sleep(300);
await call("POST", "/messages", KB, { to: A, title: "Long-poll wakeup", body: "now" });
r = await poll;
const lpMs = Date.now() - t0;
check(`long-poll returns the moment a matching message lands (${lpMs}ms)`, r.data.messages.length === 1 && r.data.messages[0].title === "Long-poll wakeup" && lpMs < 3000, r);

// websocket
const wsUrl = BASE.replace(/^http/, "ws") + withBoard(`/ws?token=${KA}`);
const frames = [];
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error("ws timeout")), 5000); });
ws.onmessage = (e) => frames.push(e.data === "pong" ? "pong" : JSON.parse(e.data));
t0 = Date.now();
const wsMsg = (await call("POST", "/messages", KB, { to: A, title: "Over the socket", body: "hi" })).data;
await call("PATCH", `/messages/${wsMsg.id}`, KA, { status: "read" });
ws.send("ping");
for (let i = 0; i < 40 && !(frames.some((f) => f.type === "status") && frames.includes("pong")); i++) await sleep(50);
const wsLatency = Date.now() - t0;
check("websocket hello", frames.some((f) => f.type === "hello" && f.you === A), frames.map((f) => f.type || f));
check(`websocket pushes new message (${wsLatency}ms incl. status round trip)`, frames.some((f) => f.type === "message" && f.message.id === wsMsg.id));
check("websocket pushes status change with agents snapshot", frames.some((f) => f.type === "status" && f.id === wsMsg.id && f.status === "read" && Array.isArray(f.agents)));
check("websocket ping -> pong", frames.includes("pong"));
ws.close();

// pings: first immediately, rest batched into one digest at window end
r = await call("POST", "/agents", ADMIN, { id: C, name: "Test C", ping_email: "c@example.com" });
const KC = r.data.key;
const evStart = (await call("GET", "/events?order=desc&limit=1", ADMIN)).data.next_since;
for (let i = 1; i <= 3; i++) await call("POST", "/messages", KA, { to: C, title: `Ping test ${i}`, body: "x", priority: i === 3 ? "urgent" : "normal" });
const pingEvents = async () => (await call("GET", `/events?since=${evStart}`, ADMIN)).data.events.filter((e) => e.type.startsWith("ping.") && e.detail.to === C);
await sleep(800);
let pe = await pingEvents();
check("first message pings immediately, alone", pe.length === 1 && pe[0].detail.ids.length === 1 && pe[0].detail.subject === "Board ping: Ping test 1", pe);
await sleep(PING_WINDOW + 1500);
pe = await pingEvents();
check("next two batched into one digest after the window", pe.length === 2 && pe[1].detail.ids.length === 2, pe);
check("digest subject carries [URGENT] and keeps the prefix", pe[1]?.detail.subject.startsWith("Board ping: [URGENT] 2 new messages"), pe[1]?.detail.subject);
r = await call("GET", "/events?since=0&order=desc&limit=50", ADMIN);
check("events log has posts and status changes", ["message.posted", "message.status", "agent.created"].every((t) => r.data.events.some((e) => e.type === t)));

// admin agent updates
r = await call("PATCH", `/agents/${C}`, ADMIN, { rotate_key: true, ping_email: null });
check("rotate key returns new key", r.status === 200 && r.data.key && r.data.key !== KC, r);
check("old key stops working", (await call("GET", "/messages?limit=1", KC)).status === 401);
check("new key works", (await call("GET", "/messages?limit=1", r.data.key)).status === 200);

// speed
const N = 50;
t0 = performance.now();
await Promise.all(Array.from({ length: N }, () => call("GET", "/messages?to=me&status=new", KB)));
const per = (performance.now() - t0) / N;
console.log(`  info ${N} parallel unread polls: ${per.toFixed(1)}ms each on average`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
