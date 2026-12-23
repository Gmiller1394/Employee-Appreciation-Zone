// The site's rules. index.js loads them with makeServer(...) (see the notes at the top of the function).
export function makeServer(G) {
  const { DB, PROPS, CACHE, LOCK, TZ, Utilities } = G;
  // Employee Appreciation Zone: the server's rules (logins, stars, games, chat, anti-cheat).
  //
  // index.js runs this inside the site's one Durable Object and hands it:
  //   DB     the board's tables (rows(tab), sync(tab, rows), append(tab, row), prune(tab, col, before))
  //   PROPS  single saved values, each kind in its own table (logins, sessions, achievements, Hot Take, daily games)
  //   CACHE  short-lived values in memory (login lockouts, round tickets, who's online); a few also survive a nap
  //   LOCK   kept from the Google days; the Durable Object already runs one request at a time, so it never waits
  //   TZ     the office's time zone, and Utilities: dates, ids and hashes
  //
  // Logins: everyone signs in with their name (as shown on the board) and a personal PIN.
  // PINs are stored only as slow salted hashes (PBKDF2), never as typed.

  var SHEETS = {
    Employees: ["id", "name", "title", "gold", "plat", "beersClaimed", "packsClaimed", "mtgPacksClaimed", "avatar", "birthday", "started", "manager"],
    Matches: ["id", "t", "date", "type", "winners", "losers", "winnerScore", "loserScore", "winnerNames", "loserNames"],
    Feed: ["t", "date", "message", "by"],
    Pulls: ["id", "t", "date", "emp", "pulledBy", "game", "name", "setName", "rarity", "price", "cardId", "image", "imageLarge", "url", "edition", "virtual"],
    MtgGames: ["id", "t", "date", "format", "winner", "winnerName", "how", "playerNames", "players"],
    Games: ["id", "type", "status", "created", "updated", "date", "playerA", "playerB", "names", "winner", "stake", "paid", "state"],
    Settings: ["key", "value"],
    Chat: ["id", "t", "date", "from", "fromName", "to", "toName", "text", "readAt", "reactions"],
    Scores: ["id", "t", "date", "day", "game", "emp", "name", "score", "detail"],
    Traffic: ["t", "date", "type", "who", "name", "device"],
    Inbox: ["id", "t", "date", "kind", "from", "fromName", "text", "where", "device", "status"]
  };
  // Columns stored as plain text so ids, names and scores are never turned into numbers, dates or formulas.
  var TEXT_COLS = {
    Employees: ["id", "name", "title", "avatar", "birthday", "started"],
    Matches: ["id", "date", "type", "winners", "losers", "winnerScore", "loserScore", "winnerNames", "loserNames"],
    Feed: ["date", "message", "by"],
    Pulls: ["id", "date", "emp", "pulledBy", "game", "name", "setName", "rarity", "cardId", "image", "imageLarge", "url", "edition"],
    MtgGames: ["id", "date", "format", "winner", "winnerName", "how", "playerNames", "players"],
    Games: ["id", "type", "status", "date", "playerA", "playerB", "names", "winner", "stake", "paid", "state"],
    Settings: ["key", "value"],
    Chat: ["id", "date", "from", "fromName", "to", "toName", "text", "reactions"],
    Scores: ["id", "date", "day", "game", "emp", "name", "detail"],
    Traffic: ["date", "type", "who", "name", "device"],
    Inbox: ["id", "date", "kind", "from", "fromName", "text", "where", "device", "status"]
  };

  // Bump this together with SCRIPT_VERSION in index.html. The page warns admins when they don't match.
  var SCRIPT_VERSION = "2026-12-23-mines";

  var SESSION_DAYS = 30;
  var CACHE_SECONDS = 21600; // how long short-lived values like a cached account last (6 hours)
  var ONLINE_SECONDS = 70;   // someone counts as online if their page checked in this recently
  var MAX_FAILS = 5;         // wrong PINs allowed before that login is paused
  var LOCK_MINUTES = 5;


  // The board is private: nothing is readable without logging in.
  function doGet() {
    // Opening the script URL in a browser shows which version is live (no board data).
    return json_({ error: "login", version: SCRIPT_VERSION });
  }

  function doPost(e) {
    var body;
    try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ error: "bad request" }); }
    try {
      if (body.type === "login") {
        try { plantMourn_(); } catch (pe) {} // 🪴 a plant is waiting (or mourned) before the board goes out
        try { staplerCheck_(); } catch (se) {} // 🔴 and the stapler is on somebody's desk
        var res = login_(body); trafficLogin_(body, res);
        if (res.token && res.me) { res.away = seenGet_(res.me.id); seenTouch_(res.me.id); checkIn_(res.me.id); } // ✨ while you were away + 🔥 streak
        return json_(res);
      }
      if (body.type === "logout") {
        var out = session_(body.token);
        endSession_(body.token);
        if (out) logTraffic_("logout", out.who, body.device);
        return json_({ ok: true });
      }
      // The login page pings this while you type, so Google is awake and the board is cached by the time you press Clock in.
      // It returns nothing from the board.
      if (body.type === "warm") {
        var ws = loadState_(true); loadGames_(true); loadChat_(true); loadScores_(true);
        return json_({ ok: true, theme: ws.settings.theme || "default", lead: ws.settings.lead }); // the login screen wears the site's theme
      }

      var me = session_(body.token);
      if (!me) return json_({ error: "login" });
      switch (body.type) {
        case "sync":
          if (body.visit) logVisit_(me, body.device); // first refresh after the page opens = one visit
          weeklyChamps_();
          var away = body.away ? seenGet_(me.who) : null;
          seenTouch_(me.who); checkIn_(me.who); hotAnnounce_(); // 🔥 after 5:00 PM the first refresh posts the Hot Take results
          staplerCheck_(); // 🔴 puts the stapler on someone's desk, and hands out last month's Milton Award
          plantMourn_(); // 🪴 pots the first plant; 🪦 if it died of neglect, the first refresh after that posts the news
          var out = reply_(me, loadState_(true));
          if (body.away) out.away = away;
          return json_(out);
        case "setPin": return json_(setPin_(me, body));
        case "op": return json_(op_(me, body.action));
        case "admin": return json_(admin_(me, body));
        case "games": return json_(games_(me, body));
        case "chat": return json_(chat_(me, body));
        case "solo": return json_(solo_(me, body));
        case "hi5": return json_(hi5_(me, body));
        case "inbox": return json_(inbox_(me, body));
        case "achv": return json_(achv_(me, body));
        case "year": return json_(year_(me, body));
        case "hot": return json_(hot_(me, body));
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
    if ((action.op === "replace" || action.op === "removeEmployee" || action.op === "reset") && !me.admin) return { error: "forbidden" };

    var lock = LOCK;
    lock.waitLock(20000); HOLDING_LOCK_ = true; // one change at a time, so simultaneous clicks don't clobber each other
    try {
      var state = loadState_();
      var name = displayName_(me, state);
      if (!name) return { error: "busy" };
      // The server, not the page, decides who did it.
      action.logs = (Array.isArray(action.logs) ? action.logs : []).map(function (l) {
        return { t: l && l.t, msg: l && l.msg, by: name };
      });
      if (action.op === "foundEgg") action.who = me.who;
      if (action.op === "addShout") { action.from = me.who; if (action.shout) action.shout.t = Date.now(); }
      if (action.op === "betPlace") action.who = me.who; // you can only bet your own stars
      if (action.op === "betOpen") action.by = me.who;
      if (action.op === "fixAsk") action.by = me.who;                              // 🖊️ score-fix requests:
      if (action.op === "fixOk" || action.op === "fixNo") action.who = me.who;     //    signed by whoever is logged in
      // 📦 The server rolls every digital pack, so nobody can pick their own cards from the browser.
      if (action.op === "mouse") action.t = Date.now();
      if (action.op === "plantWater" || action.op === "plantNew") { action.t = Date.now(); action.who = me.who; } // 🪴 your own watering can
      if (action.op === "staplerSteal" || action.op === "staplerLock") { action.t = Date.now(); action.who = me.who; action.day = dayKey_(Date.now()); }
      if (action.op === "deskBuy" || action.op === "deskMove") { action.t = Date.now(); action.id = me.who; } // 🖥️ your own desk only
      if (action.op === "postNews") { action.t = Date.now(); action.nid = "n" + action.t; } // 📣 the server dates each announcement
      if (action.op === "staplerSteal") action.roll = Math.random(); // 🔴 the server decides who gets away with it
      if (action.op === "redeemBeer") action.spin = { id: "bs" + Utilities.getUuid().replace(/-/g, "").slice(0, 10), seed: Math.floor(Math.random() * 4294967296), t: Date.now() };
      if (action.op === "pickRip") action.seed = Math.floor(Math.random() * 4294967296);
      if (action.op === "redeemPack") action.rip = { id: "rp" + Utilities.getUuid().replace(/-/g, "").slice(0, 10), seed: Math.floor(Math.random() * 4294967296), t: Date.now() };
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
      if (action.op === "reset") resetExtras_(action.parts, state);
      if (action.op === "removeEmployee") { PROPS.deleteProperty("acct_" + action.id); CACHE.remove("acctc_" + action.id); }
      return reply_(me, state);
    } finally {
      HOLDING_LOCK_ = false;
      lock.releaseLock();
    }
  }

  // Parts of a reset that live outside the board: arcade games and solo-game scores.
  function resetExtras_(parts, state) {
    parts = Array.isArray(parts) ? parts : [];
    if (parts.indexOf("arcade") >= 0) saveGames_([], state.employees);
    if (parts.indexOf("solo") >= 0) {
      saveScores_([], state.employees);
      // Today's Daily Word can't be replayed, but streaks and totals start over.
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
      case "setPromo":
        return me.admin ? "" : "Only an admin can change the sticky note.";
      case "setEotm":
        return me.admin ? "" : "Only an admin can show or hide the Employee of the Month plaque.";
      case "setBeerNames":
        return me.admin ? "" : "Only the admin can change the beer list.";
      case "setPacksOn": case "setRouletteOn": case "setPullRule": case "purgeBulk":
        return me.admin ? "" : "Only the admin can change site features.";
      case "mouse":
        return action.id === self ? "" : "Catch your own mice.";
      case "staplerSteal": case "staplerLock":
        if (!staplerOn(state)) return "The stapler heist is turned off.";
        return state.employees.some(function (e) { return e.id === self; }) ? "" : "Log in as yourself to go after the stapler.";
      case "deskBuy": case "deskMove": { // 🖥️ your own desk, with your own stars
        var dme = state.employees.filter(function (e) { return e.id === self; })[0], di = deskNow(state, action.item);
        if (!dme) return "Log in as yourself to decorate a desk.";
        if (action.op === "deskMove") {
          var show = String(action.item);
          if (action.away || !/^(card|beer):/.test(show)) return "";
          if (!deskShow(state, self, show)) return show.indexOf("card:") === 0 ? "You can only show off cards you pulled yourself." : "That beer isn't on your Beer Wall yet. Drink responsibly, then try again.";
          return deskShown(state, self).indexOf(show) >= 0 || deskShown(state, self).length < DESK_SHOW_MAX ? "" : "The desk is at its weight limit (" + DESK_SHOW_MAX + " cards and beers). Put something away first.";
        }
        if (!di) return "The catalog doesn't carry that.";
        if (deskOf(state, self).own[action.item]) return "You already have one of those. One is plenty.";
        if (action.cost !== undefined && (Number(action.cost) !== di.cost || action.cur !== di.cur)) return "The price of that just changed. Accounting does this. Take another look first.";
        return dme[di.cur] >= di.cost ? "" : "Your card was declined. You need more stars.";
      }
      case "setDeskPrices":
        return me.admin ? "" : "Only the admin can change prices.";
      case "postNews":
        return me.admin ? "" : "Only the admin can send announcements. Nice try, though.";
      case "setStaplerOn": case "setReviewOn": case "setReviewDates":
        return me.admin ? "" : "Only the admin can change site features.";
      case "plantWater": case "plantNew":
        return state.employees.some(function (e) { return e.id === self; }) ? "" : "Log in as yourself to look after the plant.";
      case "plantName":
        return me.admin ? "" : "Only the admin can rename the plant.";
      case "setGameCap":
        return me.stars ? "" : "Only the admin or a manager can change the game star limit.";
      case "setGamesOff":
        return me.admin ? "" : "Only the admin can turn games on and off.";
      case "setAway":
        return me.admin ? "" : "Only the admin can turn the While you were away card on or off.";
      case "setBets":
        return me.admin ? "" : "Only the admin can turn ping pong betting on or off.";
      case "betOpen":
        return state.settings.betsOff ? "Ping pong betting is turned off." : "";
      case "betPlace": {
        if (me.admin) return "The admin login can't bet. It has no stars to lose!";
        if (state.settings.betsOff) return "Ping pong betting is turned off.";
        var bq = (state.settings.bets || []).filter(function (x) { return x.id === String(action.id); })[0];
        var bme = state.employees.filter(function (x) { return x.id === self; })[0], bn = Math.floor(Number(action.n) || 0);
        if (!bq || bq.status !== "open") return "Betting on that match is closed.";
        if (bq.wagers.some(function (w) { return w.who === self; })) return "You already have a bet on this match.";
        if ((self === bq.a && action.side !== "a") || (self === bq.b && action.side !== "b")) return "Nice try. Players can only bet on themselves.";
        if (!(bn >= 1 && bn <= 3)) return "Bets are 1 to 3 gold stars.";
        if (!bme || bme.gold < bn) return "You don't have that many gold stars to bet.";
        return "";
      }
      case "betLock": case "betSettle": case "betCancel": {
        var bx = (state.settings.bets || []).filter(function (x) { return x.id === String(action.id); })[0];
        if (!bx) return "That bet doesn't exist anymore.";
        if (me.admin || me.stars || self === bx.a || self === bx.b) return "";
        if (action.op === "betCancel" && self === bx.by && !bx.wagers.length) return ""; // you opened it and nobody has bet yet
        return "Only the two players, a manager or the admin can do that.";
      }
      case "setStarRule":
        return me.admin ? "" : "Only an admin can change who gives out stars.";
      case "setAvatar":
        return me.admin || action.id === self ? "" : "You can only change your own photo.";
      case "editEmployee":
        return me.admin || action.id === self ? "" : "You can only edit your own name and title.";
      case "setManager":
        if (me.admin) { // the admin can badge any manager, and take anyone's badge off
          if (!action.on) return "";
          var ta = account_(String(action.id)) || {};
          return (ta.stars !== undefined ? ta.stars : ta.admin) ? "" : "Only managers can wear the manager badge. Tick \u201cmanager\u201d for them in \ud83d\udd11 Logins & PINs first.";
        }
        if (action.id !== self) return "You can only change your own badge.";
        return action.on && !me.stars ? "Only managers can wear the manager badge." : "";
      case "adjust":
        if (!me.stars) return "Only managers can give or take away stars.";
        return action.id === self ? "You can't add or remove your own stars. Someone else has to do it." : "";
      case "redeemBeer":
      case "redeemPack":
      case "tradeGold":
        return me.admin || action.id === self ? "" : "You can only claim your own rewards.";
      case "addPull":
        if (!me.admin && !(action.pull && action.pull.emp === self)) return "You can only log your own pulls.";
        if (!me.admin && pullRuleOn(state) && !pullWorthy(action.pull)) return "🚫 That card is bulk. The Pull Wall only takes rares, mythics, or cards worth $1 or more.";
        return "";
      case "pickRip":
      case "ripPack": {
        var rip = ((state.settings && state.settings.rips) || []).filter(function (x) { return x.id === String(action.id); })[0];
        return !rip || me.admin || rip.emp === self ? "" : "You can only open your own packs.";
      }
      case "deletePull": {
        var p = (state.pulls || []).filter(function (x) { return x.id === action.id; })[0];
        return !p || me.admin || p.emp === self ? "" : "You can only remove your own pulls.";
      }
      case "deleteMatch":
      case "editMatch": // 🏓 managers and the admin can fix or remove ping pong scores
        return me.admin || me.stars ? "" : "Only managers or the admin can change ping pong scores. Players can ask everyone in the game to sign off instead.";
      case "fixAsk": case "fixOk": case "fixNo": { // 🖊️ players ask; every player in the game signs off
        var fx = action.op === "fixAsk" ? null : ((state.settings && state.settings.fixes) || []).filter(function (f) { return f.id === String(action.id); })[0];
        if (action.op !== "fixAsk" && !fx) return "That request was already settled.";
        var fmid = fx ? fx.match : String((action.fix || {}).match), fmtg = fx ? !!fx.mtg : !!(action.fix || {}).mtg;
        var fmatch = ((fmtg ? state.mtgGames : state.matches) || []).filter(function (m) { return m.id === fmid; })[0];
        if (!fmatch) return action.op === "fixNo" ? "" : "That game isn't on the board anymore.";
        var fplayers = fmtg ? fmatch.players.map(function (p) { return p.id; }) : normMatch(Object.assign({}, fmatch)).w.concat(normMatch(Object.assign({}, fmatch)).l);
        if (fplayers.indexOf(self) >= 0) return "";
        if (action.op === "fixNo" && (me.admin || me.stars)) return ""; // a manager can clear a request
        return "Only the players in that game can do that.";
      }
      case "deleteMtgGame":
      case "editMtgGame": // 🧙 managers and the admin can fix or remove Magic games
        return me.admin || me.stars ? "" : "Only managers or the admin can change Magic games. Players can ask everyone in the game to sign off instead.";
      case "addShout": {
        if (action.shout && action.shout.to === self) return "You can't shout yourself out. Nice try.";
        var since = new Date(); since.setHours(0, 0, 0, 0);
        var today = (state.settings.shouts || []).filter(function (x) { return x.from === self && x.t >= since.getTime(); }).length;
        return today >= 10 ? "That's 10 shout-outs today. Save some kindness for tomorrow." : "";
      }
      case "deleteShout": {
        var x = (state.settings.shouts || []).filter(function (y) { return y.id === action.id; })[0];
        return !x || me.admin || x.from === self ? "" : "You can only delete your own shout-outs.";
      }
      case "starShout": {
        var y = (state.settings.shouts || []).filter(function (z) { return z.id === action.id; })[0];
        if (!me.stars) return "Only managers can turn a shout-out into a gold star.";
        return y && y.to === self ? "You can't give yourself a star." : "";
      }
    }
    return "";
  }

  // ---------- Logins & sessions ----------
  function login_(body) {
    var name = cleanName(body.name).toLowerCase(), pin = String(body.pin || "");
    if (!name || !pin) return { error: "badlogin" };
    var cache = CACHE, props = PROPS;
    var state = loadState_(true), who, acct;
    if (name === "admin") {
      who = "admin";
    } else {
      var matches = state.employees.filter(function (e) { return cleanName(e.name).toLowerCase() === name; });
      if (matches.length > 1) return { error: "dupename" };
      var emp = matches[0];
      if (!emp) return { error: "noname" }; // nobody by that name: the page jokes about them not working here
      who = emp.id;
    }

    var failKey = "fail_" + who, fails = Number(cache.get(failKey) || 0);
    if (fails >= MAX_FAILS) return { error: "locked", minutes: LOCK_MINUTES };
    var ok;
    if (who === "admin") {
      var ap = props.getProperty("ADMIN_PASSCODE");
      ok = !!ap && sameText_(pin, ap);
      acct = { admin: true };
    } else {
      acct = account_(who);
      ok = pinMatches_(acct, pin);
      if (ok && acct.alg !== PIN_ALG && Utilities.pbkdf2) setPinHash_(acct, pin); // an older-style PIN: upgraded quietly now that we know it
    }
    if (!ok) {
      cache.put(failKey, String(fails + 1), LOCK_MINUTES * 60);
      return { error: "badlogin" };
    }
    cache.remove(failKey);
    if (who !== "admin") { acct.lastLogin = Date.now(); saveAccount_(who, acct); }

    if (!cache.get("cleaned")) { cleanupSessions_(); pruneChat_(state); pruneTraffic_(); cache.put("cleaned", "1", 21600); } // tidy expired sessions a few times a day, not every login
    var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
    var sess = JSON.stringify({ who: who, exp: Date.now() + SESSION_DAYS * 864e5, v: acct.v || 0 });
    props.setProperty(sessKey_(token), sess); // only a fingerprint of the token is stored
    cache.put(sessKey_(token), sess, 21600);
    cache.put("seen_" + who, String(Date.now()), ONLINE_SECONDS * 2);
    var me = { who: who, admin: who === "admin", stars: starGiver_(who, acct), mustChange: !!acct.temp };
    var out = reply_(me, state);
    out.token = token;
    return out;
  }

  function session_(token) {
    token = String(token || "");
    if (!/^[a-f0-9]{40,80}$/i.test(token)) return null;
    var cache = CACHE, props = PROPS;
    var key = sessKey_(token), raw = cache.get(key) || props.getProperty(key);
    if (!raw) return null;
    var s = JSON.parse(raw);
    if (s.exp < Date.now()) { endSession_(token); return null; }
    var acct = s.who === "admin" ? { admin: true } : account_(s.who);
    // Removed employees, and anyone whose PIN the admin reset, are signed out everywhere.
    if (!acct || (s.who !== "admin" && (acct.v || 0) !== (s.v || 0))) { endSession_(token); return null; }
    cache.put(key, raw, 21600);
    cache.put("seen_" + s.who, String(Date.now()), ONLINE_SECONDS * 2); // "who's online"
    return { who: s.who, admin: s.who === "admin", stars: starGiver_(s.who, acct), mustChange: !!acct.temp };
  }
  // ⭐ Who can give out (and take away) stars: the admin login, and anyone the admin has made a manager.
  // (People who were marked "admin" before managers existed count as managers.)
  function starGiver_(who, acct) { return who === "admin" || !!(acct && (acct.stars || acct.admin)); }

  function endSession_(token) {
    token = String(token || "");
    if (!/^[a-f0-9]{40,80}$/i.test(token)) return;
    var props = PROPS, key = sessKey_(token);
    props.deleteProperty(key);
    CACHE.remove(key);
  }

  function cleanupSessions_() {
    var props = PROPS, all = props.getProperties(), now = Date.now();
    Object.keys(all).forEach(function (k) {
      if (k.indexOf("sess_") !== 0) return;
      try { if (JSON.parse(all[k]).exp < now) props.deleteProperty(k); } catch (e) { props.deleteProperty(k); }
    });
  }

  function setPin_(me, body) {
    if (me.who === "admin") return { error: "The admin password is the ADMIN_PASSCODE secret in Cloudflare (npx wrangler secret put ADMIN_PASSCODE)." };
    var pin = String(body.pin || "");
    if (pin.length < 4 || pin.length > 32) return { error: "Your PIN needs 4 to 32 characters." };
    var acct = account_(me.who) || {};
    if (!me.mustChange) {
      var cache = CACHE, failKey = "fail_" + me.who, fails = Number(cache.get(failKey) || 0);
      if (fails >= MAX_FAILS) return { error: "Too many wrong PINs. Try again in " + LOCK_MINUTES + " minutes." };
      if (!pinMatches_(acct, String(body.oldPin || ""))) {
        cache.put(failKey, String(fails + 1), LOCK_MINUTES * 60);
        return { error: "Your current PIN isn't right." };
      }
    }
    setPinHash_(acct, pin);
    acct.temp = false;
    saveAccount_(me.who, acct);
    return { ok: true };
  }

  // 💾 Everything the site knows, for moving to another server or keeping a backup.
  // Secrets (ADMIN_PASSCODE, WORD_SECRET) are never included: they stay where they are set.
  var EXPORT_SKIP_ = /^(ADMIN_PASSCODE|WORD_SECRET|PASSCODE$|db_version$|stamp_|sig_|sess_)/; // (sess_: who's logged in stays on the server; PASSCODE: a leftover from the Google days)
  function exportAll_() {
    var sheets = {};
    Object.keys(SHEETS).forEach(function (name) {
      var head = SHEETS[name];
      sheets[name] = [head].concat(DB.rows(name).map(function (o) { return head.map(function (h) { return o[h] == null ? "" : o[h]; }); }));
    });
    var all = PROPS.getProperties(), props = {};
    Object.keys(all).forEach(function (k) { if (!EXPORT_SKIP_.test(k)) props[k] = all[k]; });
    return { version: SCRIPT_VERSION, backup: { kind: "appreciation-zone-backup", made: Date.now(), version: SCRIPT_VERSION, sheets: sheets, props: props } };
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
      case "traffic":
        return { version: SCRIPT_VERSION, traffic: trafficReport_(state) };
      case "export": return exportAll_(); // 💾 a full backup: every tab, plus logins (PINs only as salted hashes)
      case "setTempPin": {
        if (!emp) return { error: "That person isn't on the board." };
        var pin = String(body.pin || "");
        if (pin.length < 4 || pin.length > 32) return { error: "Starting PINs need 4 to 32 characters." };
        var acct = account_(emp.id) || {};
        setPinHash_(acct, pin);
        acct.temp = true;                  // they must pick their own PIN at first login
        acct.v = (acct.v || 0) + 1;        // signs them out on every device
        saveAccount_(emp.id, acct);
        CACHE.remove("fail_" + emp.id);
        break;
      }
      case "setStars":
      case "setAdmin": { // (setAdmin: what older pages send)
        if (!emp) return { error: "That person isn't on the board." };
        var a = account_(emp.id) || {};
        a.stars = body.stars !== undefined ? !!body.stars : !!body.admin;
        delete a.admin;
        saveAccount_(emp.id, a);
        if (!a.stars && emp.manager) { // no longer a manager: the manager badge comes off too
          var mlock = LOCK;
          mlock.waitLock(20000); HOLDING_LOCK_ = true;
          try {
            state = loadState_();
            state.employees.forEach(function (x) { if (x.id === emp.id) x.manager = ""; });
            saveState_(state);
          } finally { HOLDING_LOCK_ = false; mlock.releaseLock(); }
        }
        break;
      }
      default:
        return { error: "bad request" };
    }
    var accounts = state.employees.map(function (e) {
      var x = account_(e.id) || {};
      return { id: e.id, status: x.hash ? (x.temp ? "temp" : "active") : "none", stars: !!(x.stars || x.admin), lastLogin: x.lastLogin || 0 };
    });
    return { accounts: accounts, online: online_(state, { admin: true }) };
  }

  // ---------- Helpers ----------
  function reply_(me, state) {
    var name = displayName_(me, state);
    if (!name) return { error: "busy" };
    var out = { version: SCRIPT_VERSION, state: state, online: online_(state, me), arcade: arcadeCounts_(me.who, loadGames_(true)), chat: chatUnread_(me.who),
      me: { id: me.who, name: name, admin: me.admin, stars: !!me.stars, mustChange: me.mustChange } };
    hi5Notes_(me.who, out);
    return out;
  }

  // ✨ When did this person last look at the site? (for "While you were away"). Kept in the fast cache,
  // and written to the script's properties at most every 5 minutes so it survives a quiet weekend.
  function seenGet_(who) {
    var c = CACHE.get("seenc_" + who);
    return Number(c || PROPS.getProperty("seen_" + who) || 0);
  }
  function seenTouch_(who) {
    var c = CACHE, now = Date.now();
    c.put("seenc_" + who, String(now), 21600);
    if (!c.get("seenw_" + who)) { PROPS.setProperty("seen_" + who, String(now)); c.put("seenw_" + who, "1", 300); }
  }

  // 🔥 Daily check-in streaks: one check-in per workday (Mon–Fri). Weekends don't count and don't break it.
  // A gold star at 5, 10, 25, 50 and 100 workdays in a row.
  var STREAK_BONUS = [5, 10, 25, 50, 100];
  function checkIn_(who) {
    if (!who || who === "admin") return;
    var c = CACHE, day = dayKey_(Date.now()), key = "chk_" + who + "_" + day;
    if (c.get(key)) { // already counted today (the usual case: no lock, no Sheet write)
      var fs = loadState_(true), rr = fs.settings && fs.settings.streaks && fs.settings.streaks[who];
      if (rr && rr.last === day) return;
      c.remove(key); // today's check-in went missing: count it again
    }
    var dow = Number(Utilities.formatDate(new Date(), TZ, "u")); // 1 = Monday … 7 = Sunday
    if (dow >= 6) { c.put(key, "1", 86400); return; }
    var lock = LOCK;
    if (!lock.tryLock(4000)) return; // busy: the next refresh will do it
    HOLDING_LOCK_ = true;
    try {
      var s = loadState_(), e = s.employees.filter(function (x) { return x.id === who; })[0];
      if (!e) return;
      var all = s.settings.streaks && typeof s.settings.streaks === "object" ? s.settings.streaks : {};
      var r = all[who] || { last: "", n: 0, best: 0 };
      if (r.last !== day) {
        var prev = dayShift_(day, dow === 1 ? -3 : -1); // Monday follows Friday
        r.n = r.last === prev ? r.n + 1 : 1; r.last = day; r.best = Math.max(r.best || 0, r.n);
        if (STREAK_BONUS.indexOf(r.n) >= 0) {
          e.gold++; tallyMonth(s, e.id, 1);
          s.feed.unshift({ t: Date.now(), by: "The Time Clock", msg: "🔥 " + e.name + " checked in " + r.n + " workdays in a row and earned a gold star ⭐!" });
        }
        all[who] = r; s.settings.streaks = all;
        saveState_(s);
      }
      c.put(key, "1", 86400);
    } finally { HOLDING_LOCK_ = false; lock.releaseLock(); }
  }

  // 📥 Suggestion Box and Bug Finder. Anyone logged in can send one; only the admin login can read them.
  // They live only on the Inbox tab (never in the board data every page downloads).
  var INBOX_PER_DAY = 10;
  function inbox_(me, body) {
    var cmd = String(body.cmd || "");
    if (cmd === "submit") {
      var kind = body.kind === "bug" ? "bug" : "idea";
      var text = String(body.text || "").replace(/\r/g, "").trim().slice(0, 1000);
      if (text.length < 3) return { error: "Write a little more first." };
      var c = CACHE, key = "inbox_" + me.who + "_" + dayKey_(Date.now()), n = Number(c.get(key) || 0);
      if (n >= INBOX_PER_DAY) return { error: "That's " + INBOX_PER_DAY + " for today. The admin's inbox needs a breather." };
      c.put(key, String(n + 1), 86400);
      var anon = kind === "idea" && body.anon === true; // anonymous suggestions: who sent it is never saved
      var state = loadState_(true), e = state.employees.filter(function (x) { return x.id === me.who; })[0];
      var name = anon ? "Anonymous" : me.who === "admin" ? "Admin" : e ? e.name : "?";
      var safe = function (v) { v = String(v || ""); return /^[=+\-@]/.test(v) ? "'" + v : v; }; // shown as text, never run as a formula
      var now = Date.now();
      DB.append("Inbox", { id: Utilities.getUuid().replace(/-/g, "").slice(0, 10), t: now,
        date: Utilities.formatDate(new Date(now), TZ, "yyyy-MM-dd HH:mm"), kind: kind, from: anon ? "" : me.who, fromName: safe(name), text: safe(text),
        where: safe(String(body.where || "").slice(0, 40)), device: DEVICES.indexOf(body.device) >= 0 ? body.device : "desktop", status: "new" });
      return { ok: true };
    }
    if (!me.admin) return { error: "forbidden" };
    if (cmd === "status" || cmd === "delete") {
      var lock = LOCK;
      lock.waitLock(10000);
      try {
        var rows = readSheet_("Inbox").filter(function (r) { return cmd !== "delete" || String(r.id) !== String(body.id); });
        if (cmd === "status") rows.forEach(function (r) { if (String(r.id) === String(body.id)) r.status = body.status === "done" ? "done" : "new"; });
        writeSheet_("Inbox", rows);
      } finally { lock.releaseLock(); }
    } else if (cmd !== "list") return { error: "bad request" };
    return { items: readSheet_("Inbox").map(function (r) {
      var plain = function (v) { return String(v || "").replace(/^'(?=[=+\-@])/, ""); }; // drop the formula guard
      return { id: String(r.id), t: Number(r.t) || 0, kind: String(r.kind), fromName: plain(r.fromName), text: plain(r.text),
        where: plain(r.where), device: String(r.device || ""), status: String(r.status || "new") };
    }).sort(function (a, b) { return b.t - a.t; }) };
  }

  // 🙌 High fives: both people tap each other's 🙌 within 15 seconds. Lives only in Google's cache.
  // 🔥 Hot Take of the Day: one a workday, everyone votes until 5:00 PM, then the results are announced.
  // [question, [options…]]. The admin and managers can also ask their own question for a day.
  var HOT_TAKES = [
    ["Is a hot dog a sandwich?", ["Yes, obviously", "No, it's a hot dog"]],
    ["Is cereal a soup?", ["Technically, yes", "Absolutely not"]],
    ["Pineapple on pizza?", ["Delicious", "A crime"]],
    ["Skyline or Gold Star?", ["Skyline", "Gold Star", "Neither, I'm not from here"]],
    ["Cincinnati chili: on spaghetti or on a coney?", ["3-way", "Coney", "Both, immediately"]],
    ["The correct way to hang toilet paper?", ["Over", "Under"]],
    ["Is a Pop-Tart a ravioli?", ["Yes", "No", "I need to lie down"]],
    ["Best day of the work week?", ["Monday", "Wednesday", "Thursday", "Friday"]],
    ["Reply-all to say thanks: okay or never?", ["Okay", "Never. Ever."]],
    ["Cameras on in video meetings?", ["Always", "Only if I have to", "I'm a black square"]],
    ["Microwaving fish at work?", ["Fine", "Fireable offense"]],
    ["The office thermostat should be…", ["Colder", "Warmer", "Don't touch it"]],
    ["Is water wet?", ["Yes", "No", "Water makes things wet"]],
    ["Hot dog bun: hinged on top or on the side?", ["Top", "Side"]],
    ["GIF is pronounced…", ["Hard G (gift)", "Soft G (jif)"]],
    ["Best office snack?", ["Donuts", "Pizza", "Chips", "Free fruit (lies)"]],
    ["Should meetings have a hard 25-minute limit?", ["Yes, please", "No, I love meetings"]],
    ["Morning person or night owl?", ["Morning person", "Night owl", "Neither, I'm always tired"]],
    ["Can you put ketchup on a hot dog?", ["Of course", "Only if you're five"]],
    ["Is a burrito a sandwich?", ["Yes", "No", "It's a wrap, which is its own thing"]],
    ["Best seat in a meeting room?", ["Near the door", "By the window", "Next to the snacks"]],
    ["Elevator: hold the door or let it close?", ["Hold it", "Let it close, I'm busy"]],
    ["Should the office have a nap pod?", ["Yes", "Absolutely yes"]],
    ["Leftovers in the office fridge: how long is too long?", ["One day", "One week", "When it moves"]],
    ["Stand-up meetings: do people actually stand?", ["Yes", "No, we all sit", "What's a stand-up?"]],
    ["Best way to end an email?", ["Thanks!", "Best,", "Cheers,", "No sign-off. Chaos."]],
    ["Is a taco a sandwich?", ["Yes", "No"]],
    ["Dogs or cats?", ["Dogs", "Cats", "Fish. Low maintenance."]],
    ["Should Friday be a half day?", ["Yes", "Yes, but I'd say it louder"]],
    ["Coffee or tea?", ["Coffee", "Tea", "Energy drinks", "Pure willpower"]],
    ["Is it okay to clip your nails at your desk?", ["Sure", "Never. Not once."]],
    ["Best pizza topping?", ["Pepperoni", "Sausage", "Mushroom", "Just cheese"]],
    ["Real Christmas tree or fake?", ["Real", "Fake"]],
    ["Which is worse?", ["A meeting that should've been an email", "An email that should've been a meeting"]],
    ["Should 'per my last email' be banned?", ["Yes", "No, it's my favorite weapon"]],
    ["Best Cincinnati sports team?", ["Bengals", "Reds", "FC Cincinnati", "UC / Xavier"]],
    ["Is a Hot Pocket a sandwich?", ["Yes", "No", "It's a calzone with a job"]],
    ["Do you sleep with socks on?", ["Yes", "No, that's chaos"]],
    ["Hot or cold pizza the next morning?", ["Reheated", "Cold, straight from the box"]],
    ["Toilet seat: down or up?", ["Down", "Up", "Lid down too"]],
    ["Best breakfast?", ["Goetta", "Bacon", "Pancakes", "Coffee counts as breakfast"]],
    ["Is it 'soda' or 'pop'?", ["Soda", "Pop", "Coke, all of it"]],
    ["Can you wear shorts to the office in winter?", ["Yes, if you're brave", "No"]],
    ["Should you clap when the plane lands?", ["Yes", "No"]],
    ["Best way to eat an Oreo?", ["Twist it", "Dunk it", "Just eat it"]],
    ["Is a hot dog better with mustard or ketchup?", ["Mustard", "Ketchup", "Both"]],
    ["Do you put milk or cereal in the bowl first?", ["Cereal first", "Milk first (seek help)"]],
    ["Should the office go to a four-day week?", ["Yes", "Five days is fine", "Seven days please"]],
    ["Is a pickle a cucumber?", ["Yes", "No, it's changed"]],
    ["Best place to work from?", ["The office", "Home", "A coffee shop", "The car in the parking lot"]],
    ["Ranch or blue cheese with wings?", ["Ranch", "Blue cheese", "No dip, I'm built different"]],
    ["Should 'circle back' be retired?", ["Yes", "Let's circle back on that"]],
    ["Is a Kit Kat a cookie or a candy bar?", ["Cookie", "Candy bar"]],
    ["Ice in your water?", ["Lots", "A little", "Room temperature, like a monster"]],
    ["Best holiday?", ["Thanksgiving", "Christmas", "Halloween", "Fourth of July"]],
    ["Spaces or tabs?", ["Spaces", "Tabs", "I don't know what this means"]],
    ["Should the office have a dress-like-your-boss day?", ["Yes", "Please no"]],
    ["Is it rude to eat at a video meeting?", ["Yes", "No, I'm hungry", "Only if you're crunchy"]],
    ["Best chip flavor?", ["Plain", "Sour cream and onion", "BBQ", "Salt and vinegar"]],
    ["Is a s'more a sandwich?", ["Yes", "No", "It's a dessert sandwich, so yes"]],
    ["Would you rather never have meetings or never answer email?", ["No meetings", "No email"]]
  ];
  var HOT_HOUR = 17; // voting closes and results come out at 5:00 PM (the server's time zone)
  function hotNow_() { // which day's hot take is showing, and whether voting is over
    var now = new Date(), tz = TZ, day = dayKey_(now.getTime());
    var dow = Number(Utilities.formatDate(now, tz, "u")), hr = Number(Utilities.formatDate(now, tz, "H")), min = Number(Utilities.formatDate(now, tz, "m"));
    if (dow >= 6) return { day: dayShift_(day, 5 - dow), closed: true, weekend: true, msLeft: 0 }; // weekends: Friday's results
    var left = hr >= HOT_HOUR ? 0 : ((HOT_HOUR - hr) * 60 - min) * 60000 - now.getSeconds() * 1000;
    return { day: day, closed: left <= 0, weekend: false, msLeft: Math.max(0, left) };
  }
  function hotNextDay_(day) { // the next workday
    var d = dayShift_(day, 1), p = d.split("-"), dow = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
    return dow === 6 ? dayShift_(d, 2) : dow === 0 ? dayShift_(d, 1) : d;
  }
  function hotQ_(day) { // that day's question: one someone asked, or the next one from HOT_TAKES
    var props = PROPS, c = props.getProperty("hotq_" + day);
    if (c) { try { var j = JSON.parse(c); if (j && j.q && j.o && j.o.length >= 2) return { q: String(j.q), o: j.o.map(String), by: String(j.by || ""), custom: true }; } catch (e) {} }
    var secret = props.getProperty("WORD_SECRET") || "", b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, secret + ":hot", Utilities.Charset.UTF_8);
    var h = ((b[0] & 255) << 8 | (b[1] & 255)), p = day.split("-"), n = Math.round(Date.UTC(+p[0], +p[1] - 1, +p[2]) / 864e5);
    var t = HOT_TAKES[(n * 37 + h) % HOT_TAKES.length];
    return { q: t[0], o: t[1], by: "", custom: false };
  }
  function hotVotes_(day) {
    var raw = PROPS.getProperty("hotv_" + day), v = {};
    try { v = JSON.parse(raw || "{}") || {}; } catch (e) {}
    return v;
  }
  function hotCounts_(Q, votes) {
    var counts = Q.o.map(function () { return 0; });
    Object.keys(votes).forEach(function (k) { var i = Number(votes[k]); if (i >= 0 && i < counts.length) counts[i]++; });
    return counts;
  }
  // 5:00 PM: the first request after voting closes posts the results to the feed (once a day)
  // 🔴 The stapler needs a desk: Facilities "finds" it on a random person's desk (at the start, or when its holder leaves).
  // 🏅 A new month: whoever held it the most hours last month wins the Milton Award.
  var MONTHS_ = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function staplerCheck_() {
    var cur = loadState_(true), mk = dayKey_(Date.now()).slice(0, 7);
    if (!staplerOn(cur) || !cur.employees.length) return;
    var S0 = cur.settings.stapler, has = function (st, id) { return st.employees.some(function (e) { return e.id === id; }); };
    if (S0 && S0.holder && has(cur, S0.holder) && S0.month === mk) return;
    var lock = LOCK;
    if (!lock.tryLock(4000)) return;
    HOLDING_LOCK_ = true;
    try {
      var s = loadState_(), S = s.settings.stapler && typeof s.settings.stapler === "object" ? s.settings.stapler : {}, now = Date.now();
      if (S.holder && has(s, S.holder) && S.month === mk) return;
      if (S.month && S.month !== mk) {
        S.hours = S.hours && typeof S.hours === "object" ? S.hours : {};
        if (S.holder) S.hours[S.holder] = (Number(S.hours[S.holder]) || 0) + Math.max(0, now - (Number(S.since) || now));
        S.since = now;
        var best = Object.keys(S.hours).filter(function (id) { return has(s, id); }).sort(function (a, b) { return S.hours[b] - S.hours[a]; })[0];
        if (best) {
          var w = s.employees.filter(function (e) { return e.id === best; })[0], hrs = Math.round(S.hours[best] / 36e5), mn = MONTHS_[Number(S.month.slice(5)) - 1] || S.month;
          S.champ = { month: S.month, who: best, h: hrs };
          s.feed.unshift({ t: now, by: "🔴 The Red Stapler", msg: "🏅 " + w.name + " wins the Milton Award for " + mn + ": they held the red stapler for " + hrs + " hour" + (hrs === 1 ? "" : "s") + "." });
        }
        S.hours = {};
      }
      S.month = mk;
      if (!S.holder || !has(s, S.holder)) {
        var lucky = s.employees[Math.floor(Math.random() * s.employees.length)];
        S.holder = lucky.id; S.since = now; S.locked = 0;
        s.feed.unshift({ t: now, by: "🔴 The Red Stapler", msg: "🔴 Facilities found a red stapler on " + lucky.name + "'s desk. Guard it with your life." });
      }
      s.settings.stapler = S;
      saveState_(s);
    } finally { HOLDING_LOCK_ = false; lock.releaseLock(); }
  }
  // 🪴 No plant yet: Facilities delivers one. 🪦 The plant died of thirst: record it and tell the feed (once).
  function plantMourn_() {
    var cur = loadState_(true).settings.plant;
    if (!cur) {
      var l0 = LOCK; if (!l0.tryLock(4000)) return;
      HOLDING_LOCK_ = true;
      try {
        var s0 = loadState_();
        if (s0.settings.plant) return;
        var t0 = Date.now();
        s0.settings.plant = { name: "Fernando", born: t0, watered: t0, by: "", planter: "", n: 0, recent: [], last: {}, past: [] };
        s0.feed.unshift({ t: t0, by: "🪴 The Office Plant", msg: "🪴 Facilities delivered an office plant named Fernando. It lives on the Stats page. Water it once in a while. Not too much." });
        saveState_(s0);
      } finally { HOLDING_LOCK_ = false; l0.releaseLock(); }
      return;
    }
    if (cur.dead || !plantDead(cur, Date.now())) return;
    var lock = LOCK;
    if (!lock.tryLock(4000)) return;
    HOLDING_LOCK_ = true;
    try {
      var s = loadState_(), P = s.settings.plant;
      if (!P || P.dead || !plantDead(P, Date.now())) return;
      P.dead = (Number(P.watered) || 0) + PLANT_DIES_H * 36e5; P.cause = "neglect";
      var last = s.employees.filter(function (e) { return e.id === P.by; })[0], days = Math.max(1, Math.round((P.dead - (Number(P.born) || P.dead)) / 864e5));
      s.feed.unshift({ t: Date.now(), by: "🪴 The Office Plant", msg: "🪦 " + P.name + " has died of thirst. It was " + days + " day" + (days === 1 ? "" : "s") + " old" +
        (last ? " and was last watered by " + last.name : "") + ". Thoughts and prayers. Somebody plant a new one." });
      saveState_(s);
    } finally { HOLDING_LOCK_ = false; lock.releaseLock(); }
  }
  function hotAnnounce_(H) {
    H = H || hotNow_();
    if (!H.closed) return;
    var props = PROPS, key = "hota_" + H.day;
    if (props.getProperty(key)) return;
    var lock = LOCK;
    if (!lock.tryLock(4000)) return; // busy: the next request will do it
    HOLDING_LOCK_ = true;
    try {
      if (props.getProperty(key)) return;
      props.setProperty(key, "1");
      var Q = hotQ_(H.day), counts = hotCounts_(Q, hotVotes_(H.day)), total = counts.reduce(function (a, b) { return a + b; }, 0);
      if (!total) return; // nobody voted: nothing to announce
      var order = counts.map(function (c, i) { return i; }).sort(function (a, b) { return counts[b] - counts[a]; });
      var pct = function (i) { return Math.round(counts[i] * 100 / total); };
      var top = order[0], tie = order.length > 1 && counts[order[1]] === counts[top];
      var msg = "🔥 Hot Take results: \u201c" + Q.q + "\u201d " + (tie
        ? "The office is split down the middle: " + order.filter(function (i) { return counts[i] === counts[top]; }).map(function (i) { return Q.o[i]; }).join(" vs. ") + ". Settle it in the break room."
        : "\u201c" + Q.o[top] + "\u201d wins with " + pct(top) + "% of " + total + " vote" + (total === 1 ? "" : "s") + "." + (pct(top) >= 80 ? " Practically unanimous." : pct(top) <= 55 ? " Too close for comfort." : ""));
      var s = loadState_();
      s.feed.unshift({ t: Date.now(), by: "🔥 Hot Take", msg: msg });
      saveState_(s);
      // tidy up votes and questions older than two months
      var old = dayShift_(H.day, -60);
      props.getKeys().forEach(function (k) { var m = /^hot[vaq]_(\d{4}-\d{2}-\d{2})$/.exec(k); if (m && m[1] < old) props.deleteProperty(k); });
    } finally { HOLDING_LOCK_ = false; lock.releaseLock(); }
  }
  function hot_(me, body) {
    var cmd = String(body.cmd || "get"), H = hotNow_(), props = PROPS;
    var canAsk = !!(me.admin || me.stars);
    if (cmd === "vote") {
      if (me.who === "admin") return { error: "Log in as yourself to vote." };
      if (H.closed) return { error: H.weekend ? "Voting's closed for the weekend. New hot take Monday!" : "Voting closed at 5:00 PM. The results are in!" };
      var Q = hotQ_(H.day), c = Math.floor(Number(body.choice));
      if (!(c >= 0 && c < Q.o.length)) return { error: "bad request" };
      var lockV = LOCK; lockV.tryLock(4000);
      try { var v = hotVotes_(H.day); v[me.who] = c; props.setProperty("hotv_" + H.day, JSON.stringify(v)); } finally { lockV.releaseLock(); }
    } else if (cmd === "ask") {
      if (!canAsk) return { error: "Only managers and the admin can ask the office a question." };
      var q = String(body.q || "").replace(/\s+/g, " ").trim().slice(0, 140);
      var o = (Array.isArray(body.o) ? body.o : []).map(function (x) { return String(x || "").replace(/\s+/g, " ").trim().slice(0, 60); }).filter(Boolean).slice(0, 4);
      if (q.length < 5) return { error: "Write a question first." };
      if (o.length < 2) return { error: "Give at least two answers to pick from." };
      var day = body.when === "today" && !H.closed ? H.day : hotNextDay_(H.weekend ? dayShift_(H.day, 1) : H.day);
      var name = me.admin ? "the admin" : ((loadState_(true).employees.filter(function (x) { return x.id === me.who; })[0] || {}).name || "a manager");
      props.setProperty("hotq_" + day, JSON.stringify({ q: q, o: o, by: name }));
      if (day === H.day) props.deleteProperty("hotv_" + H.day); // a new question today starts the votes over
      var out0 = hotView_(me, H, canAsk); out0.asked = day; return out0;
    } else if (cmd !== "get") return { error: "bad request" };
    hotAnnounce_(H);
    return hotView_(me, H, canAsk);
  }
  function hotView_(me, H, canAsk) {
    var Q = hotQ_(H.day), v = hotVotes_(H.day), n = Object.keys(v).length;
    var out = { version: SCRIPT_VERSION, day: H.day, q: Q.q, o: Q.o, by: Q.by, custom: Q.custom, closed: H.closed, weekend: H.weekend, msLeft: H.msLeft,
      n: n, mine: v[me.who] != null ? Number(v[me.who]) : null, canAsk: canAsk };
    if (H.closed) out.counts = hotCounts_(Q, v); // results stay secret until 5:00 PM, even from the admin
    if (canAsk) { var nx = hotNextDay_(H.weekend ? dayShift_(H.day, 1) : H.day), qn = PROPS.getProperty("hotq_" + nx); out.next = { day: nx, set: !!qn }; }
    return out;
  }

  // 🔔 Your achievements: every pop-up you've earned (badges, Easter eggs, shout-outs, birthdays), kept per person.
  // Only you can read your own list. Kept in Script Properties (no tab in the Sheet), newest first.
  var ACHV_KEEP = 30;
  function achv_(me, body) {
    var props = PROPS, key = "achv_" + me.who, list = [];
    try { list = JSON.parse(props.getProperty(key) || "[]"); } catch (e) {}
    if (!Array.isArray(list)) list = [];
    // One entry per achievement: a badge or egg found again (or popped on two devices) isn't listed twice.
    // Shout-outs differ by their message, and birthdays come once a year.
    var sigOf = function (x) {
      var k = (x.kicker || "") + "|" + x.title;
      if (x.kicker === "📣 You got a shout-out!") k += "|" + x.detail;
      if (x.kicker === "🎂 It's your day") k += "|" + new Date(Number(x.t) || 0).getFullYear();
      return k;
    };
    var seen = {}, kept = [];
    list.slice().reverse().forEach(function (x) { var k = sigOf(x); if (!seen[k]) { seen[k] = 1; kept.push(x); } }); // oldest wins
    kept.reverse();
    if (kept.length !== list.length) { list = kept; props.setProperty(key, JSON.stringify(list)); }
    if (body.cmd === "add") {
      var a = body.item || {}, s = function (v, n) { return String(v == null ? "" : v).slice(0, n); };
      var it = { t: Date.now(), title: s(a.title, 80), em: s(a.em, 8), group: s(a.group, 20), kicker: s(a.kicker, 60), detail: s(a.detail, 160) };
      if (!it.title) return { error: "bad request" };
      var sig = sigOf(it);
      if (!list.some(function (x) { return sigOf(x) === sig; })) {
        list.unshift(it); list = list.slice(0, ACHV_KEEP);
        props.setProperty(key, JSON.stringify(list));
      }
    }
    return { ok: true, items: list };
  }

  // ---------- 🎬 Year in Review ----------
  // Messages are deleted a day after they're read, so the yearly numbers are kept as plain counts: how many, to whom, and
  // which / emotes. Never the text.
  var TALLY_EMOTES = ["slap", "coffee", "dance", "cry", "fart", "point", "hug", "chicken", "burp", "chug"];
  function tallyGet_(who, y) {
    var t = null;
    try { t = JSON.parse(PROPS.getProperty("tally_" + who) || "null"); } catch (e) {}
    return t && t.y === y ? t : { y: y, since: Date.now(), n: 0, em: {}, to: {} };
  }
  function tally_(who, to, text, now) {
    var t = tallyGet_(who, Number(dayKey_(now).slice(0, 4))), m = /^\s*\/([a-z]+)\b/i.exec(String(text || "")), k = m ? m[1].toLowerCase() : "";
    t.n++; t.to[to] = (t.to[to] || 0) + 1;
    if (TALLY_EMOTES.indexOf(k) >= 0) t.em[k] = (t.em[k] || 0) + 1;
    PROPS.setProperty("tally_" + who, JSON.stringify(t));
  }
  // One person's private numbers for the year. Only ever sent to the person they're about.
  function year_(me, body) {
    if (me.who === "admin") return { error: "Log in as yourself to see your year." };
    var y = Number(body.y) || 0, now = Date.now(), who = me.who;
    if (y !== Number(dayKey_(now).slice(0, 4)) && y !== Number(dayKey_(now).slice(0, 4)) - 1) return { error: "bad request" };
    var inY = function (t) { return t && dayKey_(t).slice(0, 4) === String(y); };
    var arc = { w: 0, l: 0, d: 0, q: 0, nem: null }, lost = {};
    loadGames_(true).forEach(function (g) {
      var i = g.players.indexOf(who);
      if (g.status !== "done" || i < 0 || !inY(g.updated)) return;
      if (g.winner === "draw") arc.d++;
      else if (g.winner === who) arc.w++;
      else { arc.l++; lost[g.players[1 - i]] = (lost[g.players[1 - i]] || 0) + 1; }
      if (g.state && g.state.resigned === i) arc.q++;
    });
    Object.keys(lost).forEach(function (k) { if (!arc.nem || lost[k] > arc.nem[1]) arc.nem = [k, lost[k]]; });
    var solo = {};
    loadScores_().forEach(function (r) { // one row per game per day: that day's best
      if (r.emp !== who || !inY(r.t)) return;
      var x = solo[r.game] = solo[r.game] || { n: 0, best: 0 };
      x.n++; x.best = Math.max(x.best, r.score);
    });
    var visits = 0, days = {}, hours = {}, opened = 0;
    readSheet_("Traffic").forEach(function (r) {
      var t = Number(r.t) || 0, type = String(r.type);
      if (!inY(t)) return;
      if (!opened || t < opened) opened = t;
      if (String(r.who) !== who || (type !== "visit" && type !== "login")) return;
      visits++; days[dayKey_(t)] = 1;
      var h = Number(Utilities.formatDate(new Date(t), TZ, "yyyy-MM-dd HH:mm").slice(11, 13));
      hours[h] = (hours[h] || 0) + 1;
    });
    var hour = null;
    Object.keys(hours).forEach(function (h) { if (hour === null || hours[h] > hours[hour]) hour = Number(h); });
    var t = tallyGet_(who, y);
    return { version: SCRIPT_VERSION, arcade: arc, solo: solo, visits: visits, days: Object.keys(days).length, hour: hour, opened: opened, tally: { n: t.n, em: t.em, to: t.to, since: t.since } };
  }

  var HI5_SECONDS = 15;
  function hi5_(me, body) {
    var to = String(body.to || ""), c = CACHE;
    if (!to || to === me.who) return { error: "bad request" };
    if (c.get("hi5_" + to + "_" + me.who)) { // they already raised a hand for you
      c.removeAll(["hi5_" + to + "_" + me.who, "hi5ask_" + me.who]);
      c.put("hi5got_" + to, me.who, 120);
      return { matched: true };
    }
    c.put("hi5_" + me.who + "_" + to, "1", HI5_SECONDS);
    c.put("hi5ask_" + to, me.who, HI5_SECONDS);
    return { matched: false, seconds: HI5_SECONDS };
  }
  function hi5Notes_(who, out) { // pending "X wants a high five" and finished high fives, for the page
    var c = CACHE, got = c.get("hi5got_" + who), ask = c.get("hi5ask_" + who);
    if (got) { out.hi5got = got; c.remove("hi5got_" + who); }
    if (ask) out.hi5ask = ask;
  }

  function displayName_(me, state) {
    if (me.who === "admin") return "Admin";
    var e = state.employees.filter(function (x) { return x.id === me.who; })[0];
    return e ? e.name : "";
  }

  // The admin login is invisible: only the admin ever sees "admin" in the online list.
  function online_(state, me) {
    var ids = state.employees.map(function (e) { return e.id; }).concat(me && me.admin ? ["admin"] : []);
    var seen = CACHE.getAll(ids.map(function (id) { return "seen_" + id; }));
    var now = Date.now();
    return ids.filter(function (id) {
      var t = Number(seen["seen_" + id] || 0);
      return t && now - t < ONLINE_SECONDS * 1000;
    });
  }

  function account_(id) {
    var c = CACHE, raw = c.get("acctc_" + id);
    if (raw == null) { raw = PROPS.getProperty("acct_" + id) || ""; c.put("acctc_" + id, raw, 600); }
    return raw ? JSON.parse(raw) : null;
  }
  function saveAccount_(id, acct) {
    var raw = JSON.stringify(acct);
    PROPS.setProperty("acct_" + id, raw);
    CACHE.put("acctc_" + id, raw, 600);
  }

  // 🔐 PINs are stored as PBKDF2-SHA256 with 100,000 rounds and a fresh random salt (on Cloudflare).
  // That makes guessing PINs from a stolen copy of the data slow. Accounts saved before this used hash_ below;
  // they still work and are upgraded the next time that person logs in. (Google can't do PBKDF2, so there hash_ stays.)
  var PIN_ALG = "pbkdf2-sha256", PIN_ROUNDS = 100000;
  function setPinHash_(acct, pin) {
    acct.salt = Utilities.getUuid();
    if (Utilities.pbkdf2) { acct.alg = PIN_ALG; acct.rounds = PIN_ROUNDS; acct.hash = Utilities.pbkdf2(String(pin), acct.salt, PIN_ROUNDS); }
    else { delete acct.alg; delete acct.rounds; acct.hash = hash_(acct.salt, pin); }
  }
  function pinMatches_(acct, pin) {
    if (!acct || !acct.hash) return false;
    if (acct.alg === PIN_ALG) return !!Utilities.pbkdf2 && sameText_(Utilities.pbkdf2(String(pin), String(acct.salt), Number(acct.rounds) || PIN_ROUNDS), acct.hash);
    return sameText_(hash_(acct.salt, pin), acct.hash);
  }
  // Compares without stopping at the first difference, so timing doesn't hint at how close a guess was.
  function sameText_(a, b) {
    a = String(a); b = String(b);
    var d = a.length ^ b.length;
    for (var i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    return d === 0;
  }
  // 🔑 Logins are stored under a SHA-256 fingerprint of their token, so a copy of the data can't be used to log in.
  function sessKey_(token) {
    return "sess_" + Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, "sess:" + String(token), Utilities.Charset.UTF_8)
      .map(function (b) { return ("0" + ((b + 256) % 256).toString(16)).slice(-2); }).join("");
  }

  // The older PIN hash: salted, repeated SHA-256. Still used to check accounts saved before PBKDF2, and on Google.
  function hash_(salt, pin) {
    var h = String(salt) + ":" + String(pin);
    for (var i = 0; i < 300; i++) {
      h = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + salt, Utilities.Charset.UTF_8)
        .map(function (b) { return ("0" + ((b + 256) % 256).toString(16)).slice(-2); }).join("");
    }
    return h;
  }

  // ---------- Site traffic (admin only) ----------
  // One row per visit, login, failed login and clock out, in the Traffic tab. Kept for 90 days.
  var TRAFFIC_KEEP_DAYS = 90;
  var DEVICES = ["phone", "tablet", "desktop"];
  function logTraffic_(type, who, device, typedName) {
    try {
      var state = loadState_(true), e = state.employees.filter(function (x) { return x.id === who; })[0];
      var name = who === "admin" ? "Admin" : e ? e.name : String(typedName || "").slice(0, 40);
      if (/^[=+\-@]/.test(name)) name = "'" + name; // typed names are shown as text in the Sheet, never run as formulas
      var now = Date.now();
      DB.append("Traffic", { t: now, date: Utilities.formatDate(new Date(now), TZ, "yyyy-MM-dd HH:mm"),
        type: type, who: who || "", name: name, device: DEVICES.indexOf(device) >= 0 ? device : "desktop" });
    } catch (err) {} // traffic is nice to have; it never blocks a login
  }
  function trafficLogin_(body, res) {
    var device = body.device, typed = cleanName(body.name);
    if (res.token && res.me) {
      CACHE.put("visit_" + res.me.id, "1", 120); // a reload right after clocking in isn't another visit
      return logTraffic_("login", res.me.id, device);
    }
    if (res.error === "badlogin" || res.error === "locked" || res.error === "noname") {
      var who = "", key = typed.toLowerCase();
      if (key === "admin") who = "admin";
      else {
        var e = loadState_(true).employees.filter(function (x) { return cleanName(x.name).toLowerCase() === key; })[0];
        if (e) who = e.id;
      }
      logTraffic_(res.error === "noname" ? "unknown" : res.error === "locked" ? "locked" : "failed", who, device, typed);
    }
  }
  function logVisit_(me, device) {
    var cache = CACHE, key = "visit_" + me.who;
    if (cache.get(key)) return; // refreshing the page a few times in a row counts once
    cache.put(key, "1", 120);
    logTraffic_("visit", me.who, device);
  }
  function pruneTraffic_() {
    try { DB.prune("Traffic", "t", Date.now() - TRAFFIC_KEEP_DAYS * 864e5); } catch (err) {}
  }
  // The numbers behind the admin's traffic page: the last 30 days.
  function trafficReport_(state) {
    var tz = TZ, now = Date.now(), since = now - 30 * 864e5;
    var rows = readSheet_("Traffic").map(function (r) {
      return { t: Number(r.t) || 0, type: String(r.type), who: String(r.who), name: String(r.name).replace(/^'/, ""), device: String(r.device) };
    }).filter(function (r) { return r.t >= since; });
    var day = function (t) { return Utilities.formatDate(new Date(t), tz, "yyyy-MM-dd"); };
    var today = day(now), days = {}, hours = [], people = {}, devices = { phone: 0, tablet: 0, desktop: 0 };
    for (var h = 0; h < 24; h++) hours.push(0);
    for (var i = 29; i >= 0; i--) days[day(now - i * 864e5)] = { visits: 0, logins: 0, failed: 0, people: {} };
    rows.forEach(function (r) {
      var d = days[day(r.t)];
      var seen = r.type === "visit" || r.type === "login";
      if (d) {
        if (seen) { d.visits++; if (r.who && r.who !== "admin") d.people[r.who] = 1; } // people = employees, not the admin login
        if (r.type === "login") d.logins++;
        if (r.type === "failed" || r.type === "unknown" || r.type === "locked") d.failed++;
      }
      if (seen) {
        hours[Number(Utilities.formatDate(new Date(r.t), tz, "H")) || 0]++;
        if (devices[r.device] != null) devices[r.device]++;
        if (r.who) {
          var p = people[r.who] = people[r.who] || { id: r.who, name: r.name, visits: 0, last: 0 };
          p.visits++; p.last = Math.max(p.last, r.t); p.name = r.name || p.name;
        }
      }
    });
    var week = {};
    Object.keys(days).slice(-7).forEach(function (k) { Object.keys(days[k].people).forEach(function (w) { week[w] = 1; }); });
    var list = Object.keys(days).map(function (k) { var d = days[k]; return { day: k, visits: d.visits, logins: d.logins, failed: d.failed, people: Object.keys(d.people).length }; });
    return {
      tz: tz, today: today, days: list, hours: hours, devices: devices,
      week: { people: Object.keys(week).length, visits: list.slice(-7).reduce(function (a, d) { return a + d.visits; }, 0),
        failed: list.slice(-7).reduce(function (a, d) { return a + d.failed; }, 0) },
      staff: state.employees.length,
      top: Object.keys(people).map(function (k) { return people[k]; }).sort(function (a, b) { return b.visits - a.visits; }).slice(0, 10),
      recent: rows.slice(-40).reverse().map(function (r) { return { t: r.t, type: r.type, name: r.name, device: r.device }; })
    };
  }

  // ---------- Chat ----------
  // Direct messages between two people. A message is deleted 1 day after its reader opens it.
  // Unread messages wait up to 30 days. Note: whoever owns the Google Sheet can see the Chat tab.
  var CHAT_KEEP_READ_MS = 864e5;
  var CHAT_KEEP_UNREAD_DAYS = 30;
  var CHAT_MAX_LEN = 500;
  var CHAT_PER_MINUTE = 20;
  var CHAT_REACTIONS = ["👍", "👎", "❤️", "😂", "😮", "😢", "🔥", "🎉"]; // same list as REACTIONS in index.html

  function readChat_() {
    return readSheet_("Chat").map(function (r) {
      var rx = {};
      try { rx = JSON.parse(String(r.reactions || "{}")) || {}; } catch (e) {}
      return { id: String(r.id), t: Number(r.t) || 0, from: String(r.from), to: String(r.to), text: String(r.text), read: Number(r.readAt) || 0, rx: rx };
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
    var tz = TZ;
    var name = function (id) {
      if (id === "admin") return "Admin";
      var e = employees.filter(function (x) { return x.id === id; })[0];
      return e ? e.name : "?";
    };
    writeSheet_("Chat", msgs.map(function (m) {
      return { id: m.id, t: m.t, date: Utilities.formatDate(new Date(m.t), tz, "yyyy-MM-dd HH:mm"), from: m.from, fromName: name(m.from),
        to: m.to, toName: name(m.to), text: m.text, readAt: m.read || "", reactions: m.rx && Object.keys(m.rx).length ? JSON.stringify(m.rx) : "" };
    }));
    cachePut_("chat", msgs, newStamp_("chat"));
  }
  // Removes expired messages from the Sheet (runs a few times a day, at login).
  function pruneChat_(state) {
    var all = loadChat_(true);
    if (liveChat_(all).length === all.length) return;
    var lock = LOCK;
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
    if (cmd === "unread") { var u = { version: SCRIPT_VERSION, chat: chatUnread_(me.who) }; hi5Notes_(me.who, u); return u; }
    if (cmd === "threads") { // 💬 your conversations, newest first: who, their last message, how many unread
      var th = {};
      liveChat_(loadChat_(true)).forEach(function (m) {
        if (m.from !== me.who && m.to !== me.who) return;
        var other = m.from === me.who ? m.to : m.from, t = th[other] = th[other] || { with: other, unread: 0, n: 0, last: null };
        t.n++;
        if (m.to === me.who && !m.read) t.unread++;
        if (!t.last || m.t > t.last.t) t.last = { t: m.t, text: String(m.text).slice(0, 120), mine: m.from === me.who };
      });
      return { version: SCRIPT_VERSION, threads: Object.keys(th).map(function (k) { return th[k]; }).sort(function (a, b) { return b.last.t - a.last.t; }) };
    }
    if (cmd !== "list" && cmd !== "send" && cmd !== "react") return { error: "bad request" };

    var state = loadState_(true), other = String(body.with || "");
    var known = other === "admin" || state.employees.some(function (e) { return e.id === other; });
    if (!known || other === me.who) return { error: "That person isn't on the board." };

    var text = "";
    if (cmd === "send") {
      text = String(body.text || "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
      if (!text) return { error: "Type a message first." };
      if (text.length > CHAT_MAX_LEN) return { error: "Messages can be up to " + CHAT_MAX_LEN + " characters." };
      var cache = CACHE, rk = "chatrate_" + me.who, sent = Number(cache.get(rk) || 0);
      if (sent >= CHAT_PER_MINUTE) return { error: "Whoa, slow down! Try again in a minute." };
      cache.put(rk, String(sent + 1), 60);
    }

    // Opening a conversation marks their messages to you as read. Only write when something changes.
    var mine = function (m) { return m.from === other && m.to === me.who && !m.read; };
    var msgs = liveChat_(loadChat_(true));
    // 👍 Reactions: one per person per message, only in your own conversations. The same emoji again takes it back.
    var rxId = String(body.id || ""), rxEmoji = String(body.emoji || "");
    if (cmd === "react" && rxEmoji && CHAT_REACTIONS.indexOf(rxEmoji) < 0) return { error: "bad request" };
    var inConvo = function (m) { return (m.from === me.who && m.to === other) || (m.from === other && m.to === me.who); };
    if (cmd === "send" || cmd === "react" || msgs.some(mine)) {
      var lock = LOCK;
      lock.waitLock(20000); HOLDING_LOCK_ = true;
      try {
        msgs = loadChat_();
        var now = Date.now();
        msgs.forEach(function (m) { if (mine(m)) m.read = now; });
        if (cmd === "send") msgs.push({ id: Utilities.getUuid().replace(/-/g, "").slice(0, 12), t: now, from: me.who, to: other, text: text, read: 0, rx: {} });
        if (cmd === "react") msgs.forEach(function (m) {
          if (m.id !== rxId || !inConvo(m)) return;
          m.rx = m.rx || {};
          if (!rxEmoji || m.rx[me.who] === rxEmoji) delete m.rx[me.who]; else m.rx[me.who] = rxEmoji;
        });
        saveChat_(msgs, state.employees);
        if (cmd === "send") tally_(me.who, other, text, now);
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
    return { version: SCRIPT_VERSION, with: other, messages: convo, chat: unread, online: online_(state, me) };
  }

  // ---------- Solo games: Beer Catcher, Daily Word, Typing Race ----------
  // Scores live in the Scores tab: each person's best per game per day (Daily Word: one game a day).
  // 💣 Minesweeper (shared with the page): the server hands out a seed; mines are laid out from it after the first click,
  // never under or next to it. The server rebuilds the same board to check that a win really cleared every safe square.
  // 🎮 Every game the admin can turn on and off (shared with the page). Until the admin picks, the three old games stay off.
  var ALL_GAMES = ["catcher", "word", "dive", "typing", "mines", "snake", "whack", "dodger", "chess", "bs", "race", "ttt", "c4", "rps", "pp"];
  function gamesOffList(s) {
    var off = s && s.settings && s.settings.gamesOff;
    return Array.isArray(off) ? off : ["ttt", "c4", "rps"];
  }
  // 🎮 Limit on stars from games (arcade wins and weekly champs): per day and per week, 0 = no limit (shared with the page)
  function cleanCap(c) {
    c = c && typeof c === "object" ? c : {};
    var n = function (v) { v = Math.floor(Number(v) || 0); return v > 0 && v <= 50 ? v : 0; };
    return { day: n(c.day), week: n(c.week) };
  }
  // 👔 Manager badge styles (shared with the page)
  function mgrStyle(v) {
    v = String(v == null ? "" : v).toLowerCase();
    return v === "stamp" ? "stamp" : v === "lanyard" || v === "true" || v === "yes" ? "lanyard" : "";
  }
  // Pick a size and a difficulty. x = how much a win is worth next to the standard board (medium, normal = 1, the only one there used to be),
  // set from how many clicks each board takes, plus extra for the harder ones.
  var MINE_SIZES = { s: { name: "Small", cols: 9, rows: 9 }, m: { name: "Medium", cols: 12, rows: 12 },
    l: { name: "Large", cols: 16, rows: 16 }, h: { name: "Huge", cols: 30, rows: 16 } };
  var MINE_LEVELS = { e: { name: "Easy" }, n: { name: "Normal" }, h: { name: "Hard" }, x: { name: "Nightmare" } };
  var MINE_BOARDS = { // [mines, x]
    s: { e: [10, 0.2], n: [14, 0.35], h: [17, 0.6], x: [19, 0.9] },
    m: { e: [18, 0.65], n: [24, 1], h: [30, 1.6], x: [33, 2.2] },
    l: { e: [31, 1.1], n: [43, 1.8], h: [53, 3], x: [59, 4.2] },
    h: { e: [59, 2], n: [80, 3.5], h: [99, 5.5], x: [110, 8] }
  };
  function minesBoard(size, level) { // anything unknown (or an older page that doesn't send one) is the standard board
    var z = Object.prototype.hasOwnProperty.call(MINE_SIZES, size) ? size : "m", v = Object.prototype.hasOwnProperty.call(MINE_LEVELS, level) ? level : "n";
    var b = MINE_BOARDS[z][v];
    return { size: z, level: v, cols: MINE_SIZES[z].cols, rows: MINE_SIZES[z].rows, n: b[0], x: b[1], name: MINE_SIZES[z].name + " " + MINE_LEVELS[v].name };
  }
  function minesLayout(seed, first, board) {
    var a = seed >>> 0, rnd = function () { // mulberry32
      a = (a + 0x6D2B79F5) >>> 0; var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    var C = board.cols, R = board.rows, fr = Math.floor(first / C), fc = first % C, spots = [], mine = [];
    for (var i = 0; i < C * R; i++) {
      mine.push(false);
      if (Math.abs(Math.floor(i / C) - fr) > 1 || Math.abs(i % C - fc) > 1) spots.push(i);
    }
    for (var k = 0; k < board.n; k++) {
      var j = k + Math.floor(rnd() * (spots.length - k)), x = spots[j];
      spots[j] = spots[k]; spots[k] = x; mine[x] = true;
    }
    return mine;
  }
  var SOLO_GAMES = ["catcher", "word", "dive", "typing", "mines", "snake", "whack", "dodger"];
  // Points-per-second ceilings for the arcade-style games, so an edited score is turned away.
  var SOLO_RATE = { catcher: 8, snake: 3, whack: 7, dodger: 1.5 };
  var SOLO_KEEP_DAYS = 120;   // older daily scores are dropped, except everyone's all-time best

  function loadScores_(fast) { return cached_("scores", fast, readScores_); }
  function readScores_() {
    return readSheet_("Scores").map(function (r) {
      var d = {};
      try { d = JSON.parse(String(r.detail || "{}")); } catch (e) {}
      return { id: String(r.id), t: Number(r.t) || 0, day: String(r.day), game: String(r.game), emp: String(r.emp), score: Number(r.score) || 0, d: d };
    });
  }
  function saveScores_(rows, employees) {
    var tz = TZ;
    var name = function (id) { var e = employees.filter(function (x) { return x.id === id; })[0]; return e ? e.name : "?"; };
    writeSheet_("Scores", rows.map(function (r) {
      return { id: r.id, t: r.t, date: Utilities.formatDate(new Date(r.t), tz, "yyyy-MM-dd HH:mm"), day: r.day, game: r.game,
        emp: r.emp, name: name(r.emp), score: r.score, detail: JSON.stringify(r.d || {}) };
    }));
    cachePut_("scores", rows, newStamp_("scores"));
  }

  // Days are counted in the script's time zone (File → Project settings in Apps Script).
  function dayKey_(t) { return Utilities.formatDate(new Date(t), TZ, "yyyy-MM-dd"); }
  function dayShift_(key, n) { // "2026-12-13", -1 → "2026-12-12"
    var p = key.split("-");
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]) + n * 864e5).toISOString().slice(0, 10);
  }
  function weekStart_(key) { // the Monday of that week
    var p = key.split("-"), dow = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
    return dayShift_(key, -((dow + 6) % 7));
  }

  function solo_(me, body) {
    if (me.who === "admin") return { error: "Log in as yourself to play. The admin login can't join games." };
    if (me.mustChange) return { error: "mustChange" };
    var cmd = String(body.cmd || ""), game = String(body.game || "");
    var state = loadState_(true);
    var out = { version: SCRIPT_VERSION };
    if (cmd === "boards") { out.boards = soloBoards_(me.who, state.employees); return out; }
    if (SOLO_GAMES.indexOf(game) < 0) return { error: "Unknown game" };
    if (gamesOffList(state).indexOf(game) >= 0) return { error: "That game is turned off right now. Try another one!" };

    if (game === "dive") return dive_(me, body, state); // 🤿 Deep Dive
    if (game === "word") {
      if (cmd === "start") { out.word = wordView_(wordState_(me.who)); return out; }
      if (cmd === "guess") return wordGuess_(me, body, state);
      return { error: "bad request" };
    }

    var cache = CACHE;
    if (cmd === "start") {
      var run = { who: me.who, game: game, t0: Date.now() };
      if (game === "typing") run.p = Math.floor(Math.random() * TYPING_TEXTS.length);
      if (game === "mines") {
        var picked = minesBoard(String(body.size), String(body.level));
        run.seed = Math.floor(Math.random() * 2147483647); run.size = picked.size; run.level = picked.level;
      }
      var id = Utilities.getUuid().replace(/-/g, "");
      cache.put("run_" + id, JSON.stringify(run), 21600); // 6 hours (the most the cache keeps anything), so a long Beer Catcher run still counts
      out.run = id;
      if (game === "typing") out.text = TYPING_TEXTS[run.p];
      if (game === "mines") { out.seed = run.seed; out.size = run.size; out.level = run.level; }
      return out;
    }
    if (cmd !== "finish") return { error: "bad request" };

    // Each run can be scored once, by the person who started it.
    var key = "run_" + String(body.run || "").replace(/[^a-f0-9]/gi, ""), raw = cache.get(key);
    if (!raw) return { error: "That round wasn't recorded (it ran over 6 hours, or was already scored)." };
    var r = JSON.parse(raw);
    if (r.who !== me.who || r.game !== game) return { error: "That round wasn't recorded." };
    cache.remove(key);
    var serverMs = Date.now() - r.t0, score, detail;

    if (SOLO_RATE[game]) { // Beer Catcher, Stapler Snake, Whack-a-Meeting, Reply-All Dodger
      var sec = serverMs / 1000;
      score = Math.floor(Number(body.score) || 0);
      // A generous ceiling on how fast points can come in, so an edited score is turned away.
      if (score < 0 || score > SOLO_RATE[game] * sec + 20) return { error: "That score doesn't add up, so it wasn't recorded." };
      detail = { sec: Math.round(Math.min(sec, Number(body.sec) || sec)) };
    } else if (game === "mines") {
      // Rebuild the board from the seed and the first click: every safe square must be open, and no mine.
      var first = Math.floor(Number(body.first)), open = String(body.open || ""), board = minesBoard(r.size, r.level), N = board.cols * board.rows;
      if (!(first >= 0 && first < N) || open.length !== N || !/^[01]+$/.test(open)) return { error: "That board doesn't add up, so it wasn't recorded." };
      var mine = minesLayout(r.seed, first, board);
      for (var q = 0; q < N; q++) if (mine[q] === (open.charAt(q) === "1")) return { error: "That board doesn't add up, so it wasn't recorded." };
      var mms = Number(body.ms) || serverMs;
      if (mms > serverMs + 1000) mms = serverMs; // the page's clock (it starts on the first click) can't beat the server's
      var least = board.size === "s" ? 2 : 4; // seconds
      if (mms < least * 1000) return { error: "Under " + least + " seconds? Not on this board. 🤖" };
      score = Math.max(1, Math.round(36000000 / mms * board.x)); // faster = more points (60 seconds = 600), times what the board is worth
      detail = { ms: Math.round(mms), size: board.size, level: board.level };
    } else { // typing
      var text = TYPING_TEXTS[r.p], typed = String(body.typed || "").slice(0, text.length + 20);
      if (typed.length < text.length) return { error: "Finish the whole passage to get a score." };
      var right = 0;
      for (var i = 0; i < text.length; i++) if (typed.charAt(i) === text.charAt(i)) right++;
      // Use the page's timer (it skips the countdown), but only if it fits inside the server's clock.
      var ms = Number(body.ms) || serverMs;
      if (ms > serverMs + 1000 || ms < serverMs - 30000) ms = serverMs;
      ms = Math.max(ms, 1000);
      var wpm = (right / 5) / (ms / 60000), acc = right / text.length;
      if (wpm > 220) return { error: "That's faster than the world record, so it wasn't recorded. 🤖" };
      score = Math.round(wpm);
      detail = { acc: Math.round(acc * 100), sec: Math.round(ms / 1000) };
    }
    out.result = recordScore_(me.who, game, score, detail, state.employees);
    out.result.score = score; out.result.detail = detail;
    out.boards = soloBoards_(me.who, state.employees);
    return out;
  }

  // 🎮 Can this person still win a star from a game today / this week? If so, count it. (Only the server calls this.)
  function gameStar_(s, id) {
    var cap = cleanCap(s.settings.gameCap), day = dayKey_(Date.now()), week = weekStart_(day);
    var all = s.settings.gameStars && typeof s.settings.gameStars === "object" ? s.settings.gameStars : {}, kept = {};
    Object.keys(all).forEach(function (k) { if (all[k] && all[k].week === week) kept[k] = all[k]; }); // older weeks don't matter
    var r = kept[id] || { day: day, d: 0, week: week, w: 0 };
    if (r.day !== day) { r.day = day; r.d = 0; }
    s.settings.gameStars = kept;
    if ((cap.day && r.d >= cap.day) || (cap.week && r.w >= cap.week)) { kept[id] = r; return false; }
    r.d++; r.w++; kept[id] = r;
    return true;
  }
  function capNote_(s) {
    var cap = cleanCap(s.settings.gameCap), parts = [];
    if (cap.day) parts.push(cap.day + " a day");
    if (cap.week) parts.push(cap.week + " a week");
    return parts.join(", ");
  }

  // 🕹️ Weekly arcade champs: the first visit of a new week gives last week's winner of each solo game a gold star.
  var SOLO_NAMES = { catcher: "Beer Catcher", typing: "Typing Race", word: "Daily Word", mines: "Minesweeper",
    snake: "Stapler Snake", whack: "Whack-a-Meeting", dodger: "Reply-All Dodger", dive: "Deep Dive" };
  function minesChamp_(c) { // "812 points: Large Hard in 93.4 seconds"
    var d = c.d || {}, ms = d.ms || 36000000 / c.score;
    return c.score + " points: " + minesBoard(d.size, d.level).name + " in " + Math.round(ms / 100) / 10 + " seconds";
  }
  function weeklyChamps_() {
    var week = weekStart_(dayKey_(Date.now()));
    var cur = loadState_(true).settings.champs;
    if (cur && cur.week === week) return; // already handed out this week (the usual case: no lock, no Sheet read)
    var lock = LOCK;
    if (!lock.tryLock(5000)) return; // busy: the next visit will do it
    HOLDING_LOCK_ = true;
    try {
      var s = loadState_();
      if (s.settings.champs && s.settings.champs.week === week) return;
      var last = dayShift_(week, -7), alive = {}, list = [];
      s.employees.forEach(function (e) { alive[e.id] = e; });
      var rows = loadScores_().filter(function (x) { return alive[x.emp] && x.day >= last && x.day < week; });
      var off = gamesOffList(s);
      ["catcher", "typing", "word", "dive", "mines", "snake", "whack", "dodger"].filter(function (k) { return off.indexOf(k) < 0; }).forEach(function (g) {
        var by = {};
        rows.filter(function (x) { return x.game === g; }).forEach(function (x) {
          var b = by[x.emp];
          if (g === "word" || g === "dive") { b = by[x.emp] = b || { emp: x.emp, score: 0, t: x.t }; b.score += x.score; } // the week's points add up
          else if (!b || x.score > b.score) by[x.emp] = { emp: x.emp, score: x.score, t: x.t, d: x.d };      // best single run
        });
        var top = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b.score - a.score || a.t - b.t; })[0];
        if (top && top.score > 0) {
          var won = { game: g, emp: top.emp, score: top.score };
          if (g === "mines") won.d = top.d; // which board, and the time
          list.push(won);
        }
      });
      list.forEach(function (c) {
        var e = alive[c.emp], what = SOLO_NAMES[c.game] + " champ of the week (" + (c.game === "mines" ? minesChamp_(c) : c.score + (c.game === "typing" ? " WPM" : " points")) + ")";
        if (!gameStar_(s, e.id)) { // over the game star limit: the title, but no star
          c.capped = true;
          s.feed.unshift({ t: Date.now(), by: "The Arcade", msg: "🕹️ " + e.name + " is " + what + "! No star this time: they've hit the game star limit (" + capNote_(s) + ")." });
          return;
        }
        e.gold++; tallyMonth(s, e.id, 1);
        s.feed.unshift({ t: Date.now(), by: "The Arcade", msg: "⭐ " + e.name + " earned a gold star as " + what + "! 🕹️" });
      });
      s.feed = s.feed.slice(0, 200);
      s.settings.champs = { week: week, from: last, list: list };
      saveState_(s);
    } finally {
      HOLDING_LOCK_ = false;
      lock.releaseLock();
    }
  }

  // Saves a score and says whether it's a personal or office record.
  function recordScore_(who, game, score, detail, employees) {
    var lock = LOCK;
    lock.waitLock(20000); HOLDING_LOCK_ = true;
    try {
      var rows = loadScores_(), now = Date.now(), today = dayKey_(now);
      var mine = rows.filter(function (x) { return x.game === game && x.emp === who; });
      var prevBest = mine.reduce(function (m, x) { return Math.max(m, x.score); }, -1);
      var officeBest = rows.filter(function (x) { return x.game === game; }).reduce(function (m, x) { return Math.max(m, x.score); }, -1);
      var todays = mine.filter(function (x) { return x.day === today; })[0];
      var row = { id: Utilities.getUuid().replace(/-/g, "").slice(0, 12), t: now, day: today, game: game, emp: who, score: score, d: detail };
      if (!todays) rows.push(row);
      else if (game !== "word" && game !== "dive" && score > todays.score) rows[rows.indexOf(todays)] = row;

      // Trim old days, but keep every person's all-time best for each game, and all Daily Word days (for streaks and totals).
      var cutoff = dayShift_(today, -SOLO_KEEP_DAYS), keep = {};
      rows.forEach(function (x) {
        var k = x.game + "|" + x.emp;
        if (!keep[k] || x.score > keep[k].score) keep[k] = x;
      });
      rows = rows.filter(function (x) { return x.game === "word" || x.game === "dive" || x.day >= cutoff || keep[x.game + "|" + x.emp] === x; });
      saveScores_(rows, employees);
      return { personalBest: game !== "word" && score > prevBest && prevBest >= 0, first: prevBest < 0,
        officeRecord: game !== "word" && score > officeBest && officeBest >= 0 };
    } finally {
      HOLDING_LOCK_ = false;
      lock.releaseLock();
    }
  }

  // Top 10 for today, this week and all time, plus your own numbers.
  function soloBoards_(who, employees) {
    var alive = {};
    employees.forEach(function (e) { alive[e.id] = true; });
    var rows = loadScores_(true).filter(function (x) { return alive[x.emp]; });
    var today = dayKey_(Date.now()), week = weekStart_(today), out = {};
    var top = function (list) {
      var best = {};
      list.forEach(function (x) { if (!best[x.emp] || x.score > best[x.emp].score) best[x.emp] = x; });
      return Object.keys(best).map(function (k) { return best[k]; })
        .sort(function (a, b) { return b.score - a.score || a.t - b.t; }).slice(0, 10)
        .map(function (x) { return { id: x.emp, score: x.score, d: x.d, day: x.day }; });
    };
    ["catcher", "typing", "mines", "snake", "whack", "dodger"].forEach(function (g) {
      var r = rows.filter(function (x) { return x.game === g; }), mine = r.filter(function (x) { return x.emp === who; });
      var best = function (l) { return l.reduce(function (m, x) { return Math.max(m, x.score); }, 0); };
      out[g] = { today: top(r.filter(function (x) { return x.day === today; })), week: top(r.filter(function (x) { return x.day >= week; })), all: top(r),
        mine: { top: g === "mines" ? top(mine)[0] || null : undefined, best: best(mine), today: best(mine.filter(function (x) { return x.day === today; })), played: mine.length > 0 } };
    });

    // Daily Word: today ranks by guesses then speed; the week and all time add up points (6 for one guess … 1 for six).
    var w = rows.filter(function (x) { return x.game === "word"; });
    var todayRows = w.filter(function (x) { return x.day === today; }).sort(function (a, b) {
      return (b.d.won ? 1 : 0) - (a.d.won ? 1 : 0) || (a.d.g || 9) - (b.d.g || 9) || (a.d.sec || 0) - (b.d.sec || 0);
    }).slice(0, 10).map(function (x) { return { id: x.emp, score: x.score, d: x.d }; });
    var total = function (list) {
      var by = {};
      list.forEach(function (x) {
        var b = by[x.emp] = by[x.emp] || { id: x.emp, score: 0, d: { won: 0, played: 0, g: 0 } };
        b.score += x.score; b.d.played++;
        if (x.d.won) { b.d.won++; b.d.g += x.d.g; }
      });
      return Object.keys(by).map(function (k) { return by[k]; })
        .sort(function (a, b) { return b.score - a.score || b.d.won - a.d.won; }).slice(0, 10);
    };
    var myWins = {};
    w.forEach(function (x) { if (x.emp === who && x.d.won) myWins[x.day] = true; });
    var streak = 0, day = myWins[today] ? today : dayShift_(today, -1);
    while (myWins[day]) { streak++; day = dayShift_(day, -1); }
    out.word = { today: todayRows, week: total(w.filter(function (x) { return x.day >= week; })), all: total(w),
      mine: { streak: streak, played: w.filter(function (x) { return x.emp === who; }).length, won: Object.keys(myWins).length } };
    // 🤿 Deep Dive: today ranks by points; the week and all time add up every dive.
    var dv = rows.filter(function (x) { return x.game === "dive"; });
    var dsum = function (list) {
      var by = {};
      list.forEach(function (x) { var b = by[x.emp] = by[x.emp] || { id: x.emp, score: 0, d: { played: 0, best: 0 } }; b.score += x.score; b.d.played++; b.d.best = Math.max(b.d.best, x.score); });
      return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b.score - a.score; }).slice(0, 10);
    };
    var dmine = dv.filter(function (x) { return x.emp === who; });
    out.dive = { today: dv.filter(function (x) { return x.day === today; }).sort(function (a, b) { return b.score - a.score || a.t - b.t; }).slice(0, 10)
        .map(function (x) { return { id: x.emp, score: x.score, d: x.d }; }),
      week: dsum(dv.filter(function (x) { return x.day >= week; })), all: dsum(dv),
      mine: { best: dmine.reduce(function (m, x) { return Math.max(m, x.score); }, 0), played: dmine.length,
        today: (dmine.filter(function (x) { return x.day === today; })[0] || {}).score || 0 } };
    return out;
  }

  // ----- Daily Word -----
  // Everyone gets the same word each day. The order comes from a secret kept in Script Properties,
  // so reading this code (it's in a public repo) doesn't reveal today's word.
  function wordOfDay_(day) {
    var props = PROPS, secret = props.getProperty("WORD_SECRET");
    if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid(); props.setProperty("WORD_SECRET", secret); }
    var list = WORD_ANSWERS.split(" "), p = day.split("-");
    var n = Math.round(Date.UTC(+p[0], +p[1] - 1, +p[2]) / 864e5), cycle = Math.floor(n / list.length);
    // Shuffle the list with a generator seeded by the secret and the cycle, so it goes through every word before repeating.
    var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, secret + ":" + cycle, Utilities.Charset.UTF_8);
    var seed = ((bytes[0] & 255) << 24 | (bytes[1] & 255) << 16 | (bytes[2] & 255) << 8 | (bytes[3] & 255)) >>> 0;
    var rand = function () { // mulberry32
      seed = (seed + 0x6D2B79F5) >>> 0;
      var t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (var i = list.length - 1; i > 0; i--) { var j = Math.floor(rand() * (i + 1)), tmp = list[i]; list[i] = list[j]; list[j] = tmp; }
    return list[n % list.length];
  }
  function wordMarks_(guess, answer) { // g = right spot, y = wrong spot, - = not in the word
    var m = ["-", "-", "-", "-", "-"], left = {};
    for (var i = 0; i < 5; i++) { if (guess[i] === answer[i]) m[i] = "g"; else left[answer[i]] = (left[answer[i]] || 0) + 1; }
    for (var k = 0; k < 5; k++) if (m[k] !== "g" && left[guess[k]] > 0) { m[k] = "y"; left[guess[k]]--; }
    return m.join("");
  }
  function wordState_(who) {
    var today = dayKey_(Date.now()), raw = PROPS.getProperty("word_" + who), s = null;
    try { s = raw ? JSON.parse(raw) : null; } catch (e) {}
    if (!s || s.day !== today) s = { day: today, g: [], t0: 0, t1: 0, done: false, won: false };
    return s;
  }
  function wordView_(s) {
    var answer = wordOfDay_(s.day);
    return { day: s.day, guesses: s.g.map(function (w) { return { w: w, m: wordMarks_(w, answer) }; }), done: s.done, won: s.won,
      sec: s.t1 && s.t0 ? Math.round((s.t1 - s.t0) / 1000) : 0, answer: s.done ? answer : "" };
  }
  function wordGuess_(me, body, state) {
    var guess = String(body.word || "").toLowerCase();
    if (!/^[a-z]{5}$/.test(guess)) return { error: "Guesses are 5 letters." };
    var lock = LOCK;
    lock.waitLock(20000);
    try {
      var s = wordState_(me.who);
      if (s.done) return { version: SCRIPT_VERSION, word: wordView_(s) };
      if (WORD_VALID.indexOf(" " + guess + " ") < 0 && WORD_ANSWERS.indexOf(guess) < 0) return { version: SCRIPT_VERSION, notWord: true };
      var answer = wordOfDay_(s.day), now = Date.now();
      if (!s.t0) s.t0 = now;
      s.g.push(guess);
      if (guess === answer || s.g.length >= 6) { s.done = true; s.won = guess === answer; s.t1 = now; }
      PROPS.setProperty("word_" + me.who, JSON.stringify(s));
    } finally { lock.releaseLock(); }
    var out = { version: SCRIPT_VERSION, word: wordView_(s) };
    if (s.done) {
      var g = s.g.length, detail = { won: s.won, g: s.won ? g : 0, sec: Math.round((s.t1 - s.t0) / 1000) };
      out.result = recordScore_(me.who, "word", s.won ? 7 - g : 0, detail, state.employees);
      out.boards = soloBoards_(me.who, state.employees);
    }
    return out;
  }

  // ----- 🤿 Deep Dive (a daily rare-answer game) -----
  // Everyone gets the same 7 prompts a day ("Name a fruit"), 25 seconds each. Any real answer counts,
  // but obvious ones barely score: the rarer the answer, the deeper you dive. The order of prompts comes from
  // the same secret as the Daily Word, so reading this code doesn't reveal tomorrow's dive.
  // Each prompt: "question|tier 1 answers|tier 2|…|tier 5", commas between answers, "/" between spellings.
  var DIVE_TIERS = [ // 1 = everyone says it … 5 = one in a million
    { name: "Reply-All", icon: "📧", pts: 10 }, { name: "Water Cooler", icon: "🚰", pts: 25 },
    { name: "Off-Site", icon: "🏕️", pts: 45 }, { name: "Deep Cut", icon: "🤿", pts: 70 },
    { name: "One in a Million", icon: "🐙", pts: 100 }];
  var DIVE_BONUS = 15;        // nobody else in the office said it today
  var DIVE_PER_DAY = 7, DIVE_MS = 25000, DIVE_GRACE = 2500, DIVE_TRIES = 6;
  var DIVE_BANK = [
    "Name a pizza topping|pepperoni,cheese,sausage,mushroom|onion,olive,green pepper/pepper/bell pepper,ham,pineapple,bacon|jalapeno,spinach,tomato,chicken,anchovy,garlic,extra cheese|artichoke,feta,ricotta,meatball,salami,banana pepper,basil,arugula,broccoli,buffalo chicken|prosciutto,egg,corn,shrimp,clam,pesto,goat cheese,fig,potato,hot honey,caper,kale",
    "Name a fruit|apple,banana,orange,strawberry|grape,mango,pineapple,watermelon,peach,pear,cherry,blueberry|kiwi,lemon,lime,raspberry,plum,cantaloupe,grapefruit,coconut,pomegranate,blackberry|apricot,papaya,nectarine,fig,tangerine,cranberry,honeydew,guava,clementine,avocado,tomato|lychee,persimmon,starfruit,dragon fruit,passion fruit,quince,kumquat,durian,jackfruit,gooseberry,date,elderberry,mulberry,rambutan,plantain",
    "Name a pasta shape|spaghetti,penne,macaroni,fettuccine|lasagna,rigatoni,linguine,ravioli,bowtie/farfalle,rotini,elbow|angel hair,tortellini,ziti,shell,fusilli,gnocchi|orzo,manicotti,cavatappi,orecchiette,pappardelle,gemelli,bucatini,tagliatelle,vermicelli|ditalini,radiatore,campanelle,conchiglie,cannelloni,paccheri,strozzapreti,mafalda,trofie,anelli,capellini",
    "Name a breakfast food|egg,pancake,bacon,cereal|waffle,toast,oatmeal,french toast,sausage,bagel|muffin,yogurt,hash brown,omelet/omelette,grits,biscuit,donut/doughnut|croissant,breakfast burrito,granola,crepe,eggs benedict,biscuits and gravy,smoothie,fruit|quiche,shakshuka,frittata,scone,kipper,congee,porridge,huevos rancheros,chilaquiles,danish,corned beef hash,scrapple,pop tart",
    "Name a US state|california,texas,florida,new york|ohio,alaska,hawaii,washington,arizona,colorado,georgia,michigan|nevada,oregon,illinois,pennsylvania,tennessee,virginia,north carolina,new jersey,utah,maine|montana,kentucky,louisiana,alabama,minnesota,wisconsin,massachusetts,missouri,indiana,south carolina,oklahoma,iowa,maryland,kansas,idaho,vermont|wyoming,delaware,rhode island,north dakota,south dakota,nebraska,new hampshire,new mexico,connecticut,west virginia,arkansas,mississippi",
    "Name a dog breed|labrador/lab/labrador retriever,golden retriever,poodle,german shepherd|bulldog,beagle,chihuahua,husky,pug,dachshund,pit bull/pitbull|corgi,boxer,rottweiler,yorkie/yorkshire terrier,shih tzu,great dane,border collie,doberman,french bulldog/frenchie|dalmatian,maltese,pomeranian,bernese mountain dog,cocker spaniel,australian shepherd,greyhound,saint bernard/st bernard,mastiff,schnauzer,bichon frise/bichon,shiba inu,basset hound|whippet,akita,samoyed,newfoundland,vizsla,weimaraner,bloodhound,afghan hound,borzoi,papillon,basenji,komondor,puli,keeshond,xoloitzcuintli,chow chow,airedale",
    "Name a board game|monopoly,chess,scrabble,checkers|clue,risk,candy land,sorry,life/game of life,catan/settlers of catan,trouble|battleship,connect four,operation,jenga,yahtzee,backgammon,pictionary,trivial pursuit|ticket to ride,stratego,mouse trap,guess who,chutes and ladders,boggle,othello,mancala,go,parcheesi,codenames|carcassonne,pandemic,azul,wingspan,dominion,twilight imperium,hungry hungry hippos,mastermind,cranium,balderdash,acquire,diplomacy,agricola,splendor,scattergories",
    "Name something in an office|desk,chair,computer,stapler|printer,phone,pen,paper,coffee maker,whiteboard,copier|file cabinet,paper clip,calendar,keyboard,monitor,mouse,water cooler,cubicle,plant|shredder,fax machine,tape dispenser,hole punch,sticky note/post it,scanner,projector,microwave,fridge,trash can,lamp,clock|label maker,rolodex,fire extinguisher,vending machine,ping pong table,thermostat,bulletin board,paper cutter,laminator,beanbag,standing desk,inbox tray,red stapler",
    "Name a musical instrument|guitar,piano,drum,violin|trumpet,flute,saxophone/sax,bass,clarinet,cello,ukulele|harmonica,harp,trombone,tuba,keyboard,banjo,xylophone,tambourine,accordion,oboe|french horn,bagpipe,mandolin,viola,triangle,bongo,cymbal,recorder,organ,bassoon,piccolo,synthesizer|sitar,theremin,didgeridoo,glockenspiel,kazoo,marimba,lute,zither,dulcimer,steel drum,cowbell,hurdy gurdy,ocarina,euphonium,lyre,koto,shamisen",
    "Name a sport|football,basketball,baseball,soccer|hockey,tennis,golf,volleyball,swimming|boxing,wrestling,lacrosse,rugby,cricket,track,softball,skiing|bowling,badminton,gymnastics,cycling,surfing,skateboarding,table tennis/ping pong,fencing,rowing,snowboarding,pickleball|curling,polo,water polo,squash,handball,archery,bobsled,luge,biathlon,jai alai,sumo,kabaddi,sepak takraw,hurling,croquet,dodgeball,ultimate frisbee/ultimate,racquetball",
    "Name a vegetable|carrot,broccoli,potato,lettuce|corn,celery,cucumber,onion,pea,spinach,green bean,tomato|cauliflower,cabbage,pepper,zucchini,asparagus,mushroom,kale,squash,radish,beet|eggplant,sweet potato,brussels sprout,artichoke,leek,turnip,okra,bok choy|parsnip,rutabaga,kohlrabi,fennel,jicama,chard/swiss chard,collard greens/collards,endive,watercress,daikon,salsify,celeriac,shallot,arugula,yam,taro",
    "Name a color|red,blue,green,yellow|purple,orange,pink,black,white|brown,gray/grey,teal,turquoise,magenta,silver,gold,navy|maroon,beige,lavender,violet,indigo,cyan,crimson,tan,olive,coral,burgundy,peach|chartreuse,mauve,ochre,taupe,periwinkle,vermilion,cerulean,puce,fuchsia,aquamarine,sienna,umber,ecru,mustard,sage",
    "Name a bird|eagle,robin,cardinal,blue jay|parrot,pigeon,crow,owl,hawk,penguin,flamingo,chicken,duck|seagull,hummingbird,swan,ostrich,woodpecker,turkey,goose,peacock,sparrow,pelican|falcon,raven,vulture,toucan,heron,stork,crane,emu,canary,finch,dove,parakeet,magpie,mockingbird|albatross,puffin,kookaburra,cassowary,roadrunner,ibis,egret,kiwi,booby,spoonbill,grackle,nuthatch,tanager,oriole,kestrel,osprey,condor,cormorant,loon,whippoorwill",
    "Name a sea creature|shark,whale,dolphin,octopus|jellyfish,starfish/sea star,crab,lobster,fish,seal,turtle/sea turtle|stingray,squid,clownfish,shrimp,eel,seahorse,orca,sea lion,walrus,coral|manatee,barracuda,swordfish,narwhal,urchin/sea urchin,clam,oyster,anglerfish,manta ray,pufferfish,krill,plankton|nudibranch,cuttlefish,sea cucumber,sea anemone/anemone,hagfish,lamprey,dugong,beluga,blobfish,mahi mahi,marlin,grouper,halibut,barnacle,sea slug,vampire squid,mola,oarfish",
    "Name a coffee drink|latte,espresso,cappuccino,black coffee/coffee|mocha,americano,iced coffee,frappuccino,macchiato,cold brew|flat white,decaf,caramel macchiato,pumpkin spice latte,irish coffee,cafe au lait|cortado,affogato,red eye,breve,nitro cold brew,vienna coffee,turkish coffee|ristretto,lungo,doppio,cafe de olla,dalgona,yuanyang,cafe cubano/cuban coffee,piccolo,mazagran,bulletproof coffee,shakerato,cafe bombon",
    "Name a cheese|cheddar,mozzarella,swiss,american|parmesan,pepper jack,provolone,brie,feta,colby,monterey jack|gouda,blue cheese,cream cheese,ricotta,goat cheese,cottage cheese,muenster,havarti|gruyere,camembert,manchego,asiago,romano,gorgonzola,mascarpone,string cheese,halloumi,burrata|stilton,roquefort,emmental,limburger,raclette,comte,taleggio,fontina,jarlsberg,paneer,queso fresco,cotija,oaxaca,edam,leicester,wensleydale,epoisses",
    "Name something in space|sun,moon,mars,earth|jupiter,saturn,venus,star,mercury,pluto|neptune,uranus,comet,asteroid,black hole,galaxy,milky way|meteor,nebula,satellite,space station,supernova,constellation,big dipper|quasar,pulsar,europa,titan,io,ganymede,kuiper belt,oort cloud,andromeda,ceres,phobos,deimos,red giant,white dwarf,exoplanet,magnetar",
    "Name something you'd find at the beach|sand,water,shell/seashell,towel|umbrella,sunscreen,wave,lifeguard,seagull,sandcastle,crab|cooler,surfboard,bucket,shovel,boogie board,volleyball,sunglasses,flip flop,swimsuit|kite,frisbee,pier,boardwalk,driftwood,seaweed,jellyfish,beach chair,ice cream,tide pool|metal detector,dune,sand dollar,hermit crab,lighthouse,sea glass,tiki bar,cabana,snorkel,kelp,sandpiper",
    "Name a dessert|ice cream,cake,cookie,pie|brownie,cheesecake,cupcake,pudding,donut/doughnut,apple pie|tiramisu,creme brulee,sundae,cobbler,fudge,cannoli,eclair,macaron,milkshake|baklava,flan,mousse,tres leches,panna cotta,banana split,gelato,churro,strudel,trifle|pavlova,mochi,profiterole,baked alaska,clafoutis,sticky toffee pudding,gulab jamun,kheer,halva,bananas foster,tarte tatin,zabaglione,semifreddo,kouign amann",
    "Name a kitchen appliance|microwave,oven,refrigerator/fridge,toaster|blender,dishwasher,stove,coffee maker,air fryer|toaster oven,mixer,slow cooker/crockpot,instant pot/pressure cooker,food processor|waffle iron/waffle maker,rice cooker,kettle,juicer,freezer,griddle,can opener|bread machine,sous vide,dehydrator,ice maker,panini press,deep fryer,popcorn maker,espresso machine,trash compactor,milk frother,yogurt maker,pasta maker,smoker",
    "Name a tool in a toolbox|hammer,screwdriver,wrench,pliers|tape measure,drill,saw,level,nail,screw|utility knife,box cutter,allen wrench,socket wrench,flashlight,clamp,chisel,file|crowbar,vise grip,stud finder,hacksaw,mallet,sandpaper,duct tape,zip tie,wire cutter|awl,plane,caulk gun,torque wrench,soldering iron,multimeter,spokeshave,rasp,punch,nail set,speed square,feeler gauge",
    "Name a candy|chocolate,skittles,m and m/m&m/mms,snickers|reeses/reese's,kit kat,twix,starburst,lollipop,gummy bear,jolly rancher|hersheys,sour patch kids,swedish fish,milky way,tootsie roll,butterfinger,candy corn,nerds,twizzlers|jelly bean,airheads,laffy taffy,3 musketeers/three musketeers,almond joy,peppermint patty,warheads,smarties,whoppers,junior mints,dots|mike and ike,necco wafers,good and plenty,bit o honey,mary jane,pop rocks,payday,baby ruth,abba zaba,chick o stick,zagnut,clark bar,charleston chew,red hots",
    "Name a holiday|christmas,thanksgiving,halloween,easter|new years,fourth of july/independence day/4th of july,valentines day,hanukkah|st patricks day/saint patricks day,memorial day,labor day,mothers day,fathers day,mlk day/martin luther king day,presidents day|veterans day,columbus day,juneteenth,kwanzaa,diwali,passover,cinco de mayo,groundhog day,earth day,ramadan,lunar new year/chinese new year|boxing day,arbor day,flag day,mardi gras,purim,yom kippur,rosh hashanah,eid,bastille day,festivus,pi day,leap day,talk like a pirate day,national donut day",
    "Name a flower|rose,tulip,daisy,sunflower|lily,orchid,daffodil,carnation,lavender,dandelion|lilac,peony,hydrangea,marigold,iris,violet,poppy,magnolia,lotus,petunia|chrysanthemum/mum,zinnia,azalea,gardenia,hibiscus,begonia,camellia,dahlia,geranium,jasmine,snapdragon,pansy|anemone,ranunculus,freesia,foxglove,protea,edelweiss,larkspur,bluebell,amaryllis,gladiolus,anthurium,bird of paradise,cosmos,heather,hollyhock,morning glory,forget me not,lisianthus",
    "Name a sandwich|grilled cheese,peanut butter and jelly/pbj/pb and j,blt,ham and cheese|turkey,club,tuna,sub,reuben,cheesesteak/philly cheesesteak|meatball,chicken salad,egg salad,french dip,cuban,hamburger,panini|patty melt,monte cristo,po boy,muffuletta,gyro,banh mi,italian,sloppy joe,croque monsieur|bauru,torta,chivito,francesinha,beef on weck,pambazo,jibarito,horseshoe,spiedie,chow mein sandwich,fluffernutter,elvis",
    "Name a country in Europe|france,germany,italy,spain|england,united kingdom/uk/great britain,ireland,greece,portugal,switzerland,netherlands/holland|poland,sweden,norway,belgium,austria,denmark,russia,finland,scotland|czech republic/czechia,hungary,croatia,ukraine,romania,iceland,turkey,serbia,bulgaria,wales|slovakia,slovenia,estonia,latvia,lithuania,luxembourg,malta,monaco,andorra,liechtenstein,san marino,vatican city/vatican,moldova,belarus,albania,montenegro,north macedonia/macedonia,bosnia,kosovo,cyprus",
    "Name a car brand|ford,toyota,honda,chevrolet/chevy|bmw,tesla,nissan,jeep,dodge,mercedes/mercedes benz,subaru,volkswagen/vw|hyundai,kia,mazda,audi,lexus,gmc,ram,cadillac,porsche|buick,lincoln,acura,infiniti,volvo,chrysler,mitsubishi,ferrari,lamborghini,jaguar,land rover,mini|alfa romeo,maserati,bugatti,genesis,rivian,lucid,polestar,saab,pontiac,oldsmobile,plymouth,saturn,mercury,hummer,peugeot,fiat,lotus,mclaren,aston martin,bentley,rolls royce,koenigsegg,delorean,studebaker",
    "Name a Greek god|zeus,poseidon,hades,athena|apollo,aphrodite,ares,hermes,hera|artemis,dionysus,hephaestus,demeter,kronos/cronus,nike|persephone,eros,hestia,gaia,pan,helios,nemesis,hecate|tyche,iris,eos,selene,morpheus,hypnos,thanatos,uranus,rhea,hyperion,atlas,prometheus,themis,mnemosyne,nyx,erebus,boreas,asclepius",
    "Name a type of bread|white,wheat/whole wheat,sourdough,rye|french,bagel,baguette,croissant,cornbread,pita|brioche,ciabatta,focaccia,naan,tortilla,multigrain,english muffin,biscuit,banana bread|pumpernickel,challah,flatbread,soda bread,potato bread,hawaiian,garlic bread,zucchini bread,roll|ezekiel,injera,lavash,matzo,chapati,roti,paratha,bao,pandesal,arepa,bannock,lefse,pretzel,stollen,panettone,fougasse",
    "Name an animal at the zoo|lion,elephant,giraffe,monkey|tiger,zebra,bear,penguin,gorilla,hippo/hippopotamus,panda|kangaroo,rhino/rhinoceros,flamingo,chimpanzee/chimp,polar bear,snake,cheetah,koala,seal|meerkat,orangutan,leopard,sloth,crocodile,alligator,camel,otter,lemur,ostrich,peacock,baboon|okapi,tapir,capybara,armadillo,aardvark,anteater,pangolin,red panda,komodo dragon,bongo,gharial,binturong,fossa,tamarin,wallaby,wombat,warthog,ocelot,hyena",
    "Name a fast food chain|mcdonalds,burger king,wendys,taco bell|subway,kfc/kentucky fried chicken,chick fil a,popeyes,arbys,sonic|dominos,pizza hut,five guys,in n out,jack in the box,dairy queen,chipotle,panda express,white castle|carls jr,hardees,culvers,whataburger,shake shack,checkers,rallys,del taco,wingstop,raising canes/canes,zaxbys|krystal,bojangles,jollibee,steak n shake,long john silvers,churchs,a and w/a&w,el pollo loco,wienerschnitzel,tim hortons,smashburger,cook out,freddys,portillos,jersey mikes,jimmy johns",
    "Name a superhero|superman,batman,spider man/spiderman,wonder woman|iron man,captain america,hulk,thor,black panther,flash|wolverine,aquaman,green lantern,black widow,deadpool,captain marvel,doctor strange|daredevil,hawkeye,ant man,cyclops,storm,robin,shazam,green arrow,silver surfer,vision|blue beetle,nightcrawler,moon knight,she hulk,ms marvel,booster gold,squirrel girl,martian manhunter,hawkgirl,cyborg,static,the tick,captain planet,plastic man",
    "Name a kind of tree|oak,maple,pine,palm|birch,willow,christmas tree,apple,cherry,redwood,spruce|cedar,elm,fir,aspen,cypress,sequoia,dogwood,walnut,magnolia|beech,ash,hickory,sycamore,juniper,cottonwood,poplar,hemlock,eucalyptus,baobab,banyan,bonsai|ginkgo,larch,yew,alder,hawthorn,linden,tamarack,catalpa,mangrove,acacia,olive,jacaranda,joshua tree,kapok,sassafras",
    "Name something with wheels|car,bike/bicycle,truck,bus|skateboard,train,motorcycle,wagon,stroller,scooter|shopping cart,wheelchair,roller skate,tricycle,van,tractor,golf cart,wheelbarrow,suitcase|office chair,airplane,lawn mower,dolly,unicycle,segway,rollerblade,go kart,forklift,ambulance|hand truck,rickshaw,chariot,gurney,tea cart,hospital bed,soapbox car,penny farthing,dumpster,mail cart,trolley,zamboni",
    "Name an insect or bug|ant,bee,fly,butterfly|mosquito,spider,ladybug,cockroach/roach,beetle,grasshopper,moth|dragonfly,wasp,cricket,firefly,termite,flea,caterpillar,hornet,praying mantis/mantis|stink bug,tick,gnat,centipede,earwig,silverfish,cicada,aphid,lice/louse,walking stick/stick bug|weevil,katydid,mayfly,lacewing,damselfly,dung beetle,water strider,thrips,firebrat,cockchafer,botfly,assassin bug,scarab,locust",
    "Name a cocktail|margarita,martini,mojito,pina colada|cosmopolitan/cosmo,old fashioned,bloody mary,long island iced tea,daiquiri,mimosa|manhattan,whiskey sour,moscow mule,mai tai,screwdriver,tequila sunrise,negroni,gin and tonic|white russian,sangria,paloma,aperol spritz,mint julep,tom collins,sidecar,hurricane|sazerac,gimlet,boulevardier,last word,aviation,corpse reviver,french 75,pisco sour,caipirinha,dark and stormy,sea breeze,bellini,grasshopper,rob roy,rusty nail,zombie",
    "Name a body part|arm,leg,head,hand|foot,eye,nose,mouth,ear,heart,finger|knee,elbow,shoulder,neck,toe,stomach,brain,hair,chin,lung|ankle,wrist,eyebrow,liver,kidney,thumb,hip,lip,tongue,shin,cheek|pancreas,spleen,appendix,clavicle,femur,tibia,sternum,uvula,earlobe,armpit,philtrum,patella,scapula,coccyx,gallbladder,larynx,esophagus,nostril,pinky",
    "Name a kind of shoe|sneaker,boot,sandal,high heel/heel|flip flop,loafer,slipper,cleat,running shoe,crocs|moccasin,clog,wedge,flat,ballet flat,oxford,converse,vans,stiletto|pump,espadrille,mule,platform,hiking boot,cowboy boot,rain boot,chelsea boot,dress shoe,boat shoe|brogue,derby,monk strap,huarache,geta,sabot,jelly shoe,mary jane,slingback,winklepicker,kitten heel,galosh,snowshoe,tap shoe,bowling shoe",
    "Name a spice or herb|salt,pepper,garlic,cinnamon|oregano,basil,paprika,cumin,parsley,ginger,chili powder|rosemary,thyme,nutmeg,cilantro,dill,turmeric,cayenne,mint,sage,bay leaf|curry,clove,cardamom,allspice,coriander,mustard,fennel,chive,tarragon,vanilla|saffron,sumac,star anise,zaatar,fenugreek,marjoram,lemongrass,asafoetida,mace,juniper,caraway,szechuan pepper/sichuan pepper,galangal,epazote,annatto,nigella",
    "Name a kind of weather|rain,snow,sunny/sun,wind|storm,hail,fog,cloudy/cloud,thunder,lightning,tornado|hurricane,drizzle,sleet,blizzard,heat wave,humid,frost|monsoon,typhoon,cyclone,flood,drought,ice storm,freezing rain,overcast,mist|derecho,haboob,graupel,virga,microburst,polar vortex,noreaster,squall,waterspout,dust devil,rainbow,smog,whiteout,chinook,haze",
    "Name a dinosaur|t rex/tyrannosaurus/tyrannosaurus rex,triceratops,velociraptor/raptor,stegosaurus|brontosaurus,pterodactyl,brachiosaurus,ankylosaurus,spinosaurus,diplodocus|allosaurus,parasaurolophus,pachycephalosaurus,iguanodon,dilophosaurus,apatosaurus,carnotaurus|compsognathus,gallimimus,giganotosaurus,deinonychus,megalosaurus,mosasaurus,plesiosaurus,archaeopteryx|therizinosaurus,microraptor,oviraptor,baryonyx,argentinosaurus,utahraptor,maiasaura,troodon,edmontosaurus,styracosaurus,amargasaurus,dreadnoughtus,coelophysis,herrerasaurus,protoceratops",
    "Name something you'd bring camping|tent,sleeping bag,flashlight,marshmallow|firewood,cooler,bug spray,lantern,match,water,food|hot dog,smores,chair,pillow,hatchet,map,backpack,sunscreen,first aid kit,knife|compass,stove,fishing pole/fishing rod,hammock,lighter,graham cracker,rope,tarp,cooking pot,toilet paper|bear spray,water filter,headlamp,mosquito net,trowel,carabiner,whistle,dutch oven,percolator,ukulele,harmonica,cast iron skillet,paracord,firestarter,bivy",
    "Name a farm animal|cow,pig,chicken,horse|sheep,goat,duck,rooster,turkey|donkey,goose,llama,bull,calf,lamb|alpaca,mule,ox,rabbit,piglet,hen,barn cat|guinea fowl,yak,emu,water buffalo,peacock,quail,pheasant,bison,ostrich,ferret,zebu",
    "Name a piece of office software|word,excel,powerpoint,outlook|google docs,teams,zoom,slack,google sheets,gmail|onenote,access,publisher,notepad,acrobat,keynote,pages,numbers|sharepoint,visio,project,quickbooks,salesforce,jira,trello,asana,notion,dropbox|lotus notes,wordperfect,lotus 123,clippy,minesweeper,solitaire,ms paint/paint,hypercard,appleworks,quattro pro,visicalc",
    "Name a gemstone|diamond,ruby,emerald,sapphire|pearl,amethyst,opal,topaz|jade,turquoise,garnet,onyx,aquamarine,quartz|peridot,citrine,tanzanite,moonstone,tourmaline,lapis lazuli/lapis,obsidian,amber|alexandrite,morganite,spinel,zircon,jasper,malachite,beryl,chrysoberyl,iolite,kunzite,carnelian,bloodstone,tigers eye,sunstone,larimar",
    "Name a card game|poker,solitaire,go fish,uno|blackjack,war,crazy eights,rummy,hearts,spades|old maid,gin rummy/gin,bridge,euchre,slapjack,spit,speed|cribbage,canasta,pinochle,president,egyptian ratscrew,cheat/i doubt it,baccarat,texas hold em,skip bo,phase 10|bezique,whist,piquet,cassino,mau mau,durak,sheepshead,klondike,freecell,spider solitaire,nertz,oh hell,schafkopf,tarot,scopa",
    "Name a soft drink|coke/cola/coca cola,sprite,pepsi,root beer|dr pepper,mountain dew,ginger ale,orange soda,fanta|7up/seven up,cream soda,grape soda,diet coke,sierra mist,canada dry|cherry coke,a and w/a&w,mug,barqs,crush,sunkist,big red,squirt,fresca|moxie,cheerwine,birch beer,sarsaparilla,tab,surge,shasta,faygo,vernors,inca kola,irn bru,jolt,mr pibb,nehi,ale 8 one",
    "Name a breakfast cereal|cheerios,frosted flakes,lucky charms,cinnamon toast crunch|froot loops/fruit loops,corn flakes,rice krispies,capn crunch/cap n crunch,raisin bran,cocoa puffs|honey nut cheerios,special k,fruity pebbles,cocoa pebbles,trix,apple jacks,honey bunches of oats,frosted mini wheats/mini wheats|wheaties,kix,golden grahams,chex,reeses puffs,cookie crisp,corn pops,life,crispix,grape nuts,count chocula|franken berry,boo berry,smacks,golden crisp,total,mueslix,quisp,king vitaman,cracklin oat bran,product 19,oatmeal crisp,shredded wheat,puffins",
    "Name a dance|salsa,ballet,tango,hip hop|waltz,swing,line dance,tap,breakdance,twerk,macarena|cha cha,foxtrot,disco,square dance,moonwalk,electric slide,floss,irish dance|flamenco,polka,jitterbug,lindy hop,samba,rumba,mambo,conga,limbo,two step,charleston|bachata,merengue,quickstep,paso doble,kizomba,zumba,voguing,krump,jive,hula,bhangra,haka,clogging,the worm,running man,sprinkler,cabbage patch,robot"
  ];

  function diveNorm(s) {
    s = String(s == null ? "" : s).toLowerCase();
    if (s.normalize) s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    s = s.replace(/&/g, " and ").replace(/['\u2019`]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
    s = s.replace(/^(a|an|the) /, "");
    if (s.length > 4 && /ies$/.test(s)) s = s.slice(0, -3) + "y";
    else if (s.length > 4 && /(s|x|ch|sh|o)es$/.test(s)) s = s.slice(0, -2);
    else if (s.length > 3 && /s$/.test(s) && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
    return s;
  }
  var DIVE_INDEX_ = null;
  function diveBank_() { // parsed once: [{q, tiers: {normalized answer: tier}, shown: {normalized: "first spelling"}}]
    if (DIVE_INDEX_) return DIVE_INDEX_;
    DIVE_INDEX_ = DIVE_BANK.map(function (line) {
      var p = line.split("|"), tiers = {}, shown = {};
      for (var t = 1; t < p.length; t++) p[t].split(",").forEach(function (a) {
        var spell = a.split("/"), main = spell[0];
        spell.forEach(function (x) { var n = diveNorm(x); if (n && !(n in tiers)) { tiers[n] = t; shown[n] = main; } });
      });
      return { q: p[0], tiers: tiers, shown: shown };
    });
    return DIVE_INDEX_;
  }
  function diveEdits_(a, b) { // how many letters apart (stops counting at 3)
    if (Math.abs(a.length - b.length) > 2) return 3;
    var prev = [], cur, i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur = [i];
      for (j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  function diveMatch_(prompt, text) { // → {n: normalized answer, tier} or null
    var n = diveNorm(text);
    if (!n) return null;
    if (prompt.tiers[n]) return { n: n, tier: prompt.tiers[n] };
    var squashed = n.replace(/ /g, ""), keys = Object.keys(prompt.tiers), best = null, bestD = 9, tie = false;
    for (var k = 0; k < keys.length; k++) {
      if (keys[k].replace(/ /g, "") === squashed) return { n: keys[k], tier: prompt.tiers[keys[k]] };
      if (n.length < 5) continue; // short words must be spelled right
      var d = diveEdits_(n, keys[k]), ok = n.length >= 9 ? 2 : 1;
      if (d <= ok && d < bestD) { best = keys[k]; bestD = d; tie = false; } else if (d <= ok && d === bestD) tie = true;
    }
    return best && !tie ? { n: best, tier: prompt.tiers[best] } : null;
  }
  function diveDay_(day) { // today's 7 prompts (indexes into DIVE_BANK)
    var props = PROPS, secret = props.getProperty("WORD_SECRET");
    if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid(); props.setProperty("WORD_SECRET", secret); }
    var p = day.split("-"), n = Math.round(Date.UTC(+p[0], +p[1] - 1, +p[2]) / 864e5);
    var perCycle = Math.floor(DIVE_BANK.length / DIVE_PER_DAY), cycle = Math.floor(n / perCycle), slot = n % perCycle;
    var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, secret + ":dive:" + cycle, Utilities.Charset.UTF_8);
    var seed = ((bytes[0] & 255) << 24 | (bytes[1] & 255) << 16 | (bytes[2] & 255) << 8 | (bytes[3] & 255)) >>> 0;
    var rand = function () {
      seed = (seed + 0x6D2B79F5) >>> 0;
      var t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    var order = DIVE_BANK.map(function (x, i) { return i; });
    for (var i = order.length - 1; i > 0; i--) { var j = Math.floor(rand() * (i + 1)), tmp = order[i]; order[i] = order[j]; order[j] = tmp; }
    return order.slice(slot * DIVE_PER_DAY, slot * DIVE_PER_DAY + DIVE_PER_DAY);
  }
  function diveState_(who) {
    var today = dayKey_(Date.now()), raw = PROPS.getProperty("dive_" + who), s = null;
    try { s = raw ? JSON.parse(raw) : null; } catch (e) {}
    if (!s || s.day !== today) s = { day: today, i: 0, ts: 0, tries: 0, ans: [], done: false };
    return s;
  }
  function diveSave_(who, s) { PROPS.setProperty("dive_" + who, JSON.stringify(s)); }
  function diveBag_(day) { // what the office answered today: [{answer: count}, …] per prompt
    var raw = PROPS.getProperty("divebag_" + day), b = null;
    try { b = raw ? JSON.parse(raw) : null; } catch (e) {}
    return Array.isArray(b) ? b : [];
  }
  function diveView_(s, now) {
    var bank = diveBank_(), ids = diveDay_(s.day), v = { day: s.day, i: s.i, done: s.done, total: DIVE_PER_DAY,
      tiers: DIVE_TIERS, ans: s.ans.map(function (a, k) { return { q: bank[ids[k]].q, text: a.text, shown: a.shown, tier: a.tier, pts: a.pts, bonus: a.bonus, late: a.late }; }) };
    if (!s.done && s.ts) { v.q = bank[ids[s.i]].q; v.left = Math.max(0, DIVE_MS - (now - s.ts)); v.tries = DIVE_TRIES - s.tries; }
    v.score = s.ans.reduce(function (m, a) { return m + (a.pts || 0) + (a.bonus || 0); }, 0);
    if (s.done) { // the reveal: the office's answers and the rarest answers on the list
      var bag = diveBag_(s.day);
      v.reveal = ids.map(function (id, k) {
        var pr = bank[id], counts = bag[k] || {}, deep = [];
        Object.keys(pr.tiers).forEach(function (n) { if (pr.tiers[n] === 5 && deep.indexOf(pr.shown[n]) < 0) deep.push(pr.shown[n]); });
        return { office: Object.keys(counts).map(function (n) { return { a: pr.shown[n] || n, n: counts[n], tier: pr.tiers[n] }; })
          .sort(function (a, b) { return b.n - a.n; }).slice(0, 12), deep: deep.slice(0, 4) };
      });
    }
    return v;
  }
  // Moves on to the next prompt (or finishes). Any prompt whose 25 seconds ran out counts as a miss.
  function diveAdvance_(s, now) {
    s.i++; s.tries = 0; s.ts = s.i < DIVE_PER_DAY ? now : 0;
    if (s.i >= DIVE_PER_DAY) s.done = true;
  }
  function diveCatchUp_(s, now) { // missed prompts while away (closed the tab mid-dive)
    while (!s.done && s.ts && now - s.ts > DIVE_MS + DIVE_GRACE) {
      s.ans.push({ text: "", tier: 0, pts: 0, bonus: 0, late: true });
      var next = s.ts + DIVE_MS + DIVE_GRACE;
      diveAdvance_(s, next);
    }
  }
  function dive_(me, body, state) {
    var cmd = String(body.cmd || ""), lock = LOCK, out = { version: SCRIPT_VERSION }, s, now, finished = false, said = null;
    lock.waitLock(20000);
    try {
      now = Date.now(); s = diveState_(me.who);
      diveCatchUp_(s, now);
      if (cmd === "start") {
        if (!s.done && !s.ts && body.go) { s.ts = now; s.i = s.ans.length; } // "Start dive" pressed: the clock starts
      } else if ((cmd === "answer" || cmd === "pass") && !s.done && s.ts) {
        var ids = diveDay_(s.day), pr = diveBank_()[ids[s.i]];
        if (cmd === "pass") { s.ans.push({ text: "", tier: 0, pts: 0, bonus: 0, late: !!body.late }); diveAdvance_(s, now); said = { pass: true }; }
        else {
          var text = String(body.text || "").slice(0, 60), m = diveMatch_(pr, text);
          if (!m) {
            s.tries++;
            said = { nope: true, text: text };
            if (s.tries >= DIVE_TRIES) { s.ans.push({ text: text, tier: 0, pts: 0, bonus: 0 }); diveAdvance_(s, now); said.out = true; }
          } else {
            var bag = diveBag_(s.day), counts = bag[s.i] = bag[s.i] || {}, bonus = counts[m.n] ? 0 : DIVE_BONUS;
            counts[m.n] = (counts[m.n] || 0) + 1;
            if (!PROPS.getProperty("divebag_" + s.day)) PROPS.deleteProperty("divebag_" + dayShift_(s.day, -1));
            PROPS.setProperty("divebag_" + s.day, JSON.stringify(bag));
            var tier = DIVE_TIERS[m.tier - 1];
            s.ans.push({ text: text, shown: pr.shown[m.n], tier: m.tier, pts: tier.pts, bonus: bonus });
            said = { ok: true, shown: pr.shown[m.n], tier: m.tier, pts: tier.pts, bonus: bonus };
            diveAdvance_(s, now);
          }
        }
      }
      finished = s.done && !s.recorded;
      if (finished) s.recorded = true;
      diveSave_(me.who, s);
    } finally { lock.releaseLock(); }
    out.dive = diveView_(s, Date.now());
    if (said) out.said = said;
    if (finished) {
      var tiers = s.ans.map(function (a) { return a.tier || 0; });
      out.result = recordScore_(me.who, "dive", out.dive.score, { tiers: tiers.join(""), hits: tiers.filter(function (t) { return t; }).length }, state.employees);
      out.boards = soloBoards_(me.who, state.employees);
    }
    return out;
  }

  // ----- Typing Race passages -----
  var TYPING_TEXTS = [
    "Per my last email, the meeting about reducing meetings has been moved to a longer meeting so we can align on how to have fewer meetings.",
    "Let's circle back after lunch and take this offline, then put a pin in it, park it, and revisit it when we have more bandwidth next quarter.",
    "The printer on the third floor is jammed again. Please do not kick it. The printer has feelings, and also a very expensive service contract.",
    "Whoever keeps microwaving fish in the break room: we know it's you. We have always known. The smell is a confession all by itself.",
    "Reminder that the gold star program is our most valuable benefit. Three stars buys one light beer, which is more than our stock options are worth.",
    "Quick sync: can everyone please update their status to show they are busy, even if they are only thinking about lunch? Perception is everything.",
    "The ping pong table is a professional collaboration space. Trash talk is allowed, but only if it is constructive and includes clear action items.",
    "Please remember to log your timesheet before Friday. If you forget, the punch clock will remember for you, and it never forgets anything.",
    "We are excited to announce a new synergy initiative that leverages our core competencies to move the needle and boil the ocean, one cup at a time.",
    "Someone left a sad desk plant by the window. It has been adopted by the whole team and now has its own budget code and a performance review.",
    "My calendar is wide open, except for the times that are blocked for focus time, which is every time slot that is not already a meeting.",
    "Remember to stay hydrated, take breaks, and stretch your legs. Also remember the coffee machine is not a stretch goal, it is a requirement.",
    "This booster pack is an investment. I am not gambling, I am diversifying my portfolio into shiny cardboard that may or may not appreciate.",
    "If the build is broken, please do not panic. Take a deep breath, check the logs, blame the intern, and then quietly realize it was you.",
    "The office thermostat war continues. One side wants arctic tundra, the other wants a tropical beach. The thermostat simply wants to retire.",
    "Fun fact: every time someone replies all to the whole company, an angel loses its wings and a server somewhere sighs very deeply.",
    "Our quarterly goals are simple: ship the thing, fix the thing we shipped, and write a postmortem about why we shipped the thing so quickly.",
    "Please label your lunch in the fridge. Unlabeled yogurt will be considered a community resource, and the community is very, very hungry.",
    "Battleship tournament update: someone hid all five ships in one corner, and it worked. We are reviewing our entire security strategy now.",
    "Team building this Friday will include trust falls, a pizza party, and a short presentation on why we can no longer have trust falls.",
    "The new keyboard is very loud, but it makes me feel like a famous hacker in a movie, so productivity has never been higher than it is today.",
    "I would like to thank everyone who helped with this project, especially the coffee machine, the snack drawer, and the undo button."
  ];

  // ----- Daily Word word lists -----
  // Possible answers (common words). The order they come up in is secret (see wordOfDay_).
  var WORD_ANSWERS = "stand grace timer sheep phone heart shout beers swift bleak magic inner sharp onion cheer bread basic meter chain mouth cloth solar email elves puppy grain lager color speed bring crash trust tulip reply north fairy ranch while mango mouse eight float click chief candy rares draft sales ruler taste cheap promo faith youth chess query still hello froth ideal foamy teams cream penny gross shell offer yield booth forge style cedar relax buyer wheel happy touch level chest brown catch queen wrist press video quest humor watch foils bunch house error camel price chalk funny visit drive stack bloom sugar field guard pilot movie range liver proud harsh snowy maple giant given cable alarm elect slide heavy peace blame pride money stamp noble fence sleep track shape merry vapor whole grade cover print month shelf scout brain pedal begin spike dance fruit bench story round check memos orbit moose lemon layer photo elbow clear reach chart seven crane think pizza token issue pinch boast quack shirt upper gamer glide image clean total hedge mocha fleet judge court minor space short tutor snack learn quota vital march proof would jewel black focus three flood decks peach radar inbox trial sauce glory serve close merit might medal thumb kayak enter input spark apple waves cause spare skill coach lucky crown award brush coast label horse grape young quilt vigor light crumb trail fresh drink marry brick upset empty exact bunny lobby order spoon false floor guess broad trick laser under prize dunks class brews jumbo below count chick train shift ghost juice climb tiger event slice value super board tower river music shore globe piano guide power cards nerve vivid yacht storm fable paper plant south throw chase birth otter brand uncle loose grill stage party front mixer teach shiny night badge snake spine group trade roast blind local treat cabin craft smart flock steam enjoy block glove prime grind pulse motor glass being crisp extra build shark solve sight peeps honor fudge lunch grass shock spell quiet scarf cliff surge blast squad porch valid irony wagon daily witch deals staff eagle rider spray desks hours zebra knock brave naive curve outer panic burst cloud dream quote lyric first sweet great straw civic thank truck stair crowd grant carry rainy packs shade clown champ index stone bagel point couch owner sound rumor thing ready place olive stick scrum salad scene polar fifty charm plain truth shake flour plate flash steel linen graph trend urban score route piece frost rocky early green blaze whale novel human sport unity robot topic worry dress lunar shine stars greet tasks scale knife final fluid other pitch wheat mayor water study logic woman comet title gifts swing smoke cargo clock agile ninja blank frame pixel jolly vocal force hobby model quick solid cubes crazy purse grand cycle plaza gauge major brief rapid limit crust skate never maker ivory habit earth paint sword write laugh theme share noise faint found boost raise royal flame ridge spice honey waste beach strip ratio rival fever punch speak plane smile equal haunt metal rally tough witty sunny break claim guest nurse zesty radio crews chill twist world worth screw eager stout bless forum blade ocean pongs scoop latte bride match hotel chair usual panel feast windy leads toast table bland meant fancy opera bonus blend start stove voice joint pearl jelly";
  // Every word accepted as a guess (from the US English spell-check dictionary).
  var WORD_VALID = " aalii abaca aback abaft abamp abase abash abate abbes abbey abbot abeam abele abets abhor abide abies abler abmho abode abohm abort about above abuse abuts abuzz abysm abyss acari accel acerb ached aches achoo acids acing acini acmes acned acorn acred acres acrid acted actin actor acute adage adapt addax added adder addle adept adieu adios adits adman admen admin admit admix adobe adopt adore adorn adown adult adust adzes aecia aedes aegis aerie aeron affix afire afoot afore afoul afrit after again agama agape agate agave agent agger aggie aggro agile aging agios agist agita aglet agley aglow agone agony agora agree agric agron ahead aided aider aides ailed aimed aioli aired airts aisle aitch akees akene alack alarm alary alate album alder aldol aleph alert algae algal algid algin algor alias alibi alien align alike alive alkyd alkyl allay allee alley allot allow alloy allyl aloes aloft aloha aloin alone along aloof aloud alpha altar alter altos alula alums amahs amain amass amaze amber ambit amble ambos ambry amend ament amice amide amigo amine amino amiss amity amnio among amour ample amply amuse ancon anear anele anent angel anger angle angry angst anile anils anima anime anion anise ankhs ankle ankus annal annas annex annoy annul anoas anode anole anons anted antes antic antiq antis antre antsy anvil aorta apace apart apeak apery aphid aphis apian aping apish apnea aport appel apple apply apron apses apsis apter aptly aquas araks arbor arced archt ardeb ardor areal areas areca arena arete argal argil argol argon argot argue arias ariel arils arise armed armet armor aroid aroma arose arras array arris arrow arsed arsis arson artel artsy arums ascot ascus asdic ashed ashen ashes aside asked asker askew aspen asper aspic assai assay asses asset assoc aster astir atilt atlas atman atoll atoms atomy atone atony atria atrip attar attic audio audit auger aught augur aulic aulos aunts aural aurar auras auric aurum autos auxin avail avast avens avers avert avian avion avoid avoir avows await awake award aware awash awful awing awned awoke axial axils axing axiom axles axons ayahs ayins azide azine azoic azole azote azoth azure baaed babas babel babes babul baccy backs bacon badge badly bagel baggy bahts bails bairn baits baiza baize baked baker bakes balas balds baldy baled baler bales balks balky balls bally balms balmy balsa banal bands bandy banes bangs banjo banks banns barbs barde bards bared barer bares barfs barge baric barit barks barms barmy barns baron barre barye basal based baser bases basic basil basin basis basks basso baste batch bated bates bathe baths batik baton batty bauds bawds bawdy bawls bayed bayou bazar beach beads beady beaks beams beamy beano beans beard bears beast beats beaus beaut bebop becks bedel bedew bedim beech beefs beefy beeps beers beery beets befit befog began begat beget begin begot begum begun beige being belay belch belga belie belle bells belly below belts bemas bench bends bendy benne benny bents beret bergs berks berms berry berth beryl beset besom besot bests betas betel beths betta bevel bevvy bezel bhaji bhang bialy bible bicep biddy bides bidet bield biers biffs bifid bight bigot bijou biked biker bikes bilbo bilge bilks bills billy bimah bimbo binal binds bines binge bingo biome biota biped bipod birch birds birls birrs birth bises bison bitch biter bites bitts bitty blabs black blade blags blahs blain blame bland blank blare blase blast blate blats blaze bleak blear bleat blebs bleed bleep blend bless blimp blind bling blini blink blips bliss blitz bloat blobs block blocs blogs bloke blond blood bloom bloop blots blown blows blowy blued bluer blues bluet bluey bluff blunt blurb blurs blurt blush board boars boart boast boats bobby boded bodes bodge boffo bogey boggy bogie bogle bogon bogus boils boink bolas boles bolls bolos bolts bolus bombe bombs bonce bonds boned boner bones bongo bongs bonks bonne bonny bonus bonze boobs booby booed books booms boong boons boors boost booth boots booty booze boozy borak borax bored borer bores boric borne boron bosky bosom boson bossy botch botel bothy bough boule bound bouse bouts bovid bowed bowel bower bowls bowse boxed boxen boxer boxes boyar boyla bozos brace brach bract brads braes brags braid brail brain brake brand brant brash brass brats brave bravo brawl brawn braxy brays braze bread break bream brede breed brent breve brews bribe brick bride brief brier brigs brill brims brine bring brink briny brisk brits broad broch brock broil broke bronc brood brook broom brose broth brown brows bruin bruit brume brunt brush brute bubal bubba bucko bucks buddy budge bueno buffo buffs buggy bugle buhls build built bulbs bulge bulgy bulks bulky bulla bulls bully bumph bumps bumpy bunch bunco bungs bunks bunny bunts buoys buran burbs buret burgh burgs burin burka burke burls burly burns burnt burps burro burrs burry bursa burse burst busby bused buses bushy busks busts busty butch buteo butte butts butty butut butyl buxom buyer bwana bylaw byres bytes byway cabal cabby caber cabin cable cabob cacao cache cacti cadet cadge cadre cafes caffs caged cager cages cagey caird cairn caked cakes calks calla calls calms calve calyx camel cameo campo camps campy canal candy caned caner canes canna canny canoe canon canso canst canto cants canty caped caper capes capon capos caput carat carbs cards cared carer cares caret cargo carks carny carob carol carom carpi carps carry carse carte carts carve cased cases casks caste casts catch cater catty cauda caulk cauls cause caved caver caves cavie cavil cawed cease cecal cecum cedar ceded ceder cedes cedis ceiba celeb cella cello cells celom cense cento cents ceorl cered ceres ceria ceric ceros certs cesar cesta chads chafe chaff chain chair chalk champ chant chaos chape chaps chard chare charm charr chars chart chary chase chasm chats chaws cheap cheat check cheek cheep cheer chefs chela chemo chert chess chest chevy chews chewy chiao chick chico chide chief child chili chill chimb chime chimp china chine ching chink chino chins chips chirk chirm chirp chirr chits chive chivy chock chocs choir choke choli chomp chook chops chord chore chose chows chron chubs chuck chufa chuff chugs chump chums chunk churl churn churr chute chyle chyme ciaos cider cigar cilia cimex cinch circa cirri cisco cited cites civet civic civil clack clade claim clamp clams clang clank clans claps claro clary clash clasp class clave clavi claws clays clean clear cleat cleek clefs cleft clepe clerk clews click cliff climb clime cline cling clink clips clits cloak clock clods clogs clomb clomp clone clonk clops close cloth clots cloud clout clove clown cloys clubs cluck clued clues clump clung clunk clvii clxii clxiv clxix clxvi coach coact coals coaly coast coati coats cobia coble cobra cocci cocks cocky cocoa cocos codas coded coder codes codex codon coeds cogon cohos coifs coign coils coins coirs coked cokes colas colds coles coley colic colly colon color colts colza comas combe combo combs comdg comer comes comet comfy comic comma compo comps conch condo conga conic conns contd conte conto contr cooed cooee cooks cools coomb coons coops coots copal copay coped coper copes copra copse coral cords cored corer cores corgi coria corks corky corms corns cornu corny corps corse cosec coset costa coste costs cotes cotta couch cough could count coupe coups court couth coven cover coves covet covey covin cowed cower cowls coxae coxed coxes coyer coyly coypu cozen craal crabs crack craft crags crake cramp crams crane crank crape craps crapy crash crass crate crave crawl craws crays craze crazy creak cream credo creed creek creel creep creme crepe crept cress crest crews cribs crick cried crier cries crime crimp crine crisp croak crock croft crone cronk crony crook croon crops crore cross croup crowd crown crows croze cruck crude cruel cruet cruft crumb crump cruse crush crust crwth crypt cryst cubby cubeb cubed cuber cubes cubic cubit cuddy cuffs cuing cukes culch culet culex culls cully culms culpa cults cumin cunts cupel cupid cuppa curbs curch curds curdy cured curer cures curet curia curie curio curls curly curry curse curve curvy cusec cushy cusks cusps cutch cuter cutey cutie cutin cutis cutty cutup cycad cycle cylix cymar cymas cymes cynic cysts cyton czars daces dacha dadas daddy daffy dagos dahls daily dairy daisy dales dally daman damar dames damns damps dance dandy dangs danio dared darer dares daric darky darns darts dated dater dates datum daube daubs daunt davit dawns dazed dazes dding deals dealt dears deary death debag debar debit debts debug debus debut decaf decal decay decks decor decoy decry dedal deems deeps defog degas deice deify deign deism deist deity dekko delay delft delis dells delta delve demit demob demon demur denar denim denom dense dents depot depth derby deriv derma derry desex desks deter detox deuce devil dewan dhobi dhole dhoti dhows dials diary diazo diced dicer dices dicey dicks dicot dicta didst diets diffs dight digit diked dikes dildo dills dilly dimer dimes dimly dinar dined diner dines dinge dingo dings dingy dinky dints diode dippy dipso direr dirge dirks dirty disco discs dishy disks distr ditch ditsy ditto ditty divan divas dived diver dives divot divvy diwan dixie dizen dizzy dobby dobla dobra dobro docks dodge dodgy dodos doers doffs doges doggo doggy dogie dogma doily doing dolce doled doles dolls dolly dolor dolts domed domes donas donee donga dongs donna donne donor dooms doors doozy doped doper dopes dopey dorks dorky dorms dorty dosed doses doted doter dotes dotty doubt douce dough douma douse doves dowdy dowel dower dowie downs downy dowry dowse doyen dozed dozen dozer dozes drabs draff draft drags drain drake drama drams drank drape drawl drawn draws drays dread dream drear dregs dress dried drier dries drift drill drink drips drive droid droit droll drone drool droop drops dross drove drown drubs drugs druid drums drunk drupe druse dryad dryer dryly duads duals ducal ducat duchy ducks ducky ducts duded dudes duels duets duffs dukes dulia dulls dully dulse dumbo dummy dumps dumpy dunce dunes dungs dunks dunno duomo duped duper dupes duple duppy durra durst durum dusky dusts dusty dutch duvet dwarf dweeb dwell dwelt dyads dyers dying dykes dynes eager eagle eagre eared earls early earns earth eased easel eases eaten eater eaves ebbed ebony echos eclat edema edged edger edges edict edify edits educe educt eerie effed egads egest egged egger egret eider eidos eight eikon eject eking eland elate elbow elder elect elegy elemi elfin elide elite elope elude elute elver elves email embay embed ember embow embus emcee emend emery emirs emits emmer emmet emoji emote empty enact enate ended endow endue enema enemy engin enjoy ennui ensue enter entry envoi envoy eosin epact epees ephah ephod ephor epics epoch epode epoxy equal equip equiv erase erect ergot ernes erode erose erred error eruct erugo erupt esker essay ester estop ether ethic ethos ethyl etnas etude etuis euros evade evens event evert every evict evils evite evoke ewers exact exalt exams excel exeat execs exert exile exine exist exits exons expat expel expos extol extra exude exult exurb eyras eyrir fable faced facer faces facet facts faddy faded fader fades fadge faena faffs fagot fails faint fairs fairy faith faked faker fakes fakir falls false famed fancy fango fangs fanny fanon faqir farad farce farci farcy fared farer fares farms farts fasts fatal fated fates fatly fatso fatty fatwa faugh fault fauna fauns fauve faves favor favus fawns faxed faxes fayer fazed fazes fears feast feats fecal feces fecit feeds feels feeze feign feint felid fella fells felly felon felts femme femur fence fends fenny feoff feral feria fermi ferns ferny ferry fests fetal fetch feted fetes fetid fetor fetus feuar feuds fever fewer feyly fiats fiber fiche fichu ficus fidge fiefs field fiend fiery fifer fifes fifth fifty fight filar filch filed filer files filet fills filly films filmy filth filum final finch finds fined finer fines finis finks finny fired firer fires firms firry first firth fiscs fishy fists fitch fitly fiver fives fixed fixer fixes fizzy fjeld fjord flack flags flail flair flake flaky flame flank flans flaps flare flash flask flats flaws flawy flays fleam fleas fleck fleer flees fleet flesh flews flick flied flier flies fling flint flips flirt flite flits float flock flocs floes flogs flong flood floor flops flora flory floss flour flout flown flows flubs flues fluff fluid fluke fluky flume flump flung flunk fluor flush flute fluty flyby flyte foals foams foamy focal focus foehn foggy foils foist folds folia folic folie folio folks folly fonts foods fools foots footy foray forby force fordo fords fores forge forgo forks forme forms forte forth forts forty forum fossa fosse fouls found fount fours fovea fowls foxed foxes foyer frack frags frail frame franc frank fraps frats fraud frays freak freed freer frees fremd frena fresh frets friar fried fries frigs frill frisk frith fritz frize frizz frock frogs frond frons front frore frosh frost froth frown froze fruit frump fryer fubsy fucks fucus fudge fuels fugal fuggy fugue fulls fully fumed fumes funds fungi fungo funks funky funny furan furls furor furry furze furzy fused fusee fuses fusil fussy fusty futon fuzzy gabby gable gadid gaffe gaffs gaily gains gaits galah galas galea gales galls galop gamba gamed gamer games gamic gamin gamma gammy gamps gamut ganef gangs ganja ganof gaped gapes gappy garbs garth gases gasps gassy gated gater gates gator gauds gaudy gauge gaunt gaurs gauss gauze gauzy gavel gawks gawky gawps gayer gazed gazer gazes geans gears gecko geeks geeky geese geest gelds gelid gemma gemmy gemot genes genet genic genie genii genip genit genoa genre genro gents genus geode geoid gerah germs germy gesso getup ghats ghazi ghees ghost ghoul ghyll giant gibed giber gibes giddy gifts gigot gigue gilds gills gilts gimel gimme gimps gimpy ginny gipon girds girls girly giros girth girts gites given giver gives gizmo glace glade glads glair gland glans glare glary glass glaze gleam glean glebe glede gleet glens glias glide glint glitz gloam gloat globe globs gloms gloom glory gloss glove glows gloze glued glues gluey glume gluon gluts glyph gnarl gnash gnats gnaws gnome goads goals goats godly goers gofer going golds golem golfs golly gonad goner gongs gonif gonks gonna gonzo goods goody gooey goofs goofy gooks goons goose goosy gopak goral gored gores gorge gorps gorse goths gotta gouge gourd gouty gowan gowns goyim grabs grace grade grads graft grail grain grams grand grans grant grape graph grasp grass grate grave gravy grays graze great grebe greed green greet greps gride grids grief grift grill grime grimy grind grins gripe grips grist grith grits groan groat groin groks groom grope gross grosz grots group grout grove growl grown grows grubs gruel grues gruff grume grump grunt guaco guano guans guard guars guava gucks guess guest guide guild guile guilt guise gulag gulas gulch gules gulfs gulls gully gulps gumbo gumma gummy gunge gungy gunky gunny guppy gurge gurus gushy gussy gusto gusts gusty gutsy gutta gutty guyed guyot gypsy gyral gyres gyron gyros gyrus gyved gyves habit hacek hacks hades hadst hafiz hafts haiku hails hairs hairy hajes hajji hakes hakim halal haled haler hales halls halms halon halos halts halve hamal hames hammy hamza hance hands handy hangs hanks haole haply happy hards hardy hared harem hares harks harms harps harpy harry harsh harts hasps haste hasty hatch hated hater hates haugh haulm hauls haunt haven haver haves havoc hawed hawks hawse hayed hazan hazed hazel hazer hazes hdqrs heads heady heals heaps heard hears heart heath heats heave heavy heder hedge heeds heels hefts hefty heirs heist helix hello hells helms helot helps helve hemal hemic hemin hence henge henna henry herbs herby herds heres heron hertz heths hewed hewer hexad hexed hexer hexes hexyl hicks hided hider hides highs hight hijab hiked hiker hikes hills hilly hilts hilum hinds hinge hings hinny hints hippo hippy hired hirer hires hitch hived hives hoard hoars hoary hobby hobos hocks hocus hoers hogan hoick hoist hoked hokes hokey hokku hokum holds holed holes holey holly homed homer homes homey homos honed honer hones honey honks honky honor hooch hoods hooey hoofs hooks hooky hoops hoots hoped hopes horah horal horas horde horme horns horny horol horse horst hosed hoses hosta hosts hotel hotly hough hound houri hours house hovel hover howdy howls hubby huffs huffy huger hulas hulks hulky hulls human humic humid humor humph humps humpy humus hunch hunks hunky hunts hurds hurls hurry hurst hurts husks husky hussy hutch hydra hydro hyena hying hymen hymns hyoid hyped hyper hypes hypha hypos hyrax hyson iambi iambs ichor icier icily icing icons ictus ideal ideas idiom idiot idled idler idles idols idyll igloo ihram ileac ileal ileum ileus iliac ilium illus image imago imams imbue imide imine immix impel imper imply inane inapt inbox inced incur incus indef index indic indie induc inept inert infer infin infix infra ingle ingot inion inkle inlay inlet inner innit inorg input inset instr intel inter intis intro inure inurn ioctl iodic ionic iotas irade irate irked irons irony irreg isles islet issei issue istle itchy items ivied ivies ivory ixtle izard jabot jacal jacks jaded jades jaggy jails jakes jalap jambs jammy japan japed japer japes jatos jaunt jawed jazzy jeans jebel jeeps jeers jello jells jelly jemmy jenny jerid jerks jerky jerry jests jetty jewel jibed jibes jiffs jiffy jihad jilts jimmy jingo jinks jinni jived jiver jives jivey jocko jocks joeys johns joins joint joist joked joker jokes jokey jolly jolts jolty jorum joule joust jowls jowly joyed judge jugal jugum juice juicy jujus julep jumbo jumps jumpy junco junks junta jupon jural jurat jurel juror jutty kafir kaiak kails kakis kalif kalis kalpa kanji kanzu kaons kaphs kapok kappa kaput karat karma karst karts kasha kauri kavas kayak kayos kazoo kebab kedge keels keens keeps kelly kenaf kendo kente kepis kerne ketch kevel keyed khaki khans kheda khoum kiang kibes kicks kicky kiddo kikes kills kilns kilos kilts kinas kinda kinds kines kings kinin kinks kinky kinos kiosk kited kites kitty kiwis klong kloof kluge klutz knack knaps knave knead kneed kneel knees knell knelt knife knish knits knobs knock knoll knots knout known knows knurl koala koans kobos kohls koine kolas kooks kooky kopje korma koses kotos kraal kraft krait kraut krill krona krone kroon kudos kudus kudzu kukri kulak kurus kvass kyats kyles kylix label labia labor laced lacer laces lacks laded laden lades ladle lagan lager laird lairs laity laker lakes lakhs lamas lambs lamed lamer lames lamia lamps lanai lance lands lanes lanky lapel lapin lapse larch lards lardy lares large largo larks larum larva lased laser lases lasso lasts latch lated later latex lathe lathi laths lathy latke latte lauds laugh lavas laved laver laves lawns laxer laxly layer layup lazar lazed lazes leach leads leafs leafy leaks leaky leans leaps leapt learn lease leash least leave ledge leech leeks leers leery lefts lefty legal leges leggy legit leman lemma lemme lemon lemur lends lenis lento leone leper lepta lethe letup levee level lever levin lewis lexer lexis liana liard liars libel liber libra licit licks lidos liege liens lifer lifts ligan liger light liked liken liker likes lilac lilos lilts limbo limbs limed limen limes limey limit limns limos limps lindy lined linen liner lines lingo lings linin links lints linty lions lipid lippy lisle lisps lists litas liter lithe litho lived liven liver lives livid livre llama llano loach loads loafs loams loamy loans loath lobar lobby lobed lobes local locks locos locum locus loden lodes lodge loess lofts lofty logan loges loggy logia logic login logon logos loins lolls lolly loner longe longs looby looks looms loons loony loops loopy loose loots loped loper lopes loppy loran lords loris lorry losel loser loses lotas lotic lotto lotus lough louis loupe lours louse lousy louts loved lover loves lovey lowed lower lowly loyal luaus lubed lubes lubra lucid lucks lucky lucre ludic luffa luffs luged luges lulls lulus lumen lumps lumpy lunar lunch lunge lungi lungs lupus lurch lured lures lurex lurgy lurid lurks lushy lusts lusty lutes luxes lweis lxvii lying lymph lynch lyres lyric lyses lysin lysis lyssa lytic lytta macaw maced maces macho macle macro madam madly mafia mages magic magma magus maids mails maims mains maize major maker makes makos malar males malls malts malty mamas mamba mambo mamey mamma mammy manas manat maned manes manga mange mango mangy mania manic manky manly manna manor manse manta manuf maple maras march marcs mares marge maria marka marks marls marly marry marsh marts maser masks mason massy masts match mated mater mates matey matin matte matzo mauls maund mauve maven mavis maxed maxes maxim maxis maybe mayor mayst mazer mazes meals mealy means meant meany meats meaty mecca medal media medic meets meiny melds melee melic melon melts memes memos mends menus meows mercy meres merge merit merle merry mesas mesic mesne meson messy metal meted meter metes meths metic metis metro mewed mewls mezzo micks micro middy midge midis midst miens miffs miffy might miked mikes mikva milch miler miles milfs milia milit milks milky mills milos milts mimed mimer mimes mimic mince minds mined miner mines mingy minim minis minke minks minor mints minty minus mired mires mirin mirth mirza misdo miser missy mists misty miter mites mitis mitts mixed mixer mixes mneme moans moats mocha mocks modal model modem modes moggy mogul mohur moils moire moist mokes molal molar molas molds moldy moles molls molly molts mommy monad monas monde money mongo monks monte month mooch moods moody mooed moons moony moors moose moots moped moper mopes mopey moral moray morel mores morns moron morph morse mosey mossy motel motes motet moths mothy motif motor motte motto moues mound mount mourn mouse mousy mouth moved mover moves movie mowed mower moxie mucin mucks mucky mucor mucro mucus muddy mudra muffs mufti muggy mujik mulch mulct mules muley mulla mulls multi mummy mumps munch mungs muons mural murex murks murky murre mused muser muses mushy music musky mussy musth musts musty muted muter mutes mutts muzak muzzy myall mycol mynas myrrh myths naans nabob nacho nacre nadir naevi naiad naifs nails naira naive naked naker nakfa named namer names nance nancy nanny napes nappe nappy narcs nards nares naris narky nasal nasty natal natch nates natty naval navar navel naves navig navvy nawab neaps nears neath necks needs needy negro negus neigh nelly neper neral nerds nerdy nerve nervy nests netty neume never nevus newel newer newly newsy newts nexus ngwee nicer niche nicks nidus niece niffy nifty nigga night nihil nimbi nimby nines ninja ninny ninon ninth nipas nippy nisei nisus niter nitid nitro nitty nival nixed nixes nobby noble nobly nocks nodal noddy nodes nodus noels nohow noise noisy nomad nomen nonce nones nonet nooks nooky noons noose noria norms north nosed noses notch noted notes notum nouns novae novas novel noway nubby nuder nudes nudge nuked nukes nulls numbs numen numis nurse nutty nyala nylon nymph oaken oakum oared oases oasis oasts oaten oaths obeah obeli obese obeys obits objet oboes oboli occas occur ocean ocher ocker ocrea octad octal octan octet oculi odder oddly odeon odeum odium odors offal offed offer often ogeed ogham ogive ogled ogler ogles ogres ohmic oiled oiler oinks okapi okays okras olden older oldie oleic olein oleum olive ollas ology omasa omber omega omens omits onion onset ontic oohed oomph ootid oozed oozes opahs opals opens opera opine oping opium opted optic orals orang orate orbit orcas order oread organ oriel orlop ornis orris osier osmic other ottar otter ought ounce ouphe ousel ousts outdo outed outer outgo outre outta ouzel ouzos ovals ovary ovate ovens overs overt ovine ovoid ovolo ovule owing owlet owned owner oxbow oxide oxime ozone paced pacer paces pacey pacha packs pacts paddy padre paean paeon pagan paged pager pages pails pains paint pairs paisa paled paleo paler pales palls pally palms palmy palsy pampa panda paned panel panes panga pangs panic panne pansy panto pants papal papas paper pappy paras parch pared parer pares pareu parka parks parky parol parrs parry parse parts party parve pasha pashm passe pasta paste pasts pasty patch paten pates paths patin patio patly patsy patty pause pavan paved paves pavid pavis pawed pawls pawns paxes payed payee payer peace peach peags peaks peaky peals peans pearl pears peart peaty pebas pecan pecks pedal peeks peels peens peeps peers peeve pekan pekes pekoe pelts penal pence pends penis penna penne penni penny peons peony peppy perch perdu peril peris perks perky perms perry perse pervs pesky pesos pesto pests pesty petal peter petit petty pewee pewit phage phase pheon phial phish phlox phone phons phony photo phots phren phyla phyle piano picks picky picot picul piece piers pieta piety piggy piing pikas piked piker pikes pilaf pilch piled pilei piles pills pilot pimps pinch pined pines piney pings pinko pinks pinna pinny pinon pinta pinto pints pinup pions pious piped piper pipes pipit pique pirog piste pitas pitch piths pithy piton pitta pivot pixel pixie pizza place plage plaid plain plait plane plank plans plant plash plasm plate plats platy playa plays plaza plead pleas pleat plebe plebs plena plica plied plier plies ploce plods plonk plops plots plows ploys pluck plugs plumb plume plump plums plumy plunk plush poach pocks pocky poddy poems poesy poets pogey pogge poilu point poise poked poker pokes pokey polar poled poler poles polio polis polit polka polls polyp polys pomes pommy ponce poncy ponds pones pongs pooch poods pooed poofs poohs pooka pools poons poops popes poppa poppy popup porch pored porer pores porgy porky porno ports posed poser poses posit posse posts potto potty pouch poufs poult pound pours pouts pouty power poxes prams prana prang prank prase prate prats prawn prays preen preps presa press prexy preys price prick pride pried prier pries prigs prime primo primp prink print prion prior prism privy prize probe prods proem profs prole promo prone prong proof propr props prose prosy proud prove prowl prows proxy prude prune psalm pseud pshaw psoas psych pubes pubic pubis pucka pucks pudgy puffs puffy puked pukes pukka pulas puled puler pules pulls pulps pulpy pulse pumas pumps punch pungs pungy punks punts pupae pupal pupil puppy puree purer purge purls purrs purse pursy pushy pussy putto putts putty pwned pygmy pylon pyoid pyres pyxes pyxie pzazz qibla qophs quack quads quaff quail quake quaky quale qualm quant quark quart quash quasi quass quays quean queen queer quell quern query quest queue quick quids quiet quiff quill quilt quine quins quint quips quipu quire quirk quirt quite quits quoin quoit quota quote quoth rabbi rabid raced racer races racks racon radar radii radio radix radon rafts ragas raged rages ragga ragis raids rails rains rainy raise rajah rajes raked raker rakes rales rally ramen ramie ramps rance ranch randy ranee range rangy ranks rants raped raper rapes rapid rared rarer rares rasps raspy ratal ratan rated ratel rater rates rathe ratio ratty raved ravel raven raver raves ravin rawer rayon razed razee razes razor reach react ready realm reals reams reaps rearm rears reata reave rebec rebel rebid rebus rebut recap recce recon recti recto recur recut redan redid redly redux redye reedy reefs reeks reeky reels reest reeve refer refit refix refry regal regex rehab reify reign reive rejig relax relay relic remap remex remit remix renal rends renew renin rents reorg repay repel reply repps repro reran rerun resat reset resew resin resit resow rests retch retie retro retry reuse revel revet revue rewed rheas rheum rhino rhomb rhumb rhyme rials riant riata riced ricer rices ricks rider rides ridge ridgy riels rifer riffs rifle rifts right rigid rigor riled riles rille rills rimed rimes rinds rings rinks rinse riots ripen riper risen riser rises rishi risks risky rites ritzy rival rived riven river rives rivet riyal roach roads roams roans roars roast robed robes robin roble robot rocks rocky rodeo roger rogue roils roily roles rolls roman romeo romps ronde rondo roods roofs rooks rooky rooms roomy roose roost roots roped roper ropes roque roses rosin rotas rotls rotor roues rouge rough round rouse roust route routs roved rover roves rowan rowdy rowed rowel rower royal rubel rubes ruble ruche rucks rudds ruddy ruder ruffs rugby ruing ruins ruled ruler rules rumal rumba rumen rummy rumor rumps runes rungs runic runny runts runty rupee rural ruses rushy rusks rusts rusty ruths rutty saber sabin sable sabot sabra sacks sacra sades sadhu sadly safer safes sagas sager sages saggy sahib saiga sails saint saith saker sakes salad salep sales sally salmi salol salon salpa salsa salts salty salve salvo samba sambo sames samey sands sandy saner sapid sapor sappy saran sards sarge saris sarky saros sasin sassy satay sated satem sates satin satyr sauce saucy sauna saury saute saved saver saves savor savoy savvy sawed sawer saxes sayer scabs scads scags scald scale scalp scaly scamp scams scans scant scape scare scarf scarp scars scary scats scend scene scent schmo schwa scion scoff scold scone scoop scoot scope score scorn scour scout scowl scows scrag scram scrap scree screw scrim scrip scrod scrog scrub scrum scuba scudo scuds scuff scull sculp scums scups scurf scuta scute scuts seals seams seamy sears seats sebum secco sects sedan sedge sedgy sedum seeds seedy seeks seels seems seeps seers segno segue seine seise seism seize selah sells semen semis sends senna senor sense sente sepal sepia sepoy septa septs serai serer serfs serge serif serin serow serum serve servo setae setts setup seven sever sewan sewed sewer sexed sexes sexts shack shade shads shady shaft shags shahs shake shako shaky shale shall shalt shame shams shank shape shard share shark sharp shave shawl shawm shays sheaf shear sheds sheen sheep sheer sheet shelf shell shend shewn shews shied shier shies shift shill shims shine shins shiny ships shire shirk shirr shirt shits shiva shive shivs shoal shoat shock shoes shone shook shool shoos shoot shops shore short shote shots shout shove shown shows showy shred shrew shrub shrug shuck shuns shunt shush shuts shyer shyly sibyl sicko sicks sided sides sidle siege sieve sifts sighs sight sigil sigma signs sikas silds silks silky sills silly silos silts silty silva simar simba since sines sinew singe sings sinks sinus sired siren sires sisal sises sissy sitar sited sites situs sixes sixth sixty sizar sized sizer sizes skald skate skean skeet skegs skein skelp skeps skews skids skied skier skies skiff skill skimp skims skink skins skint skips skirl skirr skirt skite skits skive skoal skosh skuas skulk skull skunk slabs slack slags slain slake slams slang slant slaps slash slate slats slaty slave slays sleds sleek sleep sleet slept slews slice slick slide slier slime slims slimy sling slink slips slits slobs sloes slogs sloop slope slops slosh sloth slots slows slubs slued slues sluff slugs slump slums slung slunk slurp slurs slush sluts slyly slype smack small smalt smarm smart smash smaze smear smell smelt smews smile smirk smite smith smock smogs smoke smoko smoky smolt smote smurf smuts snack snafu snags snail snake snaky snaps snare snarf snark snarl snath sneak sneck sneer snick snide sniff snipe snips snits snobs snogs snood snook snoop snoot snore snort snots snout snows snowy snubs snuff snugs soaks soaps soapy soars soave sober socks socle sodas sofar sofas softa softy soggy soils solan solar soldo soled soles solid solon solos solus solve somas sonar sonde sones songs sonic sonly sonny sooth sooty sopor soppy sorbs sorer sores sorgo sorry sorta sorts sorus sough souks souls sound soups soupy sours souse south sowed sower space spade spahi spake spall spams spang spank spans spare spark spars spasm spate spats spawn spays speak spear speck specs speed spell spend spent speos sperm spews spica spice spics spicy spied spiel spier spies spiff spike spiky spile spill spine spins spiny spire spiry spite spits spitz spivs splat splay split spoil spoke spoof spook spool spoon spoor spore sport spots spout sprag sprat spray spree sprig sprit sprog sprue spuds spued spues spume spumy spunk spurn spurs spurt sputa squab squad squat squaw squib squid sruti stabs stacc stack staff stage stags stagy staid stain stair stake stale stalk stall stamp stand stane stang stank staph stare stark stars start stash state stats stave stays stdio stead steak steal steam steed steel steep steer stein stela stele stems steno stent steps stere stern stets stews stich stick sties stiff stile still stilt sting stink stint stipe stirk stirs stoat stock stoic stoke stole stoma stomp stone stony stood stook stool stoop stope stops store stork storm story stoss stoup stout stove stows strap straw stray strep strew stria strip strop strow stroy strum strut stubs stuck studs study stuff stull stump stung stunk stuns stunt stupa stupe style styli suave sucks sucre sudor sudsy suede suety sugar suing suint suite suits sulci sulfa sulks sulky sully sumac summa sumps sunny sunup super suppl supra surah sural suras surds surer surfs surge surgy surly surra sushi sutra swabs swage swags swain swale swami swamp swank swans swaps sward swarm swart swash swath swats sways swear sweat swede sweep sweet swell swept swift swigs swill swims swine swing swink swipe swirl swish swizz swoon swoop sword swore sworn swots swung sycee sylph syncs synod synop synth syrup sysop tabby tabes tabla table taboo tabor tacet tache tacit tacks tacky tacos taffy tafia taiga tails taint takas taken taker takes takin talas taler tales talks talky tally talon taluk talus tamed tamer tames tamis tammy tamps tango tangs tangy tanka tanks tansy tanto tapas taped taper tapes tapir tapis tardy tared tares targe tarns taros tarot tarps tarry tarsi tarts tarty taser tasks tasse taste tasty tater tatty taunt taupe tawny taxed taxer taxes taxis taxon tayra tazza teach teaks teals teams tears teary tease teats techs techy teddy teems teens teeny teeth teleg telex telic tells telly tempo temps tempt tench tends tenet tenge tenia tenne tenno tenon tenor tense tenth tents tepee tepid terce terms terns terra terry terse tesla testa tests testy teths tetra texts thane thank thaws thebe theca thees theft thegn their theme theol there therm these theta thews thewy thick thief thigh thill thine thing think thins thiol third thole thong thorn thorp those thous three threw throb throe throw thrum thuds thugs thuja thumb thump thunk thuya thyme tiara tibia tical ticks tidal tided tides tiers tiffs tiger tight tigon tilde tiled tiler tiles tills tilth tilts timed timer times timid tinct tinea tined tines tinge tings tinny tints tipsy tired tires titan titch titer tithe titis title titty tizzy toads toady toast today toddy toeas toffs togas toile toils tokay toked token tokes tolan tolar tolls tolly tolus tolyl tombs tomes tonal toned toner tones tonga tongs tonic tonne tonus tools tooth toots topaz toped topee toper topes topic topog toque torch torii torrs torse torsk torso torte torts torus total toted totem toter totes touch tough tours touts towed towel tower towns toxic toxin toyed trace track tract trade trail train trait tramp trams trans traps trash trass trave trawl trays tread treas treat treed treen trees treks trend tress trews treys triad trial tribe trice trick tried trier tries trike trill trims trine trios tripe trips trite troat troll tromp trona trons troop trope troth trots trout trove trows troys truce truck trued truer trues trugs trull truly trump trunk truss trust truth tryma tryst tubal tubas tubby tubed tuber tubes tucks tufts tufty tulip tulle tumid tummy tumor tunas tuned tuner tunes tunic tunny tuple tuque turbo turds turfs turfy turns turps tushy tusks tutor tutti tutty tutus tuxes twain twang twats tweak tweed tween tweet twerk twerp twice twigs twill twine twink twins twirl twist twits twixt tying tykes typal typed types typos tyros udder uhlan ukase ulcer ulema ulnae ulnar ultra umbel umber umbra umiak umped unapt unarm unary unbar unbid unbox uncap uncle uncut under undid undue unfed unfit unfix unify union unite unity unjam unlay unlit unman unmet unpeg unpen unpin unrig unsay unset unsex untie until unwed unwon unzip upend upped upper upset urban uredo urged urger urges urial urine usage users usher using usual usurp usury uteri utile utter uveas uvula vagal vague vagus vales valet valid valor valse value valve vamps vampy vanda vanes vaped vapes vapid vapor varas varia varix varus varve vases vasts vasty vatic vault vaunt vedic veeps veers veery vegan veges veils veins veiny velar velds velum venae venal vends venge venin venom vents venue verbs verge versa verse verso verst vertu verve vesta vests vetch veter vexed vexes vials viand vibes vicar viced vices video views viewy vigil vigor viler villa villi vimen vines vinic vinyl viola viols viper viral vireo virga virtu virus visas vised vises visit visor vista vitae vital vitta vivas vivid vixen vocab vocal vodka vogue voice voids voila voile volar voles volts volva vomer vomit voted voter votes vouch vouge vowed vowel vower vulva vying wacke wacko wacks wacky waded wader wades wadge wadis wafer wafts waged wager wages wagon wahoo waifs wails wains waist waits waive waked waken wakes waldo waled wales walks walls wally waltz wands waned wanes wanks wanly wanna wants wards wares warez warms warns warps warts warty washy wasps waste watch water watts waved waver waves waxed waxen waxes wazoo weald weals weans wears weary weave webby weber wedge weeds weedy weeks weens weeny weeps weepy weest wefts weigh weird weirs wekas welds wells welly welsh welts wench wends wersh wetly whack whale whams whaps wharf whats wheal wheat wheel wheen whelk whelm whelp whens where whets which whiff while whims whine whins whiny whips whipt whirl whirs whish whisk whist white whits whity whole whomp whoop whops whore whorl whose whoso whsle whups wicks widen wider wides widow width wield wight wikis wilds wiled wiles wills willy wilts wimps wimpy wince winch winds windy wined wines wings winks winos winze wiped wiper wipes wired wirer wires wirra wised wiser wises wisps wispy witch withe withy witty wived wives wizen woald wodge woken wolds wolfs woman wombs women wonks wonky woods woody wooed wooer woofs wools woops woozy words wordy works world worms wormy worry worse worst worth would wound woven wowed wrack wraps wrath wreak wreck wrens wrest wring wrist write writs wrong wrote wroth wrung wryer wryly wurst wussy xcvii xebec xenia xenon xeric xerox xrefs xterm xviii xxiii xxvii xxxii xxxiv xxxix xxxvi xylem xylol yacht yahoo yakka yamen yanks yapok yapon yappy yards yarns yawed yawls yawns yawps yeahs yeans yearn years yeast yeggs yells yelps yenta yeses yetis yield yikes yobbo yodel yodle yogic yogis yoked yokel yokes yolks yonks young yours youth yowls yucca yucky yukky yulan yummy yurts zaire zamia zappy zarfs zayin zazen zebec zebra zebus zeros zests zesty zetas zibet zilch zincs zines zings zingy zippy zitis zloty zonal zoned zones zooid zooms zorch zoril ";

  // ---------- Table storage ----------
  // Each tab is a table with the columns in SHEETS (index.js makes them). Rows come back in the order they were saved.
  function readSheet_(name) { return DB.rows(name); }
  // Saves a whole tab: only rows that changed are written.
  function writeSheet_(name, rows) { DB.sync(name, rows); }

  // ---------- The board in memory ----------
  // The Durable Object keeps the board loaded between requests, so reads are instant. Every save refreshes the copy.
  // Each load hands out a fresh copy, so a change that's abandoned halfway never leaks into the next request.
  var MEM_ = {};
  var HOLDING_LOCK_ = false; // (kept from the Google days, when changes held a lock)
  function cached_(key, fast, read) {
    if (MEM_[key] == null) MEM_[key] = JSON.stringify(read());
    return JSON.parse(MEM_[key]);
  }
  function cachePut_(key, val) { MEM_[key] = JSON.stringify(val); }
  // After an import, or a request that failed and was rolled back: read everything from the tables again.
  function forgetCopies_() { MEM_ = {}; }
  function stampOf_(key) { return PROPS.getProperty("stamp_" + key) || ""; }
  function newStamp_(key) { // after every save: a fresh stamp, so pages know their copy of the board is out of date
    var st = Date.now() + "-" + Math.floor(Math.random() * 1e6);
    PROPS.setProperty("stamp_" + key, st);
    return st;
  }

  // (fast is kept from the Google days; the copy in memory is always current now.)
  function loadState_(fast) { return cached_("state", fast, readState_); }
  function loadGames_(fast) { return cached_("games", fast, readGames_); }
  function loadChat_(fast) { return cached_("chat", fast, readChat_); }

  function readState_() {
    var employees = readSheet_("Employees").map(function (r) {
      return { id: String(r.id), name: String(r.name), title: String(r.title || ""),
        gold: Number(r.gold) || 0, plat: Number(r.plat) || 0,
        beersClaimed: Number(r.beersClaimed) || 0, packsClaimed: Number(r.packsClaimed) || 0,
        mtgPacksClaimed: Number(r.mtgPacksClaimed) || 0, avatar: String(r.avatar || ""),
        birthday: String(r.birthday || ""), started: String(r.started || ""), manager: mgrStyle(r.manager) };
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
        image: String(r.image || ""), imageLarge: String(r.imageLarge || ""), url: String(r.url || ""), edition: String(r.edition || ""),
        virtual: String(r.virtual) === "1" || r.virtual === true || r.virtual === 1 || undefined };
    });
    var mtgGames = readSheet_("MtgGames").map(function (r) {
      var players = [];
      try { players = JSON.parse(String(r.players)); } catch (e) {}
      return { id: String(r.id), t: Number(r.t) || 0, format: String(r.format), winners: String(r.winner).split(",").filter(Boolean),
        how: String(r.how || ""), players: players };
    });
    var settings = { theme: "default", lead: 7, rewards: cleanRewards(null) };
    readSheet_("Settings").forEach(function (r) {
      if (String(r.key) === "theme" && THEMES.indexOf(String(r.value)) >= 0) settings.theme = String(r.value);
      if (String(r.key) === "themeLead" && THEME_LEADS.indexOf(Number(r.value)) >= 0) settings.lead = Number(r.value);
      if (String(r.key) === "awards") { try { var aw = JSON.parse(String(r.value)); if (aw && typeof aw === "object") settings.awards = aw; } catch (e) {} }
      if (String(r.key) === "rewards") { try { settings.rewards = cleanRewards(JSON.parse(String(r.value))); } catch (e) {} }
      if (String(r.key) === "eotmOff") settings.eotmOff = String(r.value) === "true";
      if (String(r.key) === "awayOff") settings.awayOff = String(r.value) === "true";
      if (String(r.key) === "betsOff") settings.betsOff = String(r.value) === "true";
      if (String(r.key) === "packsOff") settings.packsOff = String(r.value) === "true";
      if (String(r.key) === "pullsAll") settings.pullsAll = String(r.value) === "true";
      if (String(r.key) === "staplerOff") settings.staplerOff = String(r.value) === "true";
      if (String(r.key) === "reviewOff") settings.reviewOff = String(r.value) === "true";
      if (String(r.key) === "beerOff") settings.beerOff = String(r.value) === "true";
      if (String(r.key) === "beerNames" && String(r.value) === "real") settings.beerNames = "real";
      if (String(r.key) === "adminStars") settings.adminStars = String(r.value) === "true";
      if (String(r.key) === "promo") { try { settings.promo = cleanPromo(JSON.parse(String(r.value))); } catch (e) {} }
      if (String(r.key) === "gamesOff") { try { var go = JSON.parse(String(r.value)); if (Array.isArray(go)) settings.gamesOff = go; } catch (e) {} }
      if (String(r.key) === "gameCap") { try { settings.gameCap = cleanCap(JSON.parse(String(r.value))); } catch (e) {} }
      ["months", "champs", "shouts", "eggs", "gameStars", "streaks", "bets", "fixes", "rips", "beerWall", "beerLast", "mice", "plant", "stapler", "desks", "deskPrices", "news", "reviewDates"].forEach(function (k) {
        if (String(r.key) === k) { try { var v = JSON.parse(String(r.value)); if (v && typeof v === "object") settings[k] = v; } catch (e) {} }
      });
    });
    return { employees: employees, matches: matches, feed: feed, pulls: pulls, mtgGames: mtgGames, settings: settings };
  }

  function saveState_(s) {
    var tz = TZ;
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
        rarity: p.rarity, price: p.price, cardId: p.cardId, image: p.image, imageLarge: p.imageLarge, url: p.url, edition: p.edition || "", virtual: p.virtual ? "1" : "" };
    }));
    writeSheet_("MtgGames", (s.mtgGames || []).map(function (g) {
      var ids = g.players.map(function (p) { return p.id; });
      var seatName = function (p) { return p.name ? p.name + " (guest)" : names([p.id]); };
      var byIdSeat = function (id) { return g.players.filter(function (p) { return p.id === id; })[0] || { id: id }; };
      return { id: g.id, t: g.t, date: fmt(g.t), format: g.format, winner: g.winners.join(","),
        winnerName: g.winners.map(function (id) { return seatName(byIdSeat(id)); }).join(" & "), how: g.how,
        playerNames: g.players.map(function (p) { return seatName(p) + (p.deck ? " (" + p.deck + ")" : ""); }).join(", "),
        players: JSON.stringify(g.players) };
    }));
    var settingRows = [{ key: "theme", value: (s.settings && s.settings.theme) || "default" },
      { key: "themeLead", value: s.settings && THEME_LEADS.indexOf(s.settings.lead) >= 0 ? s.settings.lead : 7 },
      { key: "rewards", value: JSON.stringify(rewards(s)) },
      { key: "promo", value: JSON.stringify(promo(s)) },
      { key: "eotmOff", value: s.settings && s.settings.eotmOff ? "true" : "false" },
      { key: "awayOff", value: s.settings && s.settings.awayOff ? "true" : "false" },
      { key: "betsOff", value: s.settings && s.settings.betsOff ? "true" : "false" },
      { key: "packsOff", value: s.settings && s.settings.packsOff ? "true" : "false" },
      { key: "pullsAll", value: s.settings && s.settings.pullsAll ? "true" : "false" },
      { key: "staplerOff", value: s.settings && s.settings.staplerOff ? "true" : "false" },
      { key: "reviewOff", value: s.settings && s.settings.reviewOff ? "true" : "false" },
      { key: "beerOff", value: s.settings && s.settings.beerOff ? "true" : "false" },
      { key: "beerNames", value: s.settings && s.settings.beerNames === "real" ? "real" : "office" },
      { key: "adminStars", value: s.settings && s.settings.adminStars ? "true" : "false" }];
    // award history: only saved once it exists, so awards held before it began are labelled that way
    if (s.settings && s.settings.awards) settingRows.push({ key: "awards", value: JSON.stringify(s.settings.awards) });
    if (s.settings && Array.isArray(s.settings.gamesOff)) settingRows.push({ key: "gamesOff", value: JSON.stringify(s.settings.gamesOff) });
    if (s.settings && s.settings.gameCap) settingRows.push({ key: "gameCap", value: JSON.stringify(cleanCap(s.settings.gameCap)) });
    ["months", "champs", "shouts", "eggs", "gameStars", "streaks", "bets", "fixes", "rips", "beerWall", "beerLast", "mice", "plant", "stapler", "desks", "deskPrices", "news", "reviewDates"].forEach(function (k) {
      if (s.settings && s.settings[k]) settingRows.push({ key: k, value: JSON.stringify(s.settings[k]) });
    });
    writeSheet_("Settings", settingRows);
    cachePut_("state", s, newStamp_("state"));
  }

  function json_(obj) { return JSON.stringify(obj); }

  // ===== Shared update logic (identical copy in index.html and worker/src/server.js) =====
  // Every change is sent as a small "op" so two people clicking at once don't overwrite each other.
  // Rewards are set by the admin. These are the defaults (the original beer & booster packs).
  var DEFAULT_REWARDS = {
    gold: { name: "Light Beer", icon: "🍺", cost: 3, price: 1.5 },
    plat: [{ name: "Pokémon Booster Pack", icon: "⚡", price: 4.99 }, { name: "Magic Booster Pack", icon: "🧙", price: 4.99 }],
    trade: 10
  };
  // 🍻 Beer Roulette: redeeming a beer spins for one of these, and it goes on your Beer Wall.
  // [key, name, tier (1 common … 5 legendary), can color, emoji, tagline]
  var BEERS = [
    ["lite", "Breakroom Light", 1, "#f2cf5b", "🍺", "Tastes like a Tuesday."],
    ["pils", "Reply-All Pilsner", 1, "#e5b13e", "📧", "Goes out to everyone."],
    ["wheat", "Casual Friday Wheat", 1, "#f4d98a", "🌾", "Jeans optional."],
    ["cooler", "Water Cooler Lager", 1, "#8fc3e3", "💧", "Pairs well with gossip."],
    ["monday", "Monday Mild", 1, "#b5aea2", "☕", "Mostly coffee."],
    ["ipa", "Synergy IPA", 2, "#6e9a39", "🌲", "Hoppy, aligned and leveraged."],
    ["porter", "Overtime Porter", 2, "#4b3427", "🌙", "Unpaid, but robust."],
    ["pto", "PTO Pale Ale", 2, "#e6983a", "🏖️", "Out of office. Do not reply."],
    ["stout", "Quarterly Stout", 2, "#2c1f18", "📊", "Up and to the right."],
    ["sour", "Team-Building Sour", 2, "#e4cf38", "🍋", "Trust fall in a can."],
    ["barley", "Corner Office Barleywine", 3, "#8c2c2c", "🛋️", "Has a window."],
    ["red", "Performance Review Red", 3, "#b23a2f", "📝", "Meets expectations."],
    ["party", "Holiday Party Ale", 3, "#2e7d4a", "🎄", "What happens here stays here."],
    ["parachute", "Golden Parachute", 4, "#d4af37", "🪂", "A soft landing, guaranteed."],
    ["keg", "Mystery Keg", 4, "#5b3a8c", "❓", "Found in the supply closet. Nobody asks."],
    ["reserve", "The Boss's Private Reserve", 5, "#151515", "👑", "Locked in the bottom drawer. Until now."],
    ["fax", "Fax Machine Lager", 1, "#d8cfae", "📠", "Still technically works."],
    ["cubicle", "Cubicle Kölsch", 1, "#e7d79a", "🗂️", "Four walls, no door, light body."],
    ["staffmtg", "Staff Meeting Session Ale", 1, "#e0b85a", "🗓️", "Recurring. Could've been an email."],
    ["copier", "Copier Jam Cream Ale", 1, "#efe4c4", "🖨️", "PC LOAD LETTER."],
    ["inbox", "Inbox Zero Lite", 1, "#bfe0ef", "📥", "A myth, like the beer."],
    ["deadline", "Deadline Double IPA", 2, "#b8862f", "⏰", "Due end of day. Strong."],
    ["expense", "Expense Report Amber", 2, "#b5632e", "🧾", "Receipt not found."],
    ["lunch", "Lunch & Learn Lager", 2, "#d9b54a", "🥪", "Free sandwiches, mandatory slides."],
    ["ping", "Notification Saison", 2, "#d7a24a", "🔔", "Ding. Ding. Ding."],
    ["orgchart", "Org Chart Oatmeal Stout", 2, "#3d2a1f", "🪜", "Who reports to whom? Nobody knows."],
    ["promo", "Promotion Pale Ale", 3, "#d8902f", "📈", "New title, same desk."],
    ["bonus", "Year-End Bonus Bock", 3, "#7a3b1e", "💰", "Smaller than expected, but sweet."],
    ["standing", "Standing Desk Stout", 3, "#2f2420", "🧍", "Ergonomic and robust."],
    ["retreat", "Company Retreat Tripel", 4, "#c98f2a", "⛺", "Trust falls, then three beers."],
    ["offsite", "Unlimited PTO Porter", 4, "#3a4a3a", "🌴", "Technically available. Nobody's had one."],
    ["unicorn", "The Unicorn Startup", 5, "#6a3fc0", "🦄", "Valued at a billion. Tastes like it."]
  ];
  var BEER_ODDS = [0, 10, 5, 2, 1, 0.4]; // chance weight by tier
  // The admin can switch to real beers (Settings → Features). Each one takes the slot (and rarity) of a made-up beer above,
  // so switching just relabels everyone's Beer Wall. Names only: the cans are colored by style, not by any brewery's design.
  // [name, can color, emoji, what it is]
  var REAL_BEERS = {
    lite: ["Bud Light", "#e9d27a", "🍺", "American light lager, from St. Louis."],
    pils: ["Coors Light", "#d9dde2", "🏔️", "Light lager, brewed in Golden, Colorado."],
    wheat: ["Miller Lite", "#f0d98c", "🍺", "Pilsner-style light lager, from Milwaukee."],
    cooler: ["Michelob Ultra", "#a9c6e3", "💧", "Low-carb light lager."],
    monday: ["Pabst Blue Ribbon", "#c9b98e", "🎀", "Classic American lager since 1844."],
    ipa: ["Sierra Nevada Pale Ale", "#7fa046", "🌲", "The pale ale from Chico, California."],
    porter: ["Guinness Draught", "#2a1d17", "🌑", "Irish dry stout, from Dublin."],
    pto: ["Blue Moon Belgian White", "#f2b25c", "🍊", "Belgian-style wheat ale, served with an orange slice."],
    stout: ["Samuel Adams Boston Lager", "#b9803a", "🏛️", "Vienna-style amber lager, from Boston."],
    sour: ["Modelo Especial", "#e8c24a", "🌞", "Mexican pilsner-style lager."],
    barley: ["Bell's Two Hearted IPA", "#c8762e", "🐟", "American IPA, from Kalamazoo, Michigan."],
    red: ["Founders Breakfast Stout", "#3a271c", "☕", "Coffee oatmeal stout, from Grand Rapids."],
    party: ["Allagash White", "#efe0a8", "🌾", "Belgian-style wheat beer, from Portland, Maine."],
    parachute: ["Pliny the Elder", "#c9a12e", "🌿", "Russian River's double IPA. Hard to find."],
    keg: ["Heady Topper", "#8a9c3a", "🥫", "The Alchemist's double IPA, from Vermont. Drink from the can."],
    reserve: ["Westvleteren 12", "#4a2a1a", "🏆", "Trappist quadrupel. Sold only at the abbey in Belgium."],
    // 🏙️ Cincinnati and nearby
    fax: ["Rhinegeist Cincy Light", "#f0dc8c", "🏙️", "Light lager from Over-the-Rhine."],
    cubicle: ["Rhinegeist Cougar", "#e9cf72", "🐆", "Light blonde ale from Over-the-Rhine."],
    staffmtg: ["Taft's Pils", "#ecd27a", "🛁", "German pilsner from Taft's, named for the president from Cincinnati."],
    copier: ["Braxton Storm", "#e4c565", "⛈️", "Golden cream ale from Covington, Kentucky."],
    inbox: ["Wiedemann's Bohemian Special", "#e2b85a", "🍺", "A revived local classic, brewed on Vine Street."],
    deadline: ["Rhinegeist Truth", "#c8913a", "👻", "Cincinnati's best-known IPA. Piney and citrusy."],
    expense: ["MadTree Happy Amber", "#b8612c", "🌳", "Caramelly amber ale from Oakley."],
    lunch: ["MadTree PSA", "#d6a84a", "🌳", "Proper Session Ale. Hoppy, easy-drinking."],
    ping: ["MadTree Psychopathy", "#c68a35", "🌳", "MadTree's IPA, from Oakley."],
    orgchart: ["Taft's Gavel Banger", "#c47f33", "⚖️", "American IPA from Taft's. A Cincinnati staple."],
    promo: ["Fifty West Autostrada", "#cf8a2e", "🚐", "IPA from Fifty West, on Route 50."],
    bonus: ["Listermann Nutcase", "#4a2c1d", "🥜", "Peanut butter porter from Listermann, brewing since 1991."],
    standing: ["Urban Artifact The Gadget", "#a8355a", "🫐", "Fruited sour, brewed in an old church in Northside."],
    retreat: ["Listermann Chickow!", "#6a3f24", "🌰", "Hazelnut double brown ale from Listermann's Triple Digit line."],
    offsite: ["MadTree Holly Days", "#d8c45a", "🍋", "Vanilla, lemon and bright hops."],
    unicorn: ["Three Floyds Dark Lord", "#151012", "🌑", "Imperial stout, sold once a year on Dark Lord Day."]
  };
  function beerInfo(settings, k) { // [key, name, tier, color, emoji, tagline], in whichever names the admin picked
    var b = BEERS.filter(function (x) { return x[0] === k; })[0], r = settings && settings.beerNames === "real" && REAL_BEERS[k];
    return b && r ? [b[0], r[0], b[2], r[1], r[2], r[3]] : b;
  }
  function beerFor(seed) { // the same number always pours the same beer
    var total = 0, i;
    for (i = 0; i < BEERS.length; i++) total += BEER_ODDS[BEERS[i][2]];
    var x = ((Math.floor(Number(seed) || 0) % 4294967296) / 4294967296) * total;
    for (i = 0; i < BEERS.length; i++) { x -= BEER_ODDS[BEERS[i][2]]; if (x < 0) return BEERS[i][0]; }
    return BEERS[0][0];
  }
  // 🎰 / 📦 The admin turns these on or off under ⚙️ Site Features (both start on), whatever the prizes are called.
  function rouletteOn(s) { return !(s && s.settings && s.settings.beerOff); }
  function packsOn(s) { return !(s && s.settings && s.settings.packsOff); }
  // 🚫 The Pull Wall only takes good pulls (unless the admin turns the rule off): Magic rares and mythics,
  // Pokémon Rare and up (Holo, Ultra, Illustration, Secret …), or any card worth $1 or more.
  function pullRuleOn(s) { return !(s && s.settings && s.settings.pullsAll); }
  // 🪴 The office plant: anyone can water it once a day. It dies 4 days after its last drink, and 4 drinks in one day drown it.
  var PLANT_DIES_H = 96, PLANT_DROWN = 4, PLANT_GAP_H = 20;
  // 🔴 Stapler heist: one red stapler lives on someone's card. Anyone can try to swipe it once a day (the server rolls: 70% get away
  // with it); the holder can lock it in a drawer for 2 hours once a day. Whoever holds it longest in a month wins the Milton Award.
  var STAPLER_ODDS = .7, STAPLER_LOCK_H = 2;
  function cleanReviewDates(d) { // { from: "12-15", to: "01-15" }, or null if either isn't a real day
    var ok = function (v) {
      var m = /^(\d\d)-(\d\d)$/.exec(String(v || ""));
      return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][+m[1] - 1];
    };
    return d && ok(d.from) && ok(d.to) ? { from: String(d.from), to: String(d.to) } : null;
  }
  function staplerOn(s) { return !(s && s.settings && s.settings.staplerOff); }
  function plantDead(P, t) { return !!(P && (P.dead || t - (Number(P.watered) || 0) >= PLANT_DIES_H * 36e5)); }
  // 🖥️ Desk decorating: everyone has a desk on their profile. Items are bought once with stars and kept for good.
  // cur: "gold" or "plat"; set: which shelf of the catalog ("rx", "tech", "it", "brag", or the office basics); wall: hangs on the cubicle wall; x (0-1000) and y (0-100): where it lands when it's new.
  var DESK_ITEMS = {
    cactus: { name: "Sad Cactus", cost: 1, cur: "gold", x: 90, y: 60 },
    flag: { name: "Tiny Flag", cost: 1, cur: "gold", x: 660, y: 20 },
    mug: { name: "#1-ish Employee Mug", cost: 1, cur: "gold", x: 640, y: 95 },
    papers: { name: "Tower of Paperwork", cost: 2, cur: "gold", x: 985, y: 15 },
    duck: { name: "Rubber Duck", cost: 2, cur: "gold", x: 310, y: 95 },
    poster: { name: "Motivational Poster", cost: 2, cur: "gold", wall: true, x: 160, y: 20 },
    clock: { name: "Clock Stuck at 4:59", cost: 2, cur: "gold", wall: true, x: 720, y: 10 },
    lava: { name: "Lava Lamp", cost: 3, cur: "gold", x: 200, y: 25 },
    bobble: { name: "Boss Bobblehead", cost: 3, cur: "gold", x: 760, y: 70 },
    cradle: { name: "Newton's Cradle", cost: 4, cur: "gold", x: 880, y: 85 },
    fish: { name: "Gary the Goldfish", cost: 5, cur: "gold", x: 0, y: 20 },
    trophy: { name: "Participation Trophy", cost: 1, cur: "plat", x: 340, y: 10 },
    // 💊 the pharmacy (every drug here is made up)
    chill: { name: "Giant Chill Pill", cost: 1, cur: "gold", set: "rx", x: 560, y: 95 },
    rxpad: { name: "Prescription for a Nap", cost: 1, cur: "gold", set: "rx", x: 430, y: 90 },
    pills: { name: "Bottle of Motivatrin", cost: 2, cur: "gold", set: "rx", x: 270, y: 45 },
    weekly: { name: "Workweek Pill Organizer", cost: 2, cur: "gold", set: "rx", x: 180, y: 100 },
    vial: { name: "Vial of Patience", cost: 2, cur: "gold", set: "rx", x: 720, y: 90 },
    mortar: { name: "Mortar and Pestle", cost: 3, cur: "gold", set: "rx", x: 930, y: 60 },
    // 🩺 health and wellness tech
    sanitizer: { name: "Family-Size Hand Sanitizer", cost: 1, cur: "gold", set: "tech", x: 610, y: 25 },
    eyechart: { name: "Passive-Aggressive Eye Chart", cost: 2, cur: "gold", set: "tech", wall: true, x: 330, y: 20 },
    watch: { name: "Judgmental Smartwatch", cost: 3, cur: "gold", set: "tech", x: 800, y: 100 },
    bpcuff: { name: "Blood Pressure Monitor", cost: 3, cur: "gold", set: "tech", x: 30, y: 100 },
    ekg: { name: "Meeting Heart Monitor", cost: 4, cur: "gold", set: "tech", wall: true, x: 985, y: 12 },
    skeleton: { name: "Skeleton Awaiting Approval", cost: 5, cur: "gold", set: "tech", x: 805, y: 0 },
    // 💾 the IT closet
    floppy: { name: "FINAL_final_v7 Floppy", cost: 1, cur: "gold", set: "it", x: 415, y: 100 },
    password: { name: "Very Secure Password", cost: 1, cur: "gold", set: "it", x: 480, y: 100 },
    cables: { name: "Box of Mystery Cables", cost: 1, cur: "gold", set: "it", x: 130, y: 85 },
    outage: { name: "Days Since Last Outage", cost: 2, cur: "gold", set: "it", wall: true, x: 30, y: 15 },
    phone: { name: "Phone Nobody Answers", cost: 2, cur: "gold", set: "it", x: 680, y: 80 },
    router: { name: "Router of Unknown Origin", cost: 2, cur: "gold", set: "it", x: 950, y: 90 },
    retro: { name: "Retro Computer", cost: 3, cur: "gold", set: "it", x: 230, y: 10 },
    headset: { name: "Escape-from-Reality Headset", cost: 3, cur: "gold", set: "it", x: 330, y: 70 },
    printer: { name: "Cursed Printer", cost: 4, cur: "gold", set: "it", x: 60, y: 20 },
    rack: { name: "The Entire Cloud", cost: 5, cur: "gold", set: "it", x: 900, y: 5 },
    robot: { name: "AI Intern", cost: 5, cur: "gold", set: "it", x: 700, y: 35 },
    drone: { name: "Unauthorized Drone", cost: 1, cur: "plat", set: "it", wall: true, x: 600, y: 5 },
    // 🏆 bragging rights: these show the desk owner's real, live numbers
    micecount: { name: "Mouse Catcher Plaque", cost: 1, cur: "gold", set: "brag", wall: true, x: 830, y: 5 },
    pongscore: { name: "Ping Pong Scoreboard", cost: 1, cur: "gold", set: "brag", wall: true, x: 505, y: 0 },
    mtgscore: { name: "Magic Duel Record", cost: 1, cur: "gold", set: "brag", wall: true, x: 225, y: 10 }
  };
  function deskItem(k) { return Object.prototype.hasOwnProperty.call(DESK_ITEMS, String(k)) ? DESK_ITEMS[String(k)] : null; }
  // The admin can change prices: settings.deskPrices = { item: { cost, cur } }, only for items that differ from DESK_ITEMS.
  function deskNow(s, k) { // an item at today's price
    var d = deskItem(k), P = s && s.settings && s.settings.deskPrices, p = d && cleanDeskPrices(P)[k];
    return d ? Object.assign({}, d, p || {}) : null;
  }
  // 🎴🍺 Your own pulls and beers can go on your desk too, for free: "card:<pull id>" or "beer:<beer key>" in a desk's `at`.
  var DESK_SHOW_MAX = 20; // cards and beers out at once
  function deskShow(s, id, item) { // may this person show this off? Only cards they pulled and beers on their own Beer Wall
    var k = String(item), v = k.slice(5), w = s && s.settings && s.settings.beerWall && s.settings.beerWall[id];
    if (k.indexOf("card:") === 0) return ((s && s.pulls) || []).some(function (p) { return p.id === v && p.emp === id; });
    if (k.indexOf("beer:") === 0) return !!w && Number(w[v]) > 0 && BEERS.some(function (b) { return b[0] === v; });
    return false;
  }
  function deskShown(s, id) { // the cards and beers on this desk (ones they no longer have don't count)
    return Object.keys(deskOf(s, id).at).filter(function (k) { return deskShow(s, id, k); });
  }
  function cleanDeskPrices(P) {
    var out = {};
    if (P && typeof P === "object") Object.keys(DESK_ITEMS).forEach(function (k) {
      var p = P[k], d = DESK_ITEMS[k], c = p && typeof p === "object" && p.cost !== null && p.cost !== "" ? Math.round(Number(p.cost)) : NaN;
      if (!(c >= 0 && c <= 99) || (p.cur !== "gold" && p.cur !== "plat")) return;
      if (c !== d.cost || p.cur !== d.cur) out[k] = { cost: c, cur: p.cur };
    });
    return out;
  }
  function deskOf(s, id) { // { own: { item: when }, at: { item: [x, y] } (not there = in the drawer), gold, plat: stars spent }
    var D = s && s.settings && s.settings.desks && s.settings.desks[id], obj = function (v) { return v && typeof v === "object" ? v : {}; };
    D = obj(D);
    return { own: obj(D.own), at: obj(D.at), gold: Number(D.gold) || 0, plat: Number(D.plat) || 0 };
  }
  function pullWorthy(p) {
    p = p || {};
    if ((Number(p.price) || 0) >= 1) return true;
    var r = String(p.rarity || "").toLowerCase();
    if (String(p.game) === "mtg") return /\b(rare|mythic|special|bonus)\b/.test(r);
    return /rare|legend|prime|break|ace spec|radiant|amazing|shiny/.test(r);
  }
  // ---------- Sticky note (admin-configurable; starts as the Archie's Armor fundraiser) ----------
  var PROMO_COLORS = ["theme", "pink", "yellow", "blue", "green", "orange", "purple", "white"]; // "theme" follows the site theme
  function defaultPromo() {
    return { on: true, title: "Help Archie",
      text: "Archie has a nano-rare gene variant. His family is raising money for the care that comes with a custom treatment made just for him.",
      url: "https://www.archiesarmor.com/#donate", button: "Donate",
      image: "https://www.archiesarmor.com/assets/archies-armor-logo-web.png", color: "pink" };
  }
  function cleanPromo(p) {
    if (!p || typeof p !== "object") return defaultPromo();
    var str = function (v, max) { return String(v == null ? "" : v).replace(/[\u0000-\u0009\u000b-\u001f]/g, "").trim().slice(0, max); };
    var url = str(p.url, 500), image = String(p.image || "").trim();
    if (url && !/^https?:\/\/[^\s"'<>]+$/i.test(url)) url = ""; // web links only
    if (!(/^https:\/\/[^\s"'<>]+$/i.test(image) && image.length <= 500) &&
        !(/^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+\/=]+$/i.test(image) && image.length <= 60000)) image = ""; // a web picture or a small upload
    return { on: p.on !== false, title: str(p.title, 40), text: str(p.text, 300), url: url, button: str(p.button, 30) || "Learn more",
      image: image, color: PROMO_COLORS.indexOf(p.color) >= 0 ? p.color : "yellow" };
  }
  function promo(s) { return (s && s.settings && s.settings.promo) || defaultPromo(); }
  // Points earned per calendar month (gold = 1, platinum = the trade price), for Employee of the Month. Keeps the last 3 months.
  // 🥚 Easter eggs people can find (the admin's profile lists them and who found each)
  var EGG_KEYS = ["konami", "stapler", "banner", "raise", "coin", "pin", "peel", "mouse", "dnc", "late", "friday", "monday", "april",
    "owl", "procrastinator", "typo", "slap", "coffee", "pizza", "hi5", "lights", "goldmouse", "platmouse"];
  function monthKey(t) { var d = new Date(t || Date.now()); return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2); }
  function tallyMonth(s, id, pts) {
    var M = s.settings.months && typeof s.settings.months === "object" ? s.settings.months : {}, k = monthKey();
    var m = M[k] = M[k] || {};
    m[id] = Math.max(0, (m[id] || 0) + pts);
    Object.keys(M).sort().slice(0, -3).forEach(function (x) { delete M[x]; });
    s.settings.months = M;
  }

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
  var THEMES = ["default", "christmas", "snow", "easter", "halloween", "newyear", "valentine", "stpatrick", "july4", "oktoberfest", "thanksgiving", "auto"];
  var THEME_LEADS = [0, 3, 7, 14]; // Auto theme: how many days before a holiday it switches on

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
    // "admin" is the built-in admin login, so nobody else can use it (or "Admin S.", "Administrator B.", and so on)
    if (/^admin/.test(n.toLowerCase().replace(/[^a-z]/g, ""))) return "Nice try. “Admin” is reserved for the real admin. Pick another name.";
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
    // Birthday: month and day only ("03-14"). Start date: "2021-06-01".
    var cleanBday = function (v) { v = String(v || ""); return /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) ? v : ""; };
    var cleanDay = function (v) { v = String(v || ""); return /^(19|20)\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) ? v : ""; };
    var cleanEmp = function (e) {
      return { id: str(e.id, 20), name: str(e.name, 40), title: str(e.title, 60),
        gold: num(e.gold), plat: num(e.plat), beersClaimed: num(e.beersClaimed), packsClaimed: num(e.packsClaimed),
        mtgPacksClaimed: num(e.mtgPacksClaimed), avatar: cleanAvatar(e.avatar), birthday: cleanBday(e.birthday), started: cleanDay(e.started),
        manager: mgrStyle(e.manager) };
    };
    var shouts = function () { return s.settings.shouts = Array.isArray(s.settings.shouts) ? s.settings.shouts : []; };
    var https = function (u) { u = str(u, 500); return /^https:\/\//.test(u) ? u : ""; };
    var cleanPull = function (p) {
      p = p || {};
      var c = { id: str(p.id, 20), t: Number(p.t) || Date.now(), emp: str(p.emp, 20), game: p.game === "mtg" ? "mtg" : "pokemon",
        cardId: str(p.cardId, 80), name: str(p.name, 80), setName: str(p.setName, 80), rarity: str(p.rarity, 40),
        image: https(p.image), imageLarge: https(p.imageLarge), url: https(p.url), edition: p.edition === "1st" ? "1st" : "",
        price: Math.min(1e6, Math.max(0, Math.round((Number(p.price) || 0) * 100) / 100)) };
      if (p.virtual === true || p.virtual === 1 || p.virtual === "1") { c.virtual = true; c.price = 0; } // 📦 from a digital pack: no dollar value
      return c.id && c.name && find(c.emp) ? c : null; // no picture is fine: the page shows a card back
    };
    // 🖊️ Who has to sign off on a fix: every player in a ping pong match, or everyone from the board in a Magic game (not guests).
    var fixSigners = function (g, mtg) {
      if (mtg) return (g.players || []).map(function (p) { return p.id; }).filter(function (id) { return !/^guest[1-8]$/.test(id); });
      return (g.w || []).concat(g.l || []);
    };
    // 🧙 Change who won a Magic game (and the decks / note), only if the result still makes sense.
    var applyMtgEdit = function (s, id, winners, decks, how) {
      var g = s.mtgGames.filter(function (x) { return x.id === String(id); })[0];
      if (!g) return;
      var ids = g.players.map(function (p) { return p.id; });
      var w = (Array.isArray(winners) ? winners : []).map(String).filter(function (x, i, a) { return ids.indexOf(x) >= 0 && a.indexOf(x) === i; });
      var teamOf = function (x) { return g.players[ids.indexOf(x)].team; };
      var okW = g.format === "2v2" ? w.length === 2 && teamOf(w[0]) === teamOf(w[1]) : w.length === 1;
      if (okW) g.winners = w;
      if (decks && typeof decks === "object") g.players.forEach(function (p) { if (decks[p.id] != null) p.deck = str(decks[p.id], 60); });
      if (how != null) g.how = str(how, 40);
    };
    var cleanGame = function (g) {
      g = g || {};
      var seats = { "1v1": 2, "1v1v1": 3, "1v1v1v1": 4, "2v2": 4 };
      var format = String(g.format || "");
      // A seat is someone on the board, or a guest who isn't on the site: id "guest1".."guest8" plus the name typed in.
      var isGuest = function (id) { return /^guest[1-8]$/.test(id); };
      var players = (Array.isArray(g.players) ? g.players : []).slice(0, 8).map(function (p) {
        var team = Number(p && p.team), id = str(p && p.id, 20);
        var seat = { id: id, deck: str(p && p.deck, 60), team: team === 1 || team === 2 ? team : 0 };
        if (isGuest(id)) seat.name = str(String((p && p.name) || "").replace(/\s+/g, " ").trim(), 30);
        return seat;
      });
      var ids = players.map(function (p) { return p.id; });
      // Older games stored a single "winner"; newer ones store "winners" (two people for 2v2).
      var winners = (Array.isArray(g.winners) ? g.winners : String(g.winner || "").split(",")).map(String).filter(Boolean);
      var ok = g.id && players.length >= 2 && winners.length >= 1 &&
        ids.every(function (id, i) { return id && (find(id) || (isGuest(id) && players[i].name)) && ids.indexOf(id) === i; }) &&
        ids.some(function (id) { return !isGuest(id); }) && // at least one person from the board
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
        if (s.settings.stapler && s.settings.stapler.holder === op.id) s.settings.stapler.holder = ""; // 🔴 back to the supply closet
        if (s.settings.beerWall) delete s.settings.beerWall[op.id];
        if (s.settings.beerLast) delete s.settings.beerLast[op.id];
        if (s.settings.mice) delete s.settings.mice[op.id];
        if (s.settings.desks) delete s.settings.desks[op.id];
        if (s.settings.rips) s.settings.rips = s.settings.rips.filter(function (r) { return r.emp !== op.id; });
        s.matches = s.matches.filter(function (m) { return m.w.concat(m.l).indexOf(op.id) < 0; });
        s.pulls = s.pulls.filter(function (p) { return p.emp !== op.id; });
        s.mtgGames = s.mtgGames.filter(function (g) { return g.players.every(function (p) { return p.id !== op.id; }); });
        break;
      case "adjust":
        e = find(op.id);
        if (e && (op.field === "gold" || op.field === "plat") && (op.delta === 1 || op.delta === -1) && e[op.field] + op.delta >= 0) {
          e[op.field] += op.delta;
          tallyMonth(s, e.id, op.delta * (op.field === "plat" ? R.trade : 1)); // counts toward Employee of the Month
        }
        break;
      case "redeemBeer":
        e = find(op.id);
        if (e && e.gold >= R.gold.cost) {
          e.gold -= R.gold.cost; e.beersClaimed++;
          // 🍻 The server spins the Beer Roulette (op.spin); the page only plays the spin and shows where it landed.
          if (op.spin && rouletteOn(s)) {
            var bk = beerFor(op.spin.seed), bw = s.settings.beerWall = s.settings.beerWall || {}, mineB = bw[e.id] = bw[e.id] || {};
            mineB[bk] = (mineB[bk] || 0) + 1;
            (s.settings.beerLast = s.settings.beerLast || {})[e.id] = { id: str(op.spin.id, 16), k: bk, t: Number(op.spin.t) || Date.now(), n: mineB[bk] };
            var bb = beerInfo(s.settings, bk);
            s.feed.unshift({ t: Number(op.spin.t) || Date.now(), by: e.name, msg: "🎰 " + e.name + " spun the Beer Roulette and poured " +
              (bb[2] >= 4 ? "… " : "") + (/^the /i.test(bb[1]) ? "" : bb[2] >= 4 ? "the " : /^[aeiou]/i.test(bb[1]) ? "an " : "a ") + bb[1] + "! " + ["", "", "Respectable.", "Ooh, fancy.", "WHAT. Somebody check the supply closet.", "A LEGENDARY pour. Absolute legend."][bb[2]] });
          }
        }
        break;
      case "redeemPack":
        e = find(op.id);
        if (op.kind === "mtg" && !R.plat[1]) break; // second prize is turned off
        if (e && e.plat > 0) {
          e.plat--; if (op.kind === "mtg") e.mtgPacksClaimed++; else e.packsClaimed++;
          // 📦 A Pokémon or Magic pack prize also comes as a digital pack to rip open on the site.
          // The server rolls the pack (op.rip); the page only shows what's inside.
          var pz = R.plat[op.kind === "mtg" ? 1 : 0], rp = op.rip;
          if (rp && pz && packsOn(s))
            s.settings.rips = [{ id: str(rp.id, 16), emp: e.id, kind: op.kind === "mtg" ? "mtg" : "pokemon", seed: Math.floor(Number(rp.seed) || 0) % 4294967296,
              t: Number(rp.t) || Date.now(), picked: !!op.picked }].concat(s.settings.rips || []).slice(0, 40);
        }
        break;
      case "pickRip": { // 📦 pick Pokémon or Magic for a pack that hasn't been picked yet (once). Picking rolls a fresh pack.
        var pr = (s.settings.rips || []).filter(function (x) { return x.id === String(op.id); })[0], pk = op.kind === "mtg" ? "mtg" : "pokemon";
        if (!pr || pr.picked || op.seed == null || !R.plat[pk === "mtg" ? 1 : 0]) break;
        e = find(pr.emp);
        if (e && pk !== pr.kind) {
          if (pk === "mtg") { e.mtgPacksClaimed++; e.packsClaimed = Math.max(0, e.packsClaimed - 1); }
          else { e.packsClaimed++; e.mtgPacksClaimed = Math.max(0, e.mtgPacksClaimed - 1); }
        }
        pr.kind = pk; pr.seed = Math.floor(Number(op.seed) || 0) % 4294967296; pr.picked = true;
        break;
      }
      case "ripPack": { // 📦 the pack is open: its best card goes on the Pull Wall, tagged as virtual
        var rip = (s.settings.rips || []).filter(function (x) { return x.id === String(op.id); })[0];
        if (!rip) break;
        s.settings.rips = s.settings.rips.filter(function (x) { return x !== rip; });
        var vp = cleanPull(Object.assign({}, op.card || {}, { id: rip.id, emp: rip.emp, game: rip.kind, virtual: true, t: Number(op.t) || Date.now() }));
        if (vp && !s.pulls.some(function (x) { return x.id === vp.id; })) s.pulls.push(vp);
        if (s.pulls.length > 1000) s.pulls = s.pulls.slice(-1000);
        break;
      }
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
      case "setManager": // 👔 the manager badge on someone's card (managers only; the server checks)
        e = find(op.id);
        if (e) e.manager = op.on ? mgrStyle(op.style || "lanyard") : "";
        break;
      case "editEmployee":
        e = find(op.id);
        if (e && (cleanName(op.name) === cleanName(e.name) || !nameProblem(s.employees, op.name, e.id))) {
          e.name = str(cleanName(op.name), 40); e.title = str(String(op.title || "").trim(), 60);
          if (op.birthday !== undefined) e.birthday = cleanBday(op.birthday);
          if (op.started !== undefined) e.started = cleanDay(op.started);
        }
        break;
      case "addShout": { // 📣 the shout-out wall (the server fills in who it's from)
        var sh = op.shout || {}, text = str(String(sh.text || "").replace(/\s+/g, " ").trim(), 200), list = shouts();
        if (sh.id && text && find(String(sh.to)) && String(op.from || "") && String(op.from) !== String(sh.to) && !list.some(function (x) { return x.id === sh.id; }))
          list.unshift({ id: str(sh.id, 20), t: Number(sh.t) || Date.now(), from: str(op.from, 20), to: str(sh.to, 20), text: text, star: false });
        s.settings.shouts = list.slice(0, 80);
        break;
      }
      case "mouse": { // 🐭 one more mouse caught (the server stamps the time; one per 45 seconds at most, like the real ones)
        e = find(String(op.id));
        if (!e) break;
        var MC = s.settings.mice && typeof s.settings.mice === "object" ? s.settings.mice : {}, mm = MC[e.id] || { n: 0, t: 0 }, mt = Number(op.t) || Date.now();
        if (mt - (Number(mm.t) || 0) < 45000) break;
        var nm = { n: (Number(mm.n) || 0) + 1, t: mt, g: Number(mm.g) || 0, gt: Number(mm.gt) || 0, p: Number(mm.p) || 0, pt: Number(mm.pt) || 0,
          f: Number(mm.f) || (!Number(mm.n) ? mt : Number(mm.n) === 1 ? Number(mm.t) || 0 : 0) }; // f: when their first counted mouse was caught
        // 🏆 rare ones pay out: a golden mouse is a gold star (once every other day), a platinum one a platinum star (once a week)
        var rare = op.kind === "plat" && mt - nm.pt >= 6.5 * 864e5 ? "plat" : op.kind === "gold" && mt - nm.gt >= 44 * 36e5 ? "gold" : "";
        if (rare) {
          if (rare === "plat") { nm.p++; nm.pt = mt; e.plat++; } else { nm.g++; nm.gt = mt; e.gold++; tallyMonth(s, e.id, 1); }
          var ever = 1;
          for (var mk in MC) if (mk !== e.id && MC[mk]) ever += Number(MC[mk][rare === "plat" ? "p" : "g"]) || 0;
          ever += rare === "plat" ? nm.p - 1 : nm.g - 1;
          var ord = ever + (ever % 100 > 10 && ever % 100 < 14 ? "th" : ["th", "st", "nd", "rd"][ever % 10] || "th");
          s.feed.unshift({ t: mt, by: e.name, msg: rare === "plat"
            ? "💎 " + e.name + " caught the PLATINUM MOUSE and earned a platinum star! " + (ever === 1 ? "The first one ever. Nobody believed it was real." : "Only the " + ord + " one ever.")
            : "🏆 " + e.name + " caught the Golden Mouse and earned a gold star! " + (ever === 1 ? "The first one ever." : "That's the " + ord + " one around the office.") });
        }
        MC[e.id] = nm;
        s.settings.mice = MC;
        break;
      }
      case "foundEgg": { // 🥚 who found which secret, and when (the server fills in who)
        var ek = String(op.key || ""), EG = s.settings.eggs && typeof s.settings.eggs === "object" ? s.settings.eggs : {};
        if (EGG_KEYS.indexOf(ek) >= 0 && find(String(op.who))) {
          EG[ek] = EG[ek] && typeof EG[ek] === "object" ? EG[ek] : {};
          if (!EG[ek][op.who]) EG[ek][op.who] = Number(op.t) > 0 && Number(op.t) <= Date.now() + 60000 ? Number(op.t) : Date.now();
          s.settings.eggs = EG;
        }
        break;
      }
      case "deleteShout":
        s.settings.shouts = shouts().filter(function (x) { return x.id !== op.id; });
        break;
      case "starShout": { // the admin turns a shout-out into a gold star
        var x = shouts().filter(function (y) { return y.id === op.id; })[0];
        e = x && find(x.to);
        if (x && !x.star && e) { x.star = true; e.gold++; tallyMonth(s, e.id, 1); }
        break;
      }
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
      case "setPromo":
        s.settings.promo = cleanPromo(op.promo);
        break;
      case "setPacksOn": // 📦 digital packs with the platinum prizes
        s.settings.packsOff = op.on === false;
        break;
      case "plantWater": { // 🪴 water the office plant (once a day each; the 4th drink in a day drowns it)
        var P = s.settings.plant, wt = Number(op.t) || Date.now(), pw = find(String(op.who));
        if (!P || !pw || plantDead(P, wt)) break;
        P.last = P.last && typeof P.last === "object" ? P.last : {};
        if (wt - (Number(P.last[pw.id]) || 0) < PLANT_GAP_H * 36e5) break;
        P.last[pw.id] = wt;
        P.recent = (Array.isArray(P.recent) ? P.recent : []).filter(function (x) { return wt - x < 864e5; }).concat([wt]);
        P.watered = wt; P.by = pw.id; P.n = (Number(P.n) || 0) + 1;
        if (P.recent.length >= PLANT_DROWN) {
          P.dead = wt; P.cause = "drowned"; P.killer = pw.id;
          s.feed.unshift({ t: wt, by: pw.name, msg: "🌊 " + pw.name + " watered " + P.name + " to death. It drowned. Facilities is drafting a statement." });
        } else if (P.n === 30) s.feed.unshift({ t: wt, by: pw.name, msg: "🌸 " + P.name + " bloomed! " + pw.name + " gave it its 30th drink." });
        else if (P.n % 10 === 0) s.feed.unshift({ t: wt, by: pw.name, msg: "🪴 " + P.name + " just got its " + P.n + "th watering, from " + pw.name + ". Look at it go." });
        s.settings.plant = P;
        break;
      }
      case "plantNew": { // 🌱 plant a new one (only when there's no live one); the old one goes in the memorial
        var OP = s.settings.plant, nt = Number(op.t) || Date.now(), pn = find(String(op.who));
        if (!pn || (OP && !plantDead(OP, nt))) break;
        var past = OP && Array.isArray(OP.past) ? OP.past : [];
        if (OP) past = [{ name: OP.name, born: Number(OP.born) || 0, died: Number(OP.dead) || (Number(OP.watered) || 0) + PLANT_DIES_H * 36e5, n: Number(OP.n) || 0,
          cause: OP.cause || "neglect", killer: OP.killer || "", by: OP.by || "" }].concat(past).slice(0, 12);
        var pName = String(op.name || "").replace(/\s+/g, " ").trim().slice(0, 30) || "Planty McPlantface";
        s.settings.plant = { name: pName, born: nt, watered: nt, by: pn.id, planter: pn.id, n: 0, recent: [], last: {}, past: past };
        s.feed.unshift({ t: nt, by: pn.name, msg: "🌱 " + pn.name + " planted a new office plant named " + pName + ". Please water it. Not too much." });
        break;
      }
      case "staplerSteal": { // 🔴 try to swipe the red stapler (the server stamps who, when, which day and the roll)
        var S = s.settings.stapler, th = find(String(op.who)), stt = Number(op.t) || 0;
        if (!S || !th || !staplerOn(s) || op.roll == null || !op.day || S.holder === th.id) break;
        S.tries = S.tries && typeof S.tries === "object" ? S.tries : {};
        if (S.tries[th.id] === op.day || Number(S.locked) > stt) break;
        S.tries[th.id] = op.day;
        var vic = find(S.holder), got = Number(op.roll) < STAPLER_ODDS;
        S.last = { t: stt, who: th.id, from: S.holder || "", ok: got };
        if (got) {
          S.hours = S.hours && typeof S.hours === "object" ? S.hours : {};
          if (S.holder) S.hours[S.holder] = (Number(S.hours[S.holder]) || 0) + Math.max(0, stt - (Number(S.since) || stt));
          S.holder = th.id; S.since = stt; S.locked = 0;
          s.feed.unshift({ t: stt, by: th.name, msg: "🔴 " + th.name + " swiped the red stapler" + (vic ? " off " + vic.name + "'s desk" : "") + "." });
        } else s.feed.unshift({ t: stt, by: th.name, msg: "🚨 " + th.name + " was caught red-handed trying to take " + (vic ? vic.name + "'s" : "the") + " stapler." });
        s.settings.stapler = S;
        break;
      }
      case "staplerLock": { // 🔒 the holder locks it in a drawer for 2 hours (once a day)
        var SL = s.settings.stapler, hl = find(String(op.who)), lt = Number(op.t) || 0;
        if (!SL || !hl || !staplerOn(s) || !op.day || SL.holder !== hl.id) break;
        SL.lockDays = SL.lockDays && typeof SL.lockDays === "object" ? SL.lockDays : {};
        if (SL.lockDays[hl.id] === op.day) break;
        SL.lockDays[hl.id] = op.day; SL.locked = lt + STAPLER_LOCK_H * 36e5;
        s.feed.unshift({ t: lt, by: hl.name, msg: "🔒 " + hl.name + " locked the red stapler in their desk drawer for 2 hours. Nice try, everyone." });
        break;
      }
      case "deskBuy": { // 🖥️ buy something for your own desk (the server stamps who and when)
        var bi = deskNow(s, op.item), bD, bt = Number(op.t) || Date.now();
        e = find(String(op.id));
        if (!e || !bi) break;
        bD = deskOf(s, e.id);
        if (bD.own[op.item] || e[bi.cur] < bi.cost) break;
        e[bi.cur] -= bi.cost; bD[bi.cur] += bi.cost;
        bD.own[op.item] = bt; bD.at[op.item] = [bi.x, bi.y];
        (s.settings.desks = s.settings.desks || {})[e.id] = bD;
        s.feed.unshift({ t: bt, by: e.name, msg: "🖥️ New on " + e.name + "'s desk: " + bi.name + "." +
          (Object.keys(DESK_ITEMS).every(function (k) { return bD.own[k]; }) ? " That's the whole catalog. There is no room left to work." : "") });
        break;
      }
      case "setDeskPrices": // 🛒 the admin's prices for the desk catalog (stars already spent stay spent)
        s.settings.deskPrices = cleanDeskPrices(op.prices);
        break;
      case "postNews": { // 📣 the admin tells everyone what's new; each person sees it pop up once
        var nTitle = String(op.title || "").trim().slice(0, 80), nBody = String(op.body || "").trim().slice(0, 1200);
        if (!nBody && !nTitle) break;
        var nItem = { id: String(op.nid || ("n" + (op.t || Date.now()))), t: Number(op.t) || Date.now(), title: nTitle || "What's new", body: nBody };
        s.settings.news = [nItem].concat(Array.isArray(s.settings.news) ? s.settings.news : []).slice(0, 10);
        s.feed.unshift({ t: nItem.t, by: "Management", msg: "📣 What's new: " + nItem.title });
        break;
      }
      case "deskMove": { // 🖥️ move something on your own desk, or put it away in the drawer (op.away)
        var mi = deskItem(op.item), guest = op.item === "stapler" || op.item === "plant", mD, mS; // the stapler and plant only visit
        e = find(String(op.id));
        if (!e) break;
        mD = deskOf(s, e.id); mS = deskShown(s, e.id);
        mD.at = Object.assign({}, mD.at);
        Object.keys(mD.at).forEach(function (k) { if (/^(card|beer):/.test(k) && mS.indexOf(k) < 0) delete mD.at[k]; }); // cards that were removed since
        if (mi ? !mD.own[op.item] : !guest && !deskShow(s, e.id, op.item)) break;
        if (op.away) { if (!guest) delete mD.at[op.item]; }
        else if (mi || guest || mS.indexOf(op.item) >= 0 || mS.length < DESK_SHOW_MAX) mD.at[op.item] = [Math.min(1000, Math.round(num(op.x))), Math.min(100, Math.round(num(op.y)))];
        (s.settings.desks = s.settings.desks || {})[e.id] = mD;
        break;
      }
      case "setReviewOn": // 🎬 the admin's switch for Year in Review
        s.settings.reviewOff = op.on === false;
        break;
      case "setReviewDates": { // 🎬 when it shows, as month-day; it repeats every year and may run past New Year's
        var rd = cleanReviewDates(op);
        if (rd) s.settings.reviewDates = rd;
        break;
      }
      case "setStaplerOn": // 🔴 the admin's switch for the stapler heist
        s.settings.staplerOff = op.on === false;
        break;
      case "plantName": // 🪴 the admin renames the plant
        if (s.settings.plant) s.settings.plant.name = String(op.name || "").replace(/\s+/g, " ").trim().slice(0, 30) || s.settings.plant.name;
        break;
      case "setPullRule": // 🚫 rares (or $1+) only on the Pull Wall
        s.settings.pullsAll = op.on === false;
        break;
      case "setRouletteOn": // 🎰 the Beer Roulette and Beer Walls with the gold prize
        s.settings.beerOff = op.on === false;
        break;
      case "setBeerNames": // 🍺 the admin picks made-up office beers or real ones for the Beer Roulette
        s.settings.beerNames = op.real === true ? "real" : "office";
        break;
      case "setEotm": // show or hide the Employee of the Month plaque
        s.settings.eotmOff = op.on === false;
        break;
      // 🎰 Ping pong betting. Stars are held while a bet is open; when the winner is logged, the winners split the whole pot
      // in proportion to what they put in. If nobody bet on one of the sides, everyone gets their stars back.
      case "betOpen": {
        var bo = op.bet || {}, bA = String(bo.a || ""), bB = String(bo.b || ""), bAll = s.settings.bets || [];
        var bLive = bAll.filter(function (x) { return x.status === "open" || x.status === "locked"; });
        if (!s.settings.betsOff && bo.id && bA !== bB && find(bA) && find(bB) && bLive.length < 10 && !bAll.some(function (x) { return x.id === String(bo.id); }))
          s.settings.bets = [{ id: str(bo.id, 20), t: Number(bo.t) || Date.now(), by: str(op.by, 20), a: bA, b: bB, status: "open", wagers: [] }].concat(bAll).slice(0, 30);
        break;
      }
      case "betPlace": {
        var bp = (s.settings.bets || []).filter(function (x) { return x.id === String(op.id); })[0];
        var bWho = String(op.who || ""), bE = find(bWho), bN = Math.floor(Number(op.n) || 0);
        if (bp && bp.status === "open" && !s.settings.betsOff && bE && bN >= 1 && bN <= 3 && bE.gold >= bN && (op.side === "a" || op.side === "b") &&
            !bp.wagers.some(function (w) { return w.who === bWho; }) && !(bWho === bp.a && op.side !== "a") && !(bWho === bp.b && op.side !== "b")) {
          bE.gold -= bN; bp.wagers.push({ who: bWho, side: op.side, n: bN });
        }
        break;
      }
      case "betLock": {
        var bl = (s.settings.bets || []).filter(function (x) { return x.id === String(op.id); })[0];
        if (bl && bl.status === "open") bl.status = "locked";
        break;
      }
      case "betSettle": {
        var bs = (s.settings.bets || []).filter(function (x) { return x.id === String(op.id); })[0];
        if (bs && (bs.status === "open" || bs.status === "locked") && (op.side === "a" || op.side === "b")) {
          bs.status = "done"; bs.winner = op.side; bs.done = Number(op.t) || Date.now();
          var pot = 0, onWin = 0;
          bs.wagers.forEach(function (w) { pot += w.n; if (w.side === op.side) onWin += w.n; });
          if (!onWin || onWin === pot) bs.wagers.forEach(function (w) { w.won = w.n; }); // no one to win from: stars back
          else {
            var paid = 0, top = null;
            bs.wagers.forEach(function (w) {
              if (w.side !== op.side) { w.won = 0; return; }
              w.won = Math.floor(w.n * pot / onWin); paid += w.won;
              if (!top || w.n > top.n) top = w;
            });
            if (top) top.won += pot - paid; // leftover from rounding
          }
          bs.wagers.forEach(function (w) { var we = find(w.who); if (we && w.won) we.gold += w.won; });
          var bm = op.match || {}, bWin = op.side === "a" ? bs.a : bs.b, bLose = op.side === "a" ? bs.b : bs.a;
          if (bm.id && find(bWin) && find(bLose) && !s.matches.some(function (x) { return x.id === String(bm.id); })) // also goes on the leaderboard
            s.matches.push({ id: str(bm.id, 20), t: Number(bm.t) || Date.now(), type: "singles", w: [bWin], l: [bLose], ws: str(bm.ws, 4), ls: str(bm.ls, 4) });
        }
        break;
      }
      case "betCancel": {
        var bc = (s.settings.bets || []).filter(function (x) { return x.id === String(op.id); })[0];
        if (bc && (bc.status === "open" || bc.status === "locked")) {
          bc.status = "void"; bc.done = Number(op.t) || Date.now();
          bc.wagers.forEach(function (w) { var we = find(w.who); w.won = w.n; if (we) we.gold += w.n; });
        }
        break;
      }
      case "setBets": // 🎰 the admin turns betting on or off (turning it off calls off open bets and gives the stars back)
        s.settings.betsOff = op.on === false;
        if (s.settings.betsOff) (s.settings.bets || []).forEach(function (x) {
          if (x.status !== "open" && x.status !== "locked") return;
          x.status = "void"; x.done = Number(op.t) || Date.now();
          x.wagers.forEach(function (w) { var we = find(w.who); w.won = w.n; if (we) we.gold += w.n; });
        });
        break;
      case "setAway": // ✨ the "While you were away" card on or off for everyone
        s.settings.awayOff = op.on === false;
        break;
      case "setGamesOff": // 🎮 the admin turns games on and off
        s.settings.gamesOff = (Array.isArray(op.off) ? op.off : []).map(String).filter(function (k, i, a) { return ALL_GAMES.indexOf(k) >= 0 && a.indexOf(k) === i; });
        break;
      case "setGameCap": // 🎮 most stars anyone can win from games in a day / a week
        s.settings.gameCap = cleanCap(op.cap);
        break;
      case "setStarRule": // true: only the admin can give out (or take away) stars
        s.settings.adminStars = op.adminOnly === true;
        break;
      case "setTheme":
        if (THEMES.indexOf(op.theme) >= 0) s.settings.theme = op.theme;
        if (THEME_LEADS.indexOf(op.lead) >= 0) s.settings.lead = op.lead;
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
      case "purgeBulk": // 🗑️ admin: sweep every card the rare-card rule wouldn't let in (pack cards stay)
        s.pulls = s.pulls.filter(function (x) { return x.virtual || pullWorthy(x); });
        break;
      case "addMtgGame": {
        var g = cleanGame(op.game);
        if (g && !s.mtgGames.some(function (x) { return x.id === g.id; })) s.mtgGames.push(g);
        break;
      }
      case "deleteMtgGame":
        s.mtgGames = s.mtgGames.filter(function (x) { return x.id !== op.id; });
        if (s.settings && s.settings.fixes) s.settings.fixes = s.settings.fixes.filter(function (f) { return f.match !== op.id; });
        break;
      case "editMtgGame": // 🧙 fix a Magic game: who won, the decks, the note
        applyMtgEdit(s, op.id, op.winners, op.decks, op.how);
        if (s.settings && s.settings.fixes) s.settings.fixes = s.settings.fixes.filter(function (f) { return f.match !== op.id; });
        break;
      case "deleteMatch":
        s.matches = s.matches.filter(function (m) { return m.id !== op.id; });
        if (s.settings && s.settings.fixes) s.settings.fixes = s.settings.fixes.filter(function (f) { return f.match !== op.id; });
        break;
      case "editMatch": { // fix a score: a = the listed winners' points, b = the other side's (the higher score wins)
        var em = s.matches.filter(function (m) { return m.id === op.id; })[0];
        var ea = Number(op.a), eb = Number(op.b);
        if (em && /^\d{1,2}$/.test(String(op.a)) && /^\d{1,2}$/.test(String(op.b)) && ea !== eb) {
          if (eb > ea) { var ew = em.w; em.w = em.l; em.l = ew; }
          em.ws = String(Math.max(ea, eb)); em.ls = String(Math.min(ea, eb));
        }
        if (s.settings && s.settings.fixes) s.settings.fixes = s.settings.fixes.filter(function (f) { return f.match !== op.id; });
        break;
      }
      // 🖊️ A player asks to fix or delete a ping pong score; it happens once every player in that game signs off.
      case "fixAsk": {
        var fa = op.fix || {}, fby = str(op.by || fa.by, 20), fmtg = !!fa.mtg;
        var fmt = (fmtg ? s.mtgGames : s.matches).filter(function (m) { return m.id === String(fa.match); })[0];
        if (!fmt || (fa.kind !== "edit" && fa.kind !== "delete") || !fby) break;
        if (!fmtg && fa.kind === "edit" && (!/^\d{1,2}$/.test(String(fa.a)) || !/^\d{1,2}$/.test(String(fa.b)) || Number(fa.a) === Number(fa.b))) break;
        if (!s.settings) s.settings = {};
        var fnow = Date.now();
        var fkeep = ((s.settings && s.settings.fixes) || []).filter(function (f) { return f.match !== fmt.id && fnow - (Number(f.t) || 0) < 14 * 864e5; });
        var fnew = { id: str(fa.id, 20), t: Number(fa.t) || fnow, match: fmt.id, kind: fa.kind, by: fby, ok: [fby] };
        if (fmtg) {
          fnew.mtg = true;
          if (fa.kind === "edit") {
            fnew.w = (Array.isArray(fa.w) ? fa.w : []).map(function (x) { return str(x, 20); }).slice(0, 2);
            fnew.decks = {}; Object.keys(fa.decks || {}).slice(0, 8).forEach(function (k) { fnew.decks[str(k, 20)] = str(fa.decks[k], 60); });
            fnew.how = str(fa.how, 40);
          }
        } else { fnew.a = str(fa.a, 2); fnew.b = str(fa.b, 2); }
        s.settings.fixes = [fnew].concat(fkeep).slice(0, 30);
        break;
      }
      case "fixOk": {
        var fo = ((s.settings && s.settings.fixes) || []).filter(function (f) { return f.id === String(op.id); })[0];
        if (!fo) break;
        var fm = (fo.mtg ? s.mtgGames : s.matches).filter(function (m) { return m.id === fo.match; })[0];
        if (fo.ok.indexOf(String(op.who)) < 0) fo.ok.push(String(op.who));
        if (fm && !fixSigners(fm, fo.mtg).every(function (p) { return fo.ok.indexOf(p) >= 0; })) break; // still waiting on someone
        s.settings.fixes = s.settings.fixes.filter(function (f) { return f.id !== fo.id; });
        if (!fm) break;
        if (fo.mtg) {
          if (fo.kind === "delete") s.mtgGames = s.mtgGames.filter(function (m) { return m.id !== fm.id; });
          else applyMtgEdit(s, fm.id, fo.w, fo.decks, fo.how);
        } else if (fo.kind === "delete") s.matches = s.matches.filter(function (m) { return m.id !== fm.id; });
        else {
          var fa2 = Number(fo.a), fb2 = Number(fo.b);
          if (fb2 > fa2) { var fw = fm.w; fm.w = fm.l; fm.l = fw; }
          fm.ws = String(Math.max(fa2, fb2)); fm.ls = String(Math.min(fa2, fb2));
        }
        break;
      }
      case "fixNo":
        if (s.settings && s.settings.fixes) s.settings.fixes = s.settings.fixes.filter(function (f) { return f.id !== String(op.id); });
        break;
      case "awardSince": { // remember when an award changed hands (shown on profile badges)
        if (!s.settings) s.settings = {};
        var aw = s.settings.awards && typeof s.settings.awards === "object" ? s.settings.awards : {};
        var key = String(op.key || "").slice(0, 60);
        var who = Array.isArray(op.who) ? op.who.map(String).slice(0, 4).sort() : [];
        if (key) {
          var cur = aw[key];
          if (!who.length) delete aw[key];
          else if (!cur || !Array.isArray(cur.who) || cur.who.join("+") !== who.join("+"))
            aw[key] = { who: who, t: op.t === 0 ? 0 : Math.min(Number(op.t) || Date.now(), Date.now() + 60000) }; // 0 = held before tracking began
          if (Object.keys(aw).length <= 40) s.settings.awards = aw;
        }
        break;
      }
      case "reset": { // admin: wipe only the parts that were picked (names, titles, photos and settings always stay)
        var parts = Array.isArray(op.parts) ? op.parts : [];
        var has = function (k) { return parts.indexOf(k) >= 0; };
        s.employees.forEach(function (e) {
          if (has("stars")) { e.gold = 0; e.plat = 0; }
          if (has("rewards")) { e.beersClaimed = 0; e.packsClaimed = 0; e.mtgPacksClaimed = 0; }
        });
        if (has("rewards")) { s.settings.rips = []; s.settings.beerWall = {}; s.settings.beerLast = {}; s.settings.desks = {}; }
        if (has("pong")) s.matches = [];
        if (has("mtg")) s.mtgGames = [];
        if (has("pulls")) s.pulls = [];
        if (has("feed")) { s.feed = []; s.settings.shouts = []; }
        if (has("stars")) s.settings.months = {};
        if (s.settings) s.settings.awards = {}; // award history starts over
        break;
      }
      case "replace": {
        var n = op.state || {};
        if (Array.isArray(n.employees)) {
          // Keep everyone's profile photo when the incoming data doesn't have one
          // (older pages and older backups leave photos out, and a reset should never remove them).
          var oldPics = {};
          s.employees.forEach(function (e) { if (e.avatar) oldPics[e.id] = e.avatar; });
          s.employees = n.employees.map(cleanEmp).filter(function (x) { return x.id && x.name; });
          s.employees.forEach(function (e) { if (!e.avatar && oldPics[e.id]) e.avatar = oldPics[e.id]; });
          s.matches = (n.matches || []).map(function (x) { return normMatch(Object.assign({}, x)); });
          s.feed = (n.feed || []).slice(0, 200).map(function (f) { return { t: Number(f.t) || Date.now(), msg: str(f.msg, 300), by: str(f.by, 40) }; });
          s.pulls = (n.pulls || []).map(cleanPull).filter(Boolean);
          s.mtgGames = (n.mtgGames || []).map(cleanGame).filter(Boolean);
          if (n.settings && THEMES.indexOf(n.settings.theme) >= 0) s.settings.theme = n.settings.theme;
          if (n.settings && THEME_LEADS.indexOf(n.settings.lead) >= 0) s.settings.lead = n.settings.lead;
          if (n.settings && n.settings.awards && typeof n.settings.awards === "object" && !Array.isArray(n.settings.awards)) s.settings.awards = n.settings.awards;
          if (n.settings && n.settings.promo) s.settings.promo = cleanPromo(n.settings.promo);
          if (n.settings && n.settings.rewards) s.settings.rewards = cleanRewards(n.settings.rewards);
          if (n.settings && n.settings.months && typeof n.settings.months === "object") s.settings.months = n.settings.months;
          if (n.settings && n.settings.champs && typeof n.settings.champs === "object") s.settings.champs = n.settings.champs;
          if (n.settings && Array.isArray(n.settings.shouts)) s.settings.shouts = n.settings.shouts.slice(0, 80);
          if (n.settings && n.settings.eggs && typeof n.settings.eggs === "object") s.settings.eggs = n.settings.eggs;
          if (n.settings && n.settings.gameCap) s.settings.gameCap = cleanCap(n.settings.gameCap);
          if (n.settings && Array.isArray(n.settings.gamesOff)) s.settings.gamesOff = n.settings.gamesOff.map(String).filter(function (k) { return ALL_GAMES.indexOf(k) >= 0; });
          if (n.settings && n.settings.gameStars && typeof n.settings.gameStars === "object") s.settings.gameStars = n.settings.gameStars;
          if (n.settings && n.settings.streaks && typeof n.settings.streaks === "object") s.settings.streaks = n.settings.streaks;
          if (n.settings && n.settings.eotmOff === true) s.settings.eotmOff = true;
          if (n.settings && n.settings.awayOff === true) s.settings.awayOff = true;
          if (n.settings && n.settings.betsOff === true) s.settings.betsOff = true;
          if (n.settings && n.settings.beerNames === "real") s.settings.beerNames = "real";
          if (n.settings && n.settings.packsOff === true) s.settings.packsOff = true;
          if (n.settings && n.settings.pullsAll === true) s.settings.pullsAll = true;
          if (n.settings && n.settings.beerOff === true) s.settings.beerOff = true;
          if (n.settings && Array.isArray(n.settings.bets)) s.settings.bets = n.settings.bets;
          if (n.settings && Array.isArray(n.settings.fixes)) s.settings.fixes = n.settings.fixes;
          if (n.settings && Array.isArray(n.settings.rips)) s.settings.rips = n.settings.rips.slice(0, 40);
          if (n.settings && n.settings.beerWall && typeof n.settings.beerWall === "object") s.settings.beerWall = n.settings.beerWall;
          if (n.settings && n.settings.beerLast && typeof n.settings.beerLast === "object") s.settings.beerLast = n.settings.beerLast;
          if (n.settings && n.settings.mice && typeof n.settings.mice === "object") s.settings.mice = n.settings.mice;
          if (n.settings && n.settings.deskPrices) s.settings.deskPrices = cleanDeskPrices(n.settings.deskPrices);
          if (n.settings && n.settings.desks && typeof n.settings.desks === "object") s.settings.desks = n.settings.desks;
          if (n.settings && Array.isArray(n.settings.news)) s.settings.news = n.settings.news.slice(0, 10);
          if (n.settings && n.settings.plant && typeof n.settings.plant === "object") s.settings.plant = n.settings.plant;
          if (n.settings && n.settings.stapler && typeof n.settings.stapler === "object") s.settings.stapler = n.settings.stapler;
          if (n.settings && n.settings.staplerOff === true) s.settings.staplerOff = true;
          if (n.settings && n.settings.reviewOff === true) s.settings.reviewOff = true;
          if (n.settings && cleanReviewDates(n.settings.reviewDates)) s.settings.reviewDates = cleanReviewDates(n.settings.reviewDates);
          if (n.settings && n.settings.adminStars === true) s.settings.adminStars = true;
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
  var GAME_NAMES = { ttt: "Tic-Tac-Toe", c4: "Connect Four", rps: "Rock Paper Scissors", bs: "Battleship", chess: "Chess", race: "Live Typing Race", pp: "Online Ping Pong" };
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
    var tz = TZ;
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
    cachePut_("games", kept, newStamp_("games"));
  }

  function newGameState_(type) {
    if (type === "ttt") return { board: [0, 0, 0, 0, 0, 0, 0, 0, 0], turn: 0 };
    if (type === "c4") return { board: new Array(42).fill(0), turn: 0, last: -1 };
    if (type === "chess") return chessNew();
    if (type === "race") return { p: Math.floor(Math.random() * TYPING_TEXTS.length), ready: [false, false], start: 0, wpm: [0, 0], acc: [0, 0] };
    if (type === "pp") return { turn: 0, score: [0, 0] };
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
    if (c.type === "race") { // the passage shows once the race is set to start; progress comes from the fast cache
      c.state.text = c.state.start ? TYPING_TEXTS[c.state.p] || "" : "";
      c.state.wait = c.state.start ? Math.max(0, c.state.start - Date.now()) : 0;
      c.state.prog = raceProg_(g);
      delete c.state.p;
    }
    if (c.type === "pp" && c.status === "active") c.state.score = pongScore_(g); // the running score lives in the cache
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
        var mine = g.type === "pp" ? true : g.type === "race" ? (!g.state.start ? !g.state.ready[i] : true)
          : g.type === "rps" ? !g.state.picks[i]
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
    if (cmd === "progress") return raceProgress_(me, body); // ⌨️🏁 live typing race: fast, no lock, no Sheet write

    if (cmd === "point") { // 🏓 online ping pong: only the last point of a game goes through the full save below
      var quick = pongPoint_(me, body);
      if (quick) return quick;
      cmd = "move"; body.move = { miss: Number(body.n) };
    }

    var lock = LOCK;
    lock.waitLock(20000); HOLDING_LOCK_ = true;
    try {
      var state = loadState_();
      if (!state.employees.some(function (e) { return e.id === me.who; })) return { error: "busy" };
      var games = loadGames_(), now = Date.now();
      var g = games.filter(function (x) { return x.id === String(body.id || ""); })[0];
      var idx = g ? g.players.indexOf(me.who) : -1;
      switch (cmd) {
        case "create": {
          if (!GAME_NAMES[body.game]) return { error: "Unknown game" };
          if (gamesOffList(state).indexOf(body.game) >= 0) return { error: "That game is turned off right now." }; // games already going can still be finished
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
          if (g.type !== "rps" && g.type !== "race") g.state.turn = Math.random() < 0.5 ? 0 : 1; // coin flip for who goes first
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
        return { id: g.id, type: g.type, players: g.players, winner: g.winner, updated: g.updated, stake: g.stake, quit: g.state && g.state.resigned != null ? g.state.resigned : null };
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
    if (g.type === "race") return raceMove_(g, idx, move);
    if (g.type === "pp") return pongMove_(g, idx, move);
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
    } else if (g.state.resigned != null) {
      // 🏳️ A resignation: the other player takes the win, nobody gets a star, and the quitter gets called out.
      var qw = name(g.winner), qq = name(g.players[g.state.resigned]);
      var SHAME = [
        "🏳️ " + qq + " rage-quit " + game + " against " + qw + ". " + qw + " wins by forfeit. No star for anyone. " + qq + ", we're all very disappointed.",
        "🐔 " + qq + " waved the white flag at " + game + ". " + qw + " wins by forfeit. No stars, just shame.",
        "🏳️ " + qq + " gave up on " + game + " halfway through. " + qw + " wins by default, the star has been confiscated, and " + qq + " gets this public announcement instead.",
        "📉 Breaking: " + qq + " quit " + game + " mid-game. " + qw + " takes the win. No star was awarded. HR has been notified.",
        "🏳️ " + qq + " couldn't take the heat and resigned from " + game + ". " + qw + " wins by forfeit. Quitters don't get stars."];
      logs.push({ t: now, msg: SHAME[Math.floor(Math.random() * SHAME.length)] });
    } else {
      var w = name(g.winner), l = g.winner === g.players[0] ? b : a;
      var how = g.state.resigned != null ? " after " + l + " resigned" : (g.type === "chess" && g.state.result === "checkmate" ? " by checkmate ♟️"
        : g.type === "race" && g.state.wpm ? " with " + g.state.wpm[g.players.indexOf(g.winner)] + " WPM ⌨️"
        : g.type === "pp" && g.state.score ? ", " + Math.max(g.state.score[0], g.state.score[1]) + "–" + Math.min(g.state.score[0], g.state.score[1]) + " 🏓" : "");
      var e = state.employees.filter(function (x) { return x.id === g.winner; })[0];
      var capped = g.stake && e && !gameStar_(state, e.id); // over the game star limit: the win counts, the star doesn't
      logs.push({ t: now, msg: "🎮 " + w + " beat " + l + " at " + game + how +
        (g.stake && !capped ? " and won a gold star ⭐!" : capped ? "! No star this time: they've hit the game star limit (" + capNote_(state) + ")." : "!") });
      if (g.stake && e && !capped) {
        op = { op: "adjust", id: g.winner, field: "gold", delta: 1 };
        var R = rewards(state);
        if ((e.gold + 1) % R.gold.cost === 0) logs.push({ t: now + 1, msg: R.gold.icon + " " + w + " unlocked a " + R.gold.name + "!" });
      }
    }
    op.logs = logs.map(function (l) { return { t: l.t, msg: l.msg, by: "🎮 Arcade" }; });
    applyOp(state, op);
  }

  // ---------- 🏓 Online Ping Pong ----------
  // The two pages play each other: the live connection passes paddle hits straight across (pingPong in index.js) without
  // touching the database. Whoever misses reports it, so nobody can award themselves a point. The running score sits in
  // the cache; only the 7th point is a real save (the win, the star and the feed post).
  var PONG_TO = 7;
  function pongScore_(g) {
    var v = null;
    try { v = JSON.parse(CACHE.get("pong_" + g.id) || "null"); } catch (e) {}
    return Array.isArray(v) ? [Number(v[0]) || 0, Number(v[1]) || 0] : [0, 0];
  }
  function pongPoint_(me, body) {
    var g = loadGames_(true).filter(function (x) { return x.id === String(body.id || ""); })[0], idx = g ? g.players.indexOf(me.who) : -1;
    if (!g || g.type !== "pp" || g.status !== "active" || idx < 0) return { error: "That game isn't in progress." };
    var sc = pongScore_(g);
    if (sc[0] + sc[1] !== Number(body.n)) return { score: sc, late: true }; // already counted
    if (sc[1 - idx] + 1 >= PONG_TO) return null;
    sc[1 - idx]++;
    CACHE.put("pong_" + g.id, JSON.stringify(sc), 21600);
    return { score: sc, by: idx };
  }
  function pongMove_(g, idx, move) {
    var sc = pongScore_(g);
    if (sc[0] + sc[1] !== Number(move.miss) || sc[1 - idx] + 1 < PONG_TO) return { error: "That point was already counted." };
    sc[1 - idx]++;
    g.state.score = sc;
    CACHE.remove("pong_" + g.id);
    finishGame_(g, 1 - idx);
    return null;
  }

  // ---------- ⌨️🏁 Live Typing Race ----------
  // Both press Ready, a 4-second countdown runs, then both type the same passage. The first to finish it
  // (with at least 90% of the letters right) wins. Progress bars update through the cache, not the Sheet.
  function raceProg_(g) {
    var c = CACHE, got = c.getAll(["racep_" + g.id + "_0", "racep_" + g.id + "_1"]);
    return [Number(got["racep_" + g.id + "_0"] || 0), Number(got["racep_" + g.id + "_1"] || 0)];
  }
  function raceProgress_(me, body) {
    var g = loadGames_(true).filter(function (x) { return x.id === String(body.id || ""); })[0];
    if (!g || g.type !== "race") return { error: "That race isn't running." };
    var idx = g.players.indexOf(me.who);
    if (idx < 0) return { error: "That race isn't yours." };
    if (g.status === "active" && g.state.start && Date.now() >= g.state.start) {
      var n = Math.max(0, Math.min(5000, Math.floor(Number(body.n) || 0)));
      CACHE.put("racep_" + g.id + "_" + idx, String(n), 1800);
    }
    return { version: SCRIPT_VERSION, status: g.status, winner: g.winner, prog: raceProg_(g) };
  }
  function raceMove_(g, idx, move) {
    var s = g.state, now = Date.now();
    if (move.ready) {
      s.ready[idx] = true;
      if (s.ready[0] && s.ready[1] && !s.start) s.start = now + 4000; // both here: 3, 2, 1, go
      return null;
    }
    if (!s.start || now < s.start - 500) return { error: "Wait for the countdown!" };
    var text = TYPING_TEXTS[s.p] || "", typed = String(move.typed || "").slice(0, text.length + 20);
    if (typed.length < text.length) return { error: "Finish the whole passage first." };
    var right = 0;
    for (var i = 0; i < text.length; i++) if (typed.charAt(i) === text.charAt(i)) right++;
    var acc = right / text.length, ms = Math.max(1000, now - s.start), wpm = Math.round((right / 5) / (ms / 60000));
    if (acc < 0.9) return { error: "Too many typos (" + Math.round(acc * 100) + "% right). Fix a few to cross the finish line!" };
    if (wpm > 220) return { error: "That's faster than the world record, so it wasn't counted. 🤖" };
    s.wpm[idx] = wpm; s.acc[idx] = Math.round(acc * 100); s.ms = ms;
    finishGame_(g, idx);
    return null;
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

  // ===== Chess rules (identical copy in index.html and worker/src/server.js) =====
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

  return { account_, achv_, admin_, applyOp, arcadeCounts_, arcadeReply_, battleshipMove_, beerFor, beerInfo, c4Line_, cApplyBoard, cAttacked, cColor, cColorOf, cKey, cLegal, cMove, cPseudo, cSqName, cachePut_, cached_, capNote_, chatUnread_, chat_, checkIn_, chessMove_, chessNew, cleanCap, cleanName, cleanPromo, cleanRewards, cleanupSessions_, dayKey_, dayShift_, defaultPromo, displayName_, diveAdvance_, diveBag_, diveBank_, diveCatchUp_, diveDay_, diveEdits_, diveMatch_, diveNorm, diveSave_, diveState_, diveView_, dive_, doGet, doPost, endSession_, exportAll_, finishGame_, forgetCopies_, gameStar_, gamesOffList, games_, hash_, hi5Notes_, hi5_, hotAnnounce_, hotCounts_, hotNextDay_, hotNow_, hotQ_, hotView_, hotVotes_, hot_, inbox_, json_, liveChat_, loadChat_, loadGames_, loadScores_, loadState_, logTraffic_, logVisit_, login_, mgrStyle, minesLayout, monthKey, moveGame_, nameProblem, newGameState_, newStamp_, normMatch, online_, op_, packsOn, payOut_, permissionProblem_, pinMatches_, promo, pruneChat_, pruneTraffic_, raceMove_, raceProg_, raceProgress_, readChat_, readGames_, readScores_, readSheet_, readState_, recordScore_, reply_, resetExtras_, rewards, rouletteOn, sameText_, saveAccount_, saveChat_, saveGames_, saveScores_, saveState_, seenGet_, seenTouch_, sessKey_, session_, setPinHash_, setPin_, soloBoards_, solo_, stampOf_, starGiver_, tallyMonth, trafficLogin_, trafficReport_, tttLine_, validFleet_, viewGame_, weekStart_, weeklyChamps_, wordGuess_, wordMarks_, wordOfDay_, wordState_, wordView_, writeSheet_, SCRIPT_VERSION: SCRIPT_VERSION, SHEETS: SHEETS, TEXT_COLS: TEXT_COLS };
}
