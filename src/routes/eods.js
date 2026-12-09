// EOD reports. One per person, office day and project.
//   saved     → a draft: editable, kept across sign-outs, removable.
//   submitted → final. Submitting (or checking out) turns every saved one of the day into submitted,
//               and the admins get one email with what was submitted.
// Admins see everyone's reports; everyone else sees their own.
import { Router } from 'express'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { requirePerm } from '../middleware/permissions.js'
import { officeToday } from '../officeTime.js'
import { mailEodToAdmins } from '../eodMail.js'

const r = Router()
const fail = (status, message) => Object.assign(new Error(message), { status })
const isAdmin = req => req.user?.role === 'admin'
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.')
const pointsField = z.array(z.string().trim().max(1000)).transform(a => a.filter(Boolean))
  .refine(a => a.length > 0, 'Add at least one point.').refine(a => a.length <= 50, 'At most 50 points.')
const TZ = '+05:30'
const LOCAL = col => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ}'))`
const workText = w => (typeof w === 'string' ? w : w?.text || '')
const parse = v => (typeof v === 'string' ? JSON.parse(v) : v) || []

r.use(requirePerm('work_allotment', 'view'))

// The projects someone can write an EOD for on a day: the ones allotted to them that day (with the
// tasks as the starting points), then the other projects they are a member of.
async function projectsFor(userId, date) {
  const allotted = await query(
    `SELECT a.id AS allotment_id, i.project_id, p.name AS project_name, i.works
       FROM work_allotments a
       JOIN work_allotment_items i ON i.allotment_id = a.id
       JOIN work_allotment_members m ON m.item_id = i.id
       JOIN employees e ON e.id = m.employee_id AND e.user_id = ?
       JOIN project_master p ON p.id = i.project_id
      WHERE ${LOCAL('a.created_at')} = ? ORDER BY p.name`, [userId, date])
  const seen = new Map()
  for (const x of allotted) {
    const tasks = parse(x.works).map(workText).filter(Boolean)
    const have = seen.get(x.project_id)
    if (have) have.tasks.push(...tasks)
    else seen.set(x.project_id, { project_id: x.project_id, project_name: x.project_name, allotment_id: x.allotment_id, tasks, allotted: true })
  }
  const members = await query(
    `SELECT p.id AS project_id, p.name AS project_name FROM project_master_members pm
       JOIN employees e ON e.id = pm.employee_id AND e.user_id = ? JOIN project_master p ON p.id = pm.project_id
      WHERE p.status = 'active' ORDER BY p.name`, [userId])
  for (const m of members) if (!seen.has(m.project_id)) seen.set(m.project_id, { ...m, allotment_id: null, tasks: [], allotted: false })
  return [...seen.values()]
}

// Final step for submitted reports that belong to an allotted project: record it in allot_eods and
// stop that project's timer, as the My Tasks EOD always did.
async function closeAllotted(tx, userId, reports) {
  for (const x of reports) {
    if (!x.allotment_id) continue
    await tx.query(`UPDATE allot_time_logs SET ended_at = UTC_TIMESTAMP(), seconds = TIMESTAMPDIFF(SECOND, started_at, UTC_TIMESTAMP())
                     WHERE allotment_id = ? AND project_id = ? AND user_id = ? AND ended_at IS NULL`, [x.allotment_id, x.project_id, userId])
    await tx.query('INSERT IGNORE INTO allot_eods (allotment_id, project_id, user_id, points) VALUES (?, ?, ?, ?)',
      [x.allotment_id, x.project_id, userId, JSON.stringify(parse(x.points))])
  }
}

// Submits every saved report of the person's day. Used by "Submit" and by check-out. Returns how many.
export async function submitSaved(userId, date = officeToday(), { auto = false } = {}) {
  const saved = await query("SELECT id, project_id, allotment_id, points FROM eod_reports WHERE user_id = ? AND eod_date = ? AND status = 'saved'", [userId, date])
  if (!saved.length) return 0
  await transaction(async tx => {
    await tx.query(`UPDATE eod_reports SET status = 'submitted', submitted_at = UTC_TIMESTAMP(), auto_submitted = ?
                     WHERE user_id = ? AND eod_date = ? AND status = 'saved'`, [auto ? 1 : 0, userId, date])
    await closeAllotted(tx, userId, saved)
  })
  mailEodToAdmins(userId, date, saved.map(s => s.id), { auto }).catch(e => console.error('eod mail:', e.message))
  return saved.length
}

// GET /eods/projects?date= : projects (with their tasks) the signed-in person can report on.
r.get('/projects', async (req, res) => {
  const date = ymd.safeParse(req.query.date).success ? req.query.date : officeToday()
  res.json({ date, projects: await projectsFor(req.user.id, date) })
})

// GET /eods?from=&to=&user_id=&status= : the list (default: today).
r.get('/', async (req, res) => {
  const today = officeToday()
  const from = ymd.safeParse(req.query.from).success ? req.query.from : today
  const to = ymd.safeParse(req.query.to).success ? req.query.to : from
  const where = ['r.eod_date BETWEEN ? AND ?'], params = [from, to < from ? from : to]
  if (!isAdmin(req)) { where.push('r.user_id = ?'); params.push(req.user.id) }
  else if (Number(req.query.user_id)) { where.push('r.user_id = ?'); params.push(Number(req.query.user_id)) }
  if (isAdmin(req) && Number(req.query.department_id)) { where.push('e.department_id = ?'); params.push(Number(req.query.department_id)) }
  if (['saved', 'submitted'].includes(req.query.status)) { where.push('r.status = ?'); params.push(req.query.status) }
  // Admins never see someone's unsent drafts.
  if (isAdmin(req)) { where.push("(r.status = 'submitted' OR r.user_id = ?)"); params.push(req.user.id) }
  const rows = await query(
    `SELECT r.id, r.user_id, DATE_FORMAT(r.eod_date, '%Y-%m-%d') AS eod_date, r.project_id, r.allotment_id, r.points, r.status, r.auto_submitted, e.department_id, dp.name AS department_name,
            r.updated_at, r.submitted_at, p.name AS project_name, u.name AS user_name, e.photo, e.emp_no, ro.name AS role_name
       FROM eod_reports r JOIN project_master p ON p.id = r.project_id JOIN users u ON u.id = r.user_id
       LEFT JOIN employees e ON e.user_id = r.user_id LEFT JOIN roles ro ON ro.id = e.role_id LEFT JOIN departments dp ON dp.id = e.department_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.eod_date DESC, u.name, r.status = 'saved' DESC, p.name`, params)
  const employees = isAdmin(req)
    ? await query("SELECT u.id AS user_id, u.name, e.department_id FROM users u LEFT JOIN employees e ON e.user_id = u.id WHERE u.role NOT IN ('admin','client') AND u.status = 'active' ORDER BY u.name")
    : []
  const departments = isAdmin(req) ? await query("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name") : []
  res.json({ from, to: params[1], reports: rows.map(x => ({ ...x, points: parse(x.points), auto_submitted: !!x.auto_submitted })), employees, departments })
})

// Saves one project's EOD for today (insert or update the draft). Submitted ones are refused.
async function upsert(userId, date, projects, item) {
  const proj = projects.find(p => p.project_id === item.project_id)
  if (!proj) throw fail(403, 'You can write an EOD only for projects assigned to you.')
  const [have] = await query('SELECT id, status FROM eod_reports WHERE user_id = ? AND eod_date = ? AND project_id = ?', [userId, date, item.project_id])
  if (have?.status === 'submitted') throw fail(409, `Your EOD for ${proj.project_name} is already submitted for today.`)
  if (have) await query('UPDATE eod_reports SET points = ?, allotment_id = ? WHERE id = ?', [JSON.stringify(item.points), proj.allotment_id, have.id])
  else await query('INSERT INTO eod_reports (user_id, eod_date, project_id, allotment_id, points) VALUES (?, ?, ?, ?, ?)',
    [userId, date, item.project_id, proj.allotment_id, JSON.stringify(item.points)])
}
const itemSchema = z.object({ project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }), points: pointsField })

// POST /eods { items: [{ project_id, points }], action: 'save' | 'submit' }  (or a single { project_id, points, action })
// Save keeps drafts; submit makes them (and every other saved one today) final.
r.post('/', async (req, res) => {
  const body = Array.isArray(req.body?.items) ? req.body : { items: [{ project_id: req.body?.project_id, points: req.body?.points }], action: req.body?.action }
  const b = z.object({ items: z.array(itemSchema).min(1, 'Add at least one project.').max(30), action: z.enum(['save', 'submit']) }).parse(body)
  const ids = b.items.map(i => i.project_id)
  if (new Set(ids).size !== ids.length) throw fail(400, 'The same project is added twice. Put its points together.')
  const date = officeToday()
  const projects = await projectsFor(req.user.id, date)
  for (const it of b.items) await upsert(req.user.id, date, projects, it)
  if (b.action === 'save') return res.json({ ok: true, status: 'saved', saved: b.items.length })
  const submitted = await submitSaved(req.user.id, date)
  res.json({ ok: true, status: 'submitted', submitted })
})

// POST /eods/submit : submit every saved EOD of today.
r.post('/submit', async (req, res) => {
  const submitted = await submitSaved(req.user.id, officeToday())
  if (!submitted) throw fail(400, 'There is no saved EOD to submit.')
  res.json({ ok: true, submitted })
})

// DELETE /eods/:id : remove one of my saved (not submitted) EODs.
r.delete('/:id', async (req, res) => {
  const { affectedRows } = await query("DELETE FROM eod_reports WHERE id = ? AND user_id = ? AND status = 'saved'", [req.params.id, req.user.id])
  if (!affectedRows) throw fail(404, 'Saved EOD not found. Submitted EODs cannot be removed.')
  res.json({ ok: true })
})

export default r
