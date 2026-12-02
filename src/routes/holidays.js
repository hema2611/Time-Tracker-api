// Holiday calendar master.
import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { requirePerm } from '../middleware/permissions.js'
import { z } from 'zod'
import { assertNotPast } from '../officeTime.js'
import { query } from '../db.js'

const r = Router()
r.use(requireAuth, requirePerm('holiday_calendar'))

const schema = z.object({
  holiday_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date.'),
  name: z.string().trim().min(1, 'Holiday name is required.').max(160),
  status: z.enum(['active', 'inactive']).default('active'),
  // bundled icon name, a pasted emoji, or an https image link; empty = automatic
  icon: z.preprocess(v => (v === '' || v == null ? null : v), z.string().trim().max(500)
    .refine(v => !/^[a-z][a-z0-9+.-]*:/i.test(v) || /^https:\/\//i.test(v), 'An image link must start with https://').nullable()).default(null),
})

// Same date every year, built in. Only the icon can be changed (stored in fixed_holiday_icons).
export const FIXED = [
  { key: 'new-year', md: '01-01', name: "New Year's Day", icon: 'fireworks' },
  { key: 'republic-day', md: '01-26', name: 'Republic Day', icon: 'flag-india' },
  { key: 'womens-day', md: '03-08', name: "International Women's Day", icon: 'woman' },
  { key: 'tamil-new-year', md: '04-14', name: 'Tamil New Year', icon: 'sheaf-of-rice' },
  { key: 'labour-day', md: '05-01', name: 'Labour Day', icon: 'hammer-and-wrench' },
  { key: 'independence-day', md: '08-15', name: 'Independence Day', icon: 'flag-india' },
  { key: 'gandhi-jayanti', md: '10-02', name: 'Gandhi Jayanti', icon: 'dove' },
  { key: 'christmas', md: '12-25', name: 'Christmas Day', icon: 'christmas-tree' },
]

// GET /api/holidays?year=2026 -> the year's holidays, plus the fixed ones (as fixed: true).
r.get('/', async (req, res) => {
  const year = Number(req.query.year) || null
  const [rows, icons] = await Promise.all([
    query(`SELECT id, holiday_date, name, icon, status FROM holidays ${year ? 'WHERE YEAR(holiday_date) = ?' : ''} ORDER BY holiday_date`, year ? [year] : []),
    query('SELECT holiday_key, icon FROM fixed_holiday_icons'),
  ])
  const iconBy = new Map(icons.map(i => [i.holiday_key, i.icon]))
  // A holiday the admin already added on the same date wins over the built-in one.
  const taken = new Set(rows.map(h => String(h.holiday_date).slice(0, 10)))
  const fixed = year ? FIXED.map(f => ({ id: `fixed:${f.key}`, key: f.key, fixed: true, holiday_date: `${year}-${f.md}`, name: f.name,
    icon: iconBy.get(f.key) || f.icon, default_icon: f.icon, status: 'active' })).filter(f => !taken.has(f.holiday_date)) : []
  res.json({ holidays: [...rows, ...fixed].sort((a, b) => String(a.holiday_date).localeCompare(String(b.holiday_date))) })
})

// Change only the icon of a fixed holiday (applies to every year). Empty icon = back to the default.
r.put('/fixed/:key', async (req, res) => {
  if (!FIXED.some(f => f.key === req.params.key)) return res.status(404).json({ error: 'Holiday not found.' })
  const { icon } = schema.pick({ icon: true }).parse(req.body)
  await query('INSERT INTO fixed_holiday_icons (holiday_key, icon) VALUES (?, ?) ON DUPLICATE KEY UPDATE icon = VALUES(icon)', [req.params.key, icon])
  res.json({ ok: true })
})

// Past holidays are read-only.
async function assertEditable(id) {
  const [x] = await query('SELECT holiday_date FROM holidays WHERE id = ?', [id])
  if (x) assertNotPast(x.holiday_date, 'Holidays')
}

r.post('/', async (req, res) => {
  const b = schema.parse(req.body)
  assertNotPast(b.holiday_date, 'Holidays')
  const { insertId } = await query('INSERT INTO holidays (holiday_date, name, icon, status) VALUES (?, ?, ?, ?)', [b.holiday_date, b.name, b.icon, b.status])
  res.status(201).json({ id: insertId })
})

r.put('/:id', async (req, res) => {
  const b = schema.parse(req.body)
  await assertEditable(req.params.id)
  assertNotPast(b.holiday_date, 'Holidays')
  const { affectedRows } = await query('UPDATE holidays SET holiday_date = ?, name = ?, icon = ?, status = ? WHERE id = ?', [b.holiday_date, b.name, b.icon, b.status, req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Holiday not found.' })
  res.json({ ok: true })
})

r.delete('/:id', async (req, res) => {
  await assertEditable(req.params.id)
  const { affectedRows } = await query('DELETE FROM holidays WHERE id = ?', [req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Holiday not found.' })
  res.json({ ok: true })
})

export default r
