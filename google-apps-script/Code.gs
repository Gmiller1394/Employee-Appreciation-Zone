/**
 * @OnlyCurrentDoc
 * (Limits this script's permission to this one spreadsheet. It can't see the rest of your Google Drive.)
 *
 * Employee Appreciation Zone: Google Sheets backend
 *
 * Paste this whole file into Extensions > Apps Script of your Google Sheet.
 * Setup steps are in README.md. Script Properties (Project Settings > Script properties):
 *   PASSCODE        needed to make any change
 *   ADMIN_PASSCODE  also needed to wipe data ("Start new season" and "Import backup")
 */

var SHEETS = {
  Employees: ["id", "name", "title", "gold", "plat", "beersClaimed", "packsClaimed", "mtgPacksClaimed"],
  Matches: ["id", "t", "date", "type", "winners", "losers", "winnerScore", "loserScore", "winnerNames", "loserNames"],
  Feed: ["t", "date", "message"],
  Pulls: ["id", "t", "date", "emp", "pulledBy", "game", "name", "setName", "rarity", "price", "cardId", "image", "imageLarge", "url"],
  MtgGames: ["id", "t", "date", "format", "winner", "winnerName", "how", "playerNames", "players"]
};
// Columns stored as plain text so ids, names and scores are never turned into numbers, dates or formulas.
var TEXT_COLS = {
  Employees: ["id", "name", "title"],
  Matches: ["id", "date", "type", "winners", "losers", "winnerScore", "loserScore", "winnerNames", "loserNames"],
  Feed: ["date", "message"],
  Pulls: ["id", "date", "emp", "pulledBy", "game", "name", "setName", "rarity", "cardId", "image", "imageLarge", "url"],
  MtgGames: ["id", "date", "format", "winner", "winnerName", "how", "playerNames", "players"]
};

/** Run this once from the Apps Script editor to create the tabs. */
function setup() {
  Object.keys(SHEETS).forEach(sheet_);
  var first = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Sheet1");
  if (first && SpreadsheetApp.getActiveSpreadsheet().getSheets().length > 1 && first.getLastRow() === 0) {
    SpreadsheetApp.getActiveSpreadsheet().deleteSheet(first);
  }
}

function doGet() {
  return json_({ state: loadState_() });
}

function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ error: "bad request" }); }

  var pass = PropertiesService.getScriptProperties().getProperty("PASSCODE");
  if (pass && String(body.key || "") !== pass) return json_({ error: "passcode" });

  // Wiping or replacing everything needs the separate admin passcode (asked for every time, never remembered).
  var admin = PropertiesService.getScriptProperties().getProperty("ADMIN_PASSCODE");
  if (body.action && body.action.op === "replace" && admin && String(body.adminKey || "") !== admin) {
    return json_({ error: "admin" });
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000); // one change at a time, so simultaneous clicks don't clobber each other
    var state = loadState_();
    applyOp(state, body.action);
    saveState_(state);
    return json_({ state: state });
  } catch (err) {
    return json_({ error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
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

function loadState_() {
  var employees = readSheet_("Employees").map(function (r) {
    return { id: String(r.id), name: String(r.name), title: String(r.title || ""),
      gold: Number(r.gold) || 0, plat: Number(r.plat) || 0,
      beersClaimed: Number(r.beersClaimed) || 0, packsClaimed: Number(r.packsClaimed) || 0,
      mtgPacksClaimed: Number(r.mtgPacksClaimed) || 0 };
  });
  var matches = readSheet_("Matches").map(function (r) {
    return normMatch({ id: String(r.id), t: Number(r.t) || 0, type: String(r.type || ""),
      w: String(r.winners), l: String(r.losers), ws: String(r.winnerScore), ls: String(r.loserScore) });
  });
  var feed = readSheet_("Feed").map(function (r) { return { t: Number(r.t) || 0, msg: String(r.message) }; });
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
  return { employees: employees, matches: matches, feed: feed, pulls: pulls, mtgGames: mtgGames };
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
  writeSheet_("Feed", s.feed.map(function (f) { return { t: f.t, date: fmt(f.t), message: f.msg }; }));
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
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ===== Shared update logic (identical copy in index.html and google-apps-script/Code.gs) =====
// Every change is sent as a small "op" so two people clicking at once don't overwrite each other.
var GOLD_PER_BEER = 3;
var GOLD_PER_PLAT = 10; // gold stars traded for 1 platinum star

function normMatch(m) {
  if (!Array.isArray(m.w)) m.w = String(m.w || "").split(",").filter(Boolean);
  if (!Array.isArray(m.l)) m.l = String(m.l || "").split(",").filter(Boolean);
  if (!m.type) m.type = m.w.length > 1 ? "doubles" : "singles";
  return m;
}

function applyOp(s, op) {
  if (!op || typeof op !== "object") return s;
  if (!s.pulls) s.pulls = [];
  if (!s.mtgGames) s.mtgGames = [];
  var str = function (v, n) { return String(v == null ? "" : v).slice(0, n); };
  var num = function (v) { return Math.max(0, Math.floor(Number(v) || 0)); };
  var find = function (id) { return s.employees.find(function (e) { return e.id === id; }); };
  var cleanEmp = function (e) {
    return { id: str(e.id, 20), name: str(e.name, 40), title: str(e.title, 60),
      gold: num(e.gold), plat: num(e.plat), beersClaimed: num(e.beersClaimed), packsClaimed: num(e.packsClaimed),
      mtgPacksClaimed: num(e.mtgPacksClaimed) };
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
      if (e.id && e.name && !find(String(e.id))) s.employees.push(cleanEmp({ id: e.id, name: e.name, title: e.title }));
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
      if (e && e.gold >= GOLD_PER_BEER) { e.gold -= GOLD_PER_BEER; e.beersClaimed++; }
      break;
    case "redeemPack":
      e = find(op.id);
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
      if (e && String(op.name || "").trim()) { e.name = str(String(op.name).trim(), 40); e.title = str(String(op.title || "").trim(), 60); }
      break;
    case "tradeGold":
      e = find(op.id);
      if (e && e.gold >= GOLD_PER_PLAT) { e.gold -= GOLD_PER_PLAT; e.plat++; }
      break;
    case "addPull": {
      var p = cleanPull(op.pull);
      if (p && !s.pulls.some(function (x) { return x.id === p.id; })) s.pulls.push(p);
      if (s.pulls.length > 1000) s.pulls = s.pulls.slice(-1000);
      break;
    }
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
        s.feed = (n.feed || []).slice(0, 200).map(function (f) { return { t: Number(f.t) || Date.now(), msg: str(f.msg, 300) }; });
        s.pulls = (n.pulls || []).map(cleanPull).filter(Boolean);
        s.mtgGames = (n.mtgGames || []).map(cleanGame).filter(Boolean);
      }
      break;
    }
  }
  (Array.isArray(op.logs) ? op.logs : []).slice(0, 5).forEach(function (f) {
    s.feed.unshift({ t: Number(f.t) || Date.now(), msg: str(f.msg, 300) });
  });
  s.feed = s.feed.slice(0, 200);
  return s;
}
