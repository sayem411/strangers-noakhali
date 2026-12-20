"use strict";
const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const REPORTS_FILE = path.join(DATA_DIR, "reports.jsonl");

const UPAZILAS = ["Noakhali Sadar", "Begumganj", "Chatkhil", "Companiganj", "Hatiya", "Kabirhat", "Senbagh", "Sonaimuri", "Subarnachar"];
const CATEGORIES = ["Harassment or bullying", "Sexual or inappropriate content", "Hate speech", "Scam or asking for money or info", "Spam", "Other"];
const GENDERS = ["male", "female"];

try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { console.error("Cannot create data dir", e.message); }

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4096, pingInterval: 20000, pingTimeout: 20000 });

app.get("/healthz", (req, res) => res.type("text").send("ok"));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m" }));

// ---------- helpers ----------
const clean = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f\u200b-\u200f\u202a-\u202e]/g, "").trim().slice(0, n);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- state ----------
const users = new Map();       // socket.id -> { nick, upz, g, want, mode, ts, partner, pairId }
const waiting = [];            // socket ids waiting for a match, oldest first
const pairs = new Map();       // pairId -> { a, b, log: [] }
const lobbyLog = [];           // last lobby messages { id, sid, n, upz, t, at }
let lobbyId = 0;

function broadcastCounts() {
  const lobbyCount = [...users.values()].filter((u) => u.mode === "lobby").length;
  io.emit("online", { online: users.size, lobby: lobbyCount });
}

// Per-socket rate limit: at most 6 messages in 4 seconds.
function allowed(u) {
  const now = Date.now();
  u.hits = (u.hits || []).filter((t) => now - t < 4000);
  if (u.hits.length >= 6) return false;
  u.hits.push(now);
  return true;
}

// Reactions and reply quotes. The server builds quotes from its own log, so a client cannot fake what someone said.
const REACTS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const quote = (m) => (m ? { id: m.id, n: m.n, t: m.t.slice(0, 80) } : null);
function summarize(m, sid) {
  const counts = {};
  let mine = null;
  for (const [s, e] of m.reactions) {
    counts[e] = (counts[e] || 0) + 1;
    if (s === sid) mine = e;
  }
  return { id: m.id, counts, mine };
}
// Reactions get their own limit: at most 10 in 4 seconds.
function allowedReact(u) {
  const now = Date.now();
  u.rhits = (u.rhits || []).filter((t) => now - t < 4000);
  if (u.rhits.length >= 10) return false;
  u.rhits.push(now);
  return true;
}

const compat = (a, b) =>
  (a.want === "any" || a.want === b.g) && (b.want === "any" || b.want === a.g);

function dequeue(id) {
  const i = waiting.indexOf(id);
  if (i >= 0) waiting.splice(i, 1);
}

function tryMatch() {
  for (let i = 0; i < waiting.length; i++) {
    const aId = waiting[i];
    const a = users.get(aId);
    if (!a) { waiting.splice(i--, 1); continue; }
    for (let j = i + 1; j < waiting.length; j++) {
      const bId = waiting[j];
      const b = users.get(bId);
      if (!b) { waiting.splice(j--, 1); continue; }
      const justMet = a.last === bId || b.last === aId;
      if (!compat(a, b) || (justMet && waiting.length > 2)) continue;
      waiting.splice(j, 1);
      waiting.splice(i, 1);
      startPair(aId, bId);
      return tryMatch();
    }
  }
}

function startPair(aId, bId) {
  const a = users.get(aId), b = users.get(bId);
  const pairId = aId + ":" + bId;
  pairs.set(pairId, { a: aId, b: bId, log: [], next: 0 });
  a.partner = bId; a.pairId = pairId; a.mode = a.mode;
  b.partner = aId; b.pairId = pairId;
  io.to(aId).emit("matched", { nick: b.nick, upz: b.upz });
  io.to(bId).emit("matched", { nick: a.nick, upz: a.upz });
}

function endPair(id, notify) {
  const u = users.get(id);
  if (!u || !u.pairId) return;
  const p = u.partner;
  const pair = pairs.get(u.pairId);
  pairs.delete(u.pairId);
  u.last = p; u.partner = null; u.pairId = null;
  const other = p && users.get(p);
  if (other) {
    other.last = id; other.partner = null; other.pairId = null;
    if (notify) io.to(p).emit("partner_left");
  }
  return pair;
}

function leaveEverything(id) {
  const u = users.get(id);
  if (!u) return;
  dequeue(id);
  endPair(id, true);
  if (u.mode === "lobby") { const s = io.sockets.sockets.get(id); if (s) s.leave("lobby"); }
  u.mode = "idle";
}

// ---------- sockets ----------
io.on("connection", (socket) => {
  users.set(socket.id, { nick: "Stranger", upz: "", g: "", want: "any", mode: "idle", partner: null, pairId: null, hits: [] });
  broadcastCounts();

  socket.on("join", (d) => {
    const u = users.get(socket.id);
    if (!u || !d || typeof d !== "object") return;
    leaveEverything(socket.id);
    const mode = ["random", "gender", "lobby"].includes(d.mode) ? d.mode : null;
    const upz = UPAZILAS.includes(d.upz) ? d.upz : null;
    if (!mode || !upz) return socket.emit("problem", "Choose your upazila first.");
    u.nick = clean(d.nick, 24) || "Stranger";
    u.upz = upz;
    u.g = GENDERS.includes(d.g) ? d.g : "";
    u.want = mode === "gender" && GENDERS.includes(d.want) ? d.want : "any";
    if (mode === "gender" && !u.g) return socket.emit("problem", "Choose what you are so we can match you.");
    u.mode = mode;
    u.ts = Date.now();
    if (mode === "lobby") {
      socket.join("lobby");
      socket.emit("lobby_history", lobbyLog.slice(-30).map((m) => {
        const s = summarize(m, socket.id);
        return { id: m.id, n: m.n, t: m.t, me: m.sid === socket.id, reply: m.reply, counts: s.counts, mine: s.mine };
      }));
    } else {
      waiting.push(socket.id);
      socket.emit("searching", { waiting: waiting.length - 1 });
      tryMatch();
    }
    broadcastCounts();
  });

  socket.on("again", () => {
    const u = users.get(socket.id);
    if (!u || !waiting.includes(socket.id)) return;
    tryMatch();
    if (waiting.includes(socket.id)) socket.emit("searching", { waiting: waiting.length - 1 });
  });

  socket.on("msg", (d) => {
    const u = users.get(socket.id);
    if (!u || !d) return;
    const t = clean(d.t, 500);
    if (!t) return;
    if (!allowed(u)) return socket.emit("problem", "Slow down a little.");
    const at = Date.now();
    const refId = d.replyTo == null ? null : Number(d.replyTo);
    if (u.mode === "lobby") {
      const reply = quote(refId == null ? null : lobbyLog.find((x) => x.id === refId));
      const m = { id: ++lobbyId, sid: socket.id, n: u.nick, upz: u.upz, t, at, reply, reactions: new Map() };
      lobbyLog.push(m);
      if (lobbyLog.length > 100) lobbyLog.shift();
      for (const s of io.sockets.adapter.rooms.get("lobby") || []) {
        io.to(s).emit("lobby_msg", { id: m.id, n: m.n, t: m.t, me: s === socket.id, reply });
      }
    } else if (u.partner && u.pairId) {
      const pair = pairs.get(u.pairId);
      if (!pair) return;
      const reply = quote(refId == null ? null : pair.log.find((x) => x.id === refId));
      const m = { id: ++pair.next, sid: socket.id, n: u.nick, t, at, reply, reactions: new Map() };
      pair.log.push(m);
      if (pair.log.length > 40) pair.log.shift();
      socket.emit("msg", { id: m.id, t, me: true, reply });
      io.to(u.partner).emit("msg", { id: m.id, t, me: false, reply });
    }
  });

  // Tap the same emoji again to remove it. One reaction per person per message.
  socket.on("react", (d) => {
    const u = users.get(socket.id);
    if (!u || !d || !REACTS.includes(d.emoji)) return;
    if (!allowedReact(u)) return;
    const id = Number(d.id);
    let m, who;
    if (u.mode === "lobby") {
      m = lobbyLog.find((x) => x.id === id);
      who = [...(io.sockets.adapter.rooms.get("lobby") || [])];
    } else if (u.partner && u.pairId) {
      const pair = pairs.get(u.pairId);
      m = pair && pair.log.find((x) => x.id === id);
      who = [socket.id, u.partner];
    }
    if (!m) return;
    if (m.reactions.get(socket.id) === d.emoji) m.reactions.delete(socket.id);
    else m.reactions.set(socket.id, d.emoji);
    for (const sid of who) io.to(sid).emit("reaction", summarize(m, sid));
  });

  socket.on("typing", (on) => {
    const u = users.get(socket.id);
    if (u && u.partner) io.to(u.partner).emit("typing", !!on);
  });

  socket.on("next", () => {
    const u = users.get(socket.id);
    if (!u || (u.mode !== "random" && u.mode !== "gender")) return;
    endPair(socket.id, true);
    dequeue(socket.id);
    u.ts = Date.now();
    waiting.push(socket.id);
    socket.emit("searching", { waiting: waiting.length - 1 });
    tryMatch();
  });

  socket.on("leave", () => {
    leaveEverything(socket.id);
    broadcastCounts();
  });

  // The server builds the report from its own logs, so a client cannot forge the evidence.
  socket.on("report", (d, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    const u = users.get(socket.id);
    if (!u || !d) return reply({ ok: false, error: "Not available." });
    const category = CATEGORIES.includes(d.category) ? d.category : null;
    if (!category) return reply({ ok: false, error: "Choose a reason first." });
    let reported = null, last = [];
    if (u.mode === "lobby") {
      const m = lobbyLog.find((x) => x.id === Number(d.lobbyId));
      if (!m) return reply({ ok: false, error: "That message is no longer available." });
      reported = { nick: m.n, upz: m.upz, message: m.t };
      last = lobbyLog.slice(-10).map((x) => ({ n: x.n, t: x.t, at: x.at }));
    } else if (u.partner && u.pairId) {
      const p = users.get(u.partner), pair = pairs.get(u.pairId);
      reported = { nick: p ? p.nick : "", upz: p ? p.upz : "", message: null };
      last = pair ? pair.log.slice(-10).map((x) => ({ n: x.n, t: x.t, at: x.at })) : [];
    } else if (u.last && d.afterChat) {
      return reply({ ok: false, error: "The chat has already ended." });
    } else {
      return reply({ ok: false, error: "Nothing to report." });
    }
    const rec = {
      at: new Date().toISOString(), category, note: clean(d.note, 300), mode: u.mode,
      reporter: { nick: u.nick, upz: u.upz }, reported, lastMessages: last
    };
    try { fs.appendFileSync(REPORTS_FILE, JSON.stringify(rec) + "\n"); } catch (e) { console.error("Could not save report", e.message); }
    console.log("REPORT " + JSON.stringify(rec));
    reply({ ok: true });
  });

  socket.on("disconnect", () => {
    leaveEverything(socket.id);
    users.delete(socket.id);
    broadcastCounts();
  });
});

// ---------- moderator page ----------
app.get("/admin", (req, res) => {
  if (!ADMIN_KEY) return res.status(404).type("text").send("Not found");
  if (req.query.key !== ADMIN_KEY) return res.status(401).type("text").send("Wrong key");
  let rows = [];
  try {
    rows = fs.readFileSync(REPORTS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).reverse();
  } catch (e) { /* no reports yet */ }
  const body = rows.map((r) => `<tr><td>${esc(r.at)}</td><td>${esc(r.category)}</td><td>${esc(r.mode)}</td>
    <td>${esc(r.reporter.nick)} (${esc(r.reporter.upz)})</td><td>${esc(r.reported.nick)} (${esc(r.reported.upz)})${r.reported.message ? "<br><i>" + esc(r.reported.message) + "</i>" : ""}</td>
    <td>${esc(r.note)}</td><td>${r.lastMessages.map((m) => "<div><b>" + esc(m.n) + ":</b> " + esc(m.t) + "</div>").join("")}</td></tr>`).join("");
  res.type("html").send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Reports</title><style>body{font:14px system-ui;margin:16px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px;vertical-align:top;text-align:left}</style>
<h1>Reports (${rows.length})</h1><div style="overflow-x:auto"><table><tr><th>Time</th><th>Reason</th><th>Mode</th><th>Reporter</th><th>Reported</th><th>Note</th><th>Last messages</th></tr>${body}</table></div>`);
});

server.listen(PORT, () => console.log("StrangersNoakhali listening on " + PORT));