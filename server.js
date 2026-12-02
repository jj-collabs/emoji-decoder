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
const claims = new Map(); // lowercase name -> { k, n, salt, hash, contactType, contact }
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
      create table if not exists players (k text primary key, n text not null, salt text not null, hash text not null, contact_type text, contact text);
      alter table players add column if not exists contact_type text;
      alter table players add column if not exists contact text;
      create table if not exists pin_resets (id serial primary key, k text not null, salt text not null, hash text not null, at timestamptz not null default now());
      do $$ begin
        if exists (select 1 from information_schema.columns where table_name='pin_resets' and column_name='rec_salt') then
          alter table pin_resets alter column rec_salt drop not null;
          alter table pin_resets alter column rec_hash drop not null;
        end if;
      end $$;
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
    (await pool.query("select k, n, salt, hash, contact_type, contact from players")).rows.forEach(c =>
      claims.set(c.k, { k: c.k, n: c.n, salt: c.salt, hash: c.hash, contactType: c.contact_type, contact: c.contact })
    );
    (await pool.query("select k, salt, hash from pin_resets order by id asc")).rows.forEach(r => {
      const c = claims.get(r.k);
      if (c) { c.salt = r.salt; c.hash = r.hash; }
    });
    (await pool.query("select k, pts, win, correct from results")).rows.forEach(r => claims.has(r.k) && applyResult(r.k, r.pts, r.win, r.correct));
    store = {
      addClaim: (k, c) => pool.query("insert into players (k, n, salt, hash, contact_type, contact) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [k, c.n, c.salt, c.hash, c.contactType, c.contact]),
      addReset: (k, r) => pool.query("insert into pin_resets (k, salt, hash) values ($1, $2, $3)", [k, r.salt, r.hash]),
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
      if (c) { c.salt = r.salt; c.hash = r.hash; }
    });
    const seen = new Set();
    read(rf).forEach(r => { const id = r.game + "|" + r.k; if (seen.has(id) || !claims.has(r.k)) return; seen.add(id); applyResult(r.k, r.pts, r.win, r.correct); });
    store = {
      addClaim: async (k, c) => fs.appendFileSync(pf, JSON.stringify({ k, n: c.n, salt: c.salt, hash: c.hash, contactType: c.contactType, contact: c.contact }) + "\n"),
      addReset: async (k, r) => fs.appendFileSync(rsf, JSON.stringify({ k, salt: r.salt, hash: r.hash, at: new Date().toISOString() }) + "\n"),
      addResults: async (game, rows) => fs.appendFileSync(rf, rows.map(r => JSON.stringify({ game, ...r })).join("\n") + "\n"),
    };
    console.log("Leaderboard: files in " + DATA_DIR + " (not persistent on Render without a disk)");
  }
}

const fails = new Map(); // bucket key -> { n, until }
const pendingAuth = new Set(); // lowercase names currently mid-claim or mid-reset
const pendingCodes = new Map(); // lowercase name -> { salt, hash, expiresAt, cooldownUntil }
const REC_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (no 0/O/1/I)
const normRec = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function newRecoveryCode() {
  let raw = "";
  for (let i = 0; i < 8; i++) raw += REC_ABC[crypto.randomInt(REC_ABC.length)];
  return raw.slice(0, 4) + "-" + raw.slice(4, 8);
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
function validateContact(type, raw) {
  if (type === "email") {
    const v = String(raw || "").trim();
    if (!v || v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { err: "Enter a valid email address." };
    return { contactType: "email", contact: v };
  }
  if (type === "sms") {
    const v = String(raw || "").replace(/[\s()-]/g, "");
    if (!/^\+[1-9]\d{7,14}$/.test(v)) return { err: "Enter a valid phone number with country code (e.g. +15551234567)." };
    return { contactType: "sms", contact: v };
  }
  return { err: "Choose email or text (SMS) for PIN recovery." };
}
function canSendChannel(type) {
  if (type === "email") return Boolean(process.env.RESEND_API_KEY);
  if (type === "sms") return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
  return false;
}
async function sendRecovery(c, code) {
  if (c.contactType === "email") {
    const res = await fetch(process.env.RESEND_API_URL || "https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || "Emoji Decoder <onboarding@resend.dev>",
        to: [c.contact],
        subject: "Your Emoji Decoder PIN recovery code",
        text: `Hi ${c.n},\n\nYour Emoji Decoder PIN recovery code is: ${code}\n\nIt expires in 15 minutes. If you didn’t request this, you can ignore this email.`,
      }),
    });
    if (!res.ok) throw new Error("Resend HTTP " + res.status + ": " + await res.text());
    return;
  }
  const sid = process.env.TWILIO_ACCOUNT_SID, tok = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM;
  const auth = Buffer.from(sid + ":" + tok).toString("base64");
  const body = new URLSearchParams({
    To: c.contact,
    ...(from.startsWith("MG") ? { MessagingServiceSid: from } : { From: from }),
    Body: `Emoji Decoder PIN recovery code for ${c.n}: ${code} (expires in 15 min)`,
  });
  const url = process.env.TWILIO_API_URL || `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Authorization": "Basic " + auth, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error("Twilio HTTP " + res.status + ": " + await res.text());
}

// Returns { err } or { needContact: true } or { err: null } once the name is verified (or newly claimed)
async function authName(ws, name, pin, contactType, rawContact) {
  const k = name.toLowerCase(), now = Date.now(), fk = "pin:" + ws.ip + "|" + k, gk = "pin-name:" + k;
  if (!pin) return { err: "Enter a PIN (4–12 digits)." };
  if (!/^\d{4,12}$/.test(pin)) return { err: "Your PIN must be 4 to 12 digits." };
  if (checkLimit(fk, 5, now) || checkLimit(gk, 20, now)) return { err: "Too many attempts. Wait a few minutes and try again." };
  if (pendingAuth.has(k)) return { err: "Please wait a moment and try again." };
  pendingAuth.add(k);
  try {
    const c = claims.get(k);
    if (c) {
      if (!c.contact) return { err: "That name was claimed with an older version of the app and can’t be used here. Pick a different name." };
      const derived = await scryptHash(pin, c.salt);
      if (!sameHash(derived, c.hash)) {
        hitLimit(fk, now); hitLimit(gk, now);
        return { err: "Wrong PIN for “" + c.n + "”. Use Forgot PIN to reset it, or pick a different name if you’re new." };
      }
      fails.delete(fk); fails.delete(gk); pendingCodes.delete(k);
      return { err: null };
    }
    if (!contactType && !rawContact) return { needContact: true };
    const vc = validateContact(contactType, rawContact);
    if (vc.err) return { err: vc.err };
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = await scryptHash(pin, salt);
    const nc = { k, n: name, salt, hash, contactType: vc.contactType, contact: vc.contact };
    claims.set(k, nc); // claim in memory first so simultaneous joins can't both win the name
    try { await store.addClaim(k, nc); } catch (e) { claims.delete(k); console.error("Claim save failed:", e.message); return { err: "Couldn’t save your name. Try again." }; }
    return { err: null };
  } finally { pendingAuth.delete(k); }
}

// Generates a one-time recovery code and emails/texts it when the player chooses Forgot PIN
async function requestRecovery(ws, name) {
  const k = name.toLowerCase(), now = Date.now(), ipKey = "send:" + ws.ip, nameKey = "send-name:" + k;
  if (!name) return { err: "Enter your name." };
  if (checkLimit(ipKey, 5, now) || checkLimit(nameKey, 3, now)) return { err: "Too many recovery requests. Wait a few minutes and try again." };
  const prev = pendingCodes.get(k);
  if (prev && now < prev.cooldownUntil) return { err: "A recovery code was just sent. Wait a minute before requesting another." };
  if (pendingAuth.has(k)) return { err: "Please wait a moment and try again." };
  pendingAuth.add(k);
  try {
    const c = claims.get(k);
    if (!c) { hitLimit(ipKey, now); return { err: "No player found with that name." }; }
    if (!c.contact || !c.contactType) return { err: "That name was claimed with an older version of the app and has no recovery contact." };
    if (!canSendChannel(c.contactType)) {
      return { err: c.contactType === "email" ? "Email recovery isn’t configured on this server yet." : "Text (SMS) recovery isn’t configured on this server yet." };
    }
    hitLimit(ipKey, now); hitLimit(nameKey, now);
    if (pendingCodes.size > 5000) { for (const [pk, pv] of pendingCodes) if (now >= pv.expiresAt) pendingCodes.delete(pk); }
    const code = newRecoveryCode(), recSalt = crypto.randomBytes(16).toString("hex");
    const recHash = await scryptHash(normRec(code), recSalt);
    try { await sendRecovery(c, code); } catch (e) {
      console.error("Recovery send failed:", e.message);
      return { err: "Couldn’t send the recovery code right now. Try again in a moment." };
    }
    pendingCodes.set(k, { salt: recSalt, hash: recHash, expiresAt: now + 15 * 60 * 1000, cooldownUntil: now + 60 * 1000 });
    return { err: null, name: c.n, channel: c.contactType };
  } finally { pendingAuth.delete(k); }
}

// Verifies the sent recovery code and updates the player's PIN (append-only)
async function resetPin(ws, name, rawRec, newPin) {
  const k = name.toLowerCase(), rec = normRec(rawRec), now = Date.now(), fk = "rec:" + ws.ip + "|" + k, gk = "rec-name:" + k;
  if (!name) return { err: "Enter your name." };
  if (!rec) return { err: "Enter the recovery code sent to you." };
  if (!/^[A-Z2-9]{8}$/.test(rec)) return { err: "Recovery codes are 8 characters (letters and numbers, without 0, 1, I, or O)." };
  if (!newPin) return { err: "Enter a new PIN (4–12 digits)." };
  if (!/^\d{4,12}$/.test(newPin)) return { err: "Your PIN must be 4 to 12 digits." };
  if (checkLimit(fk, 5, now) || checkLimit(gk, 10, now)) return { err: "Too many attempts. Wait a few minutes and try again." };
  if (pendingAuth.has(k)) return { err: "Please wait a moment and try again." };
  pendingAuth.add(k);
  try {
    const c = claims.get(k);
    if (!c) { hitLimit(fk, now); return { err: "No player found with that name." }; }
    const entry = pendingCodes.get(k);
    if (!entry || now >= entry.expiresAt) {
      hitLimit(fk, now);
      return { err: "No active recovery code for that name, or it expired. Request a new code." };
    }
    const derived = await scryptHash(rec, entry.salt);
    if (!sameHash(derived, entry.hash)) {
      hitLimit(fk, now); hitLimit(gk, now);
      return { err: "Wrong recovery code. Check your email or text messages and try again." };
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = await scryptHash(newPin, salt);
    try { await store.addReset(k, { salt, hash }); } catch (e) { console.error("Reset save failed:", e.message); return { err: "Couldn’t save your new PIN. Try again." }; }
    c.salt = salt; c.hash = hash;
    pendingCodes.delete(k);
    fails.delete(fk); fails.delete(gk); fails.delete("pin:" + ws.ip + "|" + k); fails.delete("pin-name:" + k);
    return { err: null, name: c.n };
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
      const auth = await authName(ws, n, String(m.pin || "").trim(), m.contactType, m.contact);
      if (auth.needContact) return send(ws, { t: "need_contact", action: "host", name: n });
      if (auth.err) return send(ws, { t: "error", msg: auth.err });
      if (ws.readyState !== 1) return;
      const code = newCode(), token = crypto.randomBytes(12).toString("hex");
      const key = n.toLowerCase(), p = { n: claims.get(key).n, p: 0, ws, last: 0 };
      const room = { code, token, host: ws, hostKey: key, secs: 45, phase: "lobby", deck: shuffle(PUZZLES).slice(0, MAX_PUZZLES), i: 0, endsAt: 0, hinted: false, winner: null, feed: [], players: new Map([[key, p]]), timer: null, closeTimer: null };
      rooms.set(code, room); ws.room = room; ws.role = "host"; ws.player = p;
      send(ws, { t: "hosted", code, token, name: p.n });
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
      const auth = await authName(ws, n, String(m.pin || "").trim(), m.contactType, m.contact);
      if (auth.needContact) return send(ws, { t: "need_contact", action: "join", name: n });
      if (auth.err) return send(ws, { t: "error", msg: auth.err });
      if (ws.readyState !== 1 || !rooms.has(room.code)) return;
      const key = n.toLowerCase(), old = room.players.get(key);
      if (old && old.ws && old.ws !== ws && old.ws.readyState === 1) return send(ws, { t: "error", msg: "You’re already in this game on another device." });
      const p = old || { n: claims.get(key).n, p: 0, ws: null, last: 0 };
      p.ws = ws; room.players.set(key, p); ws.room = room; ws.player = p; ws.role = "player";
      send(ws, { t: "joined" }); bcast(room);
    } else if (m.t === "forgot") {
      const res = await requestRecovery(ws, clean(m.name));
      if (res.err) return send(ws, { t: "error", msg: res.err });
      if (ws.readyState === 1) send(ws, { t: "forgot_sent", name: res.name, channel: res.channel });
    } else if (m.t === "reset") {
      const n = clean(m.name);
      const res = await resetPin(ws, n, String(m.recovery || ""), String(m.pin || "").trim());
      if (res.err) return send(ws, { t: "error", msg: res.err });
      if (ws.readyState === 1) send(ws, { t: "reset_ok", name: res.name });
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
