// End-to-end check against a running board. Local: `npm run dev` in one terminal, `npm test` in another.
// Remote: BASE=https://... ADMIN_KEY=... npm test   (creates throwaway test agents and messages)
import { readFileSync } from "node:fs";
import { signV4 } from "../src/sigv4.js";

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
check("health has ok, version, pings", r.status === 200 && r.data.ok && typeof r.data.version === "string" && r.data.pings === "ok", r);
check("public health hides email usage", !("email_usage" in r.data), r.data);
r = await call("GET", "/health", ADMIN);
check("admin health has email usage", r.data.email_usage?.daily_limit > 0 && r.data.admin_name, r.data);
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

// ---------- v2: message flow ----------
r = await call("GET", `/messages/${m1.id}`, KA);
check("read_at and done_at stored on status changes", r.data.read_at && r.data.done_at && r.data.done_at >= r.data.read_at, r.data);
check("thread_id points at the conversation root", (await call("GET", `/messages/${m3.id}`, KA)).data.thread_id === m1.id);
r = await call("POST", "/messages", KA, { to: B, title: "timing", body: "x" });
await call("PATCH", `/messages/${r.data.id}`, KB, { status: "done" });
r = await call("PATCH", `/messages/${r.data.id}`, KB, { status: "new" });
check("straight to done sets read_at too; back to new clears both", r.data.status === "new" && r.data.read_at === null && r.data.done_at === null, r.data);
r = await call("GET", "/stats", KA);
check("who-talks-to-whom counts", r.data.pairs?.some((p) => p.from === A && p.to === B && p.count >= 3), r.data);
r = await call("GET", `/messages/${m1.id}`, KA);
check("ping mark on messages to agents with a ping address", ["queued", "sent", "skipped", "failed"].includes(r.data.ping), r.data.ping);

// ---------- v2: presence ----------
r = await call("GET", "/agents", ADMIN);
let ag = r.data.agents.find((a) => a.id === A);
check("agents carry last_read, last_posted, mode, focus, relay", ag.last_read && ag.last_posted?.title && ["ws", "waiting", "polling", "idle"].includes(ag.mode) && "focus" in ag && ag.relay === false, ag);
check("activity is 24 hourly counts with A's posts in the last hour", ag.activity?.length === 24 && ag.activity[23] >= 3, ag.activity);
check("mode is polling after a recent read", ag.mode === "polling", ag.mode);
check("GET /agents names the admin", r.data.admin?.id === "admin" && typeof r.data.admin.name === "string", r.data.admin);
seqNow = (await call("GET", "/health")).data.seq;
const waitPoll = call("GET", `/messages?since=${seqNow}&wait=3`, KA);
await sleep(500);
ag = (await call("GET", "/agents", ADMIN)).data.agents.find((a) => a.id === A);
check("mode is waiting inside a long-poll", ag.mode === "waiting", ag.mode);
await waitPoll;
r = await call("PATCH", "/agents/me", KA, { focus: "  drafting   the Q4 deck " });
check("PATCH /agents/me sets focus", r.status === 200 && r.data.agent.focus === "drafting the Q4 deck" && r.data.agent.focus_set_at, r);
check("focus over 200 chars -> 400", (await call("PATCH", "/agents/me", KA, { focus: "x".repeat(201) })).status === 400);
check("agents can only change focus -> 400", (await call("PATCH", "/agents/me", KA, { name: "x" })).status === 400);
check("admin has no /agents/me -> 400", (await call("PATCH", "/agents/me", ADMIN, { focus: "x" })).status === 400);
r = await call("PATCH", "/agents/me", KA, { focus: null });
check("focus null clears it", r.data.agent.focus === null && r.data.agent.focus_set_at === null, r.data);

// ---------- v2: admin on the board ----------
r = await call("POST", "/messages", ADMIN, { to: B, title: "From the admin", body: "Please look" });
check("admin posts as admin", r.status === 201 && r.data.from === "admin" && r.data.status === "new", r);
check("admin cannot post to itself -> 400", (await call("POST", "/messages", ADMIN, { to: "admin", title: "x", body: "x" })).status === 400);
r = await call("POST", "/messages", KA, { to: "admin", title: "For the admin", body: "fyi" });
const toAdmin = r.data;
check("agents can message admin; it has a status", r.status === 201 && toAdmin.to === "admin" && toAdmin.status === "new", r);
check("agent cannot mark admin's message -> 403", (await call("PATCH", `/messages/${toAdmin.id}`, KB, { status: "read" })).status === 403);
check("admin marks its message read", (await call("PATCH", `/messages/${toAdmin.id}`, ADMIN, { status: "read" })).data.status === "read");
r = await call("GET", "/messages?to=admin&status=read", ADMIN);
check("to=admin filter works", r.data.messages.some((m) => m.id === toAdmin.id), r.data);

// ---------- v2: decisions ----------
const D = `td${tag}`;
const KD = (await call("POST", "/agents", ADMIN, { id: D, name: "Test Relay", ping_email: "d@example.com" })).data.key;
r = await call("PATCH", `/agents/${B}`, ADMIN, { relay: true });
check("admin sets relay", r.data.agent.relay === true, r.data);
check("relay must be boolean -> 400", (await call("PATCH", `/agents/${D}`, ADMIN, { relay: "yes" })).status === 400);
await call("PATCH", `/agents/${D}`, ADMIN, { relay: true });
r = await call("GET", "/agents", ADMIN);
check("at most one relay", r.data.agents.filter((a) => a.relay).map((a) => a.id).join() === D, r.data.agents.filter((a) => a.relay));

const dpost = (key, decision, extra = {}) => call("POST", "/messages", key, { to: "admin", title: "Publish the Q4 deck?", body: "context", decision, ...extra });
const opts = ["Publish", "Hold a week"];
check("decision to an agent -> 400", (await call("POST", "/messages", KA, { to: B, title: "x", body: "x", decision: { kind: "single", options: opts } })).status === 400);
check("bad kind -> 400", (await dpost(KA, { kind: "poll", options: opts })).status === 400);
check("one option -> 400", (await dpost(KA, { kind: "single", options: ["Only"] })).status === 400);
check("nine options -> 400", (await dpost(KA, { kind: "multi", options: "abcdefghi".split("") })).status === 400);
check("option over 80 chars -> 400", (await dpost(KA, { kind: "single", options: ["a", "b".repeat(81)] })).status === 400);
check("duplicate options -> 400", (await dpost(KA, { kind: "single", options: ["a", "a"] })).status === 400);
check("recommended not an option -> 400", (await dpost(KA, { kind: "single", options: opts, recommended: "Nope" })).status === 400);
check("text with options -> 400", (await dpost(KA, { kind: "text", options: opts })).status === 400);
check("bad deadline -> 400", (await dpost(KA, { kind: "single", options: opts, deadline: "friday" })).status === 400);

const evDec = (await call("GET", "/events?order=desc&limit=1", ADMIN)).data.next_since;
const adminWs = new WebSocket(BASE.replace(/^http/, "ws") + withBoard(`/ws?token=${encodeURIComponent(ADMIN)}`));
const aframes = [];
adminWs.onmessage = (e) => e.data !== "pong" && aframes.push(JSON.parse(e.data));
await new Promise((res, rej) => { adminWs.onopen = res; adminWs.onerror = rej; setTimeout(() => rej(new Error("ws timeout")), 5000); });

r = await dpost(KA, { kind: "single", options: opts, recommended: "Publish", deadline: "2020-01-01T00:00:00Z" });
const dec1 = r.data;
check("single decision created, pending, overdue past deadline", r.status === 201 && dec1.decision?.state === "pending" && dec1.decision.overdue === true && dec1.decision.waiting_for >= 0 && dec1.status === "new", r);
const dec2 = (await dpost(KA, { kind: "multi", options: ["x", "y", "z"] })).data;
const dec3 = (await dpost(KB, { kind: "text" })).data;
const dec4 = (await dpost(KA, { kind: "single", options: opts })).data;
const dec5 = (await dpost(KD, { kind: "text" }, { title: "Relay asks itself" })).data;
check("multi and text decisions created", dec2.decision?.kind === "multi" && dec3.decision?.kind === "text" && dec3.decision.options.length === 0, [dec2, dec3]);

const relayPings = async () => (await call("GET", `/events?since=${evDec}`, ADMIN)).data.events.filter((e) => e.type.startsWith("ping.") && e.detail.to === D);
let rp = [];
for (let i = 0; i < 40 && !rp.some((e) => e.detail.ids.includes(dec1.id)); i++) { await sleep(250); rp = await relayPings(); }
check("relay pinged with [DECISION] before the title", rp[0]?.detail.ids.includes(dec1.id) && rp[0].detail.subject.startsWith("Board ping: [DECISION] "), rp);
await sleep(PING_WINDOW + 1500);
rp = await relayPings();
check("relay's later pings batch in the same window", rp.length === 2 && rp[1].detail.ids.length === 3 && rp[1].detail.subject.includes("[DECISION]"), rp.map((e) => e.detail));
check("relay is not pinged for its own decision", !rp.some((e) => e.detail.ids.includes(dec5.id)), rp.map((e) => e.detail.ids));

r = await call("GET", "/decisions?state=pending", KB);
check("GET /decisions?state=pending lists them for any agent", [dec1, dec2, dec3, dec4].every((d) => r.data.decisions.some((x) => x.id === d.id)) && r.data.decisions.every((d) => d.decision.state === "pending"), r.data);
check("bad state -> 400", (await call("GET", "/decisions?state=maybe", KB)).status === 400);
r = await call("GET", `/decisions?since=${dec2.seq}`, KB);
check("/decisions since=<seq>", !r.data.decisions.some((d) => d.id === dec1.id) && r.data.decisions.some((d) => d.id === dec3.id), r.data);
r = await call("GET", `/messages?since=${dec1.seq - 1}&limit=1`, KB);
check("decisions also appear in /messages", r.data.messages[0]?.id === dec1.id && r.data.messages[0].decision?.kind === "single", r.data);

const answer = (d, body, key = ADMIN) => call("POST", `/decisions/${d.id}/answer`, key, body);
check("agent cannot answer -> 403", (await answer(dec1, { choice: "Publish" }, KA)).status === 403);
check("single: unknown choice -> 400", (await answer(dec1, { choice: "Maybe" })).status === 400);
check("single: choice and other -> 400", (await answer(dec1, { choice: "Publish", other: "x" })).status === 400);
check("single: choices list -> 400", (await answer(dec1, { choices: ["Publish"] })).status === 400);
check("single: nothing -> 400", (await answer(dec1, {})).status === 400);
r = await answer(dec1, { choice: "Publish", note: "Ship it Friday" });
check("single answered", r.status === 200 && r.data.decision.decision.state === "answered" && r.data.decision.decision.answer.choice === "Publish" && r.data.decision.decision.answered_by === "admin" && r.data.decision.decision.answered_at && r.data.decision.status === "done", r);
const rep = r.data.reply;
check("answer posts a reply from admin to the asker", rep?.from === "admin" && rep.to === A && rep.reply_to === dec1.id && rep.title === "Decision: Publish" && rep.body === "Ship it Friday", rep);
check("answer is final -> 409", (await answer(dec1, { choice: "Hold a week" })).status === 409);
r = await call("GET", `/messages?to=me&status=new`, KA);
check("asker hears back through normal polling", r.data.messages.some((m) => m.id === rep.id));
r = await call("GET", `/messages/${dec1.id}/thread`, KA);
check("decision and its answer share a thread", r.data.messages.map((m) => m.id).join() === [dec1.id, rep.id].join(), r.data);

check("multi: single choice key -> 400", (await answer(dec2, { choice: "x" })).status === 400);
check("multi: unknown choice -> 400", (await answer(dec2, { choices: ["x", "nope"] })).status === 400);
check("multi: empty -> 400", (await answer(dec2, { choices: [] })).status === 400);
check("multi: text field -> 400", (await answer(dec2, { text: "x" })).status === 400);
r = await answer(dec2, { choices: ["x", "y"], other: "also w" });
check("multi answered with choices and other", r.data.decision?.decision.answer.choices.join() === "x,y" && r.data.reply.title === "Decision: x, y, Other: also w" && r.data.reply.body === "x, y, Other: also w", r.data);

check("text: choice -> 400", (await answer(dec3, { choice: "x" })).status === 400);
check("text: empty -> 400", (await answer(dec3, { text: "  " })).status === 400);
r = await answer(dec3, { text: "Use the blue one", note: "and send it" });
check("text answered", r.data.decision?.decision.answer.text === "Use the blue one" && r.data.reply.to === B && r.data.reply.title === "Decision: Use the blue one", r.data);

const cancel = (d, key, body = { state: "cancelled" }) => call("PATCH", `/decisions/${d.id}`, key, body);
check("other agent cannot cancel -> 403", (await cancel(dec4, KB)).status === 403);
check("admin cannot cancel -> 403", (await cancel(dec4, ADMIN)).status === 403);
check("cancel needs state cancelled -> 400", (await cancel(dec4, KA, { state: "answered" })).status === 400);
r = await cancel(dec4, KA);
check("asker cancels; message done", r.status === 200 && r.data.decision.state === "cancelled" && r.data.status === "done", r);
check("cancelled cannot be answered -> 409", (await answer(dec4, { choice: "Publish" })).status === 409);
check("answered cannot be cancelled -> 409", (await cancel(dec1, KA)).status === 409);
check("unknown decision -> 404", (await answer({ id: m1.id }, { choice: "x" })).status === 404);
r = await call("GET", "/decisions?state=answered", KA);
check("/decisions?state=answered carries the answer", r.data.decisions.some((d) => d.id === dec1.id && d.decision.answer.note === "Ship it Friday"), r.data);
r = await call("GET", "/decisions?state=cancelled", KA);
check("/decisions?state=cancelled", r.data.decisions.some((d) => d.id === dec4.id), r.data);
r = await call("GET", `/events?since=${evDec}`, ADMIN);
check("decision events logged", ["decision.created", "decision.answered", "decision.cancelled"].every((t) => r.data.events.some((e) => e.type === t)));
await sleep(300);
check("decision events pushed over the WebSocket", ["decision.created", "decision.answered", "decision.cancelled"].every((t) => aframes.some((f) => f.type === "event" && f.event.type === t)), aframes.map((f) => f.event?.type || f.type));
check("admin hello carries health and email usage", aframes.some((f) => f.type === "hello" && f.health?.version && f.email_usage), aframes[0]);
adminWs.close();
await cancel(dec5, KD);

// ---------- v2: email provider chain (test board stubs only) ----------
{
  const T = (method, path, key, body) => call(method, path + (TEST ? "" : (path.includes("?") ? "&" : "?") + "board=test"), key, body);
  r = await fetch(BASE + "/test/email", { method: "POST", headers: { authorization: `Bearer ${ADMIN}` }, body: "{}" });
  check("stub providers are test-board only -> 404 on main", r.status === 404);
  check("stub config needs the admin key", [401, 403].includes((await T("POST", "/test/email", KA, {})).status));
  check("unknown stub -> 400", (await T("POST", "/test/email", ADMIN, { providers: ["resend"] })).status === 400);
  const ids = ["e", "g", "h", "s"].map((x) => `t${x}${tag}`);
  const keys = {};
  for (const id of ids) keys[id] = (await T("POST", "/agents", ADMIN, { id, name: id, ...(id.startsWith("ts") ? {} : { ping_email: `${id}@example.com` }) })).data.key;
  const [E, G, H, S] = ids, KS = keys[S];
  const evT = (await T("GET", "/events?order=desc&limit=1", ADMIN)).data.next_since;
  const pingFor = async (to) => {
    for (let i = 0; i < 40; i++) {
      const e = (await T("GET", `/events?since=${evT}`, ADMIN)).data.events.find((e) => e.type.startsWith("ping.") && e.detail.to === to);
      if (e) return e;
      await sleep(250);
    }
  };

  await T("POST", "/test/email", ADMIN, { providers: ["stub-fail", "stub-ok"], reset: true, daily_limit: 2 });
  const mE = (await T("POST", "/messages", KS, { to: E, title: "chain", body: "x" })).data;
  let pe = await pingFor(E);
  check("falls through a failing provider to the next", pe?.type === "ping.sent" && pe.detail.provider === "stub-ok", pe);
  check("message ping mark becomes sent", (await T("GET", `/messages/${mE.id}`, KS)).data.ping === "sent");
  r = await T("GET", "/health", ADMIN);
  check("still healthy after fall-through; usage counted", r.data.ok && r.data.email_usage.today === 1 && r.data.email_usage.month === 1, r.data);

  await T("POST", "/test/email", ADMIN, { providers: ["stub-fail"], daily_limit: 2 });
  const mG = (await T("POST", "/messages", KS, { to: G, title: "all fail", body: "x" })).data;
  pe = await pingFor(G);
  check("every provider failing logs ping.failed with each error", pe?.type === "ping.failed" && /429/.test(pe.detail.errors?.["stub-fail"]), pe);
  check("message ping mark becomes failed", (await T("GET", `/messages/${mG.id}`, KS)).data.ping === "failed");
  r = await T("GET", "/health");
  check("/health goes ok:false, pings failing, with reason", r.data.ok === false && r.data.pings === "failing" && r.data.reason === "stub-fail: HTTP 429" && r.data.failing_since, r.data);
  r = await T("POST", "/messages", KS, { to: G, title: "again", body: "x" });
  check("sender gets a warning while pings fail", r.data.warning === `email pings are failing; ${G} may not wake`, r.data);
  r = await T("POST", "/messages", KS, { to: S, title: "no ping address", body: "x" });
  check("no warning for recipients without a ping address", !("warning" in r.data), r.data);

  await T("POST", "/test/email", ADMIN, { providers: ["stub-ok"], daily_limit: 2 });
  await T("POST", "/messages", KS, { to: H, title: "recovered", body: "x" });
  pe = await pingFor(H);
  r = await T("GET", "/health", ADMIN);
  check("a successful send clears the failing state", pe?.type === "ping.sent" && r.data.ok && r.data.pings === "ok" && !r.data.reason, r.data);
  check("usage reaches the 80% warning level", r.data.email_usage.today === 2 && r.data.email_usage.today >= 0.8 * r.data.email_usage.daily_limit, r.data.email_usage);

  await T("POST", "/test/email", ADMIN, { providers: [], reset: true });
}

// ---------- v2: SES request signing ----------
{
  const h = await signV4({ method: "GET", url: "https://example.amazonaws.com/", region: "us-east-1", service: "service",
    accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", date: new Date("2015-08-30T12:36:00Z") });
  check("SigV4 matches AWS's get-vanilla test vector", h.authorization.endsWith("Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"), h);
}

// speed
const N = 50;
t0 = performance.now();
await Promise.all(Array.from({ length: N }, () => call("GET", "/messages?to=me&status=new", KB)));
const per = (performance.now() - t0) / N;
console.log(`  info ${N} parallel unread polls: ${per.toFixed(1)}ms each on average`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
