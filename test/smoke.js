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
