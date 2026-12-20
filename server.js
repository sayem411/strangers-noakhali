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

// ---------- mini game helpers ----------
const GAMES = ["wyr", "ttl", "upz"];
const WYR = [
  ["Eat biryani every day", "Eat fried hilsa every day"],
  ["Travel everywhere by river launch", "Travel everywhere by rickshaw"],
  ["Never eat rice again", "Never drink tea again"],
  ["Live on Hatiya island", "Live in Dhaka city"],
  ["Rain every single day", "Hot sun every single day"],
  ["Be a famous cricketer", "Be a famous singer"],
  ["Only send texts, never call", "Only call, never send texts"],
  ["Unlimited mobile data", "Free food delivery for life"],
  ["Know every language", "Play every instrument"],
  ["Wake up at 5 AM every day", "Go to bed at 8 PM every day"],
  ["Be able to fly", "Be able to turn invisible"],
  ["A big family dinner every Friday", "A picnic with friends every Friday"],
  ["Never have traffic again", "Never have homework or exams again"],
  ["Drink coconut water forever", "Drink sugarcane juice forever"],
  ["Study abroad", "Start your own business at home"],
  ["Lose your phone for a week", "Lose your wallet for a week"]
];
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const otherOf = (pair, sid) => (pair.a === sid ? pair.b : pair.a);
const finished = (tries) => tries.some((x) => x.ok) || tries.length >= 3;
const allowedGame = (u) => {
  const now = Date.now();
  u.ghits = (u.ghits || []).filter((t) => now - t < 4000);
  if (u.ghits.length >= 12) return false;
  u.ghits.push(now);
  return true;
};
function nextQuestion(g) {
  if (g.used.length >= WYR.length) g.used = [];
  let i;
  do { i = Math.floor(Math.random() * WYR.length); } while (g.used.includes(i));
  g.used.push(i); g.qi = i; g.picks = new Map();
}
function startGame(pair, type, by) {
  const g = { type, phase: "play", by };
  if (type === "wyr") { g.used = []; nextQuestion(g); }
  if (type === "ttl") { g.writer = by; g.step = "write"; g.stmts = null; g.lie = -1; g.guess = -1; g.fooled = new Map(); }
  if (type === "upz") g.tries = new Map([[pair.a, []], [pair.b, []]]);
  pair.game = g;
}
// What one player is allowed to see of the game.
function gameView(pair, sid) {
  const g = pair.game;
  if (!g) return null;
  const oid = otherOf(pair, sid), me = users.get(sid), them = users.get(oid);
  if (g.phase === "invite") return { type: g.type, phase: "invite", sent: g.by === sid, from: (users.get(g.by) || {}).nick || "Stranger" };
  if (g.type === "wyr") {
    const both = g.picks.size === 2;
    return { type: "wyr", phase: "play", q: WYR[g.qi], mine: g.picks.has(sid) ? g.picks.get(sid) : null,
      theirs: both ? g.picks.get(oid) : g.picks.has(oid) ? -1 : null, both };
  }
  if (g.type === "ttl") {
    const v = { type: "ttl", phase: "play", step: g.step, writer: g.writer === sid, fooledThem: g.fooled.get(sid) || 0, fooledMe: g.fooled.get(oid) || 0 };
    if (g.step !== "write") v.stmts = g.stmts;
    if (g.step === "reveal") { v.lie = g.lie; v.guess = g.guess; }
    return v;
  }
  const my = g.tries.get(sid) || [], their = g.tries.get(oid) || [];
  const v = { type: "upz", phase: "play", mine: my, won: my.some((x) => x.ok), left: Math.max(0, 3 - my.length), myDone: finished(my), theirDone: finished(their) };
  if (v.myDone && v.theirDone) v.reveal = { mine: me ? me.upz : "", theirs: them ? them.upz : "", theirWon: their.some((x) => x.ok) };
  return v;
}
function pushGame(pair) {
  for (const sid of [pair.a, pair.b]) io.to(sid).emit("game_state", gameView(pair, sid));
}
function endGame(pair, reason, by) {
  pair.game = null;
  for (const sid of [pair.a, pair.b]) io.to(sid).emit("game_end", { reason, by: sid === by ? "you" : "them" });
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

  // ---------- mini games (random and gender chats only) ----------
  // The server keeps all game state. Each player only gets their own view, so the hidden lie stays hidden until the reveal.
  function gameCtx() {
    const u = users.get(socket.id);
    if (!u || !u.partner || !u.pairId) return null;
    const pair = pairs.get(u.pairId);
    return pair ? { u, pair } : null;
  }
  socket.on("game_start", (d) => {
    const c = gameCtx();
    if (!c || !d || !GAMES.includes(d.type) || !allowedGame(c.u)) return;
    if (c.pair.game) return socket.emit("problem", "A game is already running.");
    c.pair.game = { type: d.type, phase: "invite", by: socket.id };
    pushGame(c.pair);
  });
  socket.on("game_reply", (d) => {
    const c = gameCtx();
    if (!c || !d || !allowedGame(c.u)) return;
    const g = c.pair.game;
    if (!g || g.phase !== "invite" || g.by === socket.id) return;
    if (d.accept === true) { startGame(c.pair, g.type, g.by); pushGame(c.pair); }
    else endGame(c.pair, "declined", socket.id);
  });
  socket.on("game_quit", () => {
    const c = gameCtx();
    if (c && c.pair.game && allowedGame(c.u)) endGame(c.pair, "quit", socket.id);
  });
  socket.on("game_move", (d) => {
    const c = gameCtx();
    if (!c || !d || typeof d !== "object" || !allowedGame(c.u)) return;
    const { u, pair } = c, g = pair.game, sid = socket.id, oid = otherOf(pair, sid);
    if (!g || g.phase !== "play") return;
    let changed = false;
    if (g.type === "wyr") {
      if ((d.pick === 0 || d.pick === 1) && !g.picks.has(sid)) { g.picks.set(sid, d.pick); changed = true; }
      else if (d.next === true && g.picks.size === 2) { nextQuestion(g); changed = true; }
    } else if (g.type === "ttl") {
      if (g.step === "write" && g.writer === sid && Array.isArray(d.stmts) && d.stmts.length === 3) {
        const lie = d.lie;
        const items = d.stmts.map((t, i) => ({ t: clean(t, 100), lie: i === lie }));
        if (!Number.isInteger(lie) || lie < 0 || lie > 2 || items.some((x) => !x.t)) return socket.emit("problem", "Write all three statements and mark the lie.");
        shuffle(items);
        g.stmts = items.map((x) => x.t);
        g.lie = items.findIndex((x) => x.lie);
        g.guess = -1;
        g.step = "guess";
        // Keep the statements in the chat log so a moderator can see them if the chat is reported.
        pair.log.push({ id: ++pair.next, sid, n: u.nick, t: "[Two Truths and a Lie] " + g.stmts.join(" | "), at: Date.now(), reply: null, reactions: new Map() });
        if (pair.log.length > 40) pair.log.shift();
        changed = true;
      } else if (g.step === "guess" && g.writer !== sid && Number.isInteger(d.guess) && d.guess >= 0 && d.guess <= 2) {
        g.guess = d.guess;
        if (g.guess !== g.lie) g.fooled.set(g.writer, (g.fooled.get(g.writer) || 0) + 1);
        g.step = "reveal";
        changed = true;
      } else if (g.step === "reveal" && d.again === true) {
        g.writer = oid; g.step = "write"; g.stmts = null; g.lie = -1; g.guess = -1;
        changed = true;
      }
    } else if (g.type === "upz") {
      const mine = g.tries.get(sid), op = users.get(oid);
      if (typeof d.guess === "string") {
        if (UPAZILAS.includes(d.guess) && mine && op && !finished(mine) && !mine.some((x) => x.u === d.guess)) {
          mine.push({ u: d.guess, ok: op.upz === d.guess });
          changed = true;
        }
      } else if (d.again === true && finished(g.tries.get(pair.a)) && finished(g.tries.get(pair.b))) {
        g.tries = new Map([[pair.a, []], [pair.b, []]]);
        changed = true;
      }
    }
    if (changed) pushGame(pair);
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