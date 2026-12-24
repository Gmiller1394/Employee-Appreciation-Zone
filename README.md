# Employee-Appreciation-Zone

A breakroom corkboard for workplace glory.

- ⭐⭐⭐ **3 gold stars = 🍺 1 light beer** · 🔁 **10 gold stars = 💠 1 platinum star**
- 💠 **1 platinum star = 🃏 1 Pokémon or 🧙 Magic booster pack**
- 🏓 Ping pong tracker (singles and doubles) · 🧙 Magic game tracker (1v1, 1v1v1, 1v1v1v1, 2v2)
- 🎴 Card pull wall (Pokémon via TCGdex, Magic via Scryfall) · 📊 Stats and joke awards
- 🔐 Personal logins with a "who's online" list

It's one static page (`index.html`), hosted for free on GitHub Pages. Everything is saved in a free Google Sheet through a small Google Apps Script (`google-apps-script/Code.gs`), or, for instant live updates, on a free Cloudflare server that runs the same script (see step 5).

---

## ⚡ Quick reference: run it locally, ship it to production

**One time on a new PC:** install [Node.js](https://nodejs.org) 22.19 or newer, then in the `worker` folder run `npm install` and `npx wrangler login`. Create the test passcode file (it's never committed):

```
cd worker
printf "ADMIN_PASSCODE=test\n" > .dev.vars      # Git Bash
# PowerShell instead: Set-Content .dev.vars "ADMIN_PASSCODE=test" -Encoding ascii
```

### Run it locally (test data, never touches the real site)

Two terminal windows:

| Window | Folder | Command |
|---|---|---|
| 1. Test server | `worker` | `npx wrangler dev` |
| 2. The page | repo folder | `npx http-server -p 8080 -c-1` |

Open **http://localhost:8080** and clock in as **admin**, passcode `test`. The page switches itself to the test server when it's opened from `localhost`. Ctrl+C in each window to stop. Delete `worker/.wrangler` to start over with empty test data.

### Ship it to production

1. **Server** (only needed when `google-apps-script/Code.gs` or anything in `worker/` changed), in the `worker` folder:
   ```
   npx wrangler deploy
   ```
2. **Page**, in the repo folder:
   ```
   git add -A
   git commit -m "Describe the change"
   git push
   ```
3. **Check:** open https://appreciation-zone.gmiller1394.workers.dev. Its `version` should match `SCRIPT_VERSION` in `index.html`. GitHub Pages publishes within a minute or two, and open pages refresh themselves within about 5 minutes (or press Ctrl+F5).

Deploy the server **before** pushing the page, so nobody gets a new page talking to an old server. If an admin sees a "server is out of date" banner, the deploy was skipped.

---

## 1. Set up the Google Sheet "database" (one time, about 5 minutes)

1. Go to [sheets.new](https://sheets.new) (or upload `google-apps-script/Employee-Appreciation-Zone-DB.xlsx` and use **File → Save as Google Sheets**).
2. In the sheet, open **Extensions → Apps Script**.
3. Delete what's in `Code.gs`, paste in the whole contents of `google-apps-script/Code.gs` from this repo, and click **Save** 💾.
4. In the function dropdown at the top, pick **`setup`** and click **Run**. Google asks you to authorize it:
   - Choose your account → **Advanced** → **Go to (project name) (unsafe)** → **Allow**.
     (The "unsafe" warning appears because you wrote the script yourself and Google hasn't reviewed it.)
5. **Set the admin password.** Click ⚙️ **Project Settings** → **Script Properties** → **Add script property**:
   - Property: `ADMIN_PASSCODE`
   - Value: a long passphrase only you know (don't reuse any example written down anywhere, including in this repo)

   This is the password for the built-in **admin** login. It never goes in the repo.
6. Click **Deploy → New deployment** → ⚙️ **Select type → Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone** (the page needs to reach it; logins control everything else)
   - Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).

## 2. Connect the page

Open `index.html`, find this line near the top of the `<script>`, and paste in your URL:

```js
const SERVER_URL = "https://script.google.com/macros/s/XXXXXXXX/exec";
```

Commit and push.

## 3. Publish with GitHub Pages

Repo **Settings → Pages → Build and deployment**: Source **Deploy from a branch**, Branch **main** / **(root)**, then **Save**. After a minute the site is live at
`https://<your-username>.github.io/Employee-Appreciation-Zone/`.

## 4. Give everyone a login

1. Open the site and clock in with name **`admin`** and your `ADMIN_PASSCODE`.
2. Add everyone on the **Star Board** (their name there is their login name).
3. Click **🛡️ Admin** at the top. For each person, click **Give starting PIN** and tell them that PIN privately.
4. Each person clocks in with their name and starting PIN, then picks their own PIN.
5. Tick **manager** next to anyone who should be able to give out stars. Only managers and the `admin` login can give or take away stars (managers can also fix or delete ping pong scores), and nobody can change their own. Admin tasks (hiring, settings, resets) are done from the built-in `admin` login.

**Forgot a PIN?** In the Admin panel, click **Reset PIN** and give them a new starting PIN. It also signs them out everywhere.

---

## 5. Optional: move the server to Cloudflare (live updates)

The Google version checks for changes every 8 seconds and saves one change at a time through Google Sheets, which gets slow with a crowd. The **Cloudflare** version (in the `worker` folder) runs the *same* `Code.gs` rules, but:

- changes show up for everyone **instantly** (each page keeps one live connection open; nothing checks on a timer),
- saves are quick and can never overwrite each other,
- it's free: no credit card, and a 20-person office uses a small slice of the free daily limits. If a limit is ever hit, saving pauses until 7 PM Eastern; you're never charged.

The site itself stays on GitHub Pages at the same address.

**One-time setup (about 15 minutes, on your PC):**

1. Make a free account at **cloudflare.com** and install **Node.js** (LTS) from nodejs.org.
2. In PowerShell:
   ```
   cd D:\scm\Employee-Appreciation-Zone\worker
   npm install
   npx wrangler login
   ```
   (A browser tab opens: click **Allow**.)
3. Add the secrets. Each command asks you to type the value; it's stored only on Cloudflare, never in this repo:
   ```
   npx wrangler secret put ADMIN_PASSCODE
   npx wrangler secret put WORD_SECRET
   ```
   For `WORD_SECRET`, copy the value from Apps Script → **Project Settings → Script properties** so the Daily Word stays the same. (Skip it and the server makes its own.)
4. Check `worker/wrangler.toml`: `ALLOWED_ORIGINS` must be your GitHub Pages address (`https://gmiller1394.github.io`). Only browsers on that site can use the server.
5. Deploy:
   ```
   npx wrangler deploy
   ```
   It prints the server address, like `https://appreciation-zone.<you>.workers.dev`.

**Moving the data:**

6. On the current (Google) site, clock in as **admin** → your profile → **💾 Your Data → Download backup**. (Update `Code.gs` in Apps Script first so the button works.)
7. In `index.html`, set `SERVER_URL` to the Cloudflare address, then commit and push. Open pages switch over by themselves.
8. Clock in as **admin** on the site → **💾 Your Data → ⬆️ Import a backup**, pick the file, and click again to confirm. Everyone's stars, PINs, history and chats come over, and everyone stays logged in.

You'll see a **🟢 Live** dot in the bottom-right corner. Keep the Google Sheet for a couple of weeks: putting the old Google URL back in `SERVER_URL` switches the site back to Google.

**Testing locally (on your PC, with test data):**

A page opened at `http://localhost` automatically uses a local test server instead of the real one, so you can try things without touching real stars. (Opening `index.html` by double-clicking doesn't work: browsers block that page from servers.)

1. Once, in the `worker` folder, give the test server an admin passcode (this file is never committed):
   ```
   printf "ADMIN_PASSCODE=test\n" > .dev.vars      # Git Bash (in PowerShell, see the quick reference at the top)
   ```
2. Window 1, in the `worker` folder: `npx wrangler dev` (the test server, at http://localhost:8787; its data is kept in `worker/.wrangler`).
3. Window 2, in the repo folder: `npx http-server -p 8080 -c-1`
4. Open **http://localhost:8080** and clock in as **admin** with passcode `test`. Add test people, or import a backup to test with a copy of the real data.

Press **Ctrl+C** in each window to stop. To start over with empty test data, delete the `worker/.wrangler` folder.

**Good to know on Cloudflare:**

- **Updating later:** run `npx wrangler deploy` in the `worker` folder again. The address stays the same. It always uses the current `google-apps-script/Code.gs`.
- **No Sheet to edit by hand.** Use **📊 Download as spreadsheet** for a copy to look at, and **💾 Download backup** for safekeeping.
- **The dot:** green **Live** = connected; amber = reconnecting; gray **Not live** = this network blocks live connections (everything still saves; reload to see other people's changes). As admin, open 🟢 Online to see ✓ (live) or ⚠️ (no live connection) next to each person.
- **Logs:** `npx wrangler tail` shows what the server is doing right now (the Cloudflare dashboard keeps 7 days of logs on the free plan).
- **Secrets never go in the repo.** `.dev.vars` and `node_modules` are ignored by git.

## Good to know

- **Who can see what:** Nothing is visible without logging in. Admins can also remove people, start a new season and import backups.
- **Where PINs live:** Only as salted hashes in the script's Script Properties, never in the sheet or this repo. Wrong PINs are limited to 5 tries, then that login pauses for 5 minutes. The login page does say when a name isn't on the board (for the jokes), so it reveals which names exist; the names are on the board anyway. Fine for office fun, but don't reuse a real password as a PIN.
- **Staying logged in:** A login lasts 30 days on that browser, or until **Clock out**.
- **Renaming someone** changes their login name too.
- **Editing by hand:** You can change numbers or names directly in the sheet. The page picks up changes within about 20 seconds. Don't change the `id` columns.
- **Updating `Code.gs` later:** Paste in the new code, then go to **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**. The URL stays the same. Archive any older deployments.
- **Seeing an old version after an update?** Press **Ctrl + F5** (Mac: **Cmd + Shift + R**). Browsers keep GitHub Pages copies for about 10 minutes.
- **No URL set?** The page still works with no logins, but data is saved only in that browser.

### Extras the script sets up by itself
- **New tabs:** the script creates the **Chat** and **Scores** tabs in your Sheet the first time they're needed.
- **Birthdays & start dates** are two extra columns on the **Employees** tab (birthday is month and day only, like `03-14`). Shout-outs, monthly points for Employee of the Month, and the weekly arcade champs are saved as rows on the **Settings** tab.
- **Editing the Sheet by hand:** typing in a cell shows up on the site within a few seconds. If you delete or insert whole rows, use the Sheet's **⭐ Appreciation Zone → 🔄 Reload the website from this Sheet** menu afterwards (Google doesn't count row deletes as edits).
- **💡 Suggestion Box and 🐞 Report a Bug** (footer buttons): anyone logged in can send one, 10 a day. They're saved on an **Inbox** tab the script creates, never in the board data, and only the `admin` login can read them (on the admin profile). Suggestions can be sent anonymously; then who sent it is never saved.
- **Easter eggs:** 21 hidden surprises. Log in as admin and open your profile to see the full list, how to trigger each one, and who has found it. Finds are saved as an `eggs` row on the **Settings** tab.
- **Turning games on and off:** on the admin profile, the **🎮 Games** section has a switch for every game (7 solo games and 6 head-to-head games). Turned-off games disappear for everyone and the server refuses them; games already in progress can still be finished. Weekly champ stars only go to games that are on.
- **✨ While you were away:** after being away an hour or more, people get a summary card when they come back (stars they got, shout-outs, unread messages, games waiting, ping pong results, their Employee of the Month rank). Tabs with new things get a ✨ New tag.
- **🔥 Check-in streaks:** opening the site on consecutive workdays (Mon–Fri) builds a streak; weekends don't break it. It shows as 🔥N on cards (3+) and on profiles, and pays a bonus gold star at 5, 10, 25, 50 and 100 days.
- **🔄 Auto-update:** open pages check for a newer published version every few minutes and reload by themselves when nobody's typing or playing; otherwise they show a Refresh button. (The `PAGE_BUILD` line in index.html is what changes; it gets a new stamp each time the page is saved.)
- **🛡️ Several people at once:** saves go through one at a time, and each save starts from the latest saved board (the server stamps every save, so an out-of-date fast copy is never trusted). If the server is briefly busy, the page says so and keeps you logged in instead of signing you out.
- **Login screen theme:** the login screen wears the site's current theme too.
- **🔥 Hot Take of the Day** (Stats tab → Fun Corner, replacing the coffee spinner): one question a workday, like "Is a hot dog a sandwich?" Everyone votes until 5:00 PM (they can change their vote until then); the server keeps the votes secret until 5, then shows the results and posts the winner to the feed (the first visit after 5 does it). Weekends show Friday's results. Managers and the admin can ask their own question for today or the next workday. Questions are in `HOT_TAKES` in `Code.gs`; votes live in Script Properties (`hotv_<date>`) and are cleaned up after two months.
- **🐭 Mice caught:** the Stats tab shows the office's total; each person's own count is on their profile (Stars & Rewards → Lifetime). A catch counts at most once every 45 seconds.
- **📥 Admin inbox:** open items first, finished ones at the bottom, 5 at a time (the list scrolls).
- **🔔 Your Achievements:** every pop-up someone gets (badges, secret badges, Easter eggs, shout-outs, birthday and anniversary surprises) is saved to a private list on their own profile. Only that person can see it, on any device. The last 30 are kept, in Script Properties (`achv_<id>`), not in the Sheet.
- **🖥️ Desks:** everyone has a desk on their profile. The office supply catalog has 39 items on five shelves (office basics, the pharmacy, health & wellness tech, the IT closet, and wall scoreboards with live mouse, ping pong and Magic numbers). They cost 1 to 5 gold stars (the trophy and the drone cost 1 platinum each) unless the admin changes the prices under **🛒 Desk Prices** on the admin profile, are bought once, and can be dragged around or put away. People can also put out up to 20 of their own Magic and Pokémon pulls and Beer Wall beers for free. The red stapler sits on its holder's desk and the office plant lives with whoever watered it last. Spent stars still count as lifetime points. Resetting "Rewards handed out" clears the desks.
- **🎰 Beer Roulette & Beer Wall:** redeeming a beer spins a roulette of 32 made-up office beers, from Breakroom Light (common) up to The Boss's Private Reserve (legendary, about 1 spin in 200). The server picks the beer, so nobody can choose their own. Every beer you pour goes on your 🍺 Beer Wall on your profile: every beer you've poured, rarest first, with how many. The real beer is still owed as before. The admin can switch to real beer names under ⚙️ Site Features (Bud Light up to Westvleteren 12, plus Cincinnati favorites from Rhinegeist, MadTree, Taft's, Braxton, Listermann, Urban Artifact, Fifty West and Wiedemann's): each real beer takes the slot and rarity of a made-up one, so everyone's wall just gets relabeled. Only the names are real; the cans are colored by beer style, not drawn like any brewery's packaging. The lists live in `BEERS` and `REAL_BEERS` in both `index.html` and `Code.gs` (keep them the same). The admin turns it on or off with 🍻 Beer Roulette under ⚙️ Site Features (on to start); everyone's Beer Wall stays either way.
- **🏆 Trophy shelf:** each star card's prizes: the gold prize with a ring that fills toward the next one and a **Claim one** button, and the platinum side with **Open a pack** (pick Pokémon or Magic, then rip it). With 📦 Digital packs off, the platinum side shows the plain prize buttons.
- **📦 Digital booster packs:** when someone redeems a platinum star for the Pokémon or Magic pack prize, they also get a digital pack to rip open on the site: tear the wrapper, flip the cards one at a time, rare last. The server rolls every pack, so nobody can choose their own cards. Cards come from a real recent set (Scarlet & Violet / Mega Evolution sets from TCGdex; recent Magic expansions from Scryfall, using only cards that really come in that set's packs) with roughly real pull rates. At the end you tap the card you want on the Pull Wall (the rarest is picked to start with). It shows there with a 🎮 Virtual tag instead of a price, and isn't counted in the wall's dollar total. Close the window before choosing and the pack waits on your card (📦 Open your pack) with the same cards inside. The admin turns this on or off with 📦 Digital packs under ⚙️ Site Features (on to start), whatever the prizes are called.
- **🤿 Deep Dive (solo arcade):** a daily rare-answer game. Everyone gets the same 7 prompts ("Name a fruit"), 25 seconds each. Real answers score by rarity: 📧 Reply-All 10, 🚰 Water Cooler 25, 🏕️ Off-Site 45, 🤿 Deep Cut 70, 🐙 One in a Million 100, plus 🏝️ +15 if nobody else in the office has said it yet today. Small typos are forgiven. The 200 prompts and their answers live in `DIVE_BANK` in `worker/src/server.js` (add new ones at the end; 7 are used per day, and a prompt can't come back for at least 21 more days of play). The week's best total diver wins Deep Dive champ of the week.
- **🖊️ Fixing ping pong scores:** managers and the admin can fix (✏️) or delete (✕) a recent match right away. Players in a game can ask to do the same; it takes effect once **every player in that game** signs off on the Ping Pong tab (anyone in the game can turn it down). Requests expire after 14 days.
- **🎰 Ping pong betting:** on the Ping Pong tab, anyone can open a matchup; people bet 1–3 of their own gold stars on a side (players only on themselves). A player, a manager or the admin locks the bets when the game starts, then logs the score, which pays out (winners split the whole pot by how much they bet) and puts the match on the leaderboard. If nobody bet against the winner, everyone gets their stars back. Calling a match off returns all stars.
- **⚙️ Site Features (admin profile):** switches for the While you were away card and for ping pong betting (turning betting off calls off open bets and returns the stars).
- **Game star limit:** on the Games tab, the admin or any manager can cap how many gold stars one person can win from games (arcade games played for a star, and weekly champs) per day and per week. Wins over the limit still count, they just don't pay a star.
- **Weekly arcade champs** are handed out by the first visit of each new week (Monday, in the script's time zone): last week's top Beer Catcher run, top Typing Race run, best Minesweeper score (speed times board difficulty), best Stapler Snake, Whack-a-Meeting and Reply-All Dodger scores, and most Daily Word points each earn a gold star.
  Chat messages are deleted 1 day after they're read, and unread ones after 30 days.
- **`WORD_SECRET`:** the Daily Word game adds this Script Property the first time someone plays. It decides
  which word comes up each day, so people reading this public repo can't work out the answer. Don't share it.
  Deleting it reshuffles the word order.
