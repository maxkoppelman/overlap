// Overlap API — Cloudflare Pages Function backed by a D1 database bound as `DB`.
//
// Routes
//   GET    /api/health                              → { ok }
//   GET    /api/events?ids=a,b,c                    → summaries for the home list
//   POST   /api/events                              → create; returns { id, adminToken, event }
//   GET    /api/events/:id                          → { event, responses }
//   PATCH  /api/events/:id        (X-Admin-Token)   → organizer edits (lock in, must-attend, details,
//                                                     dates and daily window; not the time zone or date type)
//   DELETE /api/events/:id        (X-Admin-Token)   → delete event and its responses
//   PUT    /api/events/:id/responses/:pid (X-Token) → save one person's availability
//   DELETE /api/events/:id/responses/:pid           → remove one response: its own browser (X-Token)
//                                     or the organizer (X-Admin-Token)
//
// There are no accounts. Each browser makes a random participant id and a secret
// token; the first save for a participant stores a hash of the token, and later
// saves must present the same token. The organizer gets an admin token at creation.

const DURATIONS = [15, 30, 45, 60, 90, 120, 180];
const ID_RE = /^[a-z0-9]{6,16}$/;
const PID_RE = /^p[a-z0-9]{6,24}$/;
const TOKEN_RE = /^[A-Za-z0-9]{16,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY = 200 * 1024;
const MAX_RESPONSES = 500;
const MAX_SLOTS = 31 * 96;

let tablesReady = false;
async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      admin_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS responses (
      event_id TEXT NOT NULL,
      pid TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (event_id, pid))`),
  ]);
  tablesReady = true;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
const fail = (error, status = 400) => json({ error }, status);
class UserError extends Error {}
const check = (ok, msg) => { if (!ok) throw new UserError(msg); };

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomId(n) {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const b of bytes) s += a[b % a.length];
  return s;
}
function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

async function readBody(request) {
  const len = Number(request.headers.get('content-length') || 0);
  check(len <= MAX_BODY, 'Request is too large.');
  const text = await request.text();
  check(text.length <= MAX_BODY, 'Request is too large.');
  try { return JSON.parse(text || '{}'); } catch { throw new UserError('Request body is not valid JSON.'); }
}

function cleanEvent(b) {
  check(b && typeof b === 'object', 'Missing event details.');
  const title = String(b.title || '').trim();
  check(title.length >= 1 && title.length <= 120, 'Give the event a name of up to 120 characters.');
  const notes = String(b.notes || '').slice(0, 1000);
  const mode = b.mode === 'week' ? 'week' : 'dates';
  check(Array.isArray(b.dates), 'Pick at least one date.');
  const dates = [...new Set(b.dates.filter((d) => typeof d === 'string' && DATE_RE.test(d)))].sort();
  check(dates.length >= 1 && dates.length <= 31, 'Pick between 1 and 31 dates.');
  const startMin = Number(b.startMin), endMin = Number(b.endMin);
  check(Number.isInteger(startMin) && Number.isInteger(endMin) && startMin >= 0 && endMin <= 1440 && endMin > startMin && startMin % 15 === 0 && endMin % 15 === 0, 'The time window must be in 15-minute steps, with the end after the start.');
  const tz = String(b.tz || 'UTC');
  check(tz.length <= 64 && validTz(tz), 'Unknown time zone.');
  const duration = Number(b.duration);
  check(DURATIONS.includes(duration) && duration <= endMin - startMin, 'Meeting length must fit inside the daily window.');
  let final = null;
  if (b.final) {
    check(Number.isInteger(b.final.start) && Number.isInteger(b.final.len) && b.final.len >= 1 && b.final.len <= 96, 'Invalid locked-in time.');
    final = { start: b.final.start, len: b.final.len };
  }
  const required = Array.isArray(b.required) ? [...new Set(b.required.filter((p) => typeof p === 'string' && PID_RE.test(p)))].slice(0, 200) : [];
  const createdBy = typeof b.createdBy === 'string' && PID_RE.test(b.createdBy) ? b.createdBy : null;
  const createdAt = Number.isFinite(b.createdAt) ? b.createdAt : Date.now();
  return { title, notes, mode, dates, startMin, endMin, tz, duration, final, required, createdBy, createdAt };
}

function cleanResponse(b) {
  check(b && typeof b === 'object', 'Missing availability.');
  const ints = (a) => (Array.isArray(a) ? [...new Set(a.filter((x) => Number.isInteger(x) && x > 0))] : []);
  const avail = ints(b.avail), maybe = ints(b.maybe);
  check(avail.length + maybe.length <= MAX_SLOTS, 'Too many time slots.');
  return {
    name: String(b.name || '').trim().slice(0, 60),
    note: String(b.note || '').slice(0, 280),
    avail: avail.sort((x, y) => x - y),
    maybe: maybe.sort((x, y) => x - y),
    at: Number.isFinite(b.at) ? b.at : Date.now(),
  };
}

async function requireAdmin(db, request, id) {
  const row = await db.prepare('SELECT data, admin_hash FROM events WHERE id = ?').bind(id).first();
  if (!row) return { status: 404 };
  const token = request.headers.get('x-admin-token') || '';
  if (!TOKEN_RE.test(token) || (await sha256(token)) !== row.admin_hash) return { status: 403 };
  return { row };
}

export async function onRequest({ request, env, params }) {
  if (!env.DB) return fail('No database is connected. In Cloudflare, bind a D1 database to this Pages project with the variable name DB, then redeploy.', 500);
  const db = env.DB;
  const seg = Array.isArray(params.path) ? params.path : [params.path].filter(Boolean);
  const method = request.method;

  try {
    await ensureTables(db);

    if (seg[0] === 'health' && seg.length === 1) return json({ ok: true });
    if (seg[0] !== 'events') return fail('Not found.', 404);

    // /api/events
    if (seg.length === 1) {
      if (method === 'GET') {
        const ids = (new URL(request.url).searchParams.get('ids') || '').split(',').filter((x) => ID_RE.test(x)).slice(0, 50);
        if (!ids.length) return json({ events: [] });
        const marks = ids.map(() => '?').join(',');
        const evs = await db.prepare(`SELECT id, data FROM events WHERE id IN (${marks})`).bind(...ids).all();
        const rs = await db.prepare(`SELECT event_id, pid FROM responses WHERE event_id IN (${marks})`).bind(...ids).all();
        const pids = {};
        for (const r of rs.results) (pids[r.event_id] ||= []).push(r.pid);
        return json({ events: evs.results.map((e) => ({ id: e.id, ...JSON.parse(e.data), pids: pids[e.id] || [] })) });
      }
      if (method === 'POST') {
        const ev = cleanEvent(await readBody(request));
        ev.final = null;
        ev.createdAt = Date.now();
        const id = randomId(10);
        const adminToken = randomId(32);
        await db.prepare('INSERT INTO events (id, data, admin_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
          .bind(id, JSON.stringify(ev), await sha256(adminToken), ev.createdAt, ev.createdAt).run();
        return json({ id, adminToken, event: { id, ...ev } }, 201);
      }
      return fail('Method not allowed.', 405);
    }

    const id = seg[1];
    if (!ID_RE.test(id)) return fail('Event not found.', 404);

    // /api/events/:id
    if (seg.length === 2) {
      if (method === 'GET') {
        const row = await db.prepare('SELECT data FROM events WHERE id = ?').bind(id).first();
        if (!row) return fail('Event not found.', 404);
        const rs = await db.prepare('SELECT pid, data FROM responses WHERE event_id = ?').bind(id).all();
        return json({ event: { id, ...JSON.parse(row.data) }, responses: rs.results.map((r) => ({ pid: r.pid, ...JSON.parse(r.data) })) });
      }
      if (method === 'PATCH') {
        const auth = await requireAdmin(db, request, id);
        if (auth.status === 404) return fail('Event not found.', 404);
        if (auth.status === 403) return fail('Only the organizer can change this event.', 403);
        const patch = await readBody(request);
        const current = JSON.parse(auth.row.data);
        const merged = { ...current };
        // Responses are stored as absolute 15-minute slots, so changing the dates or the daily window
        // keeps everyone's answers; times outside the new grid are simply not shown.
        for (const k of ['title', 'notes', 'duration', 'final', 'required', 'dates', 'startMin', 'endMin']) if (k in patch) merged[k] = patch[k];
        const ev = cleanEvent(merged);
        ev.createdAt = current.createdAt;
        await db.prepare('UPDATE events SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(ev), Date.now(), id).run();
        return json({ event: { id, ...ev } });
      }
      if (method === 'DELETE') {
        const auth = await requireAdmin(db, request, id);
        if (auth.status === 404) return json({ ok: true });
        if (auth.status === 403) return fail('Only the organizer can delete this event.', 403);
        await db.batch([
          db.prepare('DELETE FROM responses WHERE event_id = ?').bind(id),
          db.prepare('DELETE FROM events WHERE id = ?').bind(id),
        ]);
        return json({ ok: true });
      }
      return fail('Method not allowed.', 405);
    }

    // /api/events/:id/responses/:pid
    if (seg.length === 4 && seg[2] === 'responses') {
      const pid = seg[3];
      if (!PID_RE.test(pid)) return fail('Invalid participant.', 400);
      if (method === 'DELETE') {
        const row = await db.prepare('SELECT token_hash FROM responses WHERE event_id = ? AND pid = ?').bind(id, pid).first();
        if (!row) return json({ ok: true });
        const token = request.headers.get('x-token') || '';
        let allowed = TOKEN_RE.test(token) && (await sha256(token)) === row.token_hash;
        if (!allowed && request.headers.get('x-admin-token')) allowed = !(await requireAdmin(db, request, id)).status;
        if (!allowed) return fail('Only that person or the organizer can remove this response.', 403);
        await db.prepare('DELETE FROM responses WHERE event_id = ? AND pid = ?').bind(id, pid).run();
        return json({ ok: true });
      }
      if (method !== 'PUT') return fail('Method not allowed.', 405);
      const token = request.headers.get('x-token') || '';
      if (!TOKEN_RE.test(token)) return fail('Missing participant token.', 401);
      const ev = await db.prepare('SELECT 1 AS ok FROM events WHERE id = ?').bind(id).first();
      if (!ev) return fail('This event was deleted.', 404);
      const hash = await sha256(token);
      const existing = await db.prepare('SELECT token_hash FROM responses WHERE event_id = ? AND pid = ?').bind(id, pid).first();
      if (existing && existing.token_hash !== hash) return fail('This response belongs to another browser.', 403);
      if (!existing) {
        const n = await db.prepare('SELECT COUNT(*) AS n FROM responses WHERE event_id = ?').bind(id).first();
        if (n && n.n >= MAX_RESPONSES) return fail('This event has reached 500 responses.', 409);
      }
      const resp = cleanResponse(await readBody(request));
      await db.prepare(`INSERT INTO responses (event_id, pid, token_hash, data, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (event_id, pid) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
        .bind(id, pid, hash, JSON.stringify(resp), Date.now()).run();
      return json({ response: { pid, ...resp } });
    }

    return fail('Not found.', 404);
  } catch (e) {
    if (e instanceof UserError) return fail(e.message, 400);
    console.error(e);
    return fail('Something went wrong on the server. Try again in a moment.', 500);
  }
}
