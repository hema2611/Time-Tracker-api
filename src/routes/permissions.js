// Role permissions: list modules, read the signed-in user's permissions, read/save a role's matrix.
import { Router } from 'express'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { MODULES, MODULE_KEYS, ACTIONS_FOR, permissionsFor, requirePerm, requireAdmin } from '../middleware/permissions.js'

const r = Router()

r.get('/modules', (req, res) => res.json({ modules: MODULES }))

// What the signed-in user may do; the web app builds its menu from this.
r.get('/me', async (req, res) => res.json(await permissionsFor(req.user)))

r.get('/roles/:id', requirePerm('roles', 'view'), async (req, res) => {
  const [role] = await query('SELECT id, name, status FROM roles WHERE id = ?', [req.params.id])
  if (!role) return res.status(404).json({ error: 'Role not found.' })
  const rows = await query('SELECT module_key, can_view, can_create, can_edit FROM role_permissions WHERE role_id = ?', [role.id])
  const permissions = Object.fromEntries(MODULE_KEYS.map(k => [k, { view: false, create: false, edit: false }]))
  for (const p of rows) {
    if (permissions[p.module_key]) permissions[p.module_key] = { view: !!p.can_view, create: !!p.can_create, edit: !!p.can_edit }
  }
  res.json({ role, modules: MODULES, permissions, canManage: req.user.role === 'admin' })
})

const flags = z.object({ view: z.boolean().default(false), create: z.boolean().default(false), edit: z.boolean().default(false) })
const body = z.object({ permissions: z.record(z.string(), flags) })
  .transform(b => ({ permissions: Object.fromEntries(Object.entries(b.permissions).map(([k, p]) => {
    const ok = ACTIONS_FOR[k] || []
    return [k, { view: p.view, create: ok.includes('create') && p.create, edit: ok.includes('edit') && p.edit }]
  })) }))

r.put('/roles/:id', requireAdmin, async (req, res) => {
  const { permissions } = body.parse(req.body)
  const unknown = Object.keys(permissions).filter(k => !MODULE_KEYS.includes(k))
  if (unknown.length) return res.status(400).json({ error: `Unknown module: ${unknown.join(', ')}` })
  const [role] = await query('SELECT id FROM roles WHERE id = ?', [req.params.id])
  if (!role) return res.status(404).json({ error: 'Role not found.' })

  await transaction(async db => {
    await db.query('DELETE FROM role_permissions WHERE role_id = ?', [role.id])
    for (const [key, p] of Object.entries(permissions)) {
      if (!p.view && !p.create && !p.edit) continue
      // Create or edit without view makes no sense; store view as well.
      await db.query('INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit) VALUES (?, ?, ?, ?, ?)',
        [role.id, key, 1, p.create ? 1 : 0, p.edit ? 1 : 0])
    }
  })
  res.json({ ok: true })
})

// ---- Special access per person (on top of their role) ----
const blankMatrix = () => Object.fromEntries(MODULE_KEYS.map(k => [k, { view: false, create: false, edit: false }]))
const fill = (matrix, rows) => { for (const p of rows) if (matrix[p.module_key]) matrix[p.module_key] = { view: !!p.can_view || !!p.can_create || !!p.can_edit, create: !!p.can_create, edit: !!p.can_edit }; return matrix }

r.get('/users', requireAdmin, async (req, res) => {
  const users = await query(
    `SELECT u.id, u.name, u.email, r.id AS role_id, r.name AS role_name, d.name AS department_name,
            (SELECT COUNT(*) FROM user_permissions up WHERE up.user_id = u.id) AS special_count
       FROM employees e JOIN users u ON u.id = e.user_id
       LEFT JOIN roles r ON r.id = e.role_id
       LEFT JOIN departments d ON d.id = r.department_id
      WHERE e.status NOT IN ('resigned', 'terminated') AND u.role NOT IN ('admin', 'client')
      ORDER BY u.name`)
  res.json({ users })
})

r.get('/users/:id', requireAdmin, async (req, res) => {
  const [u] = await query(
    `SELECT u.id, u.name, e.role_id, r.name AS role_name FROM users u JOIN employees e ON e.user_id = u.id
       LEFT JOIN roles r ON r.id = e.role_id WHERE u.id = ?`, [req.params.id])
  if (!u) return res.status(404).json({ error: 'Employee not found.' })
  const roleRows = u.role_id ? await query('SELECT module_key, can_view, can_create, can_edit FROM role_permissions WHERE role_id = ?', [u.role_id]) : []
  const userRows = await query('SELECT module_key, can_view, can_create, can_edit FROM user_permissions WHERE user_id = ?', [u.id])
  res.json({ user: u, modules: MODULES, rolePermissions: fill(blankMatrix(), roleRows), permissions: fill(blankMatrix(), userRows) })
})

r.put('/users/:id', requireAdmin, async (req, res) => {
  const { permissions } = body.parse(req.body)
  const unknown = Object.keys(permissions).filter(k => !MODULE_KEYS.includes(k))
  if (unknown.length) return res.status(400).json({ error: `Unknown module: ${unknown.join(', ')}` })
  const [u] = await query('SELECT u.id FROM users u JOIN employees e ON e.user_id = u.id WHERE u.id = ?', [req.params.id])
  if (!u) return res.status(404).json({ error: 'Employee not found.' })
  await transaction(async db => {
    await db.query('DELETE FROM user_permissions WHERE user_id = ?', [u.id])
    for (const [key, p] of Object.entries(permissions)) {
      if (!p.view && !p.create && !p.edit) continue
      await db.query('INSERT INTO user_permissions (user_id, module_key, can_view, can_create, can_edit) VALUES (?, ?, ?, ?, ?)',
        [u.id, key, 1, p.create ? 1 : 0, p.edit ? 1 : 0])
    }
  })
  res.json({ ok: true })
})

export default r
