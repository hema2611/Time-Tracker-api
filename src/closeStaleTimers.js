// No ticket or task timer may keep running when nobody is working. Two rules, checked often
// (every API request at most once a minute, the hourly loop on a normal server, and the daily cron):
//
//  1. Silent PC: the person has the desktop agent, but it has sent nothing for SILENT_MIN minutes
//     (PC off, asleep, agent closed, no network). The timer ends at the last moment the PC was seen.
//  2. New office day: a timer started before today's midnight (office time zone) ends at the person's
//     last PC activity that day, or at that midnight when there was none.
//
// Each closed segment gets a 'stop' event at the same moment so the history explains it.
import { query } from './db.js'
import config from './config.js'

const SILENT_MIN = 20 // the agent sends a heartbeat every minute
const tz = () => config.attendance.tzOffsetMinutes
const sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const parse = s => Date.parse(String(s).replace(' ', 'T') + 'Z')
// Midnight (office time) that follows the given moment, in UTC ms.
const nextMidnight = ms => {
  const local = new Date(ms + tz() * 60000)
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - tz() * 60000
}

// Last sign of a user in [from, to) — agent activity or a phone check-in / check-out — or null.
async function lastActivity(uid, from, to) {
  const [r] = await query(
    `SELECT MAX(t) AS at FROM (
       SELECT MAX(occurred_at) AS t FROM activity_events WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ?
       UNION ALL
       SELECT MAX(occurred_at) FROM manual_checkins WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ?) x`,
    [uid, sqlTime(from), sqlTime(to), uid, sqlTime(from), sqlTime(to)])
  return r?.at ? parse(r.at) : null
}

// When should this open segment have ended? null = it may keep running.
async function endFor(row, now, seen) {
  const start = parse(row.started_at)
  const midnight = nextMidnight(start)
  if (now >= midnight) {
    const last = await lastActivity(row.user_id, start, midnight)
    return { at: last && last > start ? last : midnight, why: 'Stopped automatically: timer left running past midnight' }
  }
  const last = seen.get(row.user_id) // only people who use the agent
  if (last !== undefined && now - Math.max(last, start) > SILENT_MIN * 60000) {
    return { at: Math.max(start, last), why: 'Stopped automatically: the computer went offline or was switched off' }
  }
  return null
}

export async function closeStaleTimers() {
  const now = Date.now()
  const tickets = await query('SELECT id, ticket_id, user_id, started_at FROM ticket_time_logs WHERE ended_at IS NULL')
  const allots = await query('SELECT id, allotment_id, project_id, user_id, work_id, started_at FROM allot_time_logs WHERE ended_at IS NULL')
  if (!tickets.length && !allots.length) return 0

  const seen = new Map()
  for (const uid of new Set([...tickets, ...allots].map(r => r.user_id))) {
    const [r] = await query('SELECT MAX(occurred_at) AS at FROM activity_events WHERE user_id = ?', [uid])
    if (r?.at) seen.set(uid, parse(r.at))
  }

  let closed = 0
  for (const row of tickets) {
    const end = await endFor(row, now, seen)
    if (!end) continue
    const at = sqlTime(end.at)
    const res = await query('UPDATE ticket_time_logs SET ended_at = ?, seconds = GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, ?)) WHERE id = ? AND ended_at IS NULL', [at, at, row.id])
    if (!res.affectedRows) continue // stopped by someone else meanwhile
    await query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note, at) VALUES (?, ?, 'stop', ?, ?)", [row.ticket_id, row.user_id, end.why, at])
    closed++
  }
  for (const row of allots) {
    const end = await endFor(row, now, seen)
    if (!end) continue
    const at = sqlTime(end.at)
    const res = await query('UPDATE allot_time_logs SET ended_at = ?, seconds = GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, ?)) WHERE id = ? AND ended_at IS NULL', [at, at, row.id])
    if (!res.affectedRows) continue
    await query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note, at) VALUES (?, ?, ?, ?, 'stop', 1, ?, ?)",
      [row.allotment_id, row.project_id, row.user_id, row.work_id ?? null, end.why, at])
    closed++
  }
  if (closed) console.log(`closeStaleTimers: closed ${closed} timer(s)`)
  return closed
}

// Run from every API request, at most once a minute per server instance (Vercel has no background loop).
let lastRun = 0
export function closeStaleTimersSoon(req, res, next) {
  if (Date.now() - lastRun > 60 * 1000) {
    lastRun = Date.now()
    closeStaleTimers().catch(e => console.error('closeStaleTimers error:', e)).finally(() => next())
  } else next()
}
