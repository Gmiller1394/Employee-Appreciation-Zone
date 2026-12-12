# Employee-Appreciation-Zone

A breakroom corkboard for workplace glory.

- ⭐⭐⭐ **3 gold stars = 🍺 1 light beer**
- 💠 **1 platinum star = 🃏 1 Pokémon booster pack**
- 🏓 Ping pong tracker for singles and doubles, with leaderboards for players and teams

It's one static page (`index.html`), hosted for free on GitHub Pages. Employees, stars and matches are saved in a free Google Sheet through a small Google Apps Script (`google-apps-script/Code.gs`).

---

## 1. Set up the Google Sheet "database" (one time, about 5 minutes)

1. Go to [sheets.new](https://sheets.new) and name the sheet something like **Employee Appreciation Zone DB**.
2. In the sheet, open **Extensions → Apps Script**.
3. Delete what's in `Code.gs`, paste in the whole contents of `google-apps-script/Code.gs` from this repo, and click **Save** 💾.
4. In the function dropdown at the top, pick **`setup`** and click **Run**. Google asks you to authorize it:
   - Choose your account → **Advanced** → **Go to (project name) (unsafe)** → **Allow**.
     (The "unsafe" warning appears because you wrote the script yourself and Google hasn't reviewed it.)
   - This creates three tabs: **Employees**, **Matches** and **Feed**.
5. **Set a passcode (recommended).** Click ⚙️ **Project Settings** → **Script Properties** → **Add script property**:
   - Property: `PASSCODE`
   - Value: a long passphrase that only the office knows (don't reuse any example you've seen written down, including in this repo)

   Without it, anyone who finds the URL can change the data, and the URL is visible in this public repo.

   Add a second property, `ADMIN_PASSCODE`, with a different passphrase. It's required every time someone clicks **Start new season** or **Import backup**, and browsers never remember it.
6. Click **Deploy → New deployment** → ⚙️ **Select type → Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).

## 2. Connect the page

Open `index.html`, find this line near the top of the `<script>`, and paste in your URL:

```js
const API_URL = "https://script.google.com/macros/s/XXXXXXXX/exec";
```

Commit and push. The footer of the page should say **☁️ Synced with Google Sheets**. The first time someone makes a change, the page asks for the passcode and remembers it in that browser.

> Moving data you already entered: before adding the URL, click **Export backup** at the bottom of the old page. After connecting, click **Import backup** and pick that file.

## 3. Publish with GitHub Pages

Repo **Settings → Pages → Build and deployment**: Source **Deploy from a branch**, Branch **main** / **(root)**, then **Save**. After a minute the site is live at
`https://<your-username>.github.io/Employee-Appreciation-Zone/`.

---

## Good to know

- **Editing by hand:** You can change numbers or names directly in the sheet. The page picks up changes within about 20 seconds. Don't change the `id` columns.
- **Updating `Code.gs` later:** Paste in the new code, then go to **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**. The URL stays the same.
- **Who can see what:** Anyone with the URL can *view* the board, which only holds names, stars and match results. Making *changes* requires the passcode.
- **Speed:** Changes show on screen instantly and save in the background in about 1–2 seconds. Google's free quotas are far more than an office will use.
- **No URL set?** The page still works, but data is saved only in each person's own browser.
