"use strict";
// Starts the server on a test port and runs two simulated users through matching, chat, report and lobby.
const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4567, URL = "http://localhost:" + PORT;
const srv = spawn("node", [path.join(__dirname, "..", "server.js")], {
  env: { ...process.env, PORT, ADMIN_KEY: "k", DATA_DIR: path.join(require("os").tmpdir(), "sn-test-" + Date.now()) },
  stdio: ["ignore", "pipe", "inherit"]
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, ev, ms = 3000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout waiting for " + ev)), ms); s.once(ev, (d) => { clearTimeout(t); res(d); }); });
let failed = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) failed++; };

(async () => {
  await wait(800);
  const a = io(URL), b = io(URL), c = io(URL), d = io(URL);
  await Promise.all([once(a, "connect"), once(b, "connect"), once(c, "connect"), once(d, "connect")]);

  // 1. random match
  const ma = once(a, "matched"), mb = once(b, "matched");
  a.emit("join", { mode: "random", nick: "Alice", upz: "Hatiya", g: "female" });
  b.emit("join", { mode: "random", nick: "Bob", upz: "Chatkhil", g: "male" });
  const [pa, pb] = await Promise.all([ma, mb]);
  ok(pa.nick === "Bob" && pb.nick === "Alice", "random users are matched with each other");

  // 2. chat + typing
  const got = once(b, "msg"), echo = once(a, "msg");
  a.emit("msg", { t: "hello <b>bob</b>" });
  const [g1, e1] = await Promise.all([got, echo]);
  ok(g1.t === "hello <b>bob</b>" && g1.me === false && e1.me === true, "message reaches partner and echoes to sender");
  const ty = once(b, "typing"); a.emit("typing", true);
  ok((await ty) === true, "typing indicator reaches partner");

  // 2b. mini games
  const ga = [], gb = [], ea = [], eb = [];
  a.on("game_state", (v) => ga.push(v)); b.on("game_state", (v) => gb.push(v));
  a.on("game_end", (v) => ea.push(v)); b.on("game_end", (v) => eb.push(v));
  const last = (arr) => arr[arr.length - 1];
  const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const r = fn(); if (r) return r; await wait(20); } return null; };
  a.emit("game_start", { type: "wyr" });
  ok(!!(await until(() => last(gb) && last(gb).phase === "invite" && last(gb).sent === false)), "partner is invited to a game");
  b.emit("game_reply", { accept: true });
  ok(!!(await until(() => last(ga) && last(ga).phase === "play" && last(gb) && last(gb).phase === "play")), "accepted game starts for both players");
  a.emit("game_move", { pick: 0 });
  await until(() => last(gb).theirs === -1);
  ok(last(ga).theirs === null && last(gb).theirs === -1 && last(ga).mine === 0, "would-you-rather hides a pick until both have answered");
  b.emit("game_move", { pick: 1 });
  await until(() => last(ga).both);
  ok(last(ga).theirs === 1 && last(gb).theirs === 0, "would-you-rather reveals both picks");
  a.emit("game_quit");
  ok(!!(await until(() => eb.length === 1 && eb[0].by === "them")), "quitting a game tells the partner");

  a.emit("game_start", { type: "upz" }); b.emit("game_reply", { accept: true });
  await until(() => last(ga) && last(ga).type === "upz" && last(ga).phase === "play");
  a.emit("game_move", { guess: "Begumganj" });
  await until(() => last(ga).mine.length === 1);
  ok(last(ga).mine[0].ok === false && last(ga).left === 2, "wrong upazila guess is marked wrong");
  a.emit("game_move", { guess: "Chatkhil" });
  await until(() => last(ga).won);
  ok(last(ga).won === true && !last(ga).reveal, "right guess wins but the answer waits for the other player");
  b.emit("game_move", { guess: "Hatiya" });
  ok(!!(await until(() => last(ga).reveal && last(ga).reveal.theirs === "Chatkhil")), "both upazilas are revealed once both are done");
  b.emit("game_quit"); await until(() => ea.length === 2 && eb.length === 2);

  a.emit("game_start", { type: "ttl" }); b.emit("game_reply", { accept: true });
  await until(() => last(ga) && last(ga).type === "ttl" && last(ga).step === "write");
  ok(last(ga).writer === true && last(gb).writer === false, "the player who started writes first");
  b.emit("game_move", { stmts: ["x", "y", "z"], lie: 0 });
  await wait(150);
  ok(last(gb).step === "write", "the other player cannot write the statements");
  a.emit("game_move", { stmts: ["I own a goat", "I can swim", "I never ate rice"], lie: 2 });
  await until(() => last(gb).step === "guess");
  ok(last(gb).stmts.length === 3 && !("lie" in last(gb)) && !("lie" in last(ga)), "the lie is not sent to either player before the guess");
  b.emit("game_move", { guess: 0 });
  await until(() => last(ga).step === "reveal");
  ok(typeof last(ga).lie === "number" && last(gb).stmts[last(gb).lie] === "I never ate rice", "the lie is revealed after the guess");
  a.emit("game_quit"); await until(() => eb.length === 3);

  // 3. report built from server log
  const rep = await new Promise((r) => a.emit("report", { category: "Spam", note: "test", lobbyId: null }, r));
  ok(rep.ok === true, "report is accepted");
  const bad = await new Promise((r) => a.emit("report", { category: "Nonsense" }, r));
  ok(bad.ok === false, "unknown report category is rejected");

  // 4. next person -> partner notified
  const left = once(b, "partner_left");
  a.emit("next");
  await left; ok(true, "partner is told when someone presses Next");
  b.emit("leave"); a.emit("leave");

  // 5. gender match only pairs compatible users
  c.emit("join", { mode: "gender", nick: "Cara", upz: "Sonaimuri", g: "female", want: "male" });
  d.emit("join", { mode: "gender", nick: "Dan", upz: "Begumganj", g: "female", want: "male" });
  let wrong = false; c.once("matched", () => (wrong = true));
  await wait(600);
  ok(!wrong, "two users who both want a male are not matched");
  const e = io(URL); await once(e, "connect");
  const mc = once(c, "matched");
  e.emit("join", { mode: "gender", nick: "Eli", upz: "Senbagh", g: "male", want: "female" });
  const pc = await mc;
  ok(pc.nick === "Eli", "a compatible user is matched");
  e.close();

  // 6. lobby broadcast + rate limit
  a.emit("join", { mode: "lobby", nick: "Alice", upz: "Hatiya" });
  b.emit("join", { mode: "lobby", nick: "Bob", upz: "Chatkhil" });
  await wait(300);
  const lm = once(b, "lobby_msg");
  a.emit("msg", { t: "hi lobby" });
  const m = await lm;
  ok(m.t === "hi lobby" && m.n === "Alice" && m.me === false, "lobby messages reach everyone");
  let problem = false; a.on("problem", () => (problem = true));
  for (let i = 0; i < 12; i++) a.emit("msg", { t: "spam " + i });
  await wait(300);
  ok(problem, "flooding messages is rate limited");

  // 7. join validation
  const f = io(URL); await once(f, "connect");
  const pr = once(f, "problem");
  f.emit("join", { mode: "random", nick: "X", upz: "Mars" });
  await pr; ok(true, "unknown upazila is refused");

  const res = await fetch(URL + "/admin?key=k"); const html = await res.text();
  ok(res.status === 200 && html.includes("Spam"), "admin page lists the saved report");
  const res2 = await fetch(URL + "/admin?key=wrong");
  ok(res2.status === 401, "admin page rejects a wrong key");

  [a, b, c, d, f].forEach((s) => s.close());
  srv.kill();
  console.log(failed ? failed + " check(s) failed" : "All checks passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("ERROR", e.message); srv.kill(); process.exit(1); });