// A timer left running from an earlier day (in office time) is closed here, so every task and ticket starts
// fresh the next day. It ends when the person was last seen that day (check-out or last agent activity),
// not at midnight, so a forgotten timer does not count the evening and night. Runs on start-up and hourly.
import { query } from './db.js'
import { OFFICE_TZ, officeDateSql, officeToday } from './officeTime.js'

const NOTE = 'Stopped automatically: timer left running from an earlier day'
// End of the office day the timer started on, as stored UTC.
const DAY_END = `CONVERT_TZ(DATE_ADD(${officeDateSql('l.started_at')}, INTERVAL 1 DAY), '${OFFICE_TZ}', '+00:00')`
// Last sign of the person between the start and the end of that day; the day's end when there is none.
const END_AT = `GREATEST(l.started_at, COALESCE(
    (SELECT MAX(x.t) FROM (
        SELECT MAX(a.occurred_at) AS t FROM activity_events a WHERE a.user_id = l.user_id AND a.occurred_at > l.started_at AND a.occurred_at < ${DAY_END}
        UNION ALL
        SELECT MAX(m.occurred_at) FROM manual_checkins m WHERE m.user_id = l.user_id AND m.occurred_at > l.started_at AND m.occurred_at < ${DAY_END}
      ) x),
    ${DAY_END}))`

export async function closeStaleTimers() {
  const today = officeToday()

  const staleTicket = await query(
    `SELECT l.id, l.ticket_id, l.user_id, ${END_AT} AS end_at FROM ticket_time_logs l
      WHERE l.ended_at IS NULL AND ${officeDateSql('l.started_at')} < ?`, [today])
  for (const row of staleTicket) {
    await query('UPDATE ticket_time_logs SET ended_at = ?, seconds = TIMESTAMPDIFF(SECOND, started_at, ?) WHERE id = ?', [row.end_at, row.end_at, row.id])
    await query(`INSERT INTO ticket_time_events (ticket_id, user_id, action, note, at) VALUES (?, ?, 'stop', ?, ?)`, [row.ticket_id, row.user_id, NOTE, row.end_at])
  }

  const staleAllot = await query(
    `SELECT l.id, l.allotment_id, l.project_id, l.user_id, l.work_id, ${END_AT} AS end_at FROM allot_time_logs l
      WHERE l.ended_at IS NULL AND ${officeDateSql('l.started_at')} < ?`, [today])
  for (const row of staleAllot) {
    await query('UPDATE allot_time_logs SET ended_at = ?, seconds = TIMESTAMPDIFF(SECOND, started_at, ?) WHERE id = ?', [row.end_at, row.end_at, row.id])
    await query(`INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, auto, note, at) VALUES (?, ?, ?, ?, 'stop', 1, ?, ?)`,
      [row.allotment_id, row.project_id, row.user_id, row.work_id ?? null, NOTE, row.end_at])
  }

  const total = staleTicket.length + staleAllot.length
  if (total) console.log(`closeStaleTimers: closed ${staleTicket.length} ticket and ${staleAllot.length} allotment timer(s) left running from an earlier day`)
  return total
}
