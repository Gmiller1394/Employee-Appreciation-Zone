/**
 * @OnlyCurrentDoc
 * (Limits this script's permission to this one spreadsheet. It can't see the rest of your Google Drive.)
 *
 * Employee Appreciation Zone: Google Sheets backend
 *
 * Paste this whole file into Extensions > Apps Script of your Google Sheet.
 * Setup steps are in README.md. Script Properties (Project Settings > Script properties):
 *   ADMIN_PASSCODE  the password for the built-in "admin" login (used to hand out starting PINs)
 *
 * Logins: everyone signs in with their name (as shown on the board) and a personal PIN.
 * PINs are stored only as salted hashes in Script Properties, never in the spreadsheet or the repo.
 */

var SHEETS = {
  Employees: ["id", "name", "title", "gold", "plat", "beersClaimed", "packsClaimed", "mtgPacksClaimed", "avatar"],
  Matches: ["id", "t", "date", "type", "winners", "losers", "winnerScore", "loserScore", "winnerNames", "loserNames"],
  Feed: ["t", "date", "message", "by"],
  Pulls: ["id", "t", "date", "emp", "pulledBy", "game", "name", "setName", "rarity", "price", "cardId", "image", "imageLarge", "url"],
  MtgGames: ["id", "t", "date", "format", "winner", "winnerName", "how", "playerNames", "players"],
  Games: ["id", "type", "status", "created", "updated", "date", "playerA", "playerB", "names", "winner", "stake", "paid", "state"],
  Settings: ["key", "value"],
  Chat: ["id", "t", "date", "from", "fromName", "to", "toName", "text", "readAt"]
};
// Columns stored as plain text so ids, names and scores are never turned into numbers, dates or formulas.
var TEXT_COLS = {
  Employees: ["id", "name", "title", "avatar"],
  Matches: ["id", "date", "type", "winners", "losers", "winnerScore", "loserScore", "winnerNames", "loserNames"],
  Feed: ["date", "message", "by"],
  Pulls: ["id", "date", "emp", "pulledBy", "game", "name", "setName", "rarity", "cardId", "image", "imageLarge", "url"],
  MtgGames: ["id", "date", "format", "winner", "winnerName", "how", "playerNames", "players"],
  Games: ["id", "type", "status", "date", "playerA", "playerB", "names", "winner", "stake", "paid", "state"],
  Settings: ["key", "value"],
  Chat: ["id", "date", "from", "fromName", "to", "toName", "text"]
};

// Bump this together with SCRIPT_VERSION in index.html. The page warns admins when they don't match.
var SCRIPT_VERSION = "2026-12-13-chat";

var SESSION_DAYS = 30;
var CACHE_SECONDS = 600;   // edits typed straight into the Sheet show up on the site within 10 minutes     // how long "stay logged in" lasts
var ONLINE_SECONDS = 70;   // someone counts as online if their page checked in this recently
var MAX_FAILS = 5;         // wrong PINs allowed before that login is paused
var LOCK_MINUTES = 15;

/** Run this once from the Apps Script editor to create the tabs. */
function setup() {
  Object.keys(SHEETS).forEach(sheet_);
  var first = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Sheet1");
  if (first && SpreadsheetApp.getActiveSpreadsheet().getSheets().length > 1 && first.getLastRow() === 0) {
    SpreadsheetApp.getActiveSpreadsheet().deleteSheet(first);
  }
}

// The board is private: nothing is readable without logging in.
function doGet() {
  // Opening the script URL in a browser shows which version is live (no board data).
  return json_({ error: "login", version: SCRIPT_VERSION });
}

function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ error: "bad request" }); }
  try {
    if (body.type === "login") return json_(login_(body));
    if (body.type === "logout") { endSession_(body.token); return json_({ ok: true }); }
    // The login page pings this while you type, so Google is awake and the board is cached by the time you press Clock in.
    // It returns nothing from the board.
    if (body.type === "warm") { loadState_(true); loadGames_(true); loadChat_(true); return json_({ ok: true }); }

    var me = session_(body.token);
    if (!me) return json_({ error: "login" });
    switch (body.type) {
      case "sync": return json_(reply_(me, loadState_(true)));
      case "setPin": return json_(setPin_(me, body));
      case "op": return json_(op_(me, body.action));
      case "admin": return json_(admin_(me, body));
      case "games": return json_(games_(me, body));
      case "chat": return json_(chat_(me, body));
    }
    return json_({ error: "bad request" });
  } catch (err) {
    return json_({ error: String(err && err.message || err) });
  }
}

// ---------- Changes ----------
function op_(me, action) {
  if (me.mustChange) return { error: "mustChange" };
  if (!action || typeof action !== "object") return { error: "bad request" };
  if ((action.op === "replace" || action.op === "removeEmployee") && !me.admin) return { error: "forbidden" };

  var lock = LockService.getScriptLock();
  lock.waitLock(20000); HOLDING_LOCK_ = true; // one change at a time, so simultaneous clicks don't clobber each other
  try {
    var state = loadState_();
    var name = displayName_(me, state);
    if (!name) return { error: "login" };
    // The server, not the page, decides who did it.
    action.logs = (Array.isArray(action.logs) ? action.logs : []).map(function (l) {
      return { t: l && l.t, msg: l && l.msg, by: name };
    });
    var denied = permissionProblem_(me, action, state);
    if (denied) return { error: "forbidden", message: denied };
    if (action.op === "addEmployee" || action.op === "editEmployee") {
      var cur = action.op === "editEmployee" ? state.employees.filter(function (x) { return x.id === action.id; })[0] : null;
      var nm = action.op === "addEmployee" ? (action.emp || {}).name : action.name;
      var problem = cur && cleanName(nm) === cleanName(cur.name) ? "" : nameProblem(state.employees, nm, cur ? cur.id : null);
      if (problem) return { error: "name", message: problem };
    }
    applyOp(state, action);
    saveState_(state);
    if (action.op === "removeEmployee") PropertiesService.getScriptProperties().deleteProperty("acct_" + action.id);
    return reply_(me, state);
  } finally {
    HOLDING_LOCK_ = false;
    lock.releaseLock();
  }
}

// Who may do what. Admins can do everything except change their own star counts.
function permissionProblem_(me, action, state) {
  var self = me.who;
  switch (action.op) {
    case "addEmployee":
      return me.admin ? "" : "Only an admin can hire people.";
    case "setTheme":
      return me.admin ? "" : "Only an admin can change the theme.";
    case "setRewards":
      return me.admin ? "" : "Only an admin can change the rewards.";
    case "setAvatar":
      return me.admin || action.id === self ? "" : "You can only change your own photo.";
    case "editEmployee":
      return me.admin || action.id === self ? "" : "You can only edit your own name and title.";
    case "adjust":
      return action.id === self ? "You can't add or remove your own stars. Someone else has to do it." : "";
    case "addPull":
      return me.admin || (action.pull && action.pull.emp === self) ? "" : "You can only log your own pulls.";
    case "deletePull": {
      var p = (state.pulls || []).filter(function (x) { return x.id === action.id; })[0];
      return !p || me.admin || p.emp === self ? "" : "You can only remove your own pulls.";
    }
  }
  return "";
}

// ---------- Logins & sessions ----------
function login_(body) {
  var name = cleanName(body.name).toLowerCase(), pin = String(body.pin || "");
  if (!name || !pin) return { error: "badlogin" };
  var cache = CacheService.getScriptCache(), props = PropertiesService.getScriptProperties();
  var state = loadState_(true), who, acct;
  if (name === "admin") {
    who = "admin";
  } else {
    var matches = state.employees.filter(function (e) { return cleanName(e.name).toLowerCase() === name; });
    if (matches.length > 1) return { error: "dupename" };
    var emp = matches[0];
    if (!emp) return { error: "badlogin" };
    who = emp.id;
  }

  var failKey = "fail_" + who, fails = Number(cache.get(failKey) || 0);
  if (fails >= MAX_FAILS) return { error: "locked", minutes: LOCK_MINUTES };
  var ok;
  if (who === "admin") {
    var ap = props.getProperty("ADMIN_PASSCODE");
    ok = !!ap && pin === ap;
    acct = { admin: true };
  } else {
    acct = account_(who);
    ok = !!(acct && acct.hash) && hash_(acct.salt, pin) === acct.hash;
  }
  if (!ok) {
    cache.put(failKey, String(fails + 1), LOCK_MINUTES * 60);
    return { error: "badlogin" };
  }
  cache.remove(failKey);
  if (who !== "admin") { acct.lastLogin = Date.now(); saveAccount_(who, acct); }

  if (!cache.get("cleaned")) { cleanupSessions_(); pruneChat_(state); cache.put("cleaned", "1", 21600); } // tidy expired sessions a few times a day, not every login
  var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
  var sess = JSON.stringify({ who: who, exp: Date.now() + SESSION_DAYS * 864e5, v: acct.v || 0 });
  props.setProperty("sess_" + token, sess);
  cache.put("sess_" + token, sess, 21600);
  cache.put("seen_" + who, String(Date.now()), ONLINE_SECONDS * 2);
  var me = { who: who, admin: !!acct.admin, mustChange: !!acct.temp };
  var out = reply_(me, state);
  out.token = token;
  return out;
}

function session_(token) {
  token = String(token || "");
  if (!/^[a-f0-9]{40,80}$/i.test(token)) return null;
  var cache = CacheService.getScriptCache(), props = PropertiesService.getScriptProperties();
  var raw = cache.get("sess_" + token) || props.getProperty("sess_" + token);
  if (!raw) return null;
  var s = JSON.parse(raw);
  if (s.exp < Date.now()) { endSession_(token); return null; }
  var acct = s.who === "admin" ? { admin: true } : account_(s.who);
  // Removed employees, and anyone whose PIN the admin reset, are signed out everywhere.
  if (!acct || (s.who !== "admin" && (acct.v || 0) !== (s.v || 0))) { endSession_(token); return null; }
  cache.put("sess_" + token, raw, 21600);
  cache.put("seen_" + s.who, String(Date.now()), ONLINE_SECONDS * 2); // "who's online"
  return { who: s.who, admin: !!acct.admin, mustChange: !!acct.temp };
}

function endSession_(token) {
  token = String(token || "");
  if (!/^[a-f0-9]{40,80}$/i.test(token)) return;
  PropertiesService.getScriptProperties().deleteProperty("sess_" + token);
  CacheService.getScriptCache().remove("sess_" + token);
}

function cleanupSessions_() {
  var props = PropertiesService.getScriptProperties(), all = props.getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf("sess_") !== 0) return;
    try { if (JSON.parse(all[k]).exp < now) props.deleteProperty(k); } catch (e) { props.deleteProperty(k); }
  });
}

function setPin_(me, body) {
  if (me.who === "admin") return { error: "The admin password is changed in Script Properties (ADMIN_PASSCODE)." };
  var pin = String(body.pin || "");
  if (pin.length < 4 || pin.length > 32) return { error: "Your PIN needs 4 to 32 characters." };
  var acct = account_(me.who) || {};
  if (!me.mustChange) {
    var cache = CacheService.getScriptCache(), failKey = "fail_" + me.who, fails = Number(cache.get(failKey) || 0);
    if (fails >= MAX_FAILS) return { error: "Too many wrong PINs. Try again in " + LOCK_MINUTES + " minutes." };
    if (hash_(acct.salt, String(body.oldPin || "")) !== acct.hash) {
      cache.put(failKey, String(fails + 1), LOCK_MINUTES * 60);
      return { error: "Your current PIN isn't right." };
    }
  }
  acct.salt = Utilities.getUuid();
  acct.hash = hash_(acct.salt, pin);
  acct.temp = false;
  saveAccount_(me.who, acct);
  return { ok: true };
}

// ---------- Admin panel ----------
function admin_(me, body) {
  if (!me.admin) return { error: "forbidden" };
  if (me.mustChange) return { error: "mustChange" };
  var state = loadState_(true);
  var emp = state.employees.filter(function (e) { return e.id === body.id; })[0];
  switch (body.cmd) {
    case "accounts":
      break;
    case "setTempPin": {
      if (!emp) return { error: "That person isn't on the board." };
      var pin = String(body.pin || "");
      if (pin.length < 4 || pin.length > 32) return { error: "Starting PINs need 4 to 32 characters." };
      var acct = account_(emp.id) || {};
      acct.salt = Utilities.getUuid();
      acct.hash = hash_(acct.salt, pin);
      acct.temp = true;                  // they must pick their own PIN at first login
      acct.v = (acct.v || 0) + 1;        // signs them out on every device
      saveAccount_(emp.id, acct);
      CacheService.getScriptCache().remove("fail_" + emp.id);
      break;
    }
    case "setAdmin": {
      if (!emp) return { error: "That person isn't on the board." };
      var a = account_(emp.id) || {};
      a.admin = !!body.admin;
      saveAccount_(emp.id, a);
      break;
    }
    default:
      return { error: "bad request" };
  }
  var accounts = state.employees.map(function (e) {
    var x = account_(e.id) || {};
    return { id: e.id, status: x.hash ? (x.temp ? "temp" : "active") : "none", admin: !!x.admin, lastLogin: x.lastLogin || 0 };
  });
  return { accounts: accounts, online: online_(state) };
}

// ---------- Helpers ----------
function reply_(me, state) {
  var name = displayName_(me, state);
  if (!name) return { error: "login" };
  return { version: SCRIPT_VERSION, state: state, online: online_(state), arcade: arcadeCounts_(me.who, loadGames_(true)), chat: chatUnread_(me.who),
    me: { id: me.who, name: name, admin: me.admin, mustChange: me.mustChange } };
}

function displayName_(me, state) {
  if (me.who === "admin") return "Admin";
  var e = state.employees.filter(function (x) { return x.id === me.who; })[0];
  return e ? e.name : "";
}

function online_(state) {
  var ids = state.employees.map(function (e) { return e.id; }).concat(["admin"]);
  var seen = CacheService.getScriptCache().getAll(ids.map(function (id) { return "seen_" + id; }));
  var now = Date.now();
  return ids.filter(function (id) {
    var t = Number(seen["seen_" + id] || 0);
    return t && now - t < ONLINE_SECONDS * 1000;
  });
}

function account_(id) {
  var raw = PropertiesService.getScriptProperties().getProperty("acct_" + id);
  return raw ? JSON.parse(raw) : null;
}
function saveAccount_(id, acct) {
  PropertiesService.getScriptProperties().setProperty("acct_" + id, JSON.stringify(acct));
}

// Salted, repeated SHA-256 so a PIN can't be read back out of Script Properties.
function hash_(salt, pin) {
  var h = String(salt) + ":" + String(pin);
  for (var i = 0; i < 300; i++) {
    h = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + salt, Utilities.Charset.UTF_8)
      .map(function (b) { return ("0" + ((b + 256) % 256).toString(16)).slice(-2); }).join("");
  }
  return h;
}

// ---------- Chat ----------
// Direct messages between two people. A message is deleted 1 day after its reader opens it.
// Unread messages wait up to 30 days. Note: whoever owns the Google Sheet can see the Chat tab.
var CHAT_KEEP_READ_MS = 864e5;
var CHAT_KEEP_UNREAD_DAYS = 30;
var CHAT_MAX_LEN = 500;
var CHAT_PER_MINUTE = 20;

function readChat_() {
  return readSheet_("Chat").map(function (r) {
    return { id: String(r.id), t: Number(r.t) || 0, from: String(r.from), to: String(r.to), text: String(r.text), read: Number(r.readAt) || 0 };
  });
}
function liveChat_(msgs) {
  var now = Date.now();
  return (msgs || []).filter(function (m) {
    return m.read ? now - m.read < CHAT_KEEP_READ_MS : now - m.t < CHAT_KEEP_UNREAD_DAYS * 864e5;
  });
}
function saveChat_(msgs, employees) {
  msgs = liveChat_(msgs);
  var tz = Session.getScriptTimeZone();
  var name = function (id) {
    if (id === "admin") return "Admin";
    var e = employees.filter(function (x) { return x.id === id; })[0];
    return e ? e.name : "?";
  };
  writeSheet_("Chat", msgs.map(function (m) {
    return { id: m.id, t: m.t, date: Utilities.formatDate(new Date(m.t), tz, "yyyy-MM-dd HH:mm"), from: m.from, fromName: name(m.from),
      to: m.to, toName: name(m.to), text: m.text, readAt: m.read || "" };
  }));
  cachePut_("chat", msgs);
}
// Removes expired messages from the Sheet (runs a few times a day, at login).
function pruneChat_(state) {
  var all = loadChat_(true);
  if (liveChat_(all).length === all.length) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  HOLDING_LOCK_ = true;
  try { saveChat_(loadChat_(), state.employees); } finally { HOLDING_LOCK_ = false; lock.releaseLock(); }
}
// { personId: number of unread messages from them }
function chatUnread_(who) {
  var out = {};
  liveChat_(loadChat_(true)).forEach(function (m) {
    if (m.to === who && !m.read) out[m.from] = (out[m.from] || 0) + 1;
  });
  return out;
}

function chat_(me, body) {
  if (me.mustChange) return { error: "mustChange" };
  var cmd = String(body.cmd || "");
  if (cmd === "unread") return { version: SCRIPT_VERSION, chat: chatUnread_(me.who) };
  if (cmd !== "list" && cmd !== "send") return { error: "bad request" };

  var state = loadState_(true), other = String(body.with || "");
  var known = other === "admin" || state.employees.some(function (e) { return e.id === other; });
  if (!known || other === me.who) return { error: "That person isn't on the board." };

  var text = "";
  if (cmd === "send") {
    text = String(body.text || "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) return { error: "Type a message first." };
    if (text.length > CHAT_MAX_LEN) return { error: "Messages can be up to " + CHAT_MAX_LEN + " characters." };
    var cache = CacheService.getScriptCache(), rk = "chatrate_" + me.who, sent = Number(cache.get(rk) || 0);
    if (sent >= CHAT_PER_MINUTE) return { error: "Whoa, slow down! Try again in a minute." };
    cache.put(rk, String(sent + 1), 60);
  }

  // Opening a conversation marks their messages to you as read. Only write when something changes.
  var mine = function (m) { return m.from === other && m.to === me.who && !m.read; };
  var msgs = liveChat_(loadChat_(true));
  if (cmd === "send" || msgs.some(mine)) {
    var lock = LockService.getScriptLock();
    lock.waitLock(20000); HOLDING_LOCK_ = true;
    try {
      msgs = loadChat_();
      var now = Date.now();
      msgs.forEach(function (m) { if (mine(m)) m.read = now; });
      if (cmd === "send") msgs.push({ id: Utilities.getUuid().replace(/-/g, "").slice(0, 12), t: now, from: me.who, to: other, text: text, read: 0 });
      saveChat_(msgs, state.employees);
      msgs = liveChat_(msgs);
    } finally {
      HOLDING_LOCK_ = false;
      lock.releaseLock();
    }
  }
  var convo = msgs.filter(function (m) { return (m.from === me.who && m.to === other) || (m.from === other && m.to === me.who); })
    .sort(function (a, b) { return a.t - b.t; }).slice(-100);
  var unread = {};
  msgs.forEach(function (m) { if (m.to === me.who && !m.read) unread[m.from] = (unread[m.from] || 0) + 1; });
  return { version: SCRIPT_VERSION, with: other, messages: convo, chat: unread, online: online_(state) };
}

// ---------- Sheet storage ----------
function sheet_(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}

function readSheet_(name) {
  var values = sheet_(name).getDataRange().getValues();
  if (values.length < 2) return [];
  var head = values[0].map(String);
  return values.slice(1)
    .filter(function (r) { return r.join("") !== ""; })
    .map(function (r) { var o = {}; head.forEach(function (h, i) { o[h] = r[i]; }); return o; });
}

function writeSheet_(name, rows) {
  var sh = sheet_(name), head = SHEETS[name];
  var all = [head].concat(rows.map(function (o) { return head.map(function (h) { return o[h] == null ? "" : o[h]; }); }));
  sh.clearContents();
  TEXT_COLS[name].forEach(function (h) {
    sh.getRange(1, head.indexOf(h) + 1, all.length, 1).setNumberFormat("@");
  });
  sh.getRange(1, 1, all.length, head.length).setValues(all);
  sh.getRange(1, 1, 1, head.length).setFontWeight("bold");
}

// ---------- Fast reads: a copy of the board kept in Google's cache ----------
// Reading seven Sheet tabs takes seconds; the cache takes milliseconds. Every save refreshes the copy,
// and changes always read the Sheet itself (under the lock), so nothing is lost.
var HOLDING_LOCK_ = false; // true while a change holds the script lock
function cached_(key, fast, read) {
  if (fast) { var hit = cacheGet_(key); if (hit) return hit; }
  // Only fill the cache while holding the lock, so a slow read can never overwrite a newer save.
  var lock = LockService.getScriptLock(), mine = fast && !HOLDING_LOCK_ && lock.tryLock(0);
  try {
    var val = read();
    if (!fast || mine || HOLDING_LOCK_) cachePut_(key, val);
    return val;
  } finally { if (mine) lock.releaseLock(); }
}
function cacheGet_(key) {
  var c = CacheService.getScriptCache(), n = Number(c.get(key + "_n") || 0);
  if (!n) return null;
  var keys = [];
  for (var i = 0; i < n; i++) keys.push(key + "_" + i);
  var parts = c.getAll(keys), s = "";
  for (var j = 0; j < n; j++) { if (parts[keys[j]] == null) return null; s += parts[keys[j]]; }
  try { return JSON.parse(s); } catch (e) { return null; }
}
function cachePut_(key, val) {
  try {
    var s = JSON.stringify(val), size = 30000, n = Math.max(1, Math.ceil(s.length / size)), out = {};
    if (n > 150) { CacheService.getScriptCache().remove(key + "_n"); return; } // too big to cache: just read the Sheet
    for (var i = 0; i < n; i++) out[key + "_" + i] = s.substr(i * size, size);
    out[key + "_n"] = String(n);
    CacheService.getScriptCache().putAll(out, CACHE_SECONDS);
  } catch (e) {}
}

// fast = true: use the cached copy if there is one (fine for showing the board).
// Changes call it without fast, so they always start from what's really in the Sheet.
function loadState_(fast) { return cached_("state", fast, readState_); }
function loadGames_(fast) { return cached_("games", fast, readGames_); }
function loadChat_(fast) { return cached_("chat", fast, readChat_); }

function readState_() {
  var employees = readSheet_("Employees").map(function (r) {
    return { id: String(r.id), name: String(r.name), title: String(r.title || ""),
      gold: Number(r.gold) || 0, plat: Number(r.plat) || 0,
      beersClaimed: Number(r.beersClaimed) || 0, packsClaimed: Number(r.packsClaimed) || 0,
      mtgPacksClaimed: Number(r.mtgPacksClaimed) || 0, avatar: String(r.avatar || "") };
  });
  var matches = readSheet_("Matches").map(function (r) {
    return normMatch({ id: String(r.id), t: Number(r.t) || 0, type: String(r.type || ""),
      w: String(r.winners), l: String(r.losers), ws: String(r.winnerScore), ls: String(r.loserScore) });
  });
  var feed = readSheet_("Feed").map(function (r) { return { t: Number(r.t) || 0, msg: String(r.message), by: String(r.by || "") }; });
  feed.sort(function (a, b) { return b.t - a.t; });
  var pulls = readSheet_("Pulls").map(function (r) {
    return { id: String(r.id), t: Number(r.t) || 0, emp: String(r.emp), game: String(r.game), cardId: String(r.cardId),
      name: String(r.name), setName: String(r.setName), rarity: String(r.rarity), price: Number(r.price) || 0,
      image: String(r.image), imageLarge: String(r.imageLarge), url: String(r.url) };
  });
  var mtgGames = readSheet_("MtgGames").map(function (r) {
    var players = [];
    try { players = JSON.parse(String(r.players)); } catch (e) {}
    return { id: String(r.id), t: Number(r.t) || 0, format: String(r.format), winners: String(r.winner).split(",").filter(Boolean),
      how: String(r.how || ""), players: players };
  });
  var settings = { theme: "default", rewards: cleanRewards(null) };
  readSheet_("Settings").forEach(function (r) {
    if (String(r.key) === "theme" && THEMES.indexOf(String(r.value)) >= 0) settings.theme = String(r.value);
    if (String(r.key) === "rewards") { try { settings.rewards = cleanRewards(JSON.parse(String(r.value))); } catch (e) {} }
  });
  return { employees: employees, matches: matches, feed: feed, pulls: pulls, mtgGames: mtgGames, settings: settings };
}

function saveState_(s) {
  var tz = Session.getScriptTimeZone();
  var fmt = function (t) { return Utilities.formatDate(new Date(t), tz, "yyyy-MM-dd HH:mm"); };
  var names = function (ids) {
    return ids.map(function (id) {
      var e = s.employees.find(function (x) { return x.id === id; });
      return e ? e.name : "?";
    }).join(" & ");
  };
  writeSheet_("Employees", s.employees);
  writeSheet_("Matches", s.matches.map(function (m) {
    return { id: m.id, t: m.t, date: fmt(m.t), type: m.type, winners: m.w.join(","), losers: m.l.join(","),
      winnerScore: m.ws, loserScore: m.ls, winnerNames: names(m.w), loserNames: names(m.l) };
  }));
  writeSheet_("Feed", s.feed.map(function (f) { return { t: f.t, date: fmt(f.t), message: f.msg, by: f.by || "" }; }));
  writeSheet_("Pulls", (s.pulls || []).map(function (p) {
    return { id: p.id, t: p.t, date: fmt(p.t), emp: p.emp, pulledBy: names([p.emp]), game: p.game, name: p.name, setName: p.setName,
      rarity: p.rarity, price: p.price, cardId: p.cardId, image: p.image, imageLarge: p.imageLarge, url: p.url };
  }));
  writeSheet_("MtgGames", (s.mtgGames || []).map(function (g) {
    var ids = g.players.map(function (p) { return p.id; });
    return { id: g.id, t: g.t, date: fmt(g.t), format: g.format, winner: g.winners.join(","), winnerName: names(g.winners), how: g.how,
      playerNames: g.players.map(function (p) { return names([p.id]) + (p.deck ? " (" + p.deck + ")" : ""); }).join(", "),
      players: JSON.stringify(g.players) };
  }));
  writeSheet_("Settings", [{ key: "theme", value: (s.settings && s.settings.theme) || "default" },
    { key: "rewards", value: JSON.stringify(rewards(s)) }]);
  cachePut_("state", s);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ===== Shared update logic (identical copy in index.html and google-apps-script/Code.gs) =====
// Every change is sent as a small "op" so two people clicking at once don't overwrite each other.
// Rewards are set by the admin. These are the defaults (the original beer & booster packs).
var DEFAULT_REWARDS = {
  gold: { name: "Light Beer", icon: "🍺", cost: 3, price: 1.5 },
  plat: [{ name: "Pokémon Booster Pack", icon: "⚡", price: 4.99 }, { name: "Magic Booster Pack", icon: "🧙", price: 4.99 }],
  trade: 10
};
function cleanRewards(r) {
  r = r || {};
  var d = DEFAULT_REWARDS, g = r.gold || {};
  var txt = function (v, n, def) { v = Array.from(String(v == null ? "" : v).replace(/\s+/g, " ").trim()).slice(0, n).join(""); return v || def; };
  var whole = function (v, lo, hi, def) { v = Math.round(Number(v)); return v >= lo && v <= hi ? v : def; };
  var money = function (v, def) { v = Number(v); return v >= 0 && v <= 10000 ? Math.round(v * 100) / 100 : def; };
  var src = Array.isArray(r.plat) ? r.plat : d.plat;
  var plat = [0, 1].map(function (k) {
    var p = src[k];
    if (!p || !String(p.name || "").trim()) return null; // a blank second prize turns it off
    return { name: txt(p.name, 30, d.plat[k].name), icon: txt(p.icon, 4, "🎁"), price: money(p.price, 0) };
  });
  if (!plat[0]) plat[0] = d.plat[0];
  return { gold: { name: txt(g.name, 30, d.gold.name), icon: txt(g.icon, 4, d.gold.icon), cost: whole(g.cost, 1, 50, d.gold.cost), price: money(g.price, d.gold.price) },
    plat: plat, trade: whole(r.trade, 2, 100, d.trade) };
}
function rewards(s) { return (s && s.settings && s.settings.rewards) || cleanRewards(null); }
var THEMES = ["default", "christmas", "snow", "easter", "halloween"];

function normMatch(m) {
  if (!Array.isArray(m.w)) m.w = String(m.w || "").split(",").filter(Boolean);
  if (!Array.isArray(m.l)) m.l = String(m.l || "").split(",").filter(Boolean);
  if (!m.type) m.type = m.w.length > 1 ? "doubles" : "singles";
  return m;
}

// Names must be "First Last" or "First L." and unique (ignoring upper/lowercase), since the name is also the login.
function cleanName(name) { return String(name == null ? "" : name).replace(/\s+/g, " ").trim(); }
function nameProblem(employees, name, exceptId) {
  var n = cleanName(name);
  if (!n) return "Everyone needs a name.";
  if (n.length > 40) return "That name is too long (40 characters max).";
  var parts = n.split(" ");
  if (parts.length < 2 || !/[^\d.,'\u2019-]/.test(parts.slice(1).join(""))) return "Add a last name or last initial, like \u201cDave S.\u201d";
  var key = n.toLowerCase();
  var taken = employees.some(function (e) { return e.id !== exceptId && cleanName(e.name).toLowerCase() === key; });
  return taken ? "There's already a " + n + " on the board. Try a different last name or initial." : "";
}

function applyOp(s, op) {
  if (!op || typeof op !== "object") return s;
  if (!s.pulls) s.pulls = [];
  if (!s.mtgGames) s.mtgGames = [];
  if (!s.settings) s.settings = { theme: "default" };
  if (!s.settings.rewards) s.settings.rewards = cleanRewards(null);
  var R = s.settings.rewards;
  var str = function (v, n) { return String(v == null ? "" : v).slice(0, n); };
  var num = function (v) { return Math.max(0, Math.floor(Number(v) || 0)); };
  var find = function (id) { return s.employees.find(function (e) { return e.id === id; }); };
  // Profile photos: small JPEG/PNG/WebP pictures stored as text, nothing else.
  var cleanAvatar = function (v) {
    v = String(v || "");
    return v.length <= 45000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/.test(v) ? v : "";
  };
  var cleanEmp = function (e) {
    return { id: str(e.id, 20), name: str(e.name, 40), title: str(e.title, 60),
      gold: num(e.gold), plat: num(e.plat), beersClaimed: num(e.beersClaimed), packsClaimed: num(e.packsClaimed),
      mtgPacksClaimed: num(e.mtgPacksClaimed), avatar: cleanAvatar(e.avatar) };
  };
  var https = function (u) { u = str(u, 500); return /^https:\/\//.test(u) ? u : ""; };
  var cleanPull = function (p) {
    p = p || {};
    var c = { id: str(p.id, 20), t: Number(p.t) || Date.now(), emp: str(p.emp, 20), game: p.game === "mtg" ? "mtg" : "pokemon",
      cardId: str(p.cardId, 80), name: str(p.name, 80), setName: str(p.setName, 80), rarity: str(p.rarity, 40),
      image: https(p.image), imageLarge: https(p.imageLarge), url: https(p.url),
      price: Math.min(1e6, Math.max(0, Math.round((Number(p.price) || 0) * 100) / 100)) };
    return c.id && c.name && c.image && find(c.emp) ? c : null;
  };
  var cleanGame = function (g) {
    g = g || {};
    var seats = { "1v1": 2, "1v1v1": 3, "1v1v1v1": 4, "2v2": 4 };
    var format = String(g.format || "");
    var players = (Array.isArray(g.players) ? g.players : []).slice(0, 8).map(function (p) {
      var team = Number(p && p.team);
      return { id: str(p && p.id, 20), deck: str(p && p.deck, 60), team: team === 1 || team === 2 ? team : 0 };
    });
    var ids = players.map(function (p) { return p.id; });
    // Older games stored a single "winner"; newer ones store "winners" (two people for 2v2).
    var winners = (Array.isArray(g.winners) ? g.winners : String(g.winner || "").split(",")).map(String).filter(Boolean);
    var ok = g.id && players.length >= 2 && winners.length >= 1 &&
      ids.every(function (id, i) { return id && find(id) && ids.indexOf(id) === i; }) &&
      winners.every(function (id, i) { return ids.indexOf(id) >= 0 && winners.indexOf(id) === i; });
    if (ok && seats[format]) ok = players.length === seats[format];
    else if (ok) { format = format === "1v1" ? "1v1" : "pod"; }
    if (ok && format === "2v2") {
      var teamOf = function (id) { return players[ids.indexOf(id)].team; };
      ok = [1, 2].every(function (t) { return players.filter(function (p) { return p.team === t; }).length === 2; }) &&
        winners.length === 2 && teamOf(winners[0]) === teamOf(winners[1]);
    } else if (ok) {
      ok = winners.length === 1;
      players.forEach(function (p) { p.team = 0; });
    }
    return ok ? { id: str(g.id, 20), t: Number(g.t) || Date.now(), format: format, players: players, winners: winners, how: str(g.how, 40) } : null;
  };
  var e;
  switch (op.op) {
    case "addEmployee":
      e = op.emp || {};
      if (e.id && !find(String(e.id)) && !nameProblem(s.employees, e.name))
        s.employees.push(cleanEmp({ id: e.id, name: cleanName(e.name), title: e.title }));
      break;
    case "removeEmployee":
      s.employees = s.employees.filter(function (x) { return x.id !== op.id; });
      s.matches = s.matches.filter(function (m) { return m.w.concat(m.l).indexOf(op.id) < 0; });
      s.pulls = s.pulls.filter(function (p) { return p.emp !== op.id; });
      s.mtgGames = s.mtgGames.filter(function (g) { return g.players.every(function (p) { return p.id !== op.id; }); });
      break;
    case "adjust":
      e = find(op.id);
      if (e && (op.field === "gold" || op.field === "plat") && (op.delta === 1 || op.delta === -1))
        e[op.field] = Math.max(0, e[op.field] + op.delta);
      break;
    case "redeemBeer":
      e = find(op.id);
      if (e && e.gold >= R.gold.cost) { e.gold -= R.gold.cost; e.beersClaimed++; }
      break;
    case "redeemPack":
      e = find(op.id);
      if (op.kind === "mtg" && !R.plat[1]) break; // second prize is turned off
      if (e && e.plat > 0) { e.plat--; if (op.kind === "mtg") e.mtgPacksClaimed++; else e.packsClaimed++; }
      break;
    case "addMatch": {
      var m = op.match || {};
      var w = (m.w || []).map(String), l = (m.l || []).map(String), all = w.concat(l);
      var unique = all.filter(function (x, i) { return all.indexOf(x) === i; }).length === all.length;
      if (m.id && !s.matches.some(function (x) { return x.id === m.id; }) &&
          (w.length === 1 || w.length === 2) && w.length === l.length && unique && all.every(find))
        s.matches.push({ id: str(m.id, 20), t: Number(m.t) || Date.now(), type: w.length === 2 ? "doubles" : "singles",
          w: w, l: l, ws: str(m.ws, 4), ls: str(m.ls, 4) });
      break;
    }
    case "editEmployee":
      e = find(op.id);
      if (e && (cleanName(op.name) === cleanName(e.name) || !nameProblem(s.employees, op.name, e.id))) {
        e.name = str(cleanName(op.name), 40); e.title = str(String(op.title || "").trim(), 60);
      }
      break;
    case "tradeGold":
      e = find(op.id);
      if (e && e.gold >= R.trade) { e.gold -= R.trade; e.plat++; }
      break;
    case "addPull": {
      var p = cleanPull(op.pull);
      if (p && !s.pulls.some(function (x) { return x.id === p.id; })) s.pulls.push(p);
      if (s.pulls.length > 1000) s.pulls = s.pulls.slice(-1000);
      break;
    }
    case "setAvatar":
      e = find(op.id);
      if (e) e.avatar = cleanAvatar(op.avatar);
      break;
    case "setRewards":
      s.settings.rewards = cleanRewards(op.rewards);
      break;
    case "setTheme":
      if (THEMES.indexOf(op.theme) >= 0) s.settings.theme = op.theme;
      break;
    case "moveEmployee": {
      // Drag-and-drop on the Star Board: move one card in front of another (or to the end).
      var from = -1, to = -1, k;
      for (k = 0; k < s.employees.length; k++) if (s.employees[k].id === op.id) from = k;
      if (from < 0 || op.before === op.id) break;
      var moved = s.employees.splice(from, 1)[0];
      for (k = 0; k < s.employees.length; k++) if (s.employees[k].id === op.before) to = k;
      if (to < 0) s.employees.push(moved); else s.employees.splice(to, 0, moved);
      break;
    }
    case "deletePull":
      s.pulls = s.pulls.filter(function (x) { return x.id !== op.id; });
      break;
    case "addMtgGame": {
      var g = cleanGame(op.game);
      if (g && !s.mtgGames.some(function (x) { return x.id === g.id; })) s.mtgGames.push(g);
      break;
    }
    case "deleteMtgGame":
      s.mtgGames = s.mtgGames.filter(function (x) { return x.id !== op.id; });
      break;
    case "deleteMatch":
      s.matches = s.matches.filter(function (m) { return m.id !== op.id; });
      break;
    case "replace": {
      var n = op.state || {};
      if (Array.isArray(n.employees)) {
        s.employees = n.employees.map(cleanEmp).filter(function (x) { return x.id && x.name; });
        s.matches = (n.matches || []).map(function (x) { return normMatch(Object.assign({}, x)); });
        s.feed = (n.feed || []).slice(0, 200).map(function (f) { return { t: Number(f.t) || Date.now(), msg: str(f.msg, 300), by: str(f.by, 40) }; });
        s.pulls = (n.pulls || []).map(cleanPull).filter(Boolean);
        s.mtgGames = (n.mtgGames || []).map(cleanGame).filter(Boolean);
        if (n.settings && THEMES.indexOf(n.settings.theme) >= 0) s.settings.theme = n.settings.theme;
        if (n.settings && n.settings.rewards) s.settings.rewards = cleanRewards(n.settings.rewards);
      }
      break;
    }
  }
  (Array.isArray(op.logs) ? op.logs : []).slice(0, 5).forEach(function (f) {
    s.feed.unshift({ t: Number(f.t) || Date.now(), msg: str(f.msg, 300), by: str(f.by, 40) });
  });
  s.feed = s.feed.slice(0, 200);
  return s;
}

// =====================================================================
// 🎮 Arcade: head-to-head games. The server enforces every rule, so the page can't cheat.
// =====================================================================
var GAME_NAMES = { ttt: "Tic-Tac-Toe", c4: "Connect Four", rps: "Rock Paper Scissors", bs: "Battleship", chess: "Chess" };
var RETIRED_GAMES = ["ttt", "c4", "rps"]; // no new challenges; games already in progress can still be finished
var FLEET = [["Carrier", 5], ["Battleship", 4], ["Cruiser", 3], ["Submarine", 3], ["Destroyer", 2]];
var MAX_OPEN_GAMES = 8;      // pending + active games per person
var KEEP_FINISHED = 150;     // finished games kept for rankings
var PENDING_DAYS = 7;        // unanswered challenges expire

function readGames_() {
  return readSheet_("Games").map(function (r) {
    var st = {};
    try { st = JSON.parse(String(r.state || "{}")); } catch (e) {}
    return { id: String(r.id), type: String(r.type), status: String(r.status), created: Number(r.created) || 0,
      updated: Number(r.updated) || 0, players: [String(r.playerA || ""), String(r.playerB || "")],
      winner: String(r.winner || ""), stake: String(r.stake) === "true" || r.stake === true, paid: String(r.paid) === "true" || r.paid === true, state: st };
  });
}

function saveGames_(games, employees) {
  var now = Date.now();
  games.forEach(function (g) {
    if (g.status === "pending" && now - g.created > PENDING_DAYS * 864e5) { g.status = "expired"; g.updated = now; }
  });
  var live = games.filter(function (g) { return g.status === "pending" || g.status === "active"; });
  var done = games.filter(function (g) { return g.status === "done"; })
    .sort(function (a, b) { return b.updated - a.updated; }).slice(0, KEEP_FINISHED);
  var tz = Session.getScriptTimeZone();
  var name = function (id) {
    var e = employees.filter(function (x) { return x.id === id; })[0];
    return id ? (e ? e.name : "?") : "anyone";
  };
  var kept = live.concat(done);
  writeSheet_("Games", kept.map(function (g) {
    return { id: g.id, type: g.type, status: g.status, created: g.created, updated: g.updated,
      date: Utilities.formatDate(new Date(g.updated), tz, "yyyy-MM-dd HH:mm"),
      playerA: g.players[0], playerB: g.players[1], names: name(g.players[0]) + " vs " + name(g.players[1]),
      winner: g.winner, stake: g.stake ? "true" : "false", paid: g.paid ? "true" : "false", state: JSON.stringify(g.state) };
  }));
  cachePut_("games", kept);
}

function newGameState_(type) {
  if (type === "ttt") return { board: [0, 0, 0, 0, 0, 0, 0, 0, 0], turn: 0 };
  if (type === "c4") return { board: new Array(42).fill(0), turn: 0, last: -1 };
  if (type === "chess") return chessNew();
  if (type === "bs") return { phase: "setup", fleets: [null, null], shots: [[], []], results: [[], []], sunk: [[], []], turn: 0, lastShot: null };
  return { picks: [null, null], score: [0, 0], history: [] }; // rps
}

// What one player is allowed to see (in Rock Paper Scissors, the opponent's unrevealed pick is hidden).
function viewGame_(g, viewer) {
  var c = JSON.parse(JSON.stringify(g));
  delete c.paid;
  // Battleship: you see your own fleet, but only the enemy ships you've sunk (until the game ends).
  if (c.type === "bs" && c.status !== "done") {
    var mine = c.players.indexOf(viewer), s = c.state;
    s.ready = [!!s.fleets[0], !!s.fleets[1]];
    s.fleets = s.fleets.map(function (f, i) {
      if (i === mine || !f) return i === mine ? f : null;
      return f.filter(function (sh) { return s.sunk[i].indexOf(sh.name) >= 0; });
    });
  }
  if (c.type === "rps" && c.state.picks) {
    var me = c.players.indexOf(viewer);
    c.state.picks = c.state.picks.map(function (p, i) { return i === me ? p : (p ? "hidden" : null); });
  }
  return c;
}

function arcadeCounts_(who, games) {
  var invites = 0, myTurn = 0;
  games.forEach(function (g) {
    var i = g.players.indexOf(who);
    if (g.status === "pending" && g.players[1] === who) invites++;
    if (g.status === "active" && i >= 0) {
      var mine = g.type === "rps" ? !g.state.picks[i]
        : g.type === "bs" && g.state.phase === "setup" ? !g.state.fleets[i]
        : g.state.turn === i;
      if (mine) myTurn++;
    }
  });
  return { invites: invites, myTurn: myTurn };
}

function games_(me, body) {
  if (me.mustChange) return { error: "mustChange" };
  if (me.who === "admin") return { error: "Log in as yourself to play. The admin login can't join games." };
  var cmd = String(body.cmd || "");
  if (cmd === "list" || cmd === "get") return arcadeReply_(me, loadGames_(true), cmd, body.id);

  var lock = LockService.getScriptLock();
  lock.waitLock(20000); HOLDING_LOCK_ = true;
  try {
    var state = loadState_();
    if (!state.employees.some(function (e) { return e.id === me.who; })) return { error: "login" };
    var games = loadGames_(), now = Date.now();
    var g = games.filter(function (x) { return x.id === String(body.id || ""); })[0];
    var idx = g ? g.players.indexOf(me.who) : -1;
    switch (cmd) {
      case "create": {
        if (!GAME_NAMES[body.game]) return { error: "Unknown game" };
        if (RETIRED_GAMES.indexOf(body.game) >= 0) return { error: "That game has been retired from the arcade." };
        var opp = String(body.opponent || "");
        if (opp === me.who) return { error: "You can't challenge yourself (emotionally, maybe)." };
        if (opp && !state.employees.some(function (e) { return e.id === opp; })) return { error: "That person isn't on the board." };
        var mine = games.filter(function (x) { return (x.status === "pending" || x.status === "active") && x.players.indexOf(me.who) >= 0; });
        if (mine.length >= MAX_OPEN_GAMES) return { error: "You have " + MAX_OPEN_GAMES + " games going already. Finish some first!" };
        g = { id: Utilities.getUuid().replace(/-/g, "").slice(0, 12), type: body.game, status: "pending", created: now, updated: now,
          players: [me.who, opp], winner: "", stake: body.stake !== false, paid: false, state: newGameState_(body.game) };
        games.push(g);
        break;
      }
      case "accept":
        if (!g || g.status !== "pending") return { error: "That challenge isn't open anymore." };
        if (g.players[0] === me.who) return { error: "You can't accept your own challenge." };
        if (g.players[1] && g.players[1] !== me.who) return { error: "That challenge is for someone else." };
        g.players[1] = me.who;
        g.status = "active";
        if (g.type !== "rps") g.state.turn = Math.random() < 0.5 ? 0 : 1; // coin flip for who goes first
        if (g.type === "chess") g.state.white = g.state.turn;              // ...and in chess, that player is White
        break;
      case "decline":
        if (!g || g.status !== "pending" || idx < 0) return { error: "That challenge isn't open anymore." };
        g.status = idx === 0 ? "cancelled" : "declined";
        break;
      case "move": {
        if (!g || g.status !== "active" || idx < 0) return { error: "That game isn't in progress." };
        var res = moveGame_(g, idx, body.move || {});
        if (res) return res;
        break;
      }
      case "resign":
        if (!g || g.status !== "active" || idx < 0) return { error: "That game isn't in progress." };
        finishGame_(g, 1 - idx);
        g.state.resigned = idx;
        break;
      default:
        return { error: "bad request" };
    }
    g.updated = now;
    if (g.status === "done" && !g.paid) { payOut_(state, g); g.paid = true; saveState_(state); }
    saveGames_(games, state.employees);
    return arcadeReply_(me, games, "get", g.id);
  } finally {
    HOLDING_LOCK_ = false;
    lock.releaseLock();
  }
}

function arcadeReply_(me, games, cmd, focusId) {
  var who = me.who, out = { version: SCRIPT_VERSION, counts: arcadeCounts_(who, games) };
  var focus = games.filter(function (g) { return g.id === focusId; })[0];
  if (focus) out.game = viewGame_(focus, who);
  if (cmd === "list") {
    out.games = games.filter(function (g) {
      return (g.status === "pending" && (g.players.indexOf(who) >= 0 || !g.players[1])) ||
        (g.status === "active" && g.players.indexOf(who) >= 0);
    }).map(function (g) { return viewGame_(g, who); });
    out.results = games.filter(function (g) { return g.status === "done"; }).map(function (g) {
      return { id: g.id, type: g.type, players: g.players, winner: g.winner, updated: g.updated, stake: g.stake };
    });
  }
  return out;
}

function finishGame_(g, winnerIdx, line) {
  g.status = "done";
  g.winner = winnerIdx < 0 ? "draw" : g.players[winnerIdx];
  if (line) g.state.line = line;
}

function moveGame_(g, idx, move) {
  var s = g.state;
  if (g.type === "ttt" || g.type === "c4") {
    if (s.turn !== idx) return { error: "Not your turn" };
    var cell;
    if (g.type === "ttt") {
      cell = Number(move.cell);
      if (!(cell >= 0 && cell < 9) || cell % 1 || s.board[cell]) return { error: "That square is taken" };
    } else {
      var col = Number(move.col);
      if (!(col >= 0 && col < 7) || col % 1) return { error: "Pick a column" };
      cell = -1;
      for (var r = 5; r >= 0; r--) { if (!s.board[r * 7 + col]) { cell = r * 7 + col; break; } }
      if (cell < 0) return { error: "That column is full" };
      s.last = cell;
    }
    s.board[cell] = idx + 1;
    var line = g.type === "ttt" ? tttLine_(s.board) : c4Line_(s.board, cell);
    if (line) finishGame_(g, idx, line);
    else if (s.board.every(function (v) { return v; })) finishGame_(g, -1);
    else s.turn = 1 - idx;
    return null;
  }
  if (g.type === "bs") return battleshipMove_(g, idx, move);
  if (g.type === "chess") return chessMove_(g, idx, move);
  // Rock Paper Scissors: both pick in secret, then the round is revealed. First to 3 wins.
  var pick = String(move.pick || "");
  if (["r", "p", "s"].indexOf(pick) < 0) return { error: "Pick rock, paper or scissors" };
  if (s.picks[idx]) return { error: "You already picked this round" };
  s.picks[idx] = pick;
  if (s.picks[0] && s.picks[1]) {
    var beats = { r: "s", p: "r", s: "p" }, a = s.picks[0], b = s.picks[1];
    var w = a === b ? -1 : (beats[a] === b ? 0 : 1);
    s.history.push([a, b, w]);
    if (w >= 0) s.score[w]++;
    s.picks = [null, null];
    if (w >= 0 && s.score[w] >= 3) finishGame_(g, w);
    else if (s.history.length >= 25) finishGame_(g, s.score[0] === s.score[1] ? -1 : (s.score[0] > s.score[1] ? 0 : 1));
  }
  return null;
}

function tttLine_(b) {
  var L = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  for (var i = 0; i < L.length; i++) {
    var l = L[i];
    if (b[l[0]] && b[l[0]] === b[l[1]] && b[l[1]] === b[l[2]]) return l;
  }
  return null;
}

function c4Line_(b, cell) {
  var r0 = Math.floor(cell / 7), c0 = cell % 7, v = b[cell];
  var dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (var d = 0; d < dirs.length; d++) {
    var line = [cell];
    for (var sgn = -1; sgn <= 1; sgn += 2) {
      for (var k = 1; k < 4; k++) {
        var r = r0 + dirs[d][0] * k * sgn, c = c0 + dirs[d][1] * k * sgn;
        if (r < 0 || r > 5 || c < 0 || c > 6 || b[r * 7 + c] !== v) break;
        line.push(r * 7 + c);
      }
    }
    if (line.length >= 4) return line;
  }
  return null;
}

// Winner gets a gold star (if the challenge was for one) and everyone hears about it.
function payOut_(state, g) {
  var name = function (id) { var e = state.employees.filter(function (x) { return x.id === id; })[0]; return e ? e.name : "Someone"; };
  var game = GAME_NAMES[g.type], a = name(g.players[0]), b = name(g.players[1]), now = Date.now();
  var logs = [], op = { op: "noop" };
  if (g.winner === "draw") {
    logs.push({ t: now, msg: "🎮 " + a + " and " + b + " tied at " + game + (g.type === "chess" && g.state.result ? " (draw by " + g.state.result + ")" : "") + ". Nobody wins. Everybody loses." });
  } else {
    var w = name(g.winner), l = g.winner === g.players[0] ? b : a;
    var how = g.state.resigned != null ? " after " + l + " resigned" : (g.type === "chess" && g.state.result === "checkmate" ? " by checkmate ♟️" : "");
    var e = state.employees.filter(function (x) { return x.id === g.winner; })[0];
    logs.push({ t: now, msg: "🎮 " + w + " beat " + l + " at " + game + how + (g.stake ? " and won a gold star ⭐!" : "!") });
    if (g.stake && e) {
      op = { op: "adjust", id: g.winner, field: "gold", delta: 1 };
      var R = rewards(state);
      if ((e.gold + 1) % R.gold.cost === 0) logs.push({ t: now + 1, msg: R.gold.icon + " " + w + " unlocked a " + R.gold.name + "!" });
    }
  }
  op.logs = logs.map(function (l) { return { t: l.t, msg: l.msg, by: "🎮 Arcade" }; });
  applyOp(state, op);
}

// ---------- Battleship ----------
// Setup: both players place 5 ships in secret. Then players take turns firing one shot each.
function battleshipMove_(g, idx, move) {
  var s = g.state;
  if (s.phase === "setup") {
    if (s.fleets[idx]) return { error: "Your fleet is already in position" };
    var fleet = validFleet_(move.fleet);
    if (!fleet) return { error: "That fleet placement isn't valid" };
    s.fleets[idx] = fleet;
    if (s.fleets[0] && s.fleets[1]) s.phase = "play";
    return null;
  }
  if (s.turn !== idx) return { error: "Not your turn" };
  var cell = Number(move.cell);
  if (!(cell >= 0 && cell < 100) || cell % 1) return { error: "Pick a square to fire at" };
  if (s.shots[idx].indexOf(cell) >= 0) return { error: "You already fired there" };
  s.shots[idx].push(cell);
  var target = s.fleets[1 - idx];
  var ship = target.filter(function (sh) { return sh.cells.indexOf(cell) >= 0; })[0];
  s.results[idx].push(ship ? "h" : "m");
  s.lastShot = { by: idx, cell: cell, hit: !!ship, sunk: "" };
  if (ship && ship.cells.every(function (c) { return s.shots[idx].indexOf(c) >= 0; })) {
    s.sunk[1 - idx].push(ship.name);
    s.lastShot.sunk = ship.name;
  }
  if (s.sunk[1 - idx].length === target.length) finishGame_(g, idx);
  else s.turn = 1 - idx;
  return null;
}

function validFleet_(f) {
  if (!Array.isArray(f) || f.length !== FLEET.length) return null;
  var used = {}, out = [];
  for (var i = 0; i < FLEET.length; i++) {
    var cells = (Array.isArray(f[i]) ? f[i] : []).map(Number).sort(function (a, b) { return a - b; });
    if (cells.length !== FLEET[i][1]) return null;
    var row = Math.floor(cells[0] / 10);
    var across = cells.every(function (c, k) { return c === cells[0] + k && Math.floor(c / 10) === row; });
    var down = cells.every(function (c, k) { return c === cells[0] + 10 * k; });
    if (!across && !down) return null;
    for (var k = 0; k < cells.length; k++) {
      var c = cells[k];
      if (!(c >= 0 && c < 100) || c % 1 || used[c]) return null;
      used[c] = true;
    }
    out.push({ name: FLEET[i][0], size: FLEET[i][1], cells: cells });
  }
  return out;
}

// ---------- Chess ----------
function chessMove_(g, idx, move) {
  var s = g.state;
  if (s.turn !== idx) return { error: "Not your turn" };
  var from = Number(move.from), to = Number(move.to), promo = String(move.promo || "");
  var legal = cLegal(s, cColorOf(s, idx));
  var options = legal.filter(function (m) { return m.from === from && m.to === to; });
  if (!options.length) return { error: "That move isn't legal" };
  var m = options.filter(function (x) { return x.promo === promo; })[0] || options.filter(function (x) { return x.promo === "q"; })[0] || options[0];
  var n = cMove(s, m, legal);
  g.state = n;
  if (n.result === "checkmate") finishGame_(g, idx);
  else if (n.result) finishGame_(g, -1); // stalemate and the other draws
  return null;
}

// ===== Chess rules (identical copy in index.html and google-apps-script/Code.gs) =====
// Board: 64 squares, index = row * 8 + file, row 0 is Black's back rank (a8..h8), row 7 is White's (a1..h1).
// Uppercase = White, lowercase = Black, "." = empty. Players: state.white is the player index playing White.
var CHESS_START = "rnbqkbnrpppppppp................................PPPPPPPPRNBQKBNR";

function chessNew() {
  var reps = {}; reps[CHESS_START + "wKQkq-1"] = 1; // the starting position counts toward threefold repetition
  return { board: CHESS_START.split(""), white: 0, turn: 0, castle: "KQkq", ep: -1, half: 0, moves: [], reps: reps, last: null, result: "" };
}
function cColor(p) { return p === "." ? "" : (p === p.toUpperCase() ? "w" : "b"); }
function cColorOf(s, idx) { return idx === s.white ? "w" : "b"; }
function cSqName(sq) { return "abcdefgh".charAt(sq & 7) + (8 - (sq >> 3)); }

function cAttacked(b, sq, by) {
  var r = sq >> 3, f = sq & 7, i, rr, ff, p;
  var pr = by === "w" ? r + 1 : r - 1, pawn = by === "w" ? "P" : "p";
  for (i = -1; i <= 1; i += 2) {
    ff = f + i;
    if (pr >= 0 && pr < 8 && ff >= 0 && ff < 8 && b[pr * 8 + ff] === pawn) return true;
  }
  var N = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]], kn = by === "w" ? "N" : "n";
  for (i = 0; i < 8; i++) {
    rr = r + N[i][0]; ff = f + N[i][1];
    if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && b[rr * 8 + ff] === kn) return true;
  }
  var kg = by === "w" ? "K" : "k";
  for (rr = r - 1; rr <= r + 1; rr++) for (ff = f - 1; ff <= f + 1; ff++) {
    if ((rr !== r || ff !== f) && rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && b[rr * 8 + ff] === kg) return true;
  }
  var D = [[1, 0, "RQ"], [-1, 0, "RQ"], [0, 1, "RQ"], [0, -1, "RQ"], [1, 1, "BQ"], [1, -1, "BQ"], [-1, 1, "BQ"], [-1, -1, "BQ"]];
  for (i = 0; i < 8; i++) {
    rr = r + D[i][0]; ff = f + D[i][1];
    while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
      p = b[rr * 8 + ff];
      if (p !== ".") { if (cColor(p) === by && D[i][2].indexOf(p.toUpperCase()) >= 0) return true; break; }
      rr += D[i][0]; ff += D[i][1];
    }
  }
  return false;
}

function cPseudo(s, color) {
  var b = s.board, out = [], opp = color === "w" ? "b" : "w";
  var push = function (from, to, flag) {
    var p = b[from].toUpperCase(), row = to >> 3;
    if (p === "P" && (row === 0 || row === 7)) {
      ["q", "r", "b", "n"].forEach(function (pr) { out.push({ from: from, to: to, promo: pr, flag: flag || "" }); });
    } else out.push({ from: from, to: to, promo: "", flag: flag || "" });
  };
  for (var sq = 0; sq < 64; sq++) {
    var p = b[sq];
    if (cColor(p) !== color) continue;
    var r = sq >> 3, f = sq & 7, up = p.toUpperCase(), i, rr, ff, t;
    if (up === "P") {
      var dir = color === "w" ? -1 : 1, start = color === "w" ? 6 : 1;
      rr = r + dir;
      if (rr >= 0 && rr < 8 && b[rr * 8 + f] === ".") {
        push(sq, rr * 8 + f);
        if (r === start && b[(r + 2 * dir) * 8 + f] === ".") push(sq, (r + 2 * dir) * 8 + f, "dbl");
      }
      for (i = -1; i <= 1; i += 2) {
        ff = f + i;
        if (ff < 0 || ff > 7 || rr < 0 || rr > 7) continue;
        t = rr * 8 + ff;
        if (b[t] !== "." && cColor(b[t]) === opp) push(sq, t);
        else if (t === s.ep) push(sq, t, "ep");
      }
    } else if (up === "N" || up === "K") {
      var J = up === "N" ? [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]
        : [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
      for (i = 0; i < 8; i++) {
        rr = r + J[i][0]; ff = f + J[i][1];
        if (rr < 0 || rr > 7 || ff < 0 || ff > 7) continue;
        t = rr * 8 + ff;
        if (cColor(b[t]) !== color) push(sq, t);
      }
      if (up === "K") {
        var home = color === "w" ? 60 : 4, ks = color === "w" ? "K" : "k", qs = color === "w" ? "Q" : "q";
        if (sq === home && !cAttacked(b, home, opp)) {
          if (s.castle.indexOf(ks) >= 0 && b[home + 1] === "." && b[home + 2] === "." && b[home + 3] === (color === "w" ? "R" : "r") &&
              !cAttacked(b, home + 1, opp) && !cAttacked(b, home + 2, opp)) push(sq, home + 2, "ck");
          if (s.castle.indexOf(qs) >= 0 && b[home - 1] === "." && b[home - 2] === "." && b[home - 3] === "." && b[home - 4] === (color === "w" ? "R" : "r") &&
              !cAttacked(b, home - 1, opp) && !cAttacked(b, home - 2, opp)) push(sq, home - 2, "cq");
        }
      }
    } else {
      var dirs = [];
      if (up !== "B") dirs = dirs.concat([[1, 0], [-1, 0], [0, 1], [0, -1]]);
      if (up !== "R") dirs = dirs.concat([[1, 1], [1, -1], [-1, 1], [-1, -1]]);
      for (i = 0; i < dirs.length; i++) {
        rr = r + dirs[i][0]; ff = f + dirs[i][1];
        while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
          t = rr * 8 + ff;
          if (b[t] === ".") push(sq, t);
          else { if (cColor(b[t]) === opp) push(sq, t); break; }
          rr += dirs[i][0]; ff += dirs[i][1];
        }
      }
    }
  }
  return out;
}

// Board-only result of a move (no history), used for legality checks and for cMove.
function cApplyBoard(s, m) {
  var b = s.board.slice(), p = b[m.from], color = cColor(p);
  b[m.to] = m.promo ? (color === "w" ? m.promo.toUpperCase() : m.promo) : p;
  b[m.from] = ".";
  if (m.flag === "ep") b[m.to + (color === "w" ? 8 : -8)] = ".";
  if (m.flag === "ck") { b[m.from + 1] = b[m.from + 3]; b[m.from + 3] = "."; }
  if (m.flag === "cq") { b[m.from - 1] = b[m.from - 4]; b[m.from - 4] = "."; }
  return b;
}

function cLegal(s, color) {
  var opp = color === "w" ? "b" : "w", king = color === "w" ? "K" : "k";
  return cPseudo(s, color).filter(function (m) {
    var b = cApplyBoard(s, m);
    return !cAttacked(b, b.indexOf(king), opp);
  });
}

function cKey(s, color) { return s.board.join("") + color + s.castle + s.ep; }

// Play a legal move and return the new state, with algebraic notation and the game result if it ended.
function cMove(s, m, legal) {
  var color = cColor(s.board[m.from]), opp = color === "w" ? "b" : "w", p = s.board[m.from].toUpperCase();
  var capture = s.board[m.to] !== "." || m.flag === "ep";
  // notation
  var san;
  if (m.flag === "ck") san = "O-O";
  else if (m.flag === "cq") san = "O-O-O";
  else {
    var dis = "";
    if (p !== "P") {
      var rivals = legal.filter(function (x) { return x.to === m.to && x.from !== m.from && s.board[x.from] === s.board[m.from]; });
      if (rivals.length) {
        var sameFile = rivals.some(function (x) { return (x.from & 7) === (m.from & 7); });
        var sameRank = rivals.some(function (x) { return (x.from >> 3) === (m.from >> 3); });
        dis = !sameFile ? cSqName(m.from).charAt(0) : !sameRank ? cSqName(m.from).charAt(1) : cSqName(m.from);
      }
    }
    san = (p === "P" ? (capture ? cSqName(m.from).charAt(0) : "") : p) + dis + (capture ? "x" : "") + cSqName(m.to) + (m.promo ? "=" + m.promo.toUpperCase() : "");
  }
  var n = { board: cApplyBoard(s, m), white: s.white, turn: 1 - s.turn, castle: s.castle, ep: -1,
    half: (p === "P" || capture) ? 0 : s.half + 1, moves: s.moves.concat(), reps: {}, last: { from: m.from, to: m.to }, result: "" };
  // positions before a capture or pawn move can never come back, so only keep the ones since then
  if (n.half > 0) Object.keys(s.reps || {}).forEach(function (k) { n.reps[k] = s.reps[k]; });
  if (m.flag === "dbl") n.ep = (m.from + m.to) / 2;
  // castling rights: a king or rook leaving home, or a rook captured at home
  var lose = function (sq) {
    var map = { 60: "KQ", 4: "kq", 63: "K", 56: "Q", 7: "k", 0: "q" }, x = map[sq] || "";
    for (var i = 0; i < x.length; i++) n.castle = n.castle.replace(x.charAt(i), "");
  };
  lose(m.from); lose(m.to);
  var key = cKey(n, opp);
  n.reps[key] = (n.reps[key] || 0) + 1;
  // what happens next
  var replies = cLegal(n, opp), inCheck = cAttacked(n.board, n.board.indexOf(opp === "w" ? "K" : "k"), color);
  if (!replies.length) { n.result = inCheck ? "checkmate" : "stalemate"; san += inCheck ? "#" : ""; }
  else {
    if (inCheck) san += "+";
    var left = n.board.filter(function (x) { return x !== "." && x.toUpperCase() !== "K"; });
    if (n.half >= 100) n.result = "the 50-move rule";
    else if (n.reps[key] >= 3) n.result = "threefold repetition";
    else if (!left.length || (left.length === 1 && "BN".indexOf(left[0].toUpperCase()) >= 0)) n.result = "insufficient material";
    else if (n.moves.length >= 600) n.result = "the move limit";
  }
  n.check = inCheck ? opp : ""; // whose king is in check (also shown on a checkmated king)
  n.moves.push(san);
  return n;
}
