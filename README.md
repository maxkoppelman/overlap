# Overlap

**Overlap: Better than When2Meet.** Group scheduling in 15-minute steps. People paint their availability, import busy time from Google, Apple or Outlook calendars, and Overlap ranks the best meeting times for the group.

No accounts. Anyone with an event link can add their times.

## Features

- Paint availability in 15-minute steps, as Available or If needed, with the mouse, a finger or the keyboard.
- A live heatmap of everyone's times, and the best windows for your meeting length ranked, with must-attend people.
- Import busy time from Google, Apple or Outlook calendar exports (.ics). Calendars never leave your browser.
- Time-zone aware: switch between the event's time zone and yours.
- Lock in a time, then add it to Google Calendar, Outlook, or download an .ics file for Apple Calendar and others.
- Organizer tools: edit the name, details, dates, daily hours and meeting length after creating an event; remove a response; delete the event. Anyone can download the responses as a CSV file.
- Remove your own response, or remove an event from your list.
- Install it as an app, and open it offline: events you've opened show as you last saw them, and times you paint offline are sent when you're back online.
- Back up your events and organizer keys to a file, and restore them in another browser or on another device.
- Preferences: light or dark theme, 12- or 24-hour clock, the first day of the week, and reduced motion.
- Keyboard shortcuts (press ? in the app) and screen-reader support for both grids.

## How it's built

```
public/index.html            The whole app: one HTML file, no build step
public/sw.js                 Service worker: offline copy of the app (scope: its own folder)
public/manifest.webmanifest  Makes it installable as an app
public/icons/                App icons
public/_headers              Security headers for the static site
functions/api/[[path]].js    The API, run by Cloudflare Pages Functions
```

Overlap works from any folder of a site, for example `/overlap/`, while the API stays at `/api`. The service worker only controls that folder and its cache names all start with `overlap-`, so other apps on the same site are unaffected. Browser storage keys all start with `overlap.`.

When you release a new version, change `VERSION` at the top of `public/sw.js`. Open copies of Overlap then show "A new version of Overlap is ready" with a Reload button.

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

- Each browser gets a random participant id and a secret token, stored in that browser. A person's availability can only be changed, or removed, from the browser that first saved it.
- Whoever creates an event gets an organizer key, also stored in their browser. Only the organizer can edit the event, lock in a time, mark must-attend people for everyone, remove someone's response, or delete the event.
- Clearing browser data, or switching to another device, loses that browser's organizer keys and editing rights, unless you keep a backup: open the menu (⋯), choose **Back up my events and keys**, and use **Restore from a backup** on the other browser. Keep the backup file private.

## The API

```
GET    /api/health                                   { ok }
GET    /api/events?ids=a,b,c                         summaries for the home list
POST   /api/events                                   create; returns { id, adminToken, event }
GET    /api/events/:id                               { event, responses }
PATCH  /api/events/:id               X-Admin-Token   edit title, notes, length, dates, daily hours,
                                                     locked-in time, must-attend people
DELETE /api/events/:id               X-Admin-Token   delete the event and its responses
PUT    /api/events/:id/responses/:pid  X-Token       save one person's availability
DELETE /api/events/:id/responses/:pid  X-Token or X-Admin-Token   remove one response
```

Responses are stored as absolute 15-minute slots, so changing an event's dates or hours keeps everyone's answers; times outside the new grid are hidden, and come back if you add them again. The time zone and the kind of dates (specific dates or days of the week) can't change after creation.

## Limits on Cloudflare's free plan

Loading the page costs nothing; only `/api` calls count. An open event page checks for new responses every 5 seconds while people are using it, every 15 seconds after 2 quiet minutes, and every 30 seconds after 10, and pauses while the tab is hidden. That is at most about 720 requests per hour per open tab, and usually far fewer. The free plan allows 100,000 Functions requests per day, which covers at least 140 hours of open event pages per day. D1's free tier limits are much higher than this site needs.

Each event accepts up to 500 responses.

## Running it locally (optional)

With [Node.js](https://nodejs.org) installed:

```bash
npx wrangler pages dev public --d1 DB=overlap
```

Then open http://localhost:8788. Wrangler creates a local database for testing.

Opening `public/index.html` without the backend also works. Overlap falls back to saving everything in that browser.

On `localhost` the service worker is off unless you add `?sw=1` to the address (it is remembered; `?sw=0` turns it off again), so you never test a stale copy by accident.
