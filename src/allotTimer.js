// Project timer on a work allotment (one per person per allotted project), and how tickets drive it:
// starting/resuming a ticket timer pauses your running project timer; pausing/stopping the ticket resumes it.
// All times UTC (the DB session runs in UTC).

// Latest action for one person on one allotted project.
export async function allotState(db, aid, pid, uid) {
  const [ev] = await db.query(
    'SELECT action, auto FROM allot_time_events WHERE allotment_id = ? AND project_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [aid, pid, uid])
  const state = !ev || ev.action === 'stop' ? 'idle' : ev.action === 'pause' ? 'paused' : 'running'
  return { state, autoPaused: state === 'paused' && !!ev.auto }
}

const closeOpen = (db, where, params) =>
  db.query(`UPDATE allot_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ended_at IS NULL AND ${where}`, params)

// A ticket timer started: pause whatever project timer this person has running.
export async function pauseForTicket(db, uid, ticketNo) {
  const open = await db.query('SELECT DISTINCT allotment_id, project_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const o of open) {
    await closeOpen(db, 'allotment_id = ? AND project_id = ? AND user_id = ?', [o.allotment_id, o.project_id, uid])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, auto, note) VALUES (?, ?, ?, 'pause', 1, ?)",
      [o.allotment_id, o.project_id, uid, `Paused automatically: working on ticket ${ticketNo}`])
  }
  return open.length
}

// A ticket timer paused or stopped: resume the project timer that a ticket paused, if no ticket is still running.
export async function resumeAfterTicket(db, uid, ticketNo, why = 'stopped') {
  const [busy] = await db.query('SELECT 1 FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL LIMIT 1', [uid])
  if (busy) return 0
  // The most recent project timer whose latest event is an automatic pause.
  const rows = await db.query(
    `SELECT ev.allotment_id, ev.project_id FROM allot_time_events ev
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND user_id = ev.user_id)
        AND ev.action = 'pause' AND ev.auto = 1
      ORDER BY ev.id DESC LIMIT 1`, [uid])
  for (const k of rows) {
    await db.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, started_at) VALUES (?, ?, ?, NOW())', [k.allotment_id, k.project_id, uid])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, auto, note) VALUES (?, ?, ?, 'resume', 1, ?)",
      [k.allotment_id, k.project_id, uid, `Resumed automatically: ticket ${ticketNo} ${why}`])
  }
  return rows.length
}

// Auto check-out (PC shut down, manual check-out, or a future end-of-day job): stop every running timer this
// person has — project timers and ticket timers — so time doesn't keep counting after they've left.
// Returns how many timers were stopped.
export async function stopAllTimers(db, uid, note) {
  const projs = await db.query('SELECT DISTINCT allotment_id, project_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const p of projs) {
    await closeOpen(db, 'allotment_id = ? AND project_id = ? AND user_id = ?', [p.allotment_id, p.project_id, uid])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, auto, note) VALUES (?, ?, ?, 'stop', 1, ?)",
      [p.allotment_id, p.project_id, uid, note])
  }
  const tix = await db.query('SELECT DISTINCT ticket_id FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
  for (const t of tix) {
    await db.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE user_id = ? AND ticket_id = ? AND ended_at IS NULL', [uid, t.ticket_id])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'stop', ?)", [t.ticket_id, uid, note])
  }
  return projs.length + tix.length
}

// ---- Auto-pause on idle / break, so task & ticket time tally with the presence-based working hours ----
// When the agent reports the person went idle / locked / asleep, pause whatever timer is running (only one
// runs at a time). When they are back, resume the timer that THIS paused — not ticket- or manually-paused ones.
const AWAY_PAUSE = 'Paused automatically: idle or away from the desk'
const AWAY_RESUME = 'Resumed automatically: back to work'

export async function pauseIdle(db, uid) {
  let n = 0
  for (const p of await db.query('SELECT DISTINCT allotment_id, project_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])) {
    await closeOpen(db, 'allotment_id = ? AND project_id = ? AND user_id = ?', [p.allotment_id, p.project_id, uid])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, auto, note) VALUES (?, ?, ?, 'pause', 1, ?)", [p.allotment_id, p.project_id, uid, AWAY_PAUSE]); n++
  }
  for (const t of await db.query('SELECT DISTINCT ticket_id FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])) {
    await db.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE user_id = ? AND ticket_id = ? AND ended_at IS NULL', [uid, t.ticket_id])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'pause', ?)", [t.ticket_id, uid, AWAY_PAUSE]); n++
  }
  return n
}

export async function resumeIdle(db, uid) {
  let n = 0
  const [busy] = await db.query('SELECT 1 FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL LIMIT 1', [uid])
  // Projects whose latest event is an away-pause (and no ticket now running) resume.
  if (!busy) for (const p of await db.query(
    `SELECT ev.allotment_id, ev.project_id FROM allot_time_events ev
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND user_id = ev.user_id)
        AND ev.action = 'pause' AND ev.auto = 1 AND ev.note = ?`, [uid, AWAY_PAUSE])) {
    await db.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, started_at) VALUES (?, ?, ?, NOW())', [p.allotment_id, p.project_id, uid])
    await db.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, auto, note) VALUES (?, ?, ?, 'resume', 1, ?)", [p.allotment_id, p.project_id, uid, AWAY_RESUME]); n++
  }
  // Tickets whose latest event is an away-pause resume.
  for (const t of await db.query(
    `SELECT ev.ticket_id FROM ticket_time_events ev
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM ticket_time_events WHERE ticket_id = ev.ticket_id AND user_id = ev.user_id AND action <> 'manual')
        AND ev.action = 'pause' AND ev.note = ?`, [uid, AWAY_PAUSE])) {
    await db.query('INSERT INTO ticket_time_logs (ticket_id, user_id, started_at, source) VALUES (?, ?, NOW(), "timer")', [t.ticket_id, uid])
    await db.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'resume', ?)", [t.ticket_id, uid, AWAY_RESUME]); n++
  }
  return n
}

export { closeOpen }
