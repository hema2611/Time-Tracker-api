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

export { closeOpen }
