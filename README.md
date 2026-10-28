# Overlap

**Overlap: Better than When2Meet.** Group scheduling in 15-minute steps. People paint their availability, import busy time from Google, Apple or Outlook calendars, and Overlap ranks the best meeting times for the group.

No accounts. Anyone with an event link can add their times.

## How it's built

```
public/index.html            The whole app: one HTML file, no build step
public/_headers              Security headers for the static site
functions/api/[[path]].js    The API, run by Cloudflare Pages Functions
```

Data lives in a Cloudflare D1 database bound to the project as `DB`. The API creates its tables automatically on the first request, so there is no schema step.

## Deploy: GitHub → Cloudflare Pages

You need free accounts on [GitHub](https://github.com) and [Cloudflare](https://dash.cloudflare.com).

### 1. Put the code on GitHub

Create an empty repository on GitHub (no README, no .gitignore), for example `overlap`. Then, from this folder:

```bash
git remote add origin https://github.com/YOUR-USERNAME/overlap.git
git push -u origin main
```

### 2. Create the database

In the Cloudflare dashboard, open **Storage & Databases → D1 SQL Database → Create**. Name it `overlap`.

### 3. Create the Pages project

1. Open **Workers & Pages → Create → Pages → Connect to Git**.
2. Authorize GitHub and choose the `overlap` repository.
3. Build settings:
   - Framework preset: **None**
   - Build command: *(leave empty)*
   - Build output directory: **`public`**
4. Click **Save and Deploy**.

### 4. Connect the database

1. In the new project, open **Settings → Bindings → Add → D1 database**.
2. Variable name: **`DB`**. Database: **`overlap`**. Save.
3. Open **Deployments**, then on the latest deployment choose **⋯ → Retry deployment** so the binding takes effect.

Your site is live at `https://overlap-xxx.pages.dev`. To use your own domain, open **Custom domains** in the project.

From now on, every `git push` to `main` redeploys automatically. Pushes to other branches get their own preview URLs.

### Checking it works

Open `https://YOUR-SITE.pages.dev/api/health`. It should show `{"ok":true}`. If it shows an error about the database, repeat step 4.

If the page shows a **"Saved in this browser"** chip next to the logo, it couldn't reach the API. Events then stay on that one device until the backend is connected.

## How people and permissions work

- Each browser gets a random participant id and a secret token, stored in that browser. A person's availability can only be changed from the browser that first saved it.
- Whoever creates an event gets an organizer key, also stored in their browser. Only the organizer can lock in a time, mark must-attend people, or delete the event.
- Clearing browser data, or switching to another device, loses that browser's organizer key and editing rights. Everyone can still view the event.

## Limits on Cloudflare's free plan

Loading the page costs nothing; only `/api` calls count. An open event page checks for new responses every 5 seconds, which is about 720 requests per hour per open tab, and pauses while the tab is hidden. The free plan allows 100,000 Functions requests per day, which covers roughly 140 hours of open event pages per day. D1's free tier limits are much higher than this site needs.

Each event accepts up to 500 responses.

## Running it locally (optional)

With [Node.js](https://nodejs.org) installed:

```bash
npx wrangler pages dev public --d1 DB=overlap
```

Then open http://localhost:8788. Wrangler creates a local database for testing.

Opening `public/index.html` without the backend also works. Overlap falls back to saving everything in that browser.
