// Events with multi-select attendees.
import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { requirePerm } from '../middleware/permissions.js'
import { z } from 'zod'
import { assertNotPast } from '../officeTime.js'
import { query, transaction } from '../db.js'
import { today } from '../attendance.js'
import { mailParticipants, postToChat, chatEnabled } from '../eventNotify.js'

const r = Router()
// Reading: anyone who can view Events or the Holiday Calendar (events show on the calendar too).
// Changing: Events create (POST) / edit (PUT, DELETE) permission from Manage Roles.
r.use(requireAuth, (req, res, next) => requirePerm(req.method === 'GET' ? ['events', 'holiday_calendar'] : 'events', req.method === 'GET' ? 'view' : undefined)(req, res, next))

const d = v => (v === '' || v == null ? null : v)
const timeStr = z.preprocess(d, z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, 'Pick a time.').nullable())

const schema = z.object({
  title: z.string().trim().min(1, 'Event title is required.').max(160),
  event_type_id: z.preprocess(v => (v === '' || v == null ? null : Number(v)), z.number({ message: 'Select an event type.' }).int().positive()),
  event_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date.'),
  start_time: timeStr,
  end_time: timeStr,
  location: z.preprocess(d, z.string().trim().max(160).nullable()),
  description: z.preprocess(d, z.string().trim().max(2000).nullable()),
  game_link: z.preprocess(d, z.string().trim().max(500).url('Enter a full link starting with https://').refine(u => /^https?:\/\//i.test(u), 'Enter a full link starting with https://').nullable()),
  status: z.enum(['upcoming', 'ongoing', 'completed']).default('upcoming'),
  employee_ids: z.array(z.coerce.number().int().positive()).default([]),
}).refine(v => !v.start_time || !v.end_time || v.end_time > v.start_time, { message: 'End time must be after start time.', path: ['end_time'] })

const normTime = t => (t ? t.slice(0, 5) : null)

r.get('/', async (req, res) => {
  const rows = await query(
    `SELECT e.id, e.title, e.event_type_id, c.label AS event_type, e.event_date,
            e.start_time, e.end_time, e.location, e.description, e.game_link, e.status, e.logged_start, e.logged_end,
            GROUP_CONCAT(ea.employee_id) AS emp_ids
       FROM events e
       LEFT JOIN config_options c ON c.id = e.event_type_id
       LEFT JOIN event_attendees ea ON ea.event_id = e.id
      GROUP BY e.id
      ORDER BY e.event_date DESC, e.start_time`,
  )
  const events = rows.map(r => ({
    ...r,
    start_time: normTime(r.start_time),
    end_time: normTime(r.end_time),
    logged_start: normTime(r.logged_start),
    logged_end: normTime(r.logged_end),
    employee_ids: r.emp_ids ? r.emp_ids.split(',').map(Number) : [],
  }))
  res.json({ events })
})

async function saveAttendees(db, eventId, ids) {
  await db.query('DELETE FROM event_attendees WHERE event_id = ?', [eventId])
  const unique = [...new Set(ids)]
  for (const empId of unique) {
    await db.query('INSERT INTO event_attendees (event_id, employee_id) VALUES (?, ?)', [eventId, empId])
  }
}

// The game link belongs to Fun Friday events only.
async function cleanLink(b) {
  const [t] = await query('SELECT label FROM config_options WHERE id = ?', [b.event_type_id])
  if (t?.label !== 'Fun Friday') b.game_link = null
  return t?.label || null
}

// Invites the given participants by email and (new events only) posts the summary in Google Chat.
async function notify(id, type, b, newIds, { chat }) {
  const all = b.employee_ids.length ? await query(`SELECT id, name, email FROM employees WHERE id IN (${b.employee_ids.map(() => '?').join(',')})`, b.employee_ids) : []
  const ev = { ...b, id, event_type: type, participantCount: all.length }
  const mailed = await mailParticipants(ev, all.filter(p => newIds.includes(p.id)))
  const posted = chat ? await postToChat(ev, all) : false
  return { mailed, invited: newIds.length, chat: posted, chatEnabled: chatEnabled() }
}

// Past events are read-only.
async function assertEditable(id) {
  const [x] = await query('SELECT event_date FROM events WHERE id = ?', [id])
  if (x) assertNotPast(x.event_date, 'Events')
}

r.post('/', async (req, res) => {
  const b = schema.parse(req.body)
  assertNotPast(b.event_date, 'Events')
  const type = await cleanLink(b)
  const id = await transaction(async db => {
    const { insertId } = await db.query(
      `INSERT INTO events (title, event_type_id, event_date, start_time, end_time, location, description, game_link, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [b.title, b.event_type_id, b.event_date, b.start_time, b.end_time, b.location, b.description, b.game_link, b.status],
    )
    await saveAttendees(db, insertId, b.employee_ids)
    return insertId
  })
  const ids = [...new Set(b.employee_ids)]
  res.status(201).json({ id, ...(await notify(id, type, b, ids, { chat: true })) })
})

r.put('/:id', async (req, res) => {
  const b = schema.parse(req.body)
  await assertEditable(req.params.id)
  assertNotPast(b.event_date, 'Events')
  const type = await cleanLink(b)
  const before = (await query('SELECT employee_id FROM event_attendees WHERE event_id = ?', [req.params.id])).map(x => x.employee_id)
  const ok = await transaction(async db => {
    const { affectedRows } = await db.query(
      `UPDATE events SET title = ?, event_type_id = ?, event_date = ?, start_time = ?, end_time = ?, location = ?, description = ?, game_link = ?, status = ? WHERE id = ?`,
      [b.title, b.event_type_id, b.event_date, b.start_time, b.end_time, b.location, b.description, b.game_link, b.status, req.params.id],
    )
    if (!affectedRows) return false
    await saveAttendees(db, req.params.id, b.employee_ids)
    return true
  })
  if (!ok) return res.status(404).json({ error: 'Event not found.' })
  // Only people newly added to the event get the invitation.
  const added = [...new Set(b.employee_ids)].filter(x => !before.includes(x))
  res.json({ ok: true, ...(await notify(Number(req.params.id), type, b, added, { chat: false })) })
})

// Record (or clear, with nulls) when the event really ran. Allowed after the event, unlike other edits.
const hoursSchema = z.object({ logged_start: timeStr, logged_end: timeStr })
  .refine(v => !v.logged_start === !v.logged_end, { message: 'Give both start and end, or neither.', path: ['logged_end'] })
  .refine(v => !v.logged_start || v.logged_end > v.logged_start, { message: 'End time must be after start time.', path: ['logged_end'] })
// Events edit access (whoever manages events) logs the hours.
r.put('/:id/hours', async (req, res) => {
  const b = hoursSchema.parse(req.body)
  const [ev] = await query('SELECT event_date FROM events WHERE id = ?', [req.params.id])
  if (!ev) return res.status(404).json({ error: 'Event not found.' })
  if (b.logged_start && String(ev.event_date).slice(0, 10) > today()) return res.status(400).json({ error: 'Log the hours once the event has happened.' })
  await query('UPDATE events SET logged_start = ?, logged_end = ?, logged_by = ? WHERE id = ?', [b.logged_start, b.logged_end, b.logged_start ? req.user.id : null, req.params.id])
  res.json({ ok: true })
})

r.delete('/:id', async (req, res) => {
  await assertEditable(req.params.id)
  const { affectedRows } = await query('DELETE FROM events WHERE id = ?', [req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Event not found.' })
  res.json({ ok: true })
})

export default r
