// Department master: a name and a status. Roles belong to a department. Never deleted; set inactive instead.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db.js'
import { requirePerm } from '../middleware/permissions.js'

const r = Router()
const canView = requirePerm('departments', 'view')

const schema = z.object({
  name: z.string({ message: 'Department Name is required.' }).trim().min(1, 'Department Name is required.').max(120),
  status: z.enum(['active', 'inactive']).default('active'),
})

// GET /api/departments               -> every department, with its role count (needs Departments view)
// GET /api/departments?status=active -> active departments only (dropdowns; any signed-in user)
r.get('/', (req, res, next) => (req.query.status === 'active' ? next() : canView(req, res, next)), async (req, res) => {
  const activeOnly = req.query.status === 'active'
  const rows = await query(
    `SELECT d.id, d.name, d.status, d.created_at, d.updated_at, (SELECT COUNT(*) FROM roles r WHERE r.department_id = d.id) AS role_count
       FROM departments d ${activeOnly ? "WHERE d.status = 'active' ORDER BY d.name" : 'ORDER BY d.id DESC'}`)
  res.json({ departments: rows })
})

const dup = (e, res) => (e.code === 'ER_DUP_ENTRY' ? res.status(409).json({ error: 'A department with this name already exists.' }) : null)

r.post('/', requirePerm('departments', 'create'), async (req, res) => {
  const b = schema.parse(req.body)
  try {
    const { insertId } = await query('INSERT INTO departments (name, status) VALUES (?, ?)', [b.name, b.status])
    res.status(201).json({ id: insertId })
  } catch (e) { if (!dup(e, res)) throw e }
})

r.put('/:id', requirePerm('departments', 'edit'), async (req, res) => {
  const b = schema.parse(req.body)
  try {
    const { affectedRows } = await query('UPDATE departments SET name = ?, status = ? WHERE id = ?', [b.name, b.status, req.params.id])
    if (!affectedRows) return res.status(404).json({ error: 'Department not found.' })
    res.json({ ok: true })
  } catch (e) { if (!dup(e, res)) throw e }
})

export default r
