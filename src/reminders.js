// Timed reminders, sent as notifications (bell + push). Runs every few minutes; each one goes out once.
//   checkin   - a tracked person hasn't started their day (PC or phone) by the set time
//   eod       - a tracked person worked today but hasn't submitted an EOD by the set time
//   approval  - a leave / permission / WFH request still pending after N hours (admins); again at the escalation mark
// No check-in / EOD reminders on weekends, holidays, or for someone on approved leave today.
import config from './config.js'
import { query } from './db.js'
import { officeToday } from './officeTime.js'
import { notify, adminIds } from './notify.js'

const tz = () => config.attendance.tzOffsetMinutes
const officeNowHHMM = () => new Date(Date.now() + tz() * 60000).toISOString().slice(11, 16)
const offsetSql = () => { const o = tz(); return `${o < 0 ? '-' : '+'}${String(Math.floor(Math.abs(o) / 60)).padStart(2, '0')}:${String(Math.abs(o) % 60).padStart(2, '0')}` }

export const getReminderSettings = async () => (await query('SELECT * FROM reminder_settings WHERE id = 1'))[0]

// Claims a reminder so it is sent only once (also across several servers).
const claim = async (kind, ref) => (await query('INSERT IGNORE INTO reminder_sends (kind, ref) VALUES (?, ?)', [kind, ref])).affectedRows === 1

// Tracked, active people who are not on approved leave today.
async function workingPeople(today) {
  const roles = config.attendance.trackedRoles
  return query(
    `SELECT u.id FROM users u WHERE u.status = 'active' AND u.role IN (${roles.map(() => '?').join(',')})
       AND NOT EXISTS (SELECT 1 FROM leave_requests l WHERE l.user_id = u.id AND l.type = 'leave' AND l.status = 'approved' AND ? BETWEEN l.from_date AND l.to_date)`,
    [...roles, today])
}

export async function runReminders() {
  const s = await getReminderSettings()
  if (!s) return
  const today = officeToday(), now = officeNowHHMM()
  const day = new Date(today + 'T00:00:00Z').getUTCDay()
  const [hol] = await query("SELECT 1 FROM holidays WHERE status = 'active' AND holiday_date = ? LIMIT 1", [today])
  const workday = day !== 0 && day !== 6 && !hol

  if (workday && s.checkin_on && now >= s.checkin_at) {
    for (const p of await workingPeople(today)) {
      const [started] = await query(
        `SELECT 1 FROM activity_events WHERE user_id = ? AND DATE(CONVERT_TZ(occurred_at, '+00:00', ?)) = ? LIMIT 1`, [p.id, offsetSql(), today])
      const [phone] = started ? [true] : await query('SELECT 1 FROM manual_checkins WHERE user_id = ? AND office_date = ? LIMIT 1', [p.id, today])
      if (started || phone || !(await claim('checkin', `${p.id}:${today}`))) continue
      await notify([p.id], { title: 'Not checked in yet', body: "You haven't started your day. Open the tracker on your PC or check in from your phone.", url: '/attendance' })
    }
  }

  if (workday && s.eod_on && now >= s.eod_at) {
    for (const p of await workingPeople(today)) {
      const [worked] = await query(
        `SELECT 1 FROM activity_events WHERE user_id = ? AND DATE(CONVERT_TZ(occurred_at, '+00:00', ?)) = ? LIMIT 1`, [p.id, offsetSql(), today])
      if (!worked) continue
      const [done] = await query("SELECT 1 FROM eod_reports WHERE user_id = ? AND eod_date = ? AND status = 'submitted' LIMIT 1", [p.id, today])
      if (done || !(await claim('eod', `${p.id}:${today}`))) continue
      await notify([p.id], { title: 'EOD pending', body: "Please write and submit today's EOD report.", url: '/eod?write=1' })
    }
  }

  if (s.approvals_on) {
    const pending = await query(
      `SELECT l.id, l.type, l.from_date, u.name, TIMESTAMPDIFF(HOUR, l.created_at, NOW()) AS age
         FROM leave_requests l JOIN users u ON u.id = l.user_id WHERE l.status = 'pending'`)
    const admins = pending.length ? await adminIds() : []
    for (const x of pending) {
      const what = `${x.name}'s ${x.type === 'wfh' ? 'WFH' : x.type} request for ${x.from_date}`
      if (x.age >= s.escalate_hours && await claim('escalate', String(x.id)))
        await notify(admins, { title: 'Escalation ⏰', body: `${what} has had no decision for ${s.escalate_hours} hours.`, url: '/leave' })
      else if (x.age >= s.approval_hours && x.age < s.escalate_hours && await claim('approval', String(x.id)))
        await notify(admins, { title: 'Pending approval ⏰', body: `${what} is still waiting for a decision.`, url: '/leave' })
    }
  }
}

// Runs from API requests at most every 5 minutes (Vercel has no background loop), like the EOD auto-submit.
let lastRun = 0
export function runRemindersSoon(req, res, next) {
  if (Date.now() - lastRun > 5 * 60 * 1000) {
    lastRun = Date.now()
    runReminders().catch(e => console.error('reminders error:', e))
  }
  next()
}
