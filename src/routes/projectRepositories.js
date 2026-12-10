// Project Repository: drive links per project, with an optional description.
//   view = see the links, create = add one, edit = change or remove one
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db.js'
import { requirePerm } from '../middleware/permissions.js'

const r = Router()

const schema = z.object({
  project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }),
  drive_link: z.string().trim().min(1, 'Drive link is required.').max(1000)
    .refine(v => { try { return ['http:', 'https:'].includes(new URL(v).protocol) } catch { return false } },
      'Enter a full link starting with https://'),
  description: z.string().trim().max(2000).optional().nullable(),
})

// Admins see every project; everyone else only the projects they are assigned to (Projects → assign employees).
const isAdmin = req => req.user?.role === 'admin'
// Admins see every project; QA / testers are virtual members of all of them, so they do too. Everyone else: only projects they are assigned to.
const canAll = req => isAdmin(req) || !!req.user?.is_qa
const MINE = 'EXISTS (SELECT 1 FROM project_master_members pm JOIN employees e ON e.id = pm.employee_id WHERE pm.project_id = p.id AND e.user_id = ?)'
async function assertProject(id, req) {
  const [p] = await query(`SELECT p.id FROM project_master p WHERE p.id = ?${canAll(req) ? '' : ` AND ${MINE}`}`, canAll(req) ? [id] : [id, req.user.id])
  if (!p) throw Object.assign(new Error('That project is not assigned to you.'), { status: 400 })
}
async function assertLink(id, req) {
  if (canAll(req)) return
  const [x] = await query(`SELECT 1 FROM project_repositories pr JOIN project_master p ON p.id = pr.project_id WHERE pr.id = ? AND ${MINE}`, [id, req.user.id])
  if (!x) throw Object.assign(new Error('Link not found.'), { status: 404 })
}

// Projects to pick from (so this screen works without access to the Projects master).
r.get('/projects', requirePerm('project_repository', 'view'), async (req, res) => {
  res.json({ projects: await query(`SELECT p.id, p.name, p.client_name, p.status FROM project_master p ${canAll(req) ? '' : `WHERE ${MINE}`} ORDER BY p.status = 'active' DESC, p.name`, canAll(req) ? [] : [req.user.id]) })
})

r.get('/', requirePerm('project_repository', 'view'), async (req, res) => {
  const pid = Number(req.query.project_id)
  const where = [], args = []
  if (pid) { where.push('pr.project_id = ?'); args.push(pid) }
  if (!canAll(req)) { where.push(MINE); args.push(req.user.id) }
  const rows = await query(
    `SELECT pr.id, pr.project_id, pr.drive_link, pr.description, pr.created_at, pr.updated_at,
            p.name AS project_name, p.client_name, u.name AS created_by_name
       FROM project_repositories pr
       JOIN project_master p ON p.id = pr.project_id
       LEFT JOIN users u ON u.id = pr.created_by
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY p.name, pr.created_at DESC`, args)
  res.json({ repositories: rows })
})

r.post('/', requirePerm('project_repository', 'create'), async (req, res) => {
  const b = schema.parse(req.body)
  await assertProject(b.project_id, req)
  const { insertId } = await query(
    'INSERT INTO project_repositories (project_id, drive_link, description, created_by) VALUES (?, ?, ?, ?)',
    [b.project_id, b.drive_link, b.description || null, req.user.id])
  res.status(201).json({ id: insertId })
})

r.put('/:id', requirePerm('project_repository', 'edit'), async (req, res) => {
  const b = schema.parse(req.body)
  await assertLink(req.params.id, req)
  await assertProject(b.project_id, req)
  const { affectedRows } = await query(
    'UPDATE project_repositories SET project_id = ?, drive_link = ?, description = ? WHERE id = ?',
    [b.project_id, b.drive_link, b.description || null, req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Link not found.' })
  res.json({ ok: true })
})

r.delete('/:id', requirePerm('project_repository', 'edit'), async (req, res) => {
  await assertLink(req.params.id, req)
  const { affectedRows } = await query('DELETE FROM project_repositories WHERE id = ?', [req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Link not found.' })
  res.json({ ok: true })
})

export default r
