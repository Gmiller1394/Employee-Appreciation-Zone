// Employee Appreciation Zone: Cloudflare server.
//
// The rules (logins, stars, games, chat, anti-cheat) are the same Code.gs the Google version runs:
// build.js wraps it into code.generated.js, and this file gives it stand-ins for the Google services
// it expects (Sheets, Script Properties, Cache, Lock) backed by this Durable Object's own database.
//
// One Durable Object ("main") holds the whole site. It handles one request at a time, so nobody can
// overwrite anybody else, and it keeps a live connection (WebSocket) to every open page so changes
// show up everywhere right away instead of each page checking every few seconds.
//
// Secrets live in Cloudflare, never in this repo:  npx wrangler secret put ADMIN_PASSCODE
//                                                   npx wrangler secret put WORD_SECRET   (optional)

import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { loadCode } from "./code.generated.js";

const CHUNK = 400;              // rows per stored piece of a tab (only changed pieces are rewritten)
const RATE_PER_MIN = 300;       // requests a minute from one page (or one address, without a live connection)
const SECRET_KEYS = ["ADMIN_PASSCODE", "WORD_SECRET"];
// Most of the "cache" can be forgotten when Cloudflare puts this server to sleep (a few idle seconds), but these can't:
// game-round tickets (a round can take minutes with nothing sent), login lockouts, and the daily Suggestion Box limit.
// They're also written to the database, so they survive a nap.
const DURABLE_CACHE = /^(run_|fail_|inbox_)/;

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
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.cache = new Map();
    this.rates = new Map();
    this.dirtySheets = new Set();
    this.dirtyProps = new Map();
    this.touch = null;      // what the current request changed (decides who gets told)
    this.quiet = false;     // true while building pushes, so they don't count as someone "checking in"
    this.load();
    this.code = loadCode(this.services());
    if (!this.sheets.Employees) { this.code.setup(); this.persist(); }
    // A page's "ping" is answered without waking this object up (keeps connections alive for free).
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); } catch (e) {}
  }

  // ----- Storage: tabs in pieces, plus the script properties -----
  load() {
    this.props = {};
    this.sheets = {};
    const pieces = {};
    for (const row of this.sql.exec("SELECT k, v FROM kv").toArray()) {
      const k = String(row.k);
      if (k.startsWith("p:")) this.props[k.slice(2)] = String(row.v);
      else if (k.startsWith("c:")) { // a cache entry that has to outlive a nap
        try { const x = JSON.parse(row.v); if (x && x.e > Date.now()) this.cache.set(k.slice(2), { v: String(x.v), e: Number(x.e) }); else this.sql.exec("DELETE FROM kv WHERE k = ?", k); }
        catch (e) { this.sql.exec("DELETE FROM kv WHERE k = ?", k); }
      }
      else if (k.startsWith("s:")) {
        const i = k.lastIndexOf(":"), name = k.slice(2, i), part = k.slice(i + 1);
        (pieces[name] = pieces[name] || {})[part] = row.v;
      }
    }
    for (const name of Object.keys(pieces)) {
      const p = pieces[name], n = Number(p.n || 0);
      let rows = [];
      for (let i = 0; i < n; i++) if (p[i] != null) rows = rows.concat(JSON.parse(p[i]));
      this.sheets[name] = new Sheet(this, name, rows, n);
    }
  }
  persist() {
    const write = () => {
      for (const sh of this.dirtySheets) {
        const n = Math.ceil(sh.v.length / CHUNK);
        const parts = sh.all ? [...Array(n).keys()] : [...sh.dirty].filter(i => i < n);
        for (const i of parts) this.put("s:" + sh.name + ":" + i, JSON.stringify(sh.v.slice(i * CHUNK, (i + 1) * CHUNK)));
        for (let i = n; i < sh.stored; i++) this.sql.exec("DELETE FROM kv WHERE k = ?", "s:" + sh.name + ":" + i);
        if (n !== sh.stored || sh.all) this.put("s:" + sh.name + ":n", String(n));
        sh.stored = n; sh.dirty.clear(); sh.all = false;
      }
      for (const [k, v] of this.dirtyProps) {
        if (v === null) this.sql.exec("DELETE FROM kv WHERE k = ?", "p:" + k);
        else this.put("p:" + k, v);
      }
    };
    if (!this.dirtySheets.size && !this.dirtyProps.size) return;
    if (this.ctx.storage.transactionSync) this.ctx.storage.transactionSync(write); else write();
    this.dirtySheets.clear();
    this.dirtyProps.clear();
  }
  put(k, v) { this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v); }

  // ----- Stand-ins for the Google services Code.gs uses -----
  services() {
    const z = this;
    const ss = {
      getSheetByName: n => z.sheets[n] || null,
      insertSheet: n => { const s = new Sheet(z, n, [], 0); z.sheets[n] = s; s.markAll(); return s; },
      getSheets: () => Object.values(z.sheets),
      deleteSheet: () => {}
    };
    const props = {
      getProperty(k) {
        if (SECRET_KEYS.includes(k) && z.env[k]) return String(z.env[k]);
        return k in z.props ? z.props[k] : null;
      },
      setProperty(k, v) {
        if (SECRET_KEYS.includes(k) && z.env[k]) return props;
        z.props[k] = String(v); z.dirtyProps.set(k, String(v)); z.noteProp(k); return props;
      },
      deleteProperty(k) { delete z.props[k]; z.dirtyProps.set(k, null); z.noteProp(k); return props; },
      getProperties: () => ({ ...z.props }),
      getKeys: () => Object.keys(z.props)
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
        if (DURABLE_CACHE.test(k)) z.put("c:" + k, JSON.stringify(x));
        if (z.touch && k.startsWith("hi5")) z.touch.hi5.add(k.slice(k.lastIndexOf("_") + 1));
        if (z.cache.size > 5000) z.sweepCache();
      },
      remove(k) { z.cache.delete(k); if (DURABLE_CACHE.test(k)) z.sql.exec("DELETE FROM kv WHERE k = ?", "c:" + k); },
      getAll(keys) { const o = {}; for (const k of keys) { const v = cache.get(k); if (v != null) o[k] = v; } return o; },
      putAll(o, s) { for (const k of Object.keys(o)) cache.put(k, o[k], s); },
      removeAll(keys) { for (const k of keys) cache.remove(k); }
    };
    const lock = { waitLock() {}, tryLock() { return true; }, releaseLock() {}, hasLock() { return true; } };
    const tz = String(this.env.TIMEZONE || "America/New_York");
    const toBytes = b => Buffer.from(typeof b === "string" ? Buffer.from(b, "utf8") : b.map(x => x & 255));
    return {
      SpreadsheetApp: { getActiveSpreadsheet: () => ss, getUi: () => { throw new Error("No Sheet menu on Cloudflare."); } },
      PropertiesService: { getScriptProperties: () => props },
      CacheService: { getScriptCache: () => cache },
      LockService: { getScriptLock: () => lock },
      Session: { getScriptTimeZone: () => tz },
      Utilities: {
        formatDate: (d, zone, f) => formatDate(d, zone || tz, f),
        getUuid: () => crypto.randomUUID(),
        DigestAlgorithm: { SHA_256: "sha256", MD5: "md5", SHA_1: "sha1" },
        Charset: { UTF_8: "utf8" },
        computeDigest: (alg, s) => [...createHash(alg || "sha256").update(typeof s === "string" ? s : toBytes(s)).digest()].map(b => (b > 127 ? b - 256 : b)),
        base64Encode: b => toBytes(b).toString("base64"),
        sleep: () => {}
      },
      ContentService: { MimeType: { JSON: "json" }, createTextOutput: t => ({ setMimeType: () => t, getContent: () => t }) }
    };
  }
  sweepCache() {
    const now = Date.now();
    for (const [k, x] of this.cache) if (x.e < now) { this.cache.delete(k); if (DURABLE_CACHE.test(k)) this.sql.exec("DELETE FROM kv WHERE k = ?", "c:" + k); }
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
      if (body.type === "import") out = JSON.stringify(this.importAll(body));
      else if (body.type === "admin" && body.cmd === "liveInfo") out = JSON.stringify(this.liveInfo(body));
      else out = this.code.doPost({ postData: { contents: typeof raw === "string" && !from ? raw : JSON.stringify(body) } });
    } catch (e) {
      out = JSON.stringify({ error: String((e && e.message) || e) });
    } finally {
      this.persist();
    }
    const touched = this.touch;
    this.touch = null;
    if (body.type === "login" && from && from.ws) { /* a page that logs in over a live connection authenticates it next */ }
    this.tellOthers(touched, from && from.ws);
    return out;
  }

  // 💾 Move-in day: replace everything with a backup made by the admin's "Download backup" button.
  importAll(body) {
    const me = this.code.session_(body.token);
    if (!me || !me.admin) return { error: "forbidden" };
    const b = body.backup;
    if (!b || b.kind !== "appreciation-zone-backup" || !b.sheets || !b.props) return { error: "That file isn't an Appreciation Zone backup." };
    const keepKey = "sess_" + String(body.token);
    const keep = this.props[keepKey]; // stay logged in through the import
    for (const k of Object.keys(this.props)) { delete this.props[k]; this.dirtyProps.set(k, null); }
    for (const [k, v] of Object.entries(b.props)) {
      if (SECRET_KEYS.includes(k) || /^(stamp_|sig_)/.test(k)) continue;
      this.props[k] = String(v); this.dirtyProps.set(k, String(v));
    }
    if (keep) { this.props[keepKey] = keep; this.dirtyProps.set(keepKey, keep); }
    const counts = {};
    for (const name of Object.keys(this.code.SHEETS)) {
      const rows = Array.isArray(b.sheets[name]) ? b.sheets[name].map(r => (Array.isArray(r) ? r.map(cellIn) : [])) : [];
      const old = this.sheets[name];
      const sh = new Sheet(this, name, rows, old ? old.stored : 0);
      this.sheets[name] = sh; sh.markAll();
      counts[name] = Math.max(0, rows.length - 1);
    }
    this.cache.clear();
    this.sql.exec("DELETE FROM kv WHERE k LIKE 'c:%'");
    this.code.setup();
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
      const stamp = this.props.stamp_state || "";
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
      const s = JSON.parse(this.props["sess_" + b.token] || "null");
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
      if (!a.vis) { this.code.seenTouch_(a.who); this.persist(); this.forgetSeen(a.who); }
      this.presenceChanged();
      return;
    }
    if (m.t === "req") {
      const out = this.run(m.body, { ws, token: a.token });
      ws.send('{"t":"res","id":' + JSON.stringify(m.id) + ',"data":' + out + "}");
      if (m.body && m.body.type === "logout") { a.who = ""; a.token = ""; ws.serializeAttachment(a); this.presenceChanged(); }
    }
  }
  webSocketClose(ws, code) { this.gone(ws); try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.who) { this.code.seenTouch_(a.who); this.persist(); }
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

// ---------- A tab of the "spreadsheet" ----------
class Sheet {
  constructor(zone, name, rows, stored) { this.z = zone; this.name = name; this.v = rows; this.stored = stored || 0; this.dirty = new Set(); this.all = false; }
  mark(r0, r1) { for (let c = Math.floor(r0 / CHUNK); c <= Math.floor(r1 / CHUNK); c++) this.dirty.add(c); this.z.dirtySheets.add(this); }
  markAll() { this.all = true; this.z.dirtySheets.add(this); }
  getName() { return this.name; }
  width() { let w = 0; for (const r of this.v) if (r.length > w) w = r.length; return w; }
  getDataRange() {
    const w = this.width(), v = this.v;
    return { getValues: () => (v.length ? v.map(r => { const o = r.slice(); while (o.length < w) o.push(""); return o.map(x => (x == null ? "" : x)); }) : [[""]]) };
  }
  getRange(r, c, nr, nc) {
    const sh = this;
    nr = nr || 1; nc = nc || 1;
    const range = {
      getValues() {
        const o = [];
        for (let i = 0; i < nr; i++) { const row = sh.v[r - 1 + i] || []; const x = []; for (let j = 0; j < nc; j++) x.push(row[c - 1 + j] == null ? "" : row[c - 1 + j]); o.push(x); }
        return o;
      },
      setValues(vals) {
        vals.forEach((row, i) => {
          const at = r - 1 + i;
          while (sh.v.length <= at) sh.v.push([]);
          row.forEach((x, j) => { sh.v[at][c - 1 + j] = x instanceof Date ? x.toISOString() : x; });
        });
        sh.mark(r - 1, r - 2 + vals.length);
        return range;
      },
      setValue(x) { return range.setValues([[x]]); },
      setNumberFormat() { return range; }, setFontWeight() { return range; }
    };
    return range;
  }
  getLastRow() { return this.v.length; }
  getLastColumn() { return this.width(); }
  appendRow(row) { this.v.push(row.map(x => (x instanceof Date ? x.toISOString() : x))); this.mark(this.v.length - 1, this.v.length - 1); return this; }
  deleteRows(a, n) { this.v.splice(a - 1, n); this.markAll(); }
  clearContents() { this.v = []; this.markAll(); return this; }
  clear() { return this.clearContents(); }
  setFrozenRows() {}
}

// ---------- Helpers ----------
function json(obj) { return new Response(JSON.stringify(obj), { headers: { "Content-Type": "application/json" } }); }
function send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) {} }
function cellIn(x) { return x == null ? "" : x; }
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
