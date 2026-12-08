import config from './config.js'
import { today } from './attendance.js'

// Project/task timer on a work allotment. work_id = null means old project-level timer;
// work_id = a hex id means a task-level timer (one specific work item).
// Only one timer (project or task) can run at a time per person.
import { officeDateSql, officeToday } from './officeTime.js'
// Ticket timers pause running project/task timers and auto-resume them when stopped.

// Latest action for one person on one allotted project (or one specific task if wid given).
export async function allotState(db, aid, pid, uid, wid = null) {
  const wCond = wid !== null ? ' AND work_id = ?' : ' AND work_id IS NULL'
  const args = wid !== null ? [aid, pid, uid, wid] : [aid, pid, uid]
  const [ev] = await db.query(
    `SELECT action, auto, ${officeDateSql('at')} < ? AS old FROM allot_time_events WHERE allotment_id = ? AND project_id = ? AND user_id = ?${wCond} ORDER BY id DESC LIMIT 1`, [officeToday(), ...args])
  const [open] = await db.query(`SELECT 1 FROM allot_time_logs WHERE allotment_id = ? AND project_id = ? AND user_id = ?${wCond} AND ended_at IS NULL LIMIT 1`, args)
  // Running only when a timer is really open. A pause (or a start whose timer was closed) left from an earlier
  // day counts as not started: every task carries over to the next day and can simply be started again.
  const state = open ? 'running' : ev?.action === 'pause' && !Number(ev.old) ? 'paused' : 'idle'
  return { state, autoPaused: state === 'paused' && !!ev?.auto }
}

// Close any open log matching the WHERE clause.
export const closeOpen = (db, where, params) =>
  db.query(`UPDATE allot_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ended_at IS NULL AND ${where}`, params)

// A ticket timer started: pause whatever project/task timer this person has running.
export async function pauseForTicket(db, uid, ticketNo) {
  const open = await db.query('SELECT DISTINCT allotment_id, project_id, work_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const o of open) {
    const wCond = o.work_id !== null ? 'AND work_id = ?' : 'AND work_id IS NULL'
    const wArgs = o.work_id !== null ? [o.allotment_id, o.project_id, uid, o.work_id] : [o.allotment_id, o.project_id, uid]
    await closeOpen(db, `allotment_id = ? AND project_id = ? AND user_id = ? ${wCond}`, wArgs)
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note) VALUES (?, ?, ?, ?, 'pause', 1, ?)",
      [o.allotment_id, o.project_id, uid, o.work_id ?? null, `Paused automatically: working on ticket ${ticketNo}`])
  }
  return open.length
}

// A ticket timer paused or stopped: resume the project/task timer that a ticket paused.
export async function resumeAfterTicket(db, uid, ticketNo, why = 'stopped') {
  const [busy] = await db.query('SELECT 1 FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL LIMIT 1', [uid])
  if (busy) return 0
  const rows = await db.query(
    `SELECT ev.allotment_id, ev.project_id, ev.work_id FROM allot_time_events ev
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id
                                          AND COALESCE(work_id,'') = COALESCE(ev.work_id,'') AND user_id = ev.user_id)
        AND ev.action = 'pause' AND ev.auto = 1
      ORDER BY ev.id DESC LIMIT 1`, [uid])
  for (const k of rows) {
    await db.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, work_id, started_at) VALUES (?, ?, ?, ?, NOW())', [k.allotment_id, k.project_id, uid, k.work_id ?? null])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note) VALUES (?, ?, ?, ?, 'resume', 1, ?)",
      [k.allotment_id, k.project_id, uid, k.work_id ?? null, `Resumed automatically: ticket ${ticketNo} ${why}`])
  }
  return rows.length
}

// Auto check-out: stop every running timer (project/task + ticket timers).
// at: when the person actually left (e.g. the shutdown time the agent reports late); defaults to now.
export async function stopAllTimers(db, uid, note, at = null) {
  if (at) return stopAllTimersAt(db, uid, note, at)
  const projs = await db.query('SELECT DISTINCT allotment_id, project_id, work_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const p of projs) {
    const wCond = p.work_id !== null ? 'AND work_id = ?' : 'AND work_id IS NULL'
    const wArgs = p.work_id !== null ? [p.allotment_id, p.project_id, uid, p.work_id] : [p.allotment_id, p.project_id, uid]
    await closeOpen(db, `allotment_id = ? AND project_id = ? AND user_id = ? ${wCond}`, wArgs)
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note) VALUES (?, ?, ?, ?, 'stop', 1, ?)",
      [p.allotment_id, p.project_id, uid, p.work_id ?? null, note])
  }
  const tix = await db.query('SELECT DISTINCT ticket_id FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const t of tix) {
    await db.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE user_id = ? AND ticket_id = ? AND ended_at IS NULL', [uid, t.ticket_id])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'stop', ?)", [t.ticket_id, uid, note])
  }
  return projs.length + tix.length
}

// Same as stopAllTimers, ending each timer at a given past moment (never before it started).
async function stopAllTimersAt(db, uid, note, at) {
  const end = 'GREATEST(started_at, LEAST(?, NOW()))'
  const projs = await db.query('SELECT DISTINCT allotment_id, project_id, work_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const p of projs) {
    await db.query(`UPDATE allot_time_logs SET ended_at = ${end}, seconds = TIMESTAMPDIFF(SECOND, started_at, ${end})
                     WHERE user_id = ? AND allotment_id = ? AND project_id = ? AND COALESCE(work_id,'') = ? AND ended_at IS NULL`,
      [at, at, uid, p.allotment_id, p.project_id, p.work_id ?? ''])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note) VALUES (?, ?, ?, ?, 'stop', 1, ?)",
      [p.allotment_id, p.project_id, uid, p.work_id ?? null, note])
  }
  const tix = await db.query('SELECT DISTINCT ticket_id FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const t of tix) {
    await db.query(`UPDATE ticket_time_logs SET ended_at = ${end}, seconds = TIMESTAMPDIFF(SECOND, started_at, ${end}) WHERE user_id = ? AND ticket_id = ? AND ended_at IS NULL`,
      [at, at, uid, t.ticket_id])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'stop', ?)", [t.ticket_id, uid, note])
  }
  return projs.length + tix.length
}

const AWAY_PAUSE = 'Paused automatically: idle or away from the desk'
const AWAY_RESUME = 'Resumed automatically: back to work'

// at = when the person actually went away (idle start is backdated by the agent to the last input),
// so the ticket/task never keeps the idle minutes before the pause was noticed.
export async function pauseIdle(db, uid, at = null) {
  let n = 0
  const end = at ? new Date(at).toISOString().slice(0, 19).replace('T', ' ') : null
  const stopAt = (table, where, args) => db.query(
    `UPDATE ${table} SET ended_at = GREATEST(started_at, LEAST(UTC_TIMESTAMP(), COALESCE(?, UTC_TIMESTAMP()))),
            seconds = TIMESTAMPDIFF(SECOND, started_at, GREATEST(started_at, LEAST(UTC_TIMESTAMP(), COALESCE(?, UTC_TIMESTAMP()))))
      WHERE ended_at IS NULL AND ${where}`, [end, end, ...args])
  for (const p of await db.query('SELECT DISTINCT allotment_id, project_id, work_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])) {
    const wCond = p.work_id !== null ? 'AND work_id = ?' : 'AND work_id IS NULL'
    const wArgs = p.work_id !== null ? [p.allotment_id, p.project_id, uid, p.work_id] : [p.allotment_id, p.project_id, uid]
    await stopAt('allot_time_logs', `allotment_id = ? AND project_id = ? AND user_id = ? ${wCond}`, wArgs)
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note) VALUES (?, ?, ?, ?, 'pause', 1, ?)",
      [p.allotment_id, p.project_id, uid, p.work_id ?? null, AWAY_PAUSE]); n++
  }
  for (const t of await db.query('SELECT DISTINCT ticket_id FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])) {
    await stopAt('ticket_time_logs', 'user_id = ? AND ticket_id = ?', [uid, t.ticket_id])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'pause', ?)", [t.ticket_id, uid, AWAY_PAUSE]); n++
  }
  return n
}

export async function resumeIdle(db, uid) {
  let n = 0
  // Only resume a pause from today (office day): a timer paused last evening stays paused the next morning.
  const dayStart = new Date(Date.parse(`${today()}T00:00:00Z`) - config.attendance.tzOffsetMinutes * 60000).toISOString().slice(0, 19).replace('T', ' ')
  const [busy] = await db.query('SELECT 1 FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL LIMIT 1', [uid])
  if (!busy) for (const p of await db.query(
    `SELECT ev.allotment_id, ev.project_id, ev.work_id FROM allot_time_events ev
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id
                                          AND COALESCE(work_id,'') = COALESCE(ev.work_id,'') AND user_id = ev.user_id)
        AND ev.action = 'pause' AND ev.auto = 1 AND ev.note = ? AND ev.at >= ?`, [uid, AWAY_PAUSE, dayStart])) {
    await db.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, work_id, started_at) VALUES (?, ?, ?, ?, NOW())', [p.allotment_id, p.project_id, uid, p.work_id ?? null])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note) VALUES (?, ?, ?, ?, 'resume', 1, ?)",
      [p.allotment_id, p.project_id, uid, p.work_id ?? null, AWAY_RESUME]); n++
  }
  for (const t of await db.query(
    `SELECT ev.ticket_id FROM ticket_time_events ev
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM ticket_time_events WHERE ticket_id = ev.ticket_id AND user_id = ev.user_id AND action <> 'manual')
        AND ev.action = 'pause' AND ev.note = ? AND ev.at >= ?`, [uid, AWAY_PAUSE, dayStart])) {
    await db.query('INSERT INTO ticket_time_logs (ticket_id, user_id, started_at, source) VALUES (?, ?, NOW(), "timer")', [t.ticket_id, uid])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'resume', ?)", [t.ticket_id, uid, AWAY_RESUME]); n++
  }
  return n
}
