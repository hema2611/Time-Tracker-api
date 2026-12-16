// Role master: each role belongs to a department. The employee form reads only active roles. Never deleted.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db.js'
import { requirePerm, DEFAULT_VIEW, DEFAULT_CREATE } from '../middleware/permissions.js'

const r = Router()
const canView = requirePerm('roles', 'view')

const roleSchema = z.object({
  department_id: z.preprocess(v => (v === '' || v == null ? undefined : Number(v)), z.number({ message: 'Select a department.' }).int().positive()),
  name: z.string({ message: 'Role Name is required.' }).trim().min(1, 'Role Name is required.').max(120),
  // QA / testing team: people in this role can move a ticket In Testing → Completed or back to In Progress.
  is_qa: z.preprocess(v => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0), z.number()).default(0),
  status: z.enum(['active', 'inactive']).default('active'),
})

// GET /api/roles               -> every role (role master list; needs Roles view)
// GET /api/roles?status=active -> only active roles (dropdowns; any signed-in user); &department_id=N for one department
r.get('/', (req, res, next) => (req.query.status === 'active' ? next() : canView(req, res, next)), async (req, res) => {
  const activeOnly = req.query.status === 'active'
  const where = [], args = []
  if (activeOnly) where.push("r.status = 'active'")
  if (Number(req.query.department_id)) { where.push('r.department_id = ?'); args.push(Number(req.query.department_id)) }
  const rows = await query(
    `SELECT r.id, r.name, r.department_id, d.name AS department_name, r.is_qa, r.is_system, r.status, r.created_at, r.updated_at
       FROM roles r LEFT JOIN departments d ON d.id = r.department_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${activeOnly ? 'd.name, r.name' : 'r.id DESC'}`, args)
  res.json({ roles: rows })
})

r.post('/', requirePerm('roles', 'create'), async (req, res) => {
  const body = roleSchema.parse(req.body)
  try {
    // A QA role carries the testing-team rule, so it is born protected (see PUT /:id).
    const { insertId } = await query('INSERT INTO roles (department_id, name, is_qa, is_system, status) VALUES (?, ?, ?, ?, ?)', [body.department_id, body.name, body.is_qa, body.is_qa ? 1 : 0, body.status])
    // Same starting point as existing roles: view the shared screens.
    for (const key of DEFAULT_VIEW) {
      await query('INSERT IGNORE INTO role_permissions (role_id, module_key, can_view, can_create) VALUES (?, ?, 1, ?)',
        [insertId, key, DEFAULT_CREATE.includes(key) ? 1 : 0])
    }
    res.status(201).json({ id: insertId })
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This department already has a role with this name.' })
    throw e
  }
})

r.put('/:id', requirePerm('roles', 'edit'), async (req, res) => {
  const body = roleSchema.parse(req.body)
  const [cur] = await query('SELECT is_qa, is_system, status FROM roles WHERE id = ?', [req.params.id])
  if (!cur) return res.status(404).json({ error: 'Role not found.' })

  // System roles carry a backend rule (e.g. the testing team keys off is_qa). Their
  // rule-driving fields are locked here so the portal can't turn the rule off; the
  // department and name stay editable. Un-protecting is a deliberate DB-only change.
  let { is_qa, status, is_system } = cur
  if (cur.is_system) {
    if (Number(body.is_qa) !== Number(cur.is_qa))
      return res.status(409).json({ error: 'This is a system role (its behaviour is wired to it). Its QA / testing-team flag can’t be changed from the portal.' })
    if (body.status !== cur.status)
      return res.status(409).json({ error: 'This is a system role and can’t be deactivated from the portal.' })
  } else {
    // Turning QA on promotes the role to a protected system role and locks it thereafter.
    is_qa = body.is_qa
    status = body.status
    if (body.is_qa && !cur.is_qa) is_system = 1
  }

  try {
    const { affectedRows } = await query('UPDATE roles SET department_id = ?, name = ?, is_qa = ?, is_system = ?, status = ? WHERE id = ?', [body.department_id, body.name, is_qa, is_system, status, req.params.id])
    if (!affectedRows) return res.status(404).json({ error: 'Role not found.' })
    res.json({ ok: true })
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This department already has a role with this name.' })
    throw e
  }
})

export default r
