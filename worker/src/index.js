// Employee Appreciation Zone: Cloudflare server.
//
// The rules (logins, stars, games, chat, anti-cheat) live in server.js. This file runs them inside one
// Durable Object ("main") that holds the whole site in its own SQLite database: one table per kind of
// thing (employees, matches, chat, logins …). It handles one request at a time, so nobody can overwrite
// anybody else, and each request is saved all or nothing. It keeps a live connection (WebSocket) to every
// open page so changes show up everywhere right away.
//
// Secrets live in Cloudflare, never in this repo:  npx wrangler secret put ADMIN_PASSCODE
//                                                   npx wrangler secret put WORD_SECRET   (optional)

import { createHash, pbkdf2Sync } from "node:crypto";
import { Buffer } from "node:buffer";
import { makeServer } from "./server.js";

const DB_VERSION = "2";         // the table layout (1 was everything packed into one "kv" table)
const RATE_PER_MIN = 300;       // requests a minute from one page (or one address, without a live connection)
const SECRET_KEYS = ["ADMIN_PASSCODE", "WORD_SECRET"];
// Most of the cache can be forgotten when Cloudflare puts this server to sleep (a few idle seconds), but these can't:
// game-round tickets (a round can take minutes with nothing sent), login lockouts, and the daily Suggestion Box limit.
// They're also written to the cache table, so they survive a nap.
const DURABLE_CACHE = /^(run_|fail_|inbox_|pong_)/;
// Each board tab's table. Feed and Traffic are re-sorted when read, so their saved order doesn't matter.
const TABLES = { Employees: "employees", Matches: "matches", Feed: "feed", Pulls: "pulls", MtgGames: "mtg_games", Games: "games",
  Settings: "settings", Chat: "chat", Scores: "scores", Traffic: "traffic", Inbox: "inbox" };
const UNORDERED = new Set(["Feed", "Traffic"]);
// Single saved values: the first prefix that fits decides the table. The key is stored without its prefix.
const VALUE_TABLES = [
  { prefix: "acct_", table: "accounts", key: "id", value: "data" },          // a login: PIN hash and salt, manager flag
  { prefix: "sess_", table: "sessions", key: "token_hash", value: "data" },  // who is logged in where (fingerprints only)
  { prefix: "achv_", table: "achievements", key: "who", value: "list" },     // the private Your Achievements list
  { prefix: "hotq_", table: "hot_questions", key: "day", value: "question" },
  { prefix: "hotv_", table: "hot_votes", key: "day", value: "votes" },
  { prefix: "word_", table: "word_games", key: "who", value: "data" },       // today's daily word game, per person
  { prefix: "divebag_", table: "dive_bags", key: "who", value: "data" },
  { prefix: "dive_", table: "dive_games", key: "who", value: "data" },
  { prefix: "seen_", table: "last_seen", key: "who", value: "t" },
  { prefix: "", table: "meta", key: "key", value: "value" }                  // everything else: save stamps, Hot Take announced, word secret
];

// ---------- The front door ----------
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const local = /^(localhost|127\.0\.0\.1)$/.test(new URL(request.url).hostname); // npx wrangler dev on your PC
    if (!local && !originOk(origin, env)) return new Response("This server only answers the Appreciation Zone site.", { status: 403 });
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), origin);
    const stub = env.ZONE.get(env.ZONE.idFromName("main"));
    return stub.fetch(request);
  }
};

function originOk(origin, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim().toLowerCase().replace(/\/$/, "")).filter(Boolean);
  if (!allowed.length || !origin) return true; // no list set, or not a browser (a browser always sends its site's address)
  return allowed.includes(origin.toLowerCase());
}
function withCors(res, origin) {
  const h = new Headers(res.headers);
  h.set("Access-Control-Allow-Origin", origin || "*");
  h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Content-Type");
  h.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, headers: h, webSocket: res.webSocket });
}

// ---------- The site's one Durable Object ----------
export class Zone {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.cache = new Map();
    this.rates = new Map();
    this.touch = null;      // what the current request changed (decides who gets told)
    this.quiet = false;     // true while building pushes, so they don't count as someone "checking in"
    this.store = new Store(ctx.storage.sql);
    this.code = makeServer(this.services());
    this.store.setup(this.code.SHEETS, this.code.TEXT_COLS);
    for (const [k, x] of this.store.durableCache()) this.cache.set(k, x);
    // A page's "ping" is answered without waking this object up (keeps connections alive for free).
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); } catch (e) {}
  }

  // ----- What server.js gets: tables, single values, a cache, and helpers -----
  services() {
    const z = this, st = this.store;
    const props = {
      getProperty(k) {
        if (SECRET_KEYS.includes(k) && z.env[k]) return String(z.env[k]);
        return st.getValue(k);
      },
      setProperty(k, v) {
        if (SECRET_KEYS.includes(k) && z.env[k]) return props;
        st.setValue(k, String(v)); z.noteProp(k); return props;
      },
      deleteProperty(k) { st.deleteValue(k); z.noteProp(k); return props; },
      getProperties: () => st.allValues(),
      getKeys: () => Object.keys(st.allValues())
    };
    const cache = {
      get(k) {
        if (k.startsWith("seen_") && z.liveIds().has(k.slice(5))) return String(Date.now()); // an open, visible page = online
        const x = z.cache.get(k);
        if (!x) return null;
        if (x.e < Date.now()) { z.cache.delete(k); return null; }
        return x.v;
      },
      put(k, v, s) {
        if (z.quiet && k.startsWith("seen_")) return;
        const x = { v: String(v), e: Date.now() + Math.min(Number(s) || 600, 21600) * 1000 };
        z.cache.set(k, x);
        if (DURABLE_CACHE.test(k)) st.cachePut(k, x);
        if (z.touch && k.startsWith("hi5")) z.touch.hi5.add(k.slice(k.lastIndexOf("_") + 1));
        if (z.cache.size > 5000) z.sweepCache();
      },
      remove(k) { z.cache.delete(k); if (DURABLE_CACHE.test(k)) st.cacheDelete(k); },
      getAll(keys) { const o = {}; for (const k of keys) { const v = cache.get(k); if (v != null) o[k] = v; } return o; },
      putAll(o, s) { for (const k of Object.keys(o)) cache.put(k, o[k], s); },
      removeAll(keys) { for (const k of keys) cache.remove(k); }
    };
    // One request at a time already: nothing ever waits.
    const lock = { waitLock() {}, tryLock() { return true; }, releaseLock() {}, hasLock() { return true; } };
    const tz = String(this.env.TIMEZONE || "America/New_York");
    const toBytes = b => Buffer.from(typeof b === "string" ? Buffer.from(b, "utf8") : b.map(x => x & 255));
    return {
      DB: st, PROPS: props, CACHE: cache, LOCK: lock, TZ: tz,
      Utilities: {
        formatDate: (d, zone, f) => formatDate(d, zone || tz, f),
        getUuid: () => crypto.randomUUID(),
        pbkdf2: (pin, salt, rounds) => pbkdf2Sync(String(pin), String(salt), Math.min(Number(rounds) || 100000, 100000), 32, "sha256").toString("hex"),
        DigestAlgorithm: { SHA_256: "sha256", MD5: "md5", SHA_1: "sha1" },
        Charset: { UTF_8: "utf8" },
        computeDigest: (alg, s) => [...createHash(alg || "sha256").update(typeof s === "string" ? s : toBytes(s)).digest()].map(b => (b > 127 ? b - 256 : b)),
        base64Encode: b => toBytes(b).toString("base64"),
        sleep: () => {}
      }
    };
  }
  sweepCache() {
    const now = Date.now();
    for (const [k, x] of this.cache) if (x.e < now) { this.cache.delete(k); if (DURABLE_CACHE.test(k)) this.store.cacheDelete(k); }
  }
  noteProp(k) {
    if (!this.touch) return;
    if (k.startsWith("stamp_")) this.touch.stamps.add(k.slice(6));
    if (k.startsWith("acct_")) this.touch.accounts = true;
  }

  // ----- Who has the site open -----
  sockets() { return this.ctx.getWebSockets().map(ws => ({ ws, a: ws.deserializeAttachment() || {} })); }
  liveIds() {
    if (this._live && this._liveAt === this.liveVersion) return this._live;
    const ids = new Set();
    for (const { a } of this.sockets()) if (a.who && a.vis) ids.add(a.who);
    this._live = ids; this._liveAt = this.liveVersion;
    return ids;
  }
  get liveVersion() { return this._lv || 0; }
  bumpLive() { this._lv = (this._lv || 0) + 1; }

  // ----- Running one request -----
  run(raw, from) {
    let body;
    try { body = typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return JSON.stringify({ error: "bad request" }); }
    if (!body || typeof body !== "object") return JSON.stringify({ error: "bad request" });
    if (from && from.token && !body.token) body.token = from.token;
    this.touch = { stamps: new Set(), hi5: new Set(), accounts: false };
    let out;
    try {
      // All or nothing: if anything goes wrong partway, none of this request's changes are saved.
      out = this.ctx.storage.transactionSync(() => {
        if (body.type === "import") return JSON.stringify(this.importAll(body));
        if (body.type === "admin" && body.cmd === "liveInfo") return JSON.stringify(this.liveInfo(body));
        return this.code.doPost({ postData: { contents: typeof raw === "string" && !from ? raw : JSON.stringify(body) } });
      });
    } catch (e) {
      this.store.forget(); this.code.forgetCopies_(); // the tables were rolled back: re-read them
      this.touch = { stamps: new Set(), hi5: new Set(), accounts: false };
      out = JSON.stringify({ error: String((e && e.message) || e) });
    }
    const touched = this.touch;
    this.touch = null;
    if (body.type === "login" && from && from.ws) { /* a page that logs in over a live connection authenticates it next */ }
    this.tellOthers(touched, from && from.ws);
    return out;
  }

  // 💾 Move-in day: replace everything with a backup made by the admin's "Download backup" button.
  // Backups from the Google version and from before the tables both work: tabs are matched by column name.
  importAll(body) {
    const me = this.code.session_(body.token);
    if (!me || !me.admin) return { error: "forbidden" };
    const b = body.backup;
    if (!b || b.kind !== "appreciation-zone-backup" || !b.sheets || !b.props) return { error: "That file isn't an Appreciation Zone backup." };
    const counts = {};
    for (const name of Object.keys(this.code.SHEETS)) {
      const v = Array.isArray(b.sheets[name]) ? b.sheets[name].filter(Array.isArray) : [];
      const head = (v[0] || []).map(String);
      const rows = v.slice(1).filter(r => r.some(x => x !== "" && x != null)).map(r => {
        const o = {};
        head.forEach((h, i) => { o[h] = r[i] == null ? "" : r[i]; });
        return o;
      });
      this.store.replace(name, rows);
      counts[name] = rows.length;
    }
    // Everyone stays logged in through the import: this server's logins are kept, and any in the file are ignored.
    this.store.clearValues(k => !k.startsWith("sess_"));
    for (const [k, v] of Object.entries(b.props)) {
      if (SECRET_KEYS.includes(k) || /^(stamp_|sig_|sess_|db_version$|PASSCODE$)/.test(k)) continue;
      this.store.setValue(k, String(v));
    }
    this.cache.clear();
    this.store.cacheClear();
    this.code.forgetCopies_();
    this.code.newStamp_("state"); this.code.newStamp_("games"); this.code.newStamp_("chat"); this.code.newStamp_("scores");
    this.touch.stamps.add("state"); this.touch.stamps.add("games"); this.touch.stamps.add("chat"); this.touch.accounts = true;
    return { ok: true, counts };
  }

  // For the admin: who's on a live connection, and who's using the site without one.
  liveInfo(body) {
    const me = this.code.session_(body.token);
    if (!me || !me.admin) return { error: "forbidden" };
    const live = {}, recent = {};
    for (const { a } of this.sockets()) if (a.who) live[a.who] = { device: a.device || "", visible: !!a.vis };
    for (const [who, x] of this.httpSeen || []) if (Date.now() - x.t < 15 * 60000) recent[who] = x;
    return { live, noLive: recent };
  }

  // After a change, every other open page gets the news straight away.
  tellOthers(t, except) {
    const board = t.stamps.has("state"), other = board || t.stamps.size > 0 || t.accounts;
    const targets = this.sockets().filter(({ ws, a }) => a.who && ws !== except && (other || t.hi5.has(a.who)));
    if (!targets.length) return;
    let state;
    try { state = this.code.loadState_(true); } catch (e) { return; }
    for (const s of targets) this.pushTo(s.ws, s.a, board, state);
  }
  pushTo(ws, a, withBoard, state) {
    this.quiet = true;
    try {
      const me = this.code.session_(a.token);
      if (!me) { send(ws, { t: "auth", error: "login" }); return; }
      const r = this.code.reply_(me, state);
      if (r.error) return;
      const stamp = this.store.getValue("stamp_state") || "";
      if (withBoard && a.stamp !== stamp) { a.stamp = stamp; ws.serializeAttachment(a); }
      else if (a.stamp === stamp || !withBoard) delete r.state;
      send(ws, { t: "push", data: r });
    } catch (e) {
      // one bad page shouldn't stop the others
    } finally { this.quiet = false; }
  }
  // Someone opened, hid, showed or closed the site: update everyone's "who's online".
  presenceChanged() {
    this.bumpLive();
    const key = [...this.liveIds()].sort().join(",");
    if (key === this.lastPresence) return;
    this.lastPresence = key;
    let state;
    try { state = this.code.loadState_(true); } catch (e) { return; }
    this.quiet = true;
    try {
      for (const { ws, a } of this.sockets()) if (a.who) send(ws, { t: "online", online: this.code.online_(state, { admin: !!a.admin }) });
    } finally { this.quiet = false; }
  }
  limited(key) {
    const now = Date.now(), r = this.rates.get(key);
    if (!r || now - r.start > 60000) { this.rates.set(key, { start: now, n: 1 }); if (this.rates.size > 2000) this.rates.clear(); return false; }
    return ++r.n > RATE_PER_MIN;
  }

  // ----- HTTP (logins, and pages without a live connection) -----
  async fetch(request) {
    const origin = request.headers.get("Origin");
    const url = new URL(request.url);
    if (url.pathname.endsWith("/live") && request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ sid: crypto.randomUUID(), device: deviceOf(request.headers.get("User-Agent")) });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (request.method !== "POST") return withCors(json({ error: "login", version: this.code.SCRIPT_VERSION, server: "cloudflare" }), origin);
    const ip = request.headers.get("CF-Connecting-IP") || "?";
    if (this.limited("ip:" + ip)) return withCors(json({ error: "busy" }), origin);
    const raw = await request.text();
    const out = this.run(raw, null);
    this.noteHttp(raw, request);
    return withCors(new Response(out, { headers: { "Content-Type": "application/json" } }), origin);
  }
  noteHttp(raw, request) { // remembered for the admin's "no live connection" list
    try {
      const b = JSON.parse(raw);
      if (!b.token) return;
      const s = JSON.parse(this.store.getValue(this.code.sessKey_(b.token)) || "null");
      if (!s) return;
      this.httpSeen = this.httpSeen || new Map();
      this.httpSeen.set(s.who, { t: Date.now(), device: deviceOf(request.headers.get("User-Agent")) });
    } catch (e) {}
  }

  // ----- Live connections -----
  webSocketMessage(ws, msg) {
    let m;
    try { m = JSON.parse(typeof msg === "string" ? msg : new TextDecoder().decode(msg)); } catch (e) { return; }
    const a = ws.deserializeAttachment() || {};
    if (this.limited("ws:" + a.sid)) { if (m.t === "req") send(ws, { t: "res", id: m.id, data: { error: "busy" } }); return; }
    if (m.t === "auth") {
      const me = this.code.session_(m.token);
      if (!me) { send(ws, { t: "auth", error: "login" }); return; }
      Object.assign(a, { token: String(m.token), who: me.who, admin: !!me.admin, vis: !!m.vis, stamp: m.stamp || "" });
      ws.serializeAttachment(a);
      send(ws, { t: "hello", version: this.code.SCRIPT_VERSION });
      this.presenceChanged();
      // and this page always gets the list right away (a second device for someone already online changes nothing for the others)
      try { this.quiet = true; send(ws, { t: "online", online: this.code.online_(this.code.loadState_(true), { admin: !!a.admin }) }); } catch (e) {} finally { this.quiet = false; }
      return;
    }
    if (m.t === "vis") {
      if (!a.who) return;
      a.vis = !!m.v; ws.serializeAttachment(a);
      if (!a.vis) { this.code.seenTouch_(a.who); this.forgetSeen(a.who); }
      this.presenceChanged();
      return;
    }
    if (m.t === "pp") { this.pingPong(ws, a, m); return; }
    if (m.t === "req") {
      const out = this.run(m.body, { ws, token: a.token });
      ws.send('{"t":"res","id":' + JSON.stringify(m.id) + ',"data":' + out + "}");
      if (m.body && m.body.type === "logout") { a.who = ""; a.token = ""; ws.serializeAttachment(a); this.presenceChanged(); }
    }
  }
  // 🏓 Online ping pong: pass one player's hit straight to the other. No database work and no answer, so a whole game is
  // ~100 tiny messages. Only a miss does anything here: the rules in server.js score it, and both players hear the result.
  pingPong(ws, a, m) {
    if (!a.who) return;
    const id = String(m.g || "").slice(0, 20), num = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
    this.pongs = this.pongs || new Map(); // game id -> its two players
    let pl = this.pongs.get(id);
    if (!pl) {
      const g = this.code.loadGames_(true).find(x => x.id === id);
      if (!g || g.type !== "pp" || g.status !== "active") return;
      if (this.pongs.size > 100) this.pongs.clear();
      this.pongs.set(id, pl = g.players);
    }
    const i = pl.indexOf(a.who); if (i < 0) return;
    const them = this.sockets().filter(s => s.a.who === pl[1 - i]);
    if (m.k === "miss") {
      let r; try { r = JSON.parse(this.run({ type: "games", cmd: "point", id, n: num(m.n, 0, 99) }, { ws, token: a.token })); } catch (e) { return; }
      const done = !!(r.game && r.game.status === "done"), score = r.score || (r.game && r.game.state.score);
      if (r.error || r.late || !score) return;
      if (done) this.pongs.delete(id);
      const out = { t: "pp", g: id, k: "score", s: score, by: i, done, x0: num(m.x0, -2, 2) };
      send(ws, out); them.forEach(s => send(s.ws, out));
      return;
    }
    if (!["hi", "yo", "bye", "over", "hit"].includes(m.k)) return;
    const out = { t: "pp", g: id, k: m.k, n: num(m.n, 0, 99) };
    if (m.k === "hit") Object.assign(out, { r: num(m.r, 0, 999), x0: num(m.x0, -1.5, 1.5), x1: num(m.x1, -1, 1), c: num(m.c, -.5, .5), T: num(m.T, 400, 1500), s: m.s ? 1 : 0 });
    if (m.k === "over") this.pongs.delete(id);
    them.forEach(s => send(s.ws, out));
  }
  webSocketClose(ws, code) { this.gone(ws); try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.who) this.code.seenTouch_(a.who);
    try { ws.serializeAttachment({ ...a, who: "", vis: false }); } catch (e) {}
    if (a.who) this.forgetSeen(a.who);
    this.presenceChanged();
  }
  // Closed or hid their last page: they're offline right away (not 2 minutes later).
  forgetSeen(who) {
    this.bumpLive();
    if (!this.liveIds().has(who)) this.cache.delete("seen_" + who);
  }
}

// ---------- The database ----------
// Board tabs: one table each, with the tab's columns plus rk (the row's key) and pos (its place in the list).
// Saves compare with what's stored and write only rows that changed. Single values: small key/value tables.
class Store {
  constructor(sql) { this.sql = sql; this.idx = new Map(); }
  q(s) { return '"' + s + '"'; }
  setup(sheets, textCols) {
    this.cols = sheets;
    this.text = {};
    for (const [tab, cols] of Object.entries(sheets)) {
      this.text[tab] = new Set(textCols[tab] || []);
      // no type = values are kept exactly as saved (numbers stay numbers); TEXT columns keep ids and names as text
      const defs = cols.map(c => this.q(c) + (this.text[tab].has(c) ? " TEXT" : "")).join(", ");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS ${TABLES[tab]} (rk TEXT PRIMARY KEY, pos INTEGER NOT NULL, ${defs})`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS ${TABLES[tab]}_pos ON ${TABLES[tab]} (pos)`);
      for (const c of cols) { // a column added to SHEETS later shows up here
        try { this.sql.exec(`ALTER TABLE ${TABLES[tab]} ADD COLUMN ${this.q(c)}${this.text[tab].has(c) ? " TEXT" : ""}`); } catch (e) {}
      }
    }
    for (const t of VALUE_TABLES) this.sql.exec(`CREATE TABLE IF NOT EXISTS ${t.table} (${this.q(t.key)} TEXT PRIMARY KEY, ${this.q(t.value)} TEXT NOT NULL)`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires INTEGER NOT NULL)");
    if (!this.getValue("db_version")) this.setValue("db_version", DB_VERSION);
  }
  forget() { this.idx.clear(); }

  // ----- Board tabs -----
  keyCol(tab) { const c = this.cols[tab]; return c.includes("id") ? "id" : c.includes("key") ? "key" : null; }
  norm(tab, c, v) {
    if (v == null) return "";
    if (v instanceof Date) v = v.toISOString();
    else if (typeof v === "boolean") v = String(v);
    else if (typeof v === "object") v = JSON.stringify(v);
    else if (typeof v === "number" && !isFinite(v)) v = "";
    return this.text[tab].has(c) ? String(v) : v;
  }
  values(tab, row) { return this.cols[tab].map(c => this.norm(tab, c, row[c])); }
  // What's stored for a tab, as rk → { sig, pos }, read once and then kept up to date.
  index(tab) {
    let x = this.idx.get(tab);
    if (x) return x;
    x = { map: new Map(), order: [], max: -1 };
    const cols = this.cols[tab];
    for (const r of this.sql.exec(`SELECT rk, pos, ${cols.map(c => this.q(c)).join(", ")} FROM ${TABLES[tab]} ORDER BY pos`)) {
      x.map.set(r.rk, { sig: JSON.stringify(cols.map(c => this.norm(tab, c, r[c]))), pos: r.pos });
      x.order.push(r.rk);
      if (r.pos > x.max) x.max = r.pos;
    }
    this.idx.set(tab, x);
    return x;
  }
  keyed(tab, rows) {
    const kc = this.keyCol(tab), cols = this.cols[tab], seen = new Map();
    return rows.map(r => {
      const vals = this.values(tab, r), sig = JSON.stringify(vals);
      const base = kc ? String(vals[cols.indexOf(kc)]) : sig, n = seen.get(base) || 0;
      seen.set(base, n + 1);
      return { rk: base + "#" + n, vals, sig };
    });
  }
  rows(tab) {
    const cols = this.cols[tab];
    return this.sql.exec(`SELECT ${cols.map(c => this.q(c)).join(", ")} FROM ${TABLES[tab]} ORDER BY pos`).toArray()
      .map(r => { const o = {}; for (const c of cols) o[c] = r[c] == null ? "" : r[c]; return o; });
  }
  insert(tab, it, pos) {
    const cols = this.cols[tab];
    this.sql.exec(`INSERT INTO ${TABLES[tab]} (rk, pos, ${cols.map(c => this.q(c)).join(", ")}) VALUES (?, ?, ${cols.map(() => "?").join(", ")})`, it.rk, pos, ...it.vals);
  }
  sync(tab, rows) {
    const x = this.index(tab), items = this.keyed(tab, rows), keep = new Set(items.map(i => i.rk)), t = TABLES[tab];
    for (const rk of [...x.map.keys()]) if (!keep.has(rk)) { this.sql.exec(`DELETE FROM ${t} WHERE rk = ?`, rk); x.map.delete(rk); }
    // Same order as before, with any new rows at the end? Then only new and changed rows are written.
    let reorder = false;
    if (!UNORDERED.has(tab)) {
      const was = x.order.filter(rk => keep.has(rk)), now = items.filter(i => x.map.has(i.rk)).map(i => i.rk);
      reorder = was.length !== now.length || was.some((rk, i) => rk !== now[i]);
      if (!reorder) { let seenNew = false; for (const i of items) { if (!x.map.has(i.rk)) seenNew = true; else if (seenNew) { reorder = true; break; } } }
    }
    const cols = this.cols[tab], set = cols.map(c => this.q(c) + " = ?").join(", ");
    let next = x.max + 1;
    items.forEach((it, k) => {
      const old = x.map.get(it.rk), pos = reorder ? k : old ? old.pos : next++;
      if (!old) this.insert(tab, it, pos);
      else if (old.sig !== it.sig) this.sql.exec(`UPDATE ${t} SET pos = ?, ${set} WHERE rk = ?`, pos, ...it.vals, it.rk);
      else if (old.pos !== pos) this.sql.exec(`UPDATE ${t} SET pos = ? WHERE rk = ?`, pos, it.rk);
      x.map.set(it.rk, { sig: it.sig, pos });
    });
    x.order = items.map(i => i.rk);
    x.max = items.reduce((m, it) => Math.max(m, x.map.get(it.rk).pos), -1);
  }
  append(tab, row) {
    const x = this.index(tab), it = this.keyed(tab, [row])[0], base = it.rk.slice(0, it.rk.lastIndexOf("#"));
    let n = 0;
    while (x.map.has(base + "#" + n)) n++;
    it.rk = base + "#" + n;
    const pos = ++x.max;
    this.insert(tab, it, pos);
    x.map.set(it.rk, { sig: it.sig, pos }); x.order.push(it.rk);
  }
  prune(tab, col, before) {
    this.sql.exec(`DELETE FROM ${TABLES[tab]} WHERE ${this.q(col)} < ?`, before);
    this.idx.delete(tab);
  }
  replace(tab, rows) { // an import: the tab becomes exactly these rows, in this order
    this.sql.exec(`DELETE FROM ${TABLES[tab]}`);
    this.idx.delete(tab);
    this.keyed(tab, rows).forEach((it, k) => this.insert(tab, it, k));
  }

  // ----- Single values -----
  where(k) { const t = VALUE_TABLES.find(v => k.startsWith(v.prefix)); return { t, id: k.slice(t.prefix.length) }; }
  getValue(k) {
    const { t, id } = this.where(k);
    const r = this.sql.exec(`SELECT ${this.q(t.value)} AS v FROM ${t.table} WHERE ${this.q(t.key)} = ?`, id).toArray()[0];
    return r ? String(r.v) : null;
  }
  setValue(k, v) {
    const { t, id } = this.where(k);
    this.sql.exec(`INSERT INTO ${t.table} (${this.q(t.key)}, ${this.q(t.value)}) VALUES (?, ?) ON CONFLICT(${this.q(t.key)}) DO UPDATE SET ${this.q(t.value)} = excluded.${this.q(t.value)}`, id, v);
  }
  deleteValue(k) { const { t, id } = this.where(k); this.sql.exec(`DELETE FROM ${t.table} WHERE ${this.q(t.key)} = ?`, id); }
  allValues() {
    const o = {};
    for (const t of VALUE_TABLES)
      for (const r of this.sql.exec(`SELECT ${this.q(t.key)} AS k, ${this.q(t.value)} AS v FROM ${t.table}`)) {
        const k = t.prefix + r.k;
        if (this.where(k).t === t) o[k] = String(r.v); // (a key in meta that looks like another table's is skipped)
      }
    return o;
  }
  clearValues(test) { for (const k of Object.keys(this.allValues())) if (test(k) && k !== "db_version") this.deleteValue(k); }

  // ----- Cache entries that survive a nap -----
  durableCache() {
    const now = Date.now(), out = [];
    this.sql.exec("DELETE FROM cache WHERE expires < ?", now);
    for (const r of this.sql.exec("SELECT k, v, expires FROM cache")) out.push([r.k, { v: String(r.v), e: Number(r.expires) }]);
    return out;
  }
  cachePut(k, x) { this.sql.exec("INSERT INTO cache (k, v, expires) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires = excluded.expires", k, x.v, x.e); }
  cacheDelete(k) { this.sql.exec("DELETE FROM cache WHERE k = ?", k); }
  cacheClear() { this.sql.exec("DELETE FROM cache"); }
}

// ---------- Helpers ----------
function json(obj) { return new Response(JSON.stringify(obj), { headers: { "Content-Type": "application/json" } }); }
function send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) {} }
function deviceOf(ua) {
  ua = String(ua || "");
  const os = /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Other";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return br ? os + " · " + br : os;
}
// Google-style date formatting in the office's time zone ("yyyy-MM-dd HH:mm", "H", "u" = weekday 1-7).
const fmtCache = new Map();
function formatDate(d, tz, f) {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "short" });
    fmtCache.set(tz, fmt);
  }
  const p = {};
  for (const x of fmt.formatToParts(d)) p[x.type] = x.value;
  const hour = p.hour === "24" ? "00" : p.hour;
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return String(f).replace(/yyyy|MM|dd|HH|H|mm|ss|u/g, t =>
    t === "yyyy" ? p.year : t === "MM" ? p.month : t === "dd" ? p.day : t === "HH" ? hour : t === "H" ? String(Number(hour)) : t === "mm" ? p.minute : t === "ss" ? p.second : String(wd));
}
