const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const { WebSocketServer } = require("ws");
const PUZZLES = require("./puzzles.json");
const MAX_PUZZLES = 12;
const PORT = process.env.PORT || 3000;
const html = fs.readFileSync(path.join(__dirname, "public", "index.html"));

const server = http.createServer((req, res) => {
  if (req.url === "/healthz") { res.end("ok"); return; }
  if (req.url === "/api/leaderboard") { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(topBoard())); return; }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
const rooms = new Map();

// ---- Verified names and the all-time leaderboard ------------------------
// Append-only by design: no code path in this app updates, deletes or resets stored rows.
// DATABASE_URL set -> Postgres (use on Render); otherwise JSON-lines files in DATA_DIR.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const claims = new Map(); // lowercase name -> { n, salt, hash, recSalt, recHash }
let all = {};             // lowercase name -> { n, pts, wins, games, correct }, derived from results
let store = null;

function applyResult(k, pts, win, correct) {
  const e = all[k] || (all[k] = { n: claims.get(k).n, pts: 0, wins: 0, games: 0, correct: 0 });
  e.pts += pts; e.games++; e.correct += correct; if (win) e.wins++;
}
async function initStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    const url = process.env.DATABASE_URL;
    const pool = new Pool({ connectionString: url, ssl: /\.render\.com|sslmode=require/.test(url) ? { rejectUnauthorized: false } : false });
    await pool.query(`
      create table if not exists players (k text primary key, n text not null, salt text not null, hash text not null, rec_salt text, rec_hash text);
      alter table players add column if not exists rec_salt text;
      alter table players add column if not exists rec_hash text;
      create table if not exists pin_resets (id serial primary key, k text not null, salt text not null, hash text not null, rec_salt text not null, rec_hash text not null, at timestamptz not null default now());
      create table if not exists results (game text not null, k text not null, pts int not null, win boolean not null, correct int not null, at timestamptz not null default now(), primary key (game, k));
      create or replace function lock_rows() returns trigger language plpgsql as $$ begin raise exception 'leaderboard tables are append-only'; end $$;
      do $$ begin
        if not exists (select 1 from pg_trigger where tgname = 'lock_players_rows') then
          create trigger lock_players_rows before update or delete on players for each row execute function lock_rows();
          create trigger lock_players_trunc before truncate on players for each statement execute function lock_rows();
        end if;
        if not exists (select 1 from pg_trigger where tgname = 'lock_pin_resets_rows') then
          create trigger lock_pin_resets_rows before update or delete on pin_resets for each row execute function lock_rows();
          create trigger lock_pin_resets_trunc before truncate on pin_resets for each statement execute function lock_rows();
        end if;
        if not exists (select 1 from pg_trigger where tgname = 'lock_results_rows') then
          create trigger lock_results_rows before update or delete on results for each row execute function lock_rows();
          create trigger lock_results_trunc before truncate on results for each statement execute function lock_rows();
        end if;
      end $$;`);
    (await pool.query("select k, n, salt, hash, rec_salt, rec_hash from players")).rows.forEach(c =>
      claims.set(c.k, { k: c.k, n: c.n, salt: c.salt, hash: c.hash, recSalt: c.rec_salt, recHash: c.rec_hash })
    );
    (await pool.query("select k, salt, hash, rec_salt, rec_hash from pin_resets order by id asc")).rows.forEach(r => {
      const c = claims.get(r.k);
      if (c) { c.salt = r.salt; c.hash = r.hash; c.recSalt = r.rec_salt; c.recHash = r.rec_hash; }
    });
    (await pool.query("select k, pts, win, correct from results")).rows.forEach(r => claims.has(r.k) && applyResult(r.k, r.pts, r.win, r.correct));
    store = {
      addClaim: (k, c) => pool.query("insert into players (k, n, salt, hash, rec_salt, rec_hash) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [k, c.n, c.salt, c.hash, c.recSalt, c.recHash]),
      addReset: (k, r) => pool.query("insert into pin_resets (k, salt, hash, rec_salt, rec_hash) values ($1, $2, $3, $4, $5)", [k, r.salt, r.hash, r.recSalt, r.recHash]),
      addResults: async (game, rows) => { for (const r of rows) await pool.query("insert into results (game, k, pts, win, correct) values ($1, $2, $3, $4, $5) on conflict do nothing", [game, r.k, r.pts, r.win, r.correct]); },
    };
    console.log("Leaderboard: Postgres (append-only)");
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const pf = path.join(DATA_DIR, "players.jsonl"), rsf = path.join(DATA_DIR, "resets.jsonl"), rf = path.join(DATA_DIR, "results.jsonl");
    // A corrupt file stops startup instead of being silently replaced by an empty board
    const read = f => !fs.existsSync(f) ? [] : fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l, i) => {
      try { return JSON.parse(l); } catch { throw new Error(f + " line " + (i + 1) + " is corrupt; refusing to start so the leaderboard isn't lost"); }
    });
    read(pf).forEach(c => claims.set(c.k, c));
    read(rsf).forEach(r => {
      const c = claims.get(r.k);
      if (c) { c.salt = r.salt; c.hash = r.hash; c.recSalt = r.recSalt; c.recHash = r.recHash; }
    });
    const seen = new Set();
    read(rf).forEach(r => { const id = r.game + "|" + r.k; if (seen.has(id) || !claims.has(r.k)) return; seen.add(id); applyResult(r.k, r.pts, r.win, r.correct); });
    store = {
      addClaim: async (k, c) => fs.appendFileSync(pf, JSON.stringify({ k, n: c.n, salt: c.salt, hash: c.hash, recSalt: c.recSalt, recHash: c.recHash }) + "\n"),
      addReset: async (k, r) => fs.appendFileSync(rsf, JSON.stringify({ k, salt: r.salt, hash: r.hash, recSalt: r.recSalt, recHash: r.recHash, at: new Date().toISOString() }) + "\n"),
      addResults: async (game, rows) => fs.appendFileSync(rf, rows.map(r => JSON.stringify({ game, ...r })).join("\n") + "\n"),
    };
    console.log("Leaderboard: files in " + DATA_DIR + " (not persistent on Render without a disk)");
  }
}

const fails = new Map(); // bucket key -> { n, until }
const pendingAuth = new Set(); // lowercase names currently mid-claim or mid-reset
const REC_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (no 0/O/1/I)
const normRec = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function newRecoveryCode() {
  let raw = "";
  for (let i = 0; i < 12; i++) raw += REC_ABC[crypto.randomInt(REC_ABC.length)];
  return raw.slice(0, 4) + "-" + raw.slice(4, 8) + "-" + raw.slice(8, 12);
}
function scryptHash(secret, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(secret, salt, 32, (err, key) => err ? reject(err) : resolve(key.toString("hex")));
  });
}
function sameHash(a, b) {
  const ba = Buffer.from(String(a || ""), "hex"), bb = Buffer.from(String(b || ""), "hex");
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function checkLimit(key, max, now) {
  const f = fails.get(key);
  return f && now < f.until ? f.n >= max : false;
}
function hitLimit(key, now) {
  if (fails.size > 10000) { for (const [k, v] of fails) if (now >= v.until) fails.delete(k); }
  const f = fails.get(key), n0 = f && now < f.until ? f.n : 0;
  fails.set(key, { n: n0 + 1, until: now + 10 * 60 * 1000 });
}
async function makeSecrets(pin, recovery) {
  const salt = crypto.randomBytes(16).toString("hex"), recSalt = crypto.randomBytes(16).toString("hex");
  const [hash, recHash] = await Promise.all([scryptHash(pin, salt), scryptHash(normRec(recovery), recSalt)]);
  return { salt, hash, recSalt, recHash };
}

// Returns { err } or { err: null, recovery? } once the name is verified (or newly claimed)
async function authName(ws, name, pin) {
  const k = name.toLowerCase(), now = Date.now(), fk = "pin:" + ws.ip + "|" + k, gk = "pin-name:" + k;
  if (!pin) return { err: "Enter a PIN (4–12 digits)." };
  if (!/^\d{4,12}$/.test(pin)) return { err: "Your PIN must be 4 to 12 digits." };
  if (checkLimit(fk, 5, now) || checkLimit(gk, 20, now)) return { err: "Too many attempts. Wait a few minutes and try again." };
  if (pendingAuth.has(k)) return { err: "Please wait a moment and try again." };
  pendingAuth.add(k);
  try {
    const c = claims.get(k);
    if (c) {
      if (!c.recHash) return { err: "That name was claimed with an older version of the app and can’t be used here. Pick a different name." };
      const derived = await scryptHash(pin, c.salt);
      if (!sameHash(derived, c.hash)) {
        hitLimit(fk, now); hitLimit(gk, now);
        return { err: "Wrong PIN for “" + c.n + "”. Reset it with your recovery code, or pick a different name if you’re new." };
      }
      fails.delete(fk); fails.delete(gk);
      return { err: null };
    }
    const recovery = newRecoveryCode();
    const sec = await makeSecrets(pin, recovery);
    const nc = { k, n: name, ...sec };
    claims.set(k, nc); // claim in memory first so simultaneous joins can't both win the name
    try { await store.addClaim(k, nc); } catch (e) { claims.delete(k); console.error("Claim save failed:", e.message); return { err: "Couldn’t save your name. Try again." }; }
    return { err: null, recovery };
  } finally { pendingAuth.delete(k); }
}

// Verifies the recovery code and updates the player's PIN (append-only) + rotates recovery code
async function resetPin(ws, name, rawRec, newPin) {
  const k = name.toLowerCase(), rec = normRec(rawRec), now = Date.now(), fk = "rec:" + ws.ip + "|" + k, gk = "rec-name:" + k;
  if (!name) return { err: "Enter your name." };
  if (!rec) return { err: "Enter your recovery code." };
  if (!/^[A-Z2-9]{12}$/.test(rec)) return { err: "Recovery codes are 12 characters (letters and numbers, without 0, 1, I, or O)." };
  if (!newPin) return { err: "Enter a new PIN (4–12 digits)." };
  if (!/^\d{4,12}$/.test(newPin)) return { err: "Your PIN must be 4 to 12 digits." };
  if (checkLimit(fk, 5, now) || checkLimit(gk, 10, now)) return { err: "Too many attempts. Wait a few minutes and try again." };
  if (pendingAuth.has(k)) return { err: "Please wait a moment and try again." };
  pendingAuth.add(k);
  try {
    const c = claims.get(k);
    if (!c) { hitLimit(fk, now); return { err: "No player with that name, or the recovery code is wrong." }; }
    if (!c.recHash) return { err: "That name was claimed with an older version of the app and has no recovery code. Pick a different name." };
    const derived = await scryptHash(rec, c.recSalt);
    if (!sameHash(derived, c.recHash)) {
      hitLimit(fk, now); hitLimit(gk, now);
      return { err: "No player with that name, or the recovery code is wrong." };
    }
    const recovery = newRecoveryCode();
    const sec = await makeSecrets(newPin, recovery);
    try { await store.addReset(k, sec); } catch (e) { console.error("Reset save failed:", e.message); return { err: "Couldn’t save your new PIN. Try again." }; }
    Object.assign(c, sec);
    fails.delete(fk); fails.delete(gk); fails.delete("pin:" + ws.ip + "|" + k); fails.delete("pin-name:" + k);
    return { err: null, name: c.n, recovery };
  } finally { pendingAuth.delete(k); }
}
function recordGame(r) {
  if (r.recorded) return;
  r.recorded = true;
  const ps = [...r.players.values()];
  if (!ps.some(p => p.p > 0)) return; // games where nobody scored don't count
  const top = Math.max(...ps.map(p => p.p)), game = crypto.randomBytes(8).toString("hex");
  const rows = ps.map(p => ({ k: p.n.toLowerCase(), pts: p.p, win: p.p === top, correct: p.c || 0 }));
  rows.forEach(x => applyResult(x.k, x.pts, x.win, x.correct));
  (function write(n) { store.addResults(game, rows).catch(e => { console.error("Result save failed (try " + n + "):", e.message); if (n < 4) setTimeout(() => write(n + 1), 2000 * n); }); })(1);
}
const topBoard = () => Object.values(all).sort((a, b) => b.pts - a.pts || b.wins - a.wins).slice(0, 10).map(e => [e.n, e.pts, e.wins, e.games]);
function endGame(r) { clearTimeout(r.timer); r.phase = "end"; recordGame(r); bcast(r); }

const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^the/, "");
const clean = n => String(n || "").replace(/\s+/g, " ").trim().slice(0, 20);
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function lev(a, b) {
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return m[a.length][b.length];
}
function isCorrect(guess, answer) {
  const a = norm(guess), b = norm(answer);
  if (!a) return false;
  return a === b || (b.length >= 6 && lev(a, b) <= (b.length > 14 ? 2 : 1));
}
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

function pub(r) {
  const pz = r.deck[r.i] || ["", "", ""];
  const words = pz[1].split(" ").length;
  const players = [...r.players.values()];
  const o = {
    t: "state", phase: r.phase, code: r.code, i: r.i, total: r.deck.length,
    emoji: r.phase === "lobby" ? "" : pz[0], cat: r.phase === "lobby" ? "" : pz[2],
    left: Math.max(0, r.endsAt - Date.now()), pts: r.hinted ? 2 : 3,
    hint: r.hinted ? `${words} word${words > 1 ? "s" : ""}, starts with “${pz[1][0]}”` : "",
    winner: r.winner, feed: r.feed.slice(-3), hostAway: !r.host,
    scores: players.map(p => [p.n, p.p]).sort((a, b) => b[1] - a[1]),
    online: players.filter(p => p.ws && p.ws.readyState === 1).map(p => p.n),
  };
  if (r.phase === "reveal") o.answer = pz[1]; // the answer is only sent at reveal
  return o;
}
function bcast(r) {
  const s = pub(r);
  if (r.host) send(r.host, s);
  for (const p of r.players.values()) if (p.ws && p.ws !== r.host) send(p.ws, s);
}
function startPuzzle(r) {
  clearTimeout(r.timer);
  Object.assign(r, { phase: "play", hinted: false, winner: null, feed: [], endsAt: Date.now() + r.secs * 1000 });
  r.timer = setTimeout(() => reveal(r, null), r.secs * 1000);
  bcast(r);
}
function reveal(r, p) {
  if (r.phase !== "play") return;
  clearTimeout(r.timer);
  r.phase = "reveal"; r.winner = p ? p.n : null;
  if (p) { p.p += r.hinted ? 2 : 3; p.c = (p.c || 0) + 1; }
  bcast(r);
}
function newCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  for (;;) {
    let c = ""; for (let i = 0; i < 4; i++) c += abc[crypto.randomInt(abc.length)];
    if (!rooms.has(c)) return c;
  }
}

wss.on("connection", (ws, req) => {
  ws.ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== "string") return;
    const r = ws.room;

    if (m.t === "host") {
      const n = clean(m.name);
      if (!n) return send(ws, { t: "error", msg: "Enter your name." });
      const auth = await authName(ws, n, String(m.pin || "").trim());
      if (auth.err) return send(ws, { t: "error", msg: auth.err });
      if (ws.readyState !== 1) return;
      const code = newCode(), token = crypto.randomBytes(12).toString("hex");
      const key = n.toLowerCase(), p = { n: claims.get(key).n, p: 0, ws, last: 0 };
      const room = { code, token, host: ws, hostKey: key, secs: 45, phase: "lobby", deck: shuffle(PUZZLES).slice(0, MAX_PUZZLES), i: 0, endsAt: 0, hinted: false, winner: null, feed: [], players: new Map([[key, p]]), timer: null, closeTimer: null };
      rooms.set(code, room); ws.room = room; ws.role = "host"; ws.player = p;
      send(ws, auth.recovery ? { t: "hosted", code, token, name: p.n, recovery: auth.recovery } : { t: "hosted", code, token, name: p.n });
      bcast(room);
    } else if (m.t === "resume") {
      const room = rooms.get(String(m.code || "").toUpperCase());
      if (!room || room.token !== m.token) return send(ws, { t: "closed" });
      clearTimeout(room.closeTimer);
      room.host = ws; ws.room = room; ws.role = "host";
      const p = room.players.get(room.hostKey);
      if (p) { p.ws = ws; ws.player = p; }
      send(ws, { t: "hosted", code: room.code, token: room.token, name: p ? p.n : "" }); bcast(room);
    } else if (m.t === "join") {
      const room = rooms.get(String(m.code || "").toUpperCase()), n = clean(m.name);
      if (!room) return send(ws, { t: "error", msg: "No game with that code. Check the host’s screen." });
      if (!n) return send(ws, { t: "error", msg: "Enter your name." });
      const auth = await authName(ws, n, String(m.pin || "").trim());
      if (auth.err) return send(ws, { t: "error", msg: auth.err });
      if (ws.readyState !== 1 || !rooms.has(room.code)) return;
      const key = n.toLowerCase(), old = room.players.get(key);
      if (old && old.ws && old.ws !== ws && old.ws.readyState === 1) return send(ws, { t: "error", msg: "You’re already in this game on another device." });
      const p = old || { n: claims.get(key).n, p: 0, ws: null, last: 0 };
      p.ws = ws; room.players.set(key, p); ws.room = room; ws.player = p; ws.role = "player";
      send(ws, auth.recovery ? { t: "joined", recovery: auth.recovery } : { t: "joined" }); bcast(room);
    } else if (m.t === "reset") {
      const n = clean(m.name);
      const res = await resetPin(ws, n, String(m.recovery || ""), String(m.pin || "").trim());
      if (res.err) return send(ws, { t: "error", msg: res.err });
      if (ws.readyState === 1) send(ws, { t: "reset_ok", name: res.name, recovery: res.recovery });
    } else if (m.t === "guess" && r && ws.player) {
      const p = ws.player;
      if (r.phase !== "play" || Date.now() - p.last < 700) return;
      p.last = Date.now();
      if (isCorrect(String(m.text || "").slice(0, 80), r.deck[r.i][1])) reveal(r, p);
      else { r.feed.push(p.n + " tried a guess"); bcast(r); }
    } else if (m.t === "hint" && r && (ws.player || r.host === ws) && r.phase === "play") {
      if (!r.hinted) { r.hinted = true; r.feed.push((ws.player ? ws.player.n : "Host") + " showed the hint"); bcast(r); }
    } else if (r && r.host === ws) {
      if (m.t === "start" && r.phase === "lobby" && r.players.size) { r.secs = Math.min(120, Math.max(15, parseInt(m.secs) || 45)); startPuzzle(r); }
      else if (m.t === "reveal") reveal(r, null);
      else if (m.t === "next" && r.phase === "reveal") { r.i++; if (r.i >= r.deck.length) endGame(r); else startPuzzle(r); }
      else if (m.t === "end") endGame(r);
    }
  });
  ws.on("close", () => {
    const r = ws.room; if (!r) return;
    if (ws.role === "host" && r.host === ws) {
      r.host = null;
      if (ws.player && ws.player.ws === ws) ws.player.ws = null;
      bcast(r);
      r.closeTimer = setTimeout(() => {
        clearTimeout(r.timer); recordGame(r);
        for (const p of r.players.values()) send(p.ws, { t: "closed" });
        rooms.delete(r.code);
      }, 90000);
    } else if (ws.player && ws.player.ws === ws) { ws.player.ws = null; bcast(r); }
  });
});

// Keep connections alive through Render's proxy and drop dead sockets
setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); });
}, 25000);

initStore().then(() => server.listen(PORT, () => console.log("Emoji Decoder listening on " + PORT))).catch(e => { console.error("Startup failed:", e); process.exit(1); });
