// The bell: my latest notifications and the unread count; mark one or all as read.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db.js'
import { getReminderSettings } from '../reminders.js'

const r = Router()

r.get('/', async (req, res) => {
  const [items, [{ n }]] = await Promise.all([
    query('SELECT id, title, body, url, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 30', [req.user.id]),
    query('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [req.user.id]),
  ])
  res.json({ items, unread: Number(n) })
})

// Body { id } marks one; no id marks all.
r.post('/read', async (req, res) => {
  const { id } = z.object({ id: z.number().int().positive().optional() }).parse(req.body || {})
  await query(`UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL${id ? ' AND id = ?' : ''}`, id ? [req.user.id, id] : [req.user.id])
  res.json({ ok: true })
})

// Clear (delete) one of my notifications, or all of them when no id is given.
r.post('/clear', async (req, res) => {
  const { id } = z.object({ id: z.number().int().positive().optional() }).parse(req.body || {})
  await query(`DELETE FROM notifications WHERE user_id = ?${id ? ' AND id = ?' : ''}`, id ? [req.user.id, id] : [req.user.id])
  res.json({ ok: true })
})

// Reminder times (admins). Times are office time, HH:MM.
const adminOnly = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Only admins can change reminders.' })
r.get('/reminders', adminOnly, async (req, res) => res.json(await getReminderSettings()))
r.put('/reminders', adminOnly, async (req, res) => {
  const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 10:30.')
  const b = z.object({
    checkin_on: z.boolean(), checkin_at: hhmm, eod_on: z.boolean(), eod_at: hhmm,
    approvals_on: z.boolean(), approval_hours: z.number().int().min(1).max(240), escalate_hours: z.number().int().min(1).max(480),
  }).refine(v => v.escalate_hours > v.approval_hours, { message: 'Escalation must come after the first approval reminder.' }).parse(req.body)
  await query(`UPDATE reminder_settings SET checkin_on = ?, checkin_at = ?, eod_on = ?, eod_at = ?, approvals_on = ?, approval_hours = ?, escalate_hours = ? WHERE id = 1`,
    [+b.checkin_on, b.checkin_at, +b.eod_on, b.eod_at, +b.approvals_on, b.approval_hours, b.escalate_hours])
  res.json(await getReminderSettings())
})

export default r
