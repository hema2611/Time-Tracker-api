// Config / lookup options for dropdowns (e.g. event types).
import { Router } from 'express'
import { query } from '../db.js'

const r = Router()

// GET /api/config?category=event_type  -> active options for that category
r.get('/', async (req, res) => {
  const { category } = req.query
  const rows = await query(
    `SELECT id, category, label, sort_order, is_active
       FROM config_options
      ${category ? 'WHERE category = ? AND is_active = 1' : ''}
      ORDER BY sort_order, label`,
    category ? [category] : [],
  )
  res.json({ options: rows })
})

// POST /api/config { category: 'event_type', label }  -> adds an option (admins only); returns it.
const ADDABLE = ['event_type']
r.post('/', async (req, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Only admins can add options.' })
  const category = String(req.body?.category || '')
  const label = String(req.body?.label || '').trim().replace(/\s+/g, ' ')
  if (!ADDABLE.includes(category)) return res.status(400).json({ error: 'This list cannot be changed here.' })
  if (!label || label.length > 120) return res.status(400).json({ error: 'Enter a name (up to 120 characters).' })
  const [have] = await query('SELECT id, label FROM config_options WHERE category = ? AND label = ?', [category, label])
  if (have) {
    await query('UPDATE config_options SET is_active = 1 WHERE id = ?', [have.id])
    return res.json({ option: { id: have.id, label: have.label } })
  }
  const [{ n }] = await query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM config_options WHERE category = ?', [category])
  const { insertId } = await query('INSERT INTO config_options (category, label, sort_order) VALUES (?, ?, ?)', [category, label, n])
  res.status(201).json({ option: { id: insertId, label } })
})

export default r
