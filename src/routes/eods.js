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
import { mailEodToAdmins, eodPreview } from '../eodMail.js'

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
  // QA / testers are virtual members of every active project, so their EOD can cover any of them.
  const members = await query(
    `SELECT p.id AS project_id, p.name AS project_name FROM project_master p
      WHERE p.status = 'active' AND (
        EXISTS (SELECT 1 FROM project_master_members pm JOIN employees e ON e.id = pm.employee_id WHERE pm.project_id = p.id AND e.user_id = ?)
        OR EXISTS (SELECT 1 FROM employees e JOIN roles r ON r.id = e.role_id WHERE e.user_id = ? AND r.is_qa = 1)
      ) ORDER BY p.name`, [userId, userId])
  for (const m of members) if (!seen.has(m.project_id)) seen.set(m.project_id, { ...m, allotment_id: null, tasks: [], allotted: false })
  return [...seen.values()]
}

// Submitted reports of an allotted project are also recorded in allot_eods (My Tasks shows them).
// Submitting does NOT stop timers: people may keep working (overtime). Only check-out stops timers.
async function closeAllotted(tx, userId, reports) {
  for (const x of reports) {
    if (!x.allotment_id) continue
    await tx.query('INSERT IGNORE INTO allot_eods (allotment_id, project_id, user_id, points) VALUES (?, ?, ?, ?)',
      [x.allotment_id, x.project_id, userId, JSON.stringify(parse(x.points))])
  }
}

// Submits every saved report of the person's day. Used by "Submit", check-out and the automatic
// day-end submit. reason = why it was automatic (shown to admins), e.g. 'Submitted at check-out'.
// Returns how many. Two servers racing: only the one whose UPDATE changed rows sends the email.
export async function submitSaved(userId, date = officeToday(), { auto = false, reason = null } = {}) {
  const saved = await query("SELECT id, project_id, allotment_id, points, sent_count FROM eod_reports WHERE user_id = ? AND eod_date = ? AND status = 'saved'", [userId, date])
  if (!saved.length) return 0
  const ids = saved.map(s => s.id)
  let changed = 0
  await transaction(async tx => {
    const res = await tx.query(`UPDATE eod_reports SET status = 'submitted', submitted_at = UTC_TIMESTAMP(), auto_submitted = ?, auto_reason = ?, sent_count = JSON_LENGTH(points)
                     WHERE id IN (${ids.map(() => '?').join(',')}) AND status = 'saved'`, [auto ? 1 : 0, auto ? reason : null, ...ids])
    changed = res.affectedRows ?? res[0]?.affectedRows ?? 0
    if (changed) await closeAllotted(tx, userId, saved)
  })
  if (!changed) return 0
  // Awaited so a serverless function does not freeze before the email is out.
  // Points already emailed earlier today (an EOD added to after submitting) are marked; only the rest is "new".
  const sentBefore = Object.fromEntries(saved.map(s => [s.id, Number(s.sent_count) || 0]))
  await mailEodToAdmins(userId, date, ids, { note: auto ? reason || 'Submitted automatically' : '', sentBefore }).catch(e => console.error('eod mail:', e.message))
  return changed
}

// Today's EOD state for one person: drives the widget reminder and the check-out confirmation.
export async function eodToday(userId, date = officeToday()) {
  const rows = await query("SELECT status, COUNT(*) AS n FROM eod_reports WHERE user_id = ? AND eod_date = ? GROUP BY status", [userId, date])
  const n = s => Number(rows.find(r => r.status === s)?.n || 0)
  return { date, saved: n('saved'), submitted: n('submitted') }
}

// GET /eods/projects?date= : projects (with their tasks) the signed-in person can report on.
r.get('/projects', async (req, res) => {
  const date = ymd.safeParse(req.query.date).success ? req.query.date : officeToday()
  res.json({ date, projects: await projectsFor(req.user.id, date) })
})

// GET /eods/today : { saved, submitted } counts of my EODs today.
r.get('/today', async (req, res) => res.json(await eodToday(req.user.id)))

// POST /eods/preview { items?: [{ project_id, points }], note? } : the exact admin email for today's
// EOD: my saved reports, with the given (not yet saved) items on top. Nothing is stored.
r.post('/preview', async (req, res) => {
  const b = z.object({ items: z.array(z.object({ project_id: z.coerce.number().int().positive(), points: z.array(z.string()).default([]) })).max(30).default([]),
    note: z.string().max(120).optional() }).parse(req.body || {})
  const date = officeToday()
  const projects = await projectsFor(req.user.id, date)
  const saved = await query(
    `SELECT x.project_id, p.name AS project_name, x.points, x.sent_count, x.status FROM eod_reports x JOIN project_master p ON p.id = x.project_id
      WHERE x.user_id = ? AND x.eod_date = ?`, [req.user.id, date])
  const sentOf = new Map(saved.map(x => [x.project_id, { name: x.project_name, sent: parse(x.points).slice(0, Number(x.sent_count) || 0) }]))
  const map = new Map(saved.filter(x => x.status === 'saved').map(x => [x.project_id, { project_name: x.project_name, points: parse(x.points), from: Number(x.sent_count) || 0 }]))
  for (const it of b.items) {
    const pts = it.points.map(s => s.trim()).filter(Boolean)
    const prev = sentOf.get(it.project_id)?.sent || []
    const name = projects.find(p => p.project_id === it.project_id)?.project_name || sentOf.get(it.project_id)?.name
    if (pts.length && name) map.set(it.project_id, { project_name: name, points: [...prev, ...pts], from: prev.length })
  }
  const reports = [...map.values()].sort((a, c) => a.project_name.localeCompare(c.project_name))
  res.json({ date, count: reports.length, reports, ...(await eodPreview(req.user.id, date, reports, { note: b.note || '' })) })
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
  if (isAdmin(req)) { where.push("(r.status = 'submitted' OR r.sent_count > 0 OR r.user_id = ?)"); params.push(req.user.id) }
  const rows = await query(
    `SELECT r.id, r.user_id, DATE_FORMAT(r.eod_date, '%Y-%m-%d') AS eod_date, r.project_id, r.allotment_id, r.points, r.sent_count, r.status, r.auto_submitted, r.auto_reason, e.department_id, dp.name AS department_name,
            r.updated_at, r.submitted_at, p.name AS project_name, u.name AS user_name, e.photo, e.emp_no, ro.name AS role_name
       FROM eod_reports r JOIN project_master p ON p.id = r.project_id JOIN users u ON u.id = r.user_id
       LEFT JOIN employees e ON e.user_id = r.user_id LEFT JOIN roles ro ON ro.id = e.role_id LEFT JOIN departments dp ON dp.id = e.department_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.eod_date DESC, u.name, r.status = 'saved' DESC, p.name`, params)
  const employees = isAdmin(req)
    ? await query("SELECT u.id AS user_id, u.name, e.department_id FROM users u LEFT JOIN employees e ON e.user_id = u.id WHERE u.role NOT IN ('admin','client') AND u.status = 'active' ORDER BY u.name")
    : []
  const departments = isAdmin(req) ? await query("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name") : []
  // Someone else's EOD that is being added to: admins see it as submitted, with only the points already sent.
  const view = x => (x.status === 'saved' && x.user_id !== req.user.id && x.sent_count > 0
    ? { ...x, status: 'submitted', points: parse(x.points).slice(0, x.sent_count) } : { ...x, points: parse(x.points) })
  res.json({ from, to: params[1], reports: rows.map(x => ({ ...view(x), auto_submitted: !!x.auto_submitted })), employees, departments })
})

// Saves one project's EOD for today (insert or update the draft). Submitted ones are refused.
async function upsert(userId, date, projects, item) {
  const proj = projects.find(p => p.project_id === item.project_id)
  if (!proj) throw fail(403, 'You can write an EOD only for projects assigned to you.')
  const [have] = await query('SELECT id, status, points, sent_count FROM eod_reports WHERE user_id = ? AND eod_date = ? AND project_id = ?', [userId, date, item.project_id])
  // Already submitted (or submitted, then added to): keep the points the admins already have and put the
  // new ones after them. The report is 'saved' again until the next submit sends the update.
  const sent = have ? parse(have.points).slice(0, Number(have.sent_count) || 0) : []
  if (have) await query("UPDATE eod_reports SET points = ?, allotment_id = ?, status = 'saved' WHERE id = ?", [JSON.stringify([...sent, ...item.points]), proj.allotment_id, have.id])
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
