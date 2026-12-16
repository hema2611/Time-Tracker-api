// Leave & Permission requests.
//   view   = see your own requests and balance
//   create = apply for leave / permission
//   edit   = see everyone's requests and approve / reject them
import { Router } from 'express'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { notify, adminIds } from '../notify.js'
import { requirePerm } from '../middleware/permissions.js'
import config from '../config.js'
import { aiGenerate } from '../aiHelper.js'
import { mailAdminsForApproval } from '../leaveMail.js'

const r = Router()

// Leave allowance per calendar year comes from the active leave types (pending + approved count against it).
async function leaveTypes(db, all = false) {
  return db.query(`SELECT id, name, days_per_year, status FROM leave_types ${all ? 'ORDER BY id DESC' : "WHERE status = 'active' ORDER BY name"}`)
}
const totalQuota = types => types.filter(t => t.status === 'active').reduce((n, t) => n + Number(t.days_per_year), 0)
const COUNTED = "('pending','approved')"
const MAX_SPAN_DAYS = 62

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date.')
const hm = z.string().regex(/^\d{2}:\d{2}$/, 'Pick a time.')
const subject = z.string().trim().min(1, 'Subject is required.').max(160)
const reason = z.string().trim().min(1, 'Reason is required.').max(3000)

const fail = (status, message) => Object.assign(new Error(message), { status })
const isoAdd = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const weekday = iso => new Date(iso + 'T00:00:00Z').getUTCDay()
const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m }
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

// "Today" and "now" in the office time zone (India by default), whatever zone the server runs in.
function officeNow() {
  const t = new Date(Date.now() + config.attendance.tzOffsetMinutes * 60000)
  return { date: t.toISOString().slice(0, 10), minutes: t.getUTCHours() * 60 + t.getUTCMinutes() }
}

const nice = iso =>new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

// Working days in from..to (inclusive): Saturdays, Sundays and active holidays are skipped.
async function workingDays(db, from, to) {
  const hol = await db.query("SELECT holiday_date, name FROM holidays WHERE status = 'active' AND holiday_date BETWEEN ? AND ?", [from, to])
  const holidays = new Map(hol.map(h => [String(h.holiday_date).slice(0, 10), h.name]))
  let days = 0, weekends = 0
  const skippedHolidays = []
  for (let d = from; d <= to; d = isoAdd(d, 1)) {
    if ([0, 6].includes(weekday(d))) { weekends++; continue }
    if (holidays.has(d)) { skippedHolidays.push({ date: d, name: holidays.get(d) }); continue }
    days++
  }
  return { days, weekends, holidays: skippedHolidays }
}

// Leave days already used (pending + approved) in a year.
async function usedDays(db, userId, year, typeId) {
  const [row] = await db.query(
    `SELECT COALESCE(SUM(days), 0) AS used FROM leave_requests
      WHERE user_id = ? AND type = 'leave' AND status IN ${COUNTED} AND YEAR(from_date) = ? AND leave_type_id = ?`, [userId, year, typeId])
  return Number(row.used)
}

// Per-type balance for one person and year.
async function balances(db, userId, year) {
  const types = await leaveTypes(db)
  const rows = await db.query(
    `SELECT leave_type_id, status, COALESCE(SUM(days), 0) AS d FROM leave_requests
      WHERE user_id = ? AND type = 'leave' AND status IN ${COUNTED} AND YEAR(from_date) = ? GROUP BY leave_type_id, status`, [userId, year])
  return types.map(t => {
    const approved = Number(rows.find(r => r.leave_type_id === t.id && r.status === 'approved')?.d || 0)
    const pending = Number(rows.find(r => r.leave_type_id === t.id && r.status === 'pending')?.d || 0)
    return { id: t.id, name: t.name, quota: Number(t.days_per_year), approved, pending, used: approved + pending, remaining: Number(t.days_per_year) - approved - pending }
  })
}

// Checks a leave request and returns its working-day count and the balance it leaves.
async function checkLeave(db, userId, from, to, typeId, past = false) {
  if (!past && from < officeNow().date) throw fail(400, 'Leave cannot start in the past. Pick today or a later date.')
  if (to < from) throw fail(400, 'The "to" date must be the same as or after the "from" date.')
  if (from.slice(0, 4) !== to.slice(0, 4)) throw fail(400, 'A leave cannot cross into the next year. Apply for each year separately.')
  const span = (Date.parse(to) - Date.parse(from)) / 86400000 + 1
  if (span > MAX_SPAN_DAYS) throw fail(400, `A single leave can cover at most ${MAX_SPAN_DAYS} days.`)
  const wd = await workingDays(db, from, to)
  if (wd.days === 0) throw fail(400, 'Those dates are all weekends or holidays, so no leave is needed.')
  const year = Number(from.slice(0, 4))
  const [lt] = await db.query("SELECT id, name, days_per_year FROM leave_types WHERE id = ? AND status = 'active'", [typeId || 0])
  if (!lt) throw fail(400, 'Pick a leave type.')
  const used = await usedDays(db, userId, year, lt.id)
  const quota = Number(lt.days_per_year)
  const remaining = quota - used
  return { ...wd, year, leave_type: lt.name, quota, used, remaining, remainingAfter: remaining - wd.days }
}

// wfh = the new request is work from home: a permission on that day is fine (a few hours away from home work).
// who: the person's name when a manager records leave for someone else (the messages say "You" otherwise).
async function assertNoOverlap(db, userId, from, to, start, end, wfh = false, who = null) {
  const has = who ? `${who} already has` : 'You already have'
  const span = x => String(x.from_date) === String(x.to_date) ? `on ${nice(String(x.from_date))}` : `from ${nice(String(x.from_date))} to ${nice(String(x.to_date))}`
  const rows = await db.query(
    `SELECT type, from_date, to_date, start_time, end_time FROM leave_requests
      WHERE user_id = ? AND status IN ${COUNTED} AND from_date <= ? AND to_date >= ?`, [userId, to, from])
  for (const x of rows) {
    if (x.type === 'leave') throw fail(409, `${has} leave ${span(x)}.`)
    if (x.type === 'wfh') {
      if (start && end) continue // permission on a work-from-home day
      throw fail(409, `${has} work from home ${span(x)}.`)
    }
    if (wfh) continue // existing permission inside a work-from-home request
    // Permission vs permission on the same day: only a clash if the times overlap.
    if (start && end) {
      if (toMin(start) < toMin(String(x.end_time).slice(0, 5)) && toMin(end) > toMin(String(x.start_time).slice(0, 5))) {
        throw fail(409, `${has} a permission from ${String(x.start_time).slice(0, 5)} to ${String(x.end_time).slice(0, 5)} that day.`)
      }
    } else {
      throw fail(409, `${has} a permission on ${nice(String(x.from_date))}. Cancel it first or pick other dates.`)
    }
  }
}

const db = { query }
const KIND = { leave: 'leave', permission: 'permission', wfh: 'work-from-home' } // how the AI prompts name each request

// ---------- Leave types (configuration) ----------
// Everyone can read the active types; Leave Types edit access (or admin) manages them.
r.get('/types', requirePerm('leave', 'view'), async (req, res) => {
  const types = await leaveTypes(db, req.query.all === '1')
  res.json({ types, total: totalQuota(types) })
})
const typeBody = z.object({
  name: z.string().trim().min(1, 'Leave type name is required.').max(80),
  days_per_year: z.coerce.number({ invalid_type_error: 'Enter the number of days.' }).int('Use a whole number of days.').min(0, 'Days cannot be negative.').max(366, 'At most 366 days.'),
  status: z.enum(['active', 'inactive']).default('active'),
})
const dupName = e => { if (e.code === 'ER_DUP_ENTRY') throw fail(409, 'A leave type with that name already exists.'); throw e }
r.post('/types', requirePerm('leave_types', 'edit'), async (req, res) => {
  const b = typeBody.parse(req.body)
  const { insertId } = await query('INSERT INTO leave_types (name, days_per_year, status) VALUES (?, ?, ?)', [b.name, b.days_per_year, b.status]).catch(dupName)
  res.status(201).json({ id: insertId })
})
r.put('/types/:id', requirePerm('leave_types', 'edit'), async (req, res) => {
  const b = typeBody.parse(req.body)
  const { affectedRows } = await query('UPDATE leave_types SET name = ?, days_per_year = ?, status = ? WHERE id = ?', [b.name, b.days_per_year, b.status, req.params.id]).catch(dupName)
  if (!affectedRows) throw fail(404, 'Leave type not found.')
  res.json({ ok: true })
})
// A type already used in a request can only be made inactive, not deleted.
r.delete('/types/:id', requirePerm('leave_types', 'edit'), async (req, res) => {
  const [used] = await query('SELECT COUNT(*) AS n FROM leave_requests WHERE leave_type_id = ?', [req.params.id])
  if (Number(used.n)) throw fail(409, 'This leave type is already used in leave requests. Make it inactive instead.')
  const { affectedRows } = await query('DELETE FROM leave_types WHERE id = ?', [req.params.id])
  if (!affectedRows) throw fail(404, 'Leave type not found.')
  res.json({ ok: true })
})

// Balance for the signed-in user.
r.get('/summary', requirePerm('leave', 'view'), async (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear()
  const [row] = await query(
    `SELECT COALESCE(SUM(CASE WHEN status = 'approved' THEN days END), 0) AS approved,
            COALESCE(SUM(CASE WHEN status = 'pending' THEN days END), 0) AS pending
       FROM leave_requests WHERE user_id = ? AND type = 'leave' AND YEAR(from_date) = ?`, [req.user.id, year])
  const now = new Date()
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const [perm] = await query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(minutes), 0) AS minutes FROM leave_requests
      WHERE user_id = ? AND type = 'permission' AND status IN ${COUNTED} AND DATE_FORMAT(from_date, '%Y-%m') = ?`, [req.user.id, ym])
  const approved = Number(row.approved), pending = Number(row.pending)
  // Requests (leave + permission) this year, by status.
  const [cnt] = await query(
    `SELECT SUM(status = 'pending') AS pending, SUM(status = 'approved') AS approved, SUM(status = 'rejected') AS declined
       FROM leave_requests WHERE user_id = ? AND YEAR(from_date) = ?`, [req.user.id, year])
  const byType = await balances(db, req.user.id, year)
  const quota = byType.reduce((n, t) => n + t.quota, 0)
  res.json({
    year, quota, approved, pending, used: approved + pending,
    remaining: quota - approved - pending, types: byType,
    permissionsThisMonth: Number(perm.n),
    requests: { pending: Number(cnt.pending) || 0, approved: Number(cnt.approved) || 0, declined: Number(cnt.declined) || 0 }, permissionMinutesThisMonth: Number(perm.minutes),
  })
})

// Live preview for the apply-leave form: working days and the balance afterwards.
r.post('/preview', requirePerm('leave', 'create'), async (req, res) => {
  const b = z.object({ from_date: ymd, to_date: ymd, leave_type_id: z.coerce.number().int().positive({ message: 'Pick a leave type.' }) }).parse(req.body)
  res.json(await checkLeave(db, req.user.id, b.from_date, b.to_date, b.leave_type_id))
})

// List. scope=mine (default) or scope=team (needs edit). Optional year / type / status filters.
// Managers = admins, plus anyone whose role or special access has Leave "edit" (set on Manage Roles).
// req.perms is filled by requirePerm before these handlers run.
const isAdmin = req => req.user?.role === 'admin'
const isManager = req => isAdmin(req) || !!req.perms?.modules?.leave?.edit
r.get('/', requirePerm('leave', 'view'), async (req, res) => {
  const team = req.query.scope === 'team' && isManager(req)
  const year = Number(req.query.year) || new Date().getFullYear()
  const where = ['YEAR(l.from_date) = ?']
  const params = [year]
  if (!team) { where.push('l.user_id = ?'); params.push(req.user.id) }
  if (['leave', 'permission', 'wfh'].includes(req.query.type)) { where.push('l.type = ?'); params.push(req.query.type) }
  if (['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status)) { where.push('l.status = ?'); params.push(req.query.status) }

  const rows = await query(
    `SELECT l.*, u.name AS user_name, u.email AS user_email, e.photo, e.emp_no, d.name AS decided_by_name, lt.name AS leave_type_name
       FROM leave_requests l
       LEFT JOIN leave_types lt ON lt.id = l.leave_type_id
       JOIN users u ON u.id = l.user_id
       LEFT JOIN employees e ON e.user_id = l.user_id
       LEFT JOIN users d ON d.id = l.decided_by
      WHERE ${where.join(' AND ')}
      ORDER BY l.from_date DESC, l.id DESC`, params)

  // Balance left after each counted leave, in date order, per person.
  const counted = await query(
    `SELECT id, user_id, leave_type_id, days FROM leave_requests
      WHERE type = 'leave' AND status IN ${COUNTED} AND YEAR(from_date) = ? ${team ? '' : 'AND user_id = ?'}
      ORDER BY user_id, leave_type_id, from_date, id`, team ? [year] : [year, req.user.id])
  const typeQuota = new Map((await leaveTypes(db, true)).map(t => [t.id, Number(t.days_per_year)]))
  const after = new Map()
  const running = new Map()
  for (const c of counted) {
    const k = `${c.user_id}:${c.leave_type_id}`
    const used = (running.get(k) || 0) + Number(c.days)
    running.set(k, used)
    after.set(c.id, { left: (typeQuota.get(c.leave_type_id) || 0) - used, of: typeQuota.get(c.leave_type_id) || 0 })
  }

  res.json({
    year, quota: totalQuota(await leaveTypes(db)),
    requests: rows.map(x => ({
      ...x,
      start_time: x.start_time ? String(x.start_time).slice(0, 5) : null,
      end_time: x.end_time ? String(x.end_time).slice(0, 5) : null,
      balance_after: after.has(x.id) ? after.get(x.id).left : null,
      balance_of: after.has(x.id) ? after.get(x.id).of : null,
      mine: x.user_id === req.user.id,
    })),
  })
})

const leaveBody = z.object({ type: z.literal('leave'), leave_type_id: z.coerce.number().int().positive({ message: 'Pick a leave type.' }), from_date: ymd, to_date: ymd, subject, reason })
const permissionBody = z.object({ type: z.literal('permission'), date: ymd, start_time: hm, end_time: hm, subject, reason })
  .refine(v => toMin(v.end_time) > toMin(v.start_time), { message: 'The "to" time must be after the "from" time.', path: ['end_time'] })
const wfhBody = z.object({ type: z.literal('wfh'), from_date: ymd, to_date: ymd, subject, reason })
const body = z.discriminatedUnion('type', [leaveBody, permissionBody, wfhBody])

r.post('/', requirePerm('leave', 'create'), async (req, res) => {
  const b = body.parse(req.body)
  const out = await transaction(async tx => {
    // Lock this user's row so two quick submissions cannot both pass the quota check.
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id])

    if (b.type === 'leave') {
      const c = await checkLeave(tx, req.user.id, b.from_date, b.to_date, b.leave_type_id)
      if (c.remainingAfter < 0) {
        throw fail(400, c.remaining <= 0
          ? `You have used all ${c.quota} days of ${c.leave_type} for ${c.year}.`
          : `This leave needs ${c.days} working day${c.days > 1 ? 's' : ''}, but you only have ${c.remaining} of ${c.quota} ${c.leave_type} days left for ${c.year}.`)
      }
      await assertNoOverlap(tx, req.user.id, b.from_date, b.to_date)
      const { insertId } = await tx.query(
        `INSERT INTO leave_requests (user_id, type, leave_type_id, from_date, to_date, days, subject, reason) VALUES (?, 'leave', ?, ?, ?, ?, ?, ?)`,
        [req.user.id, b.leave_type_id, b.from_date, b.to_date, c.days, b.subject, b.reason])
      return { id: insertId, days: c.days, remaining: c.remainingAfter, quota: c.quota, leave_type: c.leave_type }
    }

    // Work from home: whole working days, approved like leave, never from a leave balance, no limit.
    if (b.type === 'wfh') {
      if (b.from_date < officeNow().date) throw fail(400, 'Work from home cannot start in the past. Pick today or a later date.')
      if (b.to_date < b.from_date) throw fail(400, 'The "to" date must be the same as or after the "from" date.')
      if ((Date.parse(b.to_date) - Date.parse(b.from_date)) / 86400000 + 1 > MAX_SPAN_DAYS) throw fail(400, `A single request can cover at most ${MAX_SPAN_DAYS} days.`)
      const wd = await workingDays(tx, b.from_date, b.to_date)
      if (wd.days === 0) throw fail(400, 'Those dates are all weekends or holidays, so no request is needed.')
      await assertNoOverlap(tx, req.user.id, b.from_date, b.to_date, null, null, true)
      const { insertId } = await tx.query(
        `INSERT INTO leave_requests (user_id, type, from_date, to_date, days, subject, reason) VALUES (?, 'wfh', ?, ?, ?, ?, ?)`,
        [req.user.id, b.from_date, b.to_date, wd.days, b.subject, b.reason])
      return { id: insertId, days: wd.days }
    }

    // Permission: today or later; today only from the current time onwards.
    const now = officeNow()
    if (b.date < now.date) throw fail(400, 'Permission cannot be for a past date. Pick today or a later date.')
    if (b.date === now.date && toMin(b.start_time) < now.minutes) {
      throw fail(400, `That time has already passed. For today, pick a start time from ${hhmm(now.minutes)} onwards.`)
    }
    // A working day, no clash with leave or another permission.
    if ([0, 6].includes(weekday(b.date))) throw fail(400, 'That date is a weekend. Permission is only needed on working days.')
    const [hol] = await tx.query("SELECT name FROM holidays WHERE status = 'active' AND holiday_date = ?", [b.date])
    if (hol) throw fail(400, `That date is a holiday (${hol.name}).`)
    await assertNoOverlap(tx, req.user.id, b.date, b.date, b.start_time, b.end_time)
    const minutes = toMin(b.end_time) - toMin(b.start_time)
    const { insertId } = await tx.query(
      `INSERT INTO leave_requests (user_id, type, from_date, to_date, start_time, end_time, minutes, subject, reason)
       VALUES (?, 'permission', ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, b.date, b.date, b.start_time, b.end_time, minutes, b.subject, b.reason])
    return { id: insertId, minutes }
  })
  // Every admin gets an approval email (never blocks the request).
  const mailed = await mailAdminsForApproval(req.user.id, b.type !== 'permission'
    ? { ...b, days: out.days, leave_type: out.leave_type }
    : { ...b, from_date: b.date, to_date: b.date, minutes: out.minutes }).catch(e => { console.error('leave approval mail:', e.message); return 0 })
  const what = b.type === 'permission' ? `permission on ${b.date}` : `${b.type === 'wfh' ? 'work from home' : (out.leave_type || 'leave')} ${b.from_date} – ${b.to_date} (${out.days} day${out.days > 1 ? 's' : ''})`
  notify(await adminIds(), { title: `${b.type === 'permission' ? 'Permission' : b.type === 'wfh' ? 'WFH' : 'Leave'} request`, body: `${req.user.name} requests ${what}`, url: '/leave' }, req.user.id)
  res.status(201).json({ ...out, adminsMailed: mailed })
})

// AI: correct the body of a leave / permission letter (grammar, spelling, a polite professional tone).
r.post('/polish', requirePerm('leave', 'create'), async (req, res) => {
  const { text, kind } = z.object({ text: z.string().trim().min(1, 'Nothing to improve.').max(2000), kind: z.enum(['leave', 'permission', 'wfh']).default('leave') }).parse(req.body)
  const out = await aiGenerate(
    `You are editing the body of an employee's ${KIND[kind]} request letter to their manager. Correct the grammar and spelling and make it clear, polite and professional English. Keep the meaning, dates, times and every fact exactly as given — do not add new facts, a greeting or a sign-off. Keep it about the same length. Output only the corrected text.

Text:
${text}`)
  if (!out) throw fail(503, 'AI is not configured. Add GROQ_API_KEY to .env to enable this feature.')
  res.json({ text: out.replace(/^["'\s]+|["'\s]+$/g, '') })
})

// Write. The person types anything (a few words, any language mix, typos); the AI returns an email
// subject and a short, polite letter body. No greeting or sign-off: the page adds those.
r.post('/write', requirePerm('leave', 'create'), async (req, res) => {
  const { text, kind, details, style, today: _t } = z.object({
    text: z.string().trim().min(3, 'Type a few words about why first.').max(2000),
    kind: z.enum(['leave', 'permission', 'wfh']).default('leave'),
    details: z.string().trim().max(300).optional(),
    style: z.enum(['write', 'polish', 'formal', 'shorter', 'simpler', 'warmer']).default('write'),
    today: ymd.optional(),
  }).parse(req.body)
  // On the first write, the AI also reads the type and the dates/times out of the note, so the form fills itself.
  const guess = style === 'write'
  const types = guess && kind === 'leave' ? await leaveTypes(db) : []
  const today = req.body.today || new Date().toISOString().slice(0, 10)
  const wd = new Date(today + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
  const HOW = {
    write: 'Turn the rough note into a clear, polite, professional letter body, 2 to 4 sentences.',
    polish: 'Keep the wording close to the original. Only fix grammar, spelling and flow.',
    formal: 'Make it more formal and respectful, suitable for senior management.',
    shorter: 'Make it shorter: 1 or 2 sentences, keeping every fact.',
    simpler: 'Use simple, plain English with short sentences anyone can read.',
    warmer: 'Make it warmer and friendlier, still polite and professional.',
  }[style]
  const out = await aiGenerate(
    `An employee is writing a ${KIND[kind]} request to their manager. From their text below, write:
1. "subject": a short, clear email subject (max 8 words, no quotes, no trailing period), e.g. "Leave request for my sister's wedding".
2. "body": the letter body. ${HOW} Use only facts from the note${details ? ' and the request details' : ''}. Do not invent reasons, places, names, promises (like covering work or handing over tasks) or anything the note does not say. Include the dates or times from the request details. If the note has a date that does not exist (like "Dec 56" or "Nov 89"), leave it out of the letter completely. No greeting and no sign-off.
${details ? `
Request details: ${details}
` : ''}
Text:
${text}

${guess ? (kind === 'wfh'
    ? `3. "from_date" and "to_date": the work-from-home dates as YYYY-MM-DD if the note says or implies them (today is ${wd} ${today}). One day has from_date = to_date. null if not given or the date does not exist — never guess a correction.`
    : kind === 'leave'
    ? `3. "leave_type_id": the id of the leave type that fits best, from: ${types.map(t => `${t.id} = ${t.name}`).join('; ')}. Sudden, unplanned or urgent things (illness today, accident, a death, a hospital emergency) are Emergency; planned things are Casual. null if unsure.
4. "from_date" and "to_date": the leave dates as YYYY-MM-DD if the note says or implies them (today is ${wd} ${today}; "tomorrow", "next Monday", "3 days from Friday" etc.). A one-day leave has from_date = to_date. null if the note gives no date, or a date that does not exist (like "Dec 56" or "Nov 89") — never guess a correction.`
    : `3. "date" (YYYY-MM-DD), "start_time" and "end_time" (24-hour HH:MM) of the permission if the note says or implies them (today is ${wd} ${today}). null for anything not given.`) : ''}
Reply with JSON only: {"subject":"...","body":"..."${guess ? (kind === 'wfh' ? ',"from_date":null,"to_date":null' : kind === 'leave' ? ',"leave_type_id":null,"from_date":null,"to_date":null' : ',"date":null,"start_time":null,"end_time":null') : ''}}`)
  if (!out) throw fail(503, 'AI is not configured. Add GROQ_API_KEY to .env to enable this feature.')
  let j = null
  try { j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) } catch { /* below */ }
  if (!j?.subject || !j?.body) throw fail(502, 'The AI could not write this. Try again, or type a little more.')
  // Only real calendar dates from today up to the end of next year; impossible ones ("Dec 56", "Nov 89", "2026-02-30") are dropped.
  const lastDay = `${Number(today.slice(0, 4)) + 1}-12-31`
  const D = v => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return null
    const d = new Date(v + 'T00:00:00Z')
    return !isNaN(d) && d.toISOString().slice(0, 10) === v && v >= today && v <= lastDay ? v : null
  }
  const T = v => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v || '') ? v : null)
  const facts = !guess ? {} : kind !== 'permission'
    ? (() => { const from = D(j.from_date), to = D(j.to_date)
        return { ...(kind === 'leave' && { leave_type_id: types.some(t => t.id === Number(j.leave_type_id)) ? Number(j.leave_type_id) : null }),
          from_date: from, to_date: from ? (to && to >= from ? to : from) : null } })()
    : (() => { const st = T(j.start_time), et = T(j.end_time)
        return { date: D(j.date), start_time: st, end_time: st && et && et > st ? et : null } })()
  res.json({ subject: String(j.subject).replace(/^["'\s]+|["'.\s]+$/g, '').slice(0, 160), body: String(j.body).trim().slice(0, 2500), ...facts })
})

// Cancel. The applicant can withdraw their own request while it is pending.
// Someone with edit access can cancel a teammate's pending or approved request (recorded as theirs).
r.post('/:id/cancel', requirePerm('leave', 'view'), async (req, res) => {
  const note = z.object({ note: z.string().trim().max(255).optional() }).parse(req.body || {}).note || null
  const [x] = await query('SELECT id, user_id, type, status FROM leave_requests WHERE id = ?', [req.params.id])
  const editor = isManager(req)
  const own = x && x.user_id === req.user.id
  if (!x || (!own && !editor)) return res.status(404).json({ error: 'Request not found.' })
  if (own && req.user.role !== 'admin') {
    if (x.status !== 'pending') return res.status(409).json({ error: `This request is already ${x.status}.` })
    await query("UPDATE leave_requests SET status = 'cancelled' WHERE id = ?", [x.id])
    return res.json({ ok: true })
  }
  if (!['pending', 'approved'].includes(x.status)) return res.status(409).json({ error: `This request is already ${x.status}.` })
  await query("UPDATE leave_requests SET status = 'cancelled', decided_by = ?, decided_at = NOW(), decision_note = ? WHERE id = ?",
    [req.user.id, note, x.id])
  notify([x.user_id], { title: 'Request cancelled', body: `${req.user.name} cancelled your ${x.type} request${note ? `: ${note}` : ''}`, url: '/leave' }, req.user.id)
  res.json({ ok: true })
})

// Record a leave someone already took (needs edit): past or today only, saved as approved straight away.
// For absences told in person or not told at all. Counts against the balance even past the quota (the days were taken).
r.get('/people', requirePerm('leave', 'edit'), async (req, res) => {
  res.json({ people: await query("SELECT e.user_id AS id, e.name, e.emp_no FROM employees e WHERE e.user_id IS NOT NULL AND e.status NOT IN ('resigned','terminated','inactive') AND NOT EXISTS (SELECT 1 FROM users au WHERE au.id = e.user_id AND au.role = 'admin') ORDER BY e.name") })
})
r.post('/record', requirePerm('leave', 'edit'), async (req, res) => {
  const b = z.object({ user_id: z.coerce.number().int().positive({ message: 'Pick a person.' }), leave_type_id: z.coerce.number().int().positive({ message: 'Pick a leave type.' }),
    from_date: ymd, to_date: ymd, notice: z.enum(['informed', 'uninformed']), reason: z.string().trim().max(3000).optional() }).parse(req.body)
  if (b.user_id === req.user.id && !isAdmin(req)) throw fail(403, 'You cannot record leave for yourself.')
  if (b.notice === 'uninformed' && b.to_date > officeNow().date) throw fail(400, 'An uninformed leave can only be on a past date or today.')
  const [u] = await query('SELECT name FROM users WHERE id = ?', [b.user_id])
  if (!u) throw fail(404, 'Person not found.')
  const subject = b.notice === 'informed' ? 'Leave informed in person' : 'Uninformed leave'
  const out = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [b.user_id])
    const c = await checkLeave(tx, b.user_id, b.from_date, b.to_date, b.leave_type_id, true)
    await assertNoOverlap(tx, b.user_id, b.from_date, b.to_date, null, null, false, u.name)
    const { insertId } = await tx.query(
      `INSERT INTO leave_requests (user_id, type, leave_type_id, from_date, to_date, days, subject, reason, status, decided_by, decided_at, decision_note)
       VALUES (?, 'leave', ?, ?, ?, ?, ?, ?, 'approved', ?, NOW(), ?)`,
      [b.user_id, b.leave_type_id, b.from_date, b.to_date, c.days, subject, b.reason || subject, req.user.id, `Recorded by ${req.user.name}`])
    return { id: insertId, days: c.days, leave_type: c.leave_type }
  })
  notify([b.user_id], { title: 'Leave recorded', body: `${req.user.name} recorded ${out.leave_type} for ${b.from_date}${b.to_date !== b.from_date ? ` – ${b.to_date}` : ''} (${subject.toLowerCase()})`, url: '/leave' }, req.user.id)
  res.status(201).json(out)
})

// Approve or reject (needs edit). Nobody decides their own request except an admin.
r.post('/:id/decision', requirePerm('leave', 'edit'), async (req, res) => {
  const b = z.object({ status: z.enum(['approved', 'rejected']), note: z.string().trim().max(255).optional() }).parse(req.body)
  const [x] = await query('SELECT id, user_id, type, status, from_date, to_date FROM leave_requests WHERE id = ?', [req.params.id])
  if (!x) return res.status(404).json({ error: 'Request not found.' })
  if (x.user_id === req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'You cannot approve or reject your own request.' })
  if (x.status !== 'pending') return res.status(409).json({ error: `This request is already ${x.status}.` })
  await query('UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = NOW(), decision_note = ? WHERE id = ?',
    [b.status, req.user.id, b.note || null, x.id])
  const kind = x.type === 'permission' ? 'Permission' : x.type === 'wfh' ? 'Work from home' : 'Leave'
  notify([x.user_id], { title: `${kind} ${b.status} ${b.status === 'approved' ? '✅' : ''}`.trim(), body: `${req.user.name} ${b.status} your ${kind.toLowerCase()} for ${x.from_date}${x.to_date !== x.from_date ? ` – ${x.to_date}` : ''}${b.note ? `: ${b.note}` : ''}`, url: '/leave' }, req.user.id)
  res.json({ ok: true })
})

export default r
