// Close any ticket or allotment timer log that started on a previous calendar day and was
// never stopped (e.g. the user left for the day without stopping). Each open segment is
// ended at midnight (00:00:00) of the day it started, and a stop event is recorded at
// that same moment so the history is accurate.
import { query } from './db.js'

export async function closeStaleTimers() {
  // ── Ticket timers ────────────────────────────────────────────────────────
  const staleTicket = await query(
    `SELECT id, ticket_id, user_id, started_at,
            DATE_ADD(DATE(started_at), INTERVAL 1 DAY) AS end_at
       FROM ticket_time_logs
      WHERE ended_at IS NULL AND DATE(started_at) < DATE(NOW())`,
  )
  for (const row of staleTicket) {
    await query(
      `UPDATE ticket_time_logs
          SET ended_at = ?, seconds = TIMESTAMPDIFF(SECOND, started_at, ?)
        WHERE id = ?`,
      [row.end_at, row.end_at, row.id],
    )
    await query(
      `INSERT INTO ticket_time_events (ticket_id, user_id, action, note, at)
       VALUES (?, ?, 'stop', 'Stopped automatically: timer left running past midnight', ?)`,
      [row.ticket_id, row.user_id, row.end_at],
    )
  }

  // ── Allotment timers ─────────────────────────────────────────────────────
  const staleAllot = await query(
    `SELECT id, allotment_id, project_id, user_id, work_id, started_at,
            DATE_ADD(DATE(started_at), INTERVAL 1 DAY) AS end_at
       FROM allot_time_logs
      WHERE ended_at IS NULL AND DATE(started_at) < DATE(NOW())`,
  )
  for (const row of staleAllot) {
    await query(
      `UPDATE allot_time_logs
          SET ended_at = ?, seconds = TIMESTAMPDIFF(SECOND, started_at, ?)
        WHERE id = ?`,
      [row.end_at, row.end_at, row.id],
    )
    await query(
      `INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note, at)
       VALUES (?, ?, ?, ?, 'stop', 1, 'Stopped automatically: timer left running past midnight', ?)`,
      [row.allotment_id, row.project_id, row.user_id, row.work_id ?? null, row.end_at],
    )
  }

  const total = staleTicket.length + staleAllot.length
  if (total) console.log(`closeStaleTimers: closed ${staleTicket.length} ticket and ${staleAllot.length} allotment timer(s) left running overnight`)
  return total
}
