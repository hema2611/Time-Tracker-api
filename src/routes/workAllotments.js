// Work Allotment: assign works (with priority) on projects to employees.
// My Tasks: consolidated task + ticket view for non-admins.
//   view   = see your own tasks / allot yourself
//   create = allot work (and see what you assigned)
//   edit   = see, change and remove everyone's allotments
import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { notify, qaIds, userIdsOfEmployees } from '../notify.js'
import { requirePerm } from '../middleware/permissions.js'
import config from '../config.js'
import { allotState, closeOpen, stopAllTimers } from '../allotTimer.js'
import { closeStaleTimers } from '../closeStaleTimers.js'
import { aiGenerate } from '../aiHelper.js'

const off = config.attendance.tzOffsetMinutes
const TZ = `${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`
const LOCAL = col => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ}'))`
const TODAY = `DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '${TZ}'))`

const r = Router()
// Work is allotted per department (Department master). { id: name } of every department, for labels.
async function departmentNames() {
  return Object.fromEntries((await query('SELECT id, name FROM departments ORDER BY name')).map(d => [d.id, d.name]))
}

const newId = () => randomBytes(3).toString('hex') // 6-char hex, stable per session

// Works are stored as JSON on the item: { id, text, priority, assignees, by }.
//   assignees = employee ids doing this task (older rows have none: everyone on the project does it).
//   by        = employee id when the person added the task for themselves from My Tasks.
const strId = s => { let h = 5381; for (const c of s) h = ((h << 5) + h + c.charCodeAt(0)) >>> 0; return h.toString(36).padStart(6,'0').slice(-6) }
const ids = a => (Array.isArray(a) ? [...new Set(a.map(Number).filter(n => n > 0))] : null)
function normalizeWorks(raw) {
  let arr = []
  try { arr = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []) } catch {}
  return arr.map(w => typeof w === 'string'
    ? { id: strId(w), text: w, priority: null, assignees: null, by: null }
    : { id: w.id || strId(w.text || ''), text: w.text || '', priority: w.priority || null, assignees: ids(w.assignees), by: w.by ? Number(w.by) : null, at: w.at || null })
}
// Is this task given to this employee? A task without assignees belongs to everyone on the project.
const assigned = (w, empId) => !w.assignees || w.assignees.includes(Number(empId))
// Who does the task, among the project's people.
const doers = (w, emps) => emps.filter(e => assigned(w, e.id))

// ---- Task status pipeline (allot_work_status), mirroring the ticket flow ----
// Status is a property of the TASK (item_id + work_id), not of one person. A task is
// internal work, so the testing team may close it outright (only client TICKETS wait for
// the client). Legacy per-employee completion rows (allot_work_completions) are kept in
// step so admin dashboards that read them stay correct.
const DONE_STATUS = s => s === 'completed' || s === 'closed'

// The reopen table creates itself (own connection, so never inside a caller's transaction), so
// tasks keep working where migration 059 was not run yet.
let reopensReady
const ensureReopens = () => (reopensReady ||= query(`CREATE TABLE IF NOT EXISTS allot_task_reopens (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  item_id     INT UNSIGNED NOT NULL,
  work_id     VARCHAR(36)  NOT NULL,
  from_status VARCHAR(20)  NOT NULL,
  to_status   VARCHAR(20)  NOT NULL,
  by_user     INT UNSIGNED NULL,
  at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_atr_task (item_id, work_id),
  CONSTRAINT fk_atr_item FOREIGN KEY (item_id) REFERENCES work_allotment_items(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch(e => { reopensReady = null; throw e }))

async function setTaskStatus(db, { itemId, wid, status, reason = null, userId = null, tester = null, assignees = [] }) {
  // Leaving Completed / Closed is a reopen: record it so the task's time can be split per round.
  const [prev] = await db.query('SELECT status FROM allot_work_status WHERE item_id = ? AND work_id = ?', [itemId, wid])
  if (DONE_STATUS(prev?.status) && !DONE_STATUS(status)) {
    await ensureReopens()
    await db.query('INSERT INTO allot_task_reopens (item_id, work_id, from_status, to_status, by_user) VALUES (?, ?, ?, ?, ?)', [itemId, wid, prev.status, status, userId])
  }
  await db.query(
    `INSERT INTO allot_work_status (item_id, work_id, status, returned_reason, moved_by, tested_by, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE status = VALUES(status), returned_reason = VALUES(returned_reason),
       moved_by = VALUES(moved_by), tested_by = COALESCE(VALUES(tested_by), tested_by),
       completed_at = VALUES(completed_at)`,
    [itemId, wid, status, reason, userId, tester, DONE_STATUS(status) ? new Date() : null])
  // Keep the legacy completion table aligned with the pipeline.
  if (DONE_STATUS(status)) {
    for (const eid of assignees) await db.query('INSERT IGNORE INTO allot_work_completions (item_id, work_id, employee_id) VALUES (?, ?, ?)', [itemId, wid, eid])
  } else {
    await db.query('DELETE FROM allot_work_completions WHERE item_id = ? AND work_id = ?', [itemId, wid])
  }
}

// Reopened tasks' time split per round: Map "item_id:work_id" -> [{ n, at, by, from, to, seconds, people:[{name, seconds}] }].
// Round 0 is the first round; round n starts at the nth reopen. Time goes to the round it started in.
async function taskRounds(itemIds) {
  if (!itemIds.length) return new Map()
  await ensureReopens()
  const IN = itemIds.map(() => '?').join(',')
  const reopens = await query(`SELECT r.item_id, r.work_id, r.from_status, r.to_status, r.at, u.name AS by_name
      FROM allot_task_reopens r LEFT JOIN users u ON u.id = r.by_user WHERE r.item_id IN (${IN}) ORDER BY r.id`, itemIds)
  if (!reopens.length) return new Map()
  const logs = await query(`SELECT i.id AS item_id, l.work_id, l.started_at, u.name AS user_name,
        CASE WHEN l.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, l.started_at, NOW()) ELSE l.seconds END AS seconds
      FROM allot_time_logs l JOIN work_allotment_items i ON i.allotment_id = l.allotment_id AND i.project_id = l.project_id
      JOIN users u ON u.id = l.user_id
     WHERE i.id IN (${IN}) AND l.work_id IN (${[...new Set(reopens.map(r => r.work_id))].map(() => '?').join(',')})`,
    [...itemIds, ...new Set(reopens.map(r => r.work_id))])
  const out = new Map()
  for (const key of new Set(reopens.map(r => `${r.item_id}:${r.work_id}`))) {
    const rs = reopens.filter(r => `${r.item_id}:${r.work_id}` === key)
    const rounds = [{ n: 0 }, ...rs.map((r, i) => ({ n: i + 1, at: r.at, by: r.by_name, from: r.from_status, to: r.to_status }))]
      .map(r => ({ ...r, seconds: 0, people: new Map() }))
    for (const l of logs.filter(l => `${l.item_id}:${l.work_id}` === key)) {
      const r = rounds[rs.filter(x => x.at <= l.started_at).length]
      r.seconds += Number(l.seconds)
      r.people.set(l.user_name, (r.people.get(l.user_name) || 0) + Number(l.seconds))
    }
    out.set(key, rounds.map(r => ({ ...r, people: [...r.people].map(([name, seconds]) => ({ name, seconds })) })))
  }
  return out
}

// Read the stored status for a set of items as a Map keyed "item_id:work_id".
async function statusMap(itemIds) {
  if (!itemIds.length) return new Map()
  const rows = await query(
    `SELECT s.item_id, s.work_id, s.status, s.returned_reason, s.tested_by, s.moved_by, s.moved_at, s.completed_at,
            mu.name AS moved_by_name, tu.name AS tested_by_name
       FROM allot_work_status s
       LEFT JOIN users mu ON mu.id = s.moved_by
       LEFT JOIN users tu ON tu.id = s.tested_by
      WHERE s.item_id IN (${itemIds.map(() => '?').join(',')})`, itemIds)
  const m = new Map()
  for (const r of rows) m.set(`${r.item_id}:${r.work_id}`, r)
  return m
}
const statusOf = (m, itemId, wid) => m.get(`${itemId}:${wid}`)?.status || 'not_started'

const nowUtc = () => new Date().toISOString().slice(0, 19).replace('T', ' ')

// Serialize works for DB storage, ensuring each has a stable id
function serializeWorks(arr) {
  return JSON.stringify(arr.map(w => {
    if (typeof w === 'string') return { id: strId(w), text: w, priority: null }
    const out = { id: w.id || newId(), text: (w.text || '').trim(), priority: w.priority || null }
    if (w.assignees) out.assignees = ids(w.assignees)
    if (w.by) out.by = Number(w.by)
    // When the task was added. A new task (no `at` yet) is stamped now; older tasks saved before this (at: null) stay without one.
    if (w.at) out.at = w.at
    else if (w.at === undefined) out.at = nowUtc()
    return out
  }).filter(w => w.text))
}

// ---- Schemas ----
const workInput = z.union([
  z.string().trim().max(500),
  z.object({
    id: z.string().max(36).optional(),
    text: z.string().trim().max(500).min(1),
    priority: z.enum(['high', 'medium', 'low']).nullable().optional(),
    assignees: z.array(z.coerce.number().int().positive()).optional(),
  }),
])
const item = z.object({
  project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }),
  employee_ids: z.array(z.coerce.number().int().positive()).min(1, 'Pick at least one employee for each project.')
    .transform(a => [...new Set(a)]),
  works: z.array(workInput)
    .transform(a => a.map(w => typeof w === 'string' ? { text: w } : w).filter(w => (w.text || '').trim()))
    .refine(a => a.length <= 50, 'At most 50 works per project.'), // tasks are optional
})
const body = z.object({
  // Optional: when left out, the department is taken from the people picked.
  department_id: z.coerce.number().int().positive().nullable().optional(),
  items: z.array(item).min(1, 'Add at least one project.').max(30),
}).superRefine((v, ctx) => {
  const seen = new Set()
  v.items.forEach((it, i) => {
    if (seen.has(it.project_id)) ctx.addIssue({ code: 'custom', path: ['items', i, 'project_id'], message: 'The same project is picked twice.' })
    seen.add(it.project_id)
    // A task names who does it, and only people on that project.
    const people = new Set(it.employee_ids)
    it.works.forEach((w, j) => {
      const a = (w.assignees || []).filter(e => people.has(e))
      if (!a.length) ctx.addIssue({ code: 'custom', path: ['items', i, 'works', j, 'assignees'], message: `Pick who does "${w.text}".` })
      else w.assignees = [...new Set(a)]
    })
  })
})

const fail = (status, message) => Object.assign(new Error(message), { status })
const perms = req => req.perms.modules.work_allotment || {}
const isAdmin = req => req.user?.role === 'admin'

// AI: rewrite one project's EOD points (the "Write with AI" bar on the EOD form, styles as in Leave).
r.post('/polish', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { points, style } = z.object({
    points: z.array(z.string().trim().max(1000)).min(1).max(40).transform(a => a.filter(Boolean)).refine(a => a.length, 'Type a point first.'),
    style: z.enum(['write', 'polish', 'formal', 'shorter', 'simpler']).default('write'),
  }).parse(req.body)
  const HOW = {
    write: 'Rewrite each note as one clear, professional sentence describing the work done.',
    polish: 'Keep the wording close to the original. Only fix grammar, spelling and flow.',
    formal: 'Make each point more formal, suitable for senior management.',
    shorter: 'Make each point shorter, keeping every fact.',
    simpler: 'Use simple, plain English anyone can read.',
  }[style]
  const out = await aiGenerate(
    `You are an editor for an employee's end-of-day work report. ${HOW} Keep the meaning exactly: do not add, merge or invent any detail, ticket number or name. If a point says the same thing more than once (pasted twice), say it once. Return ONLY a JSON array of strings, one per input point, in the same order (${points.length} items).\n\nPoints:\n${JSON.stringify(points)}`,
  )
  if (!out) throw fail(503, 'AI is not configured. Add GROQ_API_KEY to .env to enable this feature.')
  let list = null
  try { list = JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1)) } catch { /* below */ }
  if (!Array.isArray(list) || list.length !== points.length || !list.every(x => typeof x === 'string' && x.trim()))
    throw fail(502, 'The AI reply was not usable. Try again.')
  res.json({ points: list.map(x => x.trim().slice(0, 1000)) })
})

// ---- Options ----
r.get('/options', requirePerm('work_allotment', ['create', 'edit']), async (req, res) => {
  const [projects, employees, departments] = await Promise.all([
    query("SELECT id, name, client_name FROM project_master WHERE status = 'active' ORDER BY name"),
    // department_id: the allotment form lists only the chosen department's people (every role in it).
    query("SELECT e.id, e.user_id, e.name, e.emp_no, e.photo, e.department_id, r.name AS role_name FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.status NOT IN ('resigned','terminated','inactive') AND NOT EXISTS (SELECT 1 FROM users au WHERE au.id = e.user_id AND au.role = 'admin') ORDER BY e.name"),
    query("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name"),
  ])
  // Default team: the people on each project (Project master). Off today: approved full-day leave today.
  const [members, leave] = await Promise.all([
    // Testers are left out of the default team: they already get every project's testing work in their
    // Testing Queue, so they are allotted only when a lead picks them on purpose and gives them a task.
    query(`SELECT pm.project_id, pm.employee_id FROM project_master_members pm JOIN project_master p ON p.id = pm.project_id
            WHERE p.status = 'active' AND NOT EXISTS (SELECT 1 FROM employees e JOIN roles r ON r.id = e.role_id AND r.is_qa = 1 WHERE e.id = pm.employee_id)`),
    query(`SELECT DISTINCT e.id FROM leave_requests l JOIN employees e ON e.user_id = l.user_id
            WHERE l.type = 'leave' AND l.status = 'approved' AND ${TODAY} BETWEEN l.from_date AND l.to_date`),
  ])
  const teams = {}
  for (const m of members) (teams[m.project_id] ||= []).push(m.employee_id)
  res.json({ departments, projects: projects.map(p => ({ ...p, team: teams[p.id] || [] })), employees, off_today: leave.map(l => l.id) })
})

// ---- List (admin: all allotments; non-admin: forwarded to my-tasks) ----
const ph = arr => arr.map(() => '?').join(',')
const serverTodayISO = () => new Date(Date.now() + off * 60000).toISOString().slice(0, 10)

// Build full allotment objects (items, members, works, per-person timeline) from a set of allotment rows.
// carry=true marks past rows and drops works everyone has already completed (keeps the still-pending ones).
async function buildAllotments(rows, ctx, { carry = false } = {}) {
  if (!rows.length) return []
  const ids = rows.map(a => a.id)
  const rawItems = await query(
    `SELECT i.id, i.allotment_id, i.project_id, i.works, p.name AS project_name, p.client_name
       FROM work_allotment_items i JOIN project_master p ON p.id = i.project_id
      WHERE i.allotment_id IN (${ph(ids)}) ORDER BY i.id`, ids)
  if (!rawItems.length) return []
  const itemIds = rawItems.map(i => i.id)
  const [members, completions] = await Promise.all([
    query(`SELECT m.item_id, e.id, e.user_id, e.name, e.emp_no, e.photo FROM work_allotment_members m JOIN employees e ON e.id = m.employee_id
             WHERE m.item_id IN (${ph(itemIds)}) ORDER BY e.name`, itemIds),
    query(`SELECT item_id, work_id, employee_id FROM allot_work_completions WHERE item_id IN (${ph(itemIds)})`, itemIds),
  ])
  const compBy = new Map() // "item:work" -> Set(employee_id)
  for (const c of completions) { const key = `${c.item_id}:${c.work_id}`; compBy.set(key, (compBy.get(key) || new Set()).add(c.employee_id)) }
  const doneByEmp = (itemId, workId, empId) => compBy.get(`${itemId}:${workId}`)?.has(empId) || false
  const memBy = new Map()
  for (const m of members) memBy.set(m.item_id, [...(memBy.get(m.item_id) || []), { id: m.id, user_id: m.user_id, name: m.name, emp_no: m.emp_no, photo: m.photo }])
  const itemBy = new Map()
  for (const i of rawItems) {
    const emps = memBy.get(i.id) || []
    let works = normalizeWorks(i.works).map(w => {
      const by = [...(compBy.get(`${i.id}:${w.id}`) || [])]
      return { ...w, completed_by: by, completed: by.length > 0 } // completed = at least one assignee marked it done
    })
    if (carry) works = works.filter(w => doers(w, emps).some(e => !w.completed_by.includes(e.id))) // still pending for at least one of its people
    itemBy.set(i.allotment_id, [...(itemBy.get(i.allotment_id) || []), {
      id: i.id, project_id: i.project_id, project_name: i.project_name, client_name: i.client_name, works, employees: emps,
    }])
  }
  const own = list => list.filter(i => i.employees.some(e => e.id === ctx.myEmp)).map(i => ({ ...i, employees: i.employees.filter(e => e.id === ctx.myEmp) }))
  const tl = await timelines(ids, ctx.mine ? ctx.userId : null)
  // Attach each employee's per-task breakdown (seconds + state + completed) for this project.
  const empTasks = (a, i, e, t) => {
    let works = i.works.filter(w => assigned(w, e.id)) // only the tasks given to this person
    if (carry) works = works.filter(w => !doneByEmp(i.id, w.id, e.id)) // only this person's still-pending works
    return works.map(w => ({
      id: w.id, text: w.text, priority: w.priority, self_added: w.by === e.id,
      seconds: t.taskSeconds.get(String(w.id)) || 0,
      timer: t.taskTimers.get(String(w.id)) || { state: 'idle', auto_paused: false },
      completed: doneByEmp(i.id, w.id, e.id),
    }))
  }
  const withWork = (a, list) => list.map(i => ({
    ...i,
    employees: i.employees.map(e => { const t = tl(a.id, i.project_id, e.user_id); const { taskSeconds, taskTimers, ...rest } = t; return { ...e, ...rest, tasks: empTasks(a, i, e, t) } }),
  }))
  return rows.map(a => ({
    ...a,
    items: withWork(a, ctx.mine ? own(itemBy.get(a.id) || []) : itemBy.get(a.id) || []),
    is_today: !!a.is_today, carry_over: carry, allot_date: a.allot_date || null,
    can_edit: !ctx.mine && !!a.is_today && (!!ctx.p.edit || (!!ctx.p.create && a.created_by === ctx.userId)),
  })).filter(a => a.items.length && (!carry || a.items.some(i => i.works.length))) // a project with no tasks yet still shows today
}

r.get('/', requirePerm('work_allotment', 'view'), async (req, res) => {
  const p = perms(req)
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [req.user.id])
  const myEmp = me?.id || 0
  // People who can allot see the allotments (all with edit, else the ones they made); others only their own work.
  const mine = req.query.scope === 'mine' || !(isAdmin(req) || p.create || p.edit)
  const ctx = { mine, myEmp, userId: req.user.id, p }

  // Scope (who can see which allotments) + optional department filter — applies to today's rows and carry-over.
  const scope = [], sparams = []
  if (mine) {
    scope.push('EXISTS (SELECT 1 FROM work_allotment_items i2 JOIN work_allotment_members m2 ON m2.item_id = i2.id WHERE i2.allotment_id = a.id AND m2.employee_id = ?)')
    sparams.push(myEmp)
  } else if (!p.edit) {
    scope.push('(a.created_by = ? OR EXISTS (SELECT 1 FROM work_allotment_items i2 JOIN work_allotment_members m2 ON m2.item_id = i2.id WHERE i2.allotment_id = a.id AND m2.employee_id = ?))')
    sparams.push(req.user.id, myEmp)
  }
  if (Number(req.query.department_id)) { scope.push('a.department_id = ?'); sparams.push(Number(req.query.department_id)) }

  const dateReq = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : null
  const viewingToday = !dateReq || dateReq === serverTodayISO()
  const SEL = `SELECT a.id, a.department_id, a.self_allotted, a.created_by, a.created_at, a.updated_at, u.name AS created_by_name,
                      ${LOCAL('a.created_at')} = ${TODAY} AS is_today, ${LOCAL('a.created_at')} AS allot_date
                 FROM work_allotments a LEFT JOIN users u ON u.id = a.created_by`

  // Primary rows: the selected date (today by default).
  const dateWhere = dateReq ? [...scope, `${LOCAL('a.created_at')} = ?`] : scope
  const dateParams = dateReq ? [...sparams, dateReq] : sparams
  const primaryRows = await query(`${SEL} ${dateWhere.length ? 'WHERE ' + dateWhere.join(' AND ') : ''} ORDER BY a.created_at DESC, a.id DESC`, dateParams)

  let carryRows = []
  if (viewingToday) {
    // Carry-over: still-pending works from the past 7 days, so the backlog is visible for admins too.
    const cw = [...scope, `${LOCAL('a.created_at')} BETWEEN DATE_SUB(${TODAY}, INTERVAL 7 DAY) AND DATE_SUB(${TODAY}, INTERVAL 1 DAY)`]
    carryRows = await query(`${SEL} WHERE ${cw.join(' AND ')} ORDER BY a.created_at DESC, a.id DESC`, sparams)
  }

  const [primary, carry] = await Promise.all([
    buildAllotments(primaryRows, ctx),
    buildAllotments(carryRows, ctx, { carry: true }),
  ])
  res.json({ departments: await departmentNames(), allotments: [...primary, ...carry] })
})

// ---- My Tasks: consolidated view for non-admins ----
// Returns today's tasks + uncompleted tasks from past 7 days + open tickets assigned to this user.
r.get('/my-tasks', requirePerm('work_allotment', 'view'), async (req, res) => {
  await closeStaleTimers()
  const uid = req.user.id
  const [me] = await query('SELECT e.id FROM employees e WHERE e.user_id = ? LIMIT 1', [uid])
  if (!me) return res.json({ projects: [], overdue: [], tickets: [] })
  const empId = me.id
  const todayStr = new Date(Date.now() + off * 60000).toISOString().slice(0, 10)

  // Scope filter: today (default), this week (Mon–Sun), this month, a custom from–to range, all, or overdue.
  // Overdue (carried-over, past-due work) is its own filter and is always computed for its count badge.
  const scope = ['today', 'week', 'month', 'custom', 'all', 'overdue'].includes(req.query.scope) ? req.query.scope : 'today'
  const iso = s => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : null)
  const from = iso(req.query.from), to = iso(req.query.to)
  let rangeWhere = `${LOCAL('a.created_at')} = ${TODAY}`, rangeParams = []
  if (scope === 'week') rangeWhere = `${LOCAL('a.created_at')} BETWEEN DATE_SUB(${TODAY}, INTERVAL WEEKDAY(${TODAY}) DAY) AND DATE_ADD(DATE_SUB(${TODAY}, INTERVAL WEEKDAY(${TODAY}) DAY), INTERVAL 6 DAY)`
  else if (scope === 'month') rangeWhere = `${LOCAL('a.created_at')} BETWEEN DATE_FORMAT(${TODAY}, '%Y-%m-01') AND LAST_DAY(${TODAY})`
  else if (scope === 'custom') { rangeWhere = `${LOCAL('a.created_at')} BETWEEN ? AND ?`; rangeParams = [from || to || '1970-01-01', to || from || '2999-12-31'] }
  else if (scope === 'all') rangeWhere = '1=1'
  else if (scope === 'overdue') rangeWhere = '1=0' // no dated items; the overdue list is the content
  const wantTickets = scope === 'today' || scope === 'all'

  // Primary (dated) items for the selected scope
  const todayItems = await query(
    `SELECT a.id AS allotment_id, i.id AS item_id, i.project_id, i.works,
            p.name AS project_name, p.client_name, a.self_allotted,
            ${LOCAL('a.created_at')} AS allotment_date
       FROM work_allotments a
       JOIN work_allotment_items i ON i.allotment_id = a.id
       JOIN work_allotment_members m ON m.item_id = i.id AND m.employee_id = ?
       JOIN project_master p ON p.id = i.project_id
      WHERE ${rangeWhere}
      ORDER BY allotment_date DESC, i.project_id, a.id`, [empId, ...rangeParams])

  // Past items (to find carried-over, uncompleted work for the Overdue filter)
  const pastItems = await query(
    `SELECT a.id AS allotment_id, i.id AS item_id, i.project_id, i.works,
            p.name AS project_name, p.client_name,
            ${LOCAL('a.created_at')} AS allotment_date
       FROM work_allotments a
       JOIN work_allotment_items i ON i.allotment_id = a.id
       JOIN work_allotment_members m ON m.item_id = i.id AND m.employee_id = ?
       JOIN project_master p ON p.id = i.project_id
      WHERE ${LOCAL('a.created_at')} BETWEEN DATE_SUB(${TODAY}, INTERVAL 60 DAY) AND DATE_SUB(${TODAY}, INTERVAL 1 DAY)
      ORDER BY allotment_date DESC, i.project_id`, [empId])

  const allItemIds = [...todayItems, ...pastItems].map(i => i.item_id)
  const allAllotIds = [...new Set([...todayItems, ...pastItems].map(i => i.allotment_id))]

  // Completion records for all relevant items
  const completions = allItemIds.length ? await query(
    `SELECT item_id, work_id FROM allot_work_completions WHERE employee_id = ? AND item_id IN (${allItemIds.map(() => '?').join(',')})`,
    [empId, ...allItemIds]) : []
  const completedSet = new Set(completions.map(c => `${c.item_id}:${c.work_id}`))
  // Pipeline status for every relevant task (not_started/in_progress/in_testing/returned/completed/closed).
  const statuses = await statusMap(allItemIds)
  const stat = (itemId, wid) => {
    const s = statuses.get(`${itemId}:${wid}`)
    return {
      status: s?.status || 'not_started',
      returned_reason: s?.returned_reason || null,
      tested_by_name: s?.tested_by_name || null,
    }
  }

  // Task-level timer state and seconds (today + overdue allotments)
  const todayAllotIds = [...new Set(todayItems.map(i => i.allotment_id))]
  const allTaskAllotIds = [...new Set([...todayItems, ...pastItems].map(i => i.allotment_id))]
  let taskTimers = new Map(), taskSeconds = new Map()
  if (allTaskAllotIds.length) {
    const IN = allTaskAllotIds.map(() => '?').join(',')
    const [lastEvs, secRows, openLogs] = await Promise.all([
      query(`SELECT ev.allotment_id, ev.project_id, ev.work_id, ev.action, ev.auto, ${LOCAL('ev.at')} < ${TODAY} AS old
               FROM allot_time_events ev
              WHERE ev.allotment_id IN (${IN}) AND ev.user_id = ? AND ev.work_id IS NOT NULL
                AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND work_id = ev.work_id AND user_id = ev.user_id)`,
        [...allTaskAllotIds, uid]),
      query(`SELECT allotment_id, project_id, work_id, SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END) AS secs
               FROM allot_time_logs WHERE allotment_id IN (${IN}) AND user_id = ? AND work_id IS NOT NULL
              GROUP BY allotment_id, project_id, work_id`,
        [...allTaskAllotIds, uid]),
      query(`SELECT DISTINCT allotment_id, project_id, work_id FROM allot_time_logs
              WHERE allotment_id IN (${IN}) AND user_id = ? AND work_id IS NOT NULL AND ended_at IS NULL`,
        [...allTaskAllotIds, uid]),
    ])
    const openLogKeys = new Set(openLogs.map(l => `${l.allotment_id}:${l.project_id}:${l.work_id}`))
    for (const ev of lastEvs) {
      const key = `${ev.allotment_id}:${ev.project_id}:${ev.work_id}`
      // If the last event says "running" but no open log exists, the timer was closed (e.g. by stale-timer cleanup) — treat as idle.
      const rawState = ev.action === 'stop' ? 'idle' : ev.action === 'pause' ? 'paused' : 'running'
      // A pause left from an earlier day counts as not started: the task is simply started again.
      const state = openLogKeys.has(key) ? 'running' : rawState === 'paused' && !Number(ev.old) ? 'paused' : 'idle'
      taskTimers.set(key, { state, auto_paused: state === 'paused' && !!ev.auto })
    }
    for (const r of secRows) taskSeconds.set(`${r.allotment_id}:${r.project_id}:${r.work_id}`, Number(r.secs))
  }

  // EOD submissions for today
  const eodRows = todayAllotIds.length ? await query(
    `SELECT allotment_id, project_id FROM allot_eods WHERE user_id = ? AND allotment_id IN (${todayAllotIds.map(() => '?').join(',')})`,
    [uid, ...todayAllotIds]) : []
  const eodSet = new Set(eodRows.map(e => `${e.allotment_id}:${e.project_id}`))

  // Project total seconds: everything this person worked on the project today (tasks from today's or
  // carried-over allotments, plus the project's tickets), so the header counts carried-over work too.
  const projSeconds = new Map()
  {
    const [taskSecs, tixSecs] = await Promise.all([
      query(`SELECT l.project_id, SUM(CASE WHEN l.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, l.started_at, NOW()) ELSE l.seconds END) AS secs
               FROM allot_time_logs l WHERE l.user_id = ? AND ${LOCAL('l.started_at')} = ${TODAY} GROUP BY l.project_id`, [uid]),
      query(`SELECT t.project_id, SUM(CASE WHEN l.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, l.started_at, NOW()) ELSE l.seconds END) AS secs
               FROM ticket_time_logs l JOIN tickets t ON t.id = l.ticket_id
              WHERE l.user_id = ? AND ${LOCAL('l.started_at')} = ${TODAY} GROUP BY t.project_id`, [uid]),
    ])
    for (const r of [...taskSecs, ...tixSecs]) projSeconds.set(r.project_id, (projSeconds.get(r.project_id) || 0) + Number(r.secs))
  }

  // Open tickets assigned to this user (ongoing, not dated — only shown on the Today / All scopes)
  const tickets = wantTickets ? await query(
    `SELECT t.id, t.ticket_no, t.title, t.project_id, t.status, t.priority, t.type,
            p.name AS project_name, p.client_name
       FROM tickets t
       JOIN ticket_assignees ta ON ta.ticket_id = t.id
       JOIN employees e2 ON e2.id = ta.employee_id AND e2.user_id = ?
       JOIN project_master p ON p.id = t.project_id
      WHERE t.status NOT IN ('completed', 'closed')
      ORDER BY t.project_id, t.id DESC`, [uid]) : []

  // Ticket timer states and seconds
  let ticketTimers = new Map(), ticketSecs = new Map()
  if (tickets.length) {
    const TIN = tickets.map(() => '?').join(',')
    const tids = tickets.map(t => t.id)
    const [tevs, tlogs] = await Promise.all([
      query(`SELECT ev.ticket_id, ev.action FROM ticket_time_events ev
              WHERE ev.user_id = ? AND ev.ticket_id IN (${TIN}) AND ev.action <> 'manual'
                AND ev.id = (SELECT MAX(id) FROM ticket_time_events WHERE ticket_id = ev.ticket_id AND user_id = ev.user_id AND action <> 'manual')`,
        [uid, ...tids]),
      query(`SELECT ticket_id, SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END) AS secs
               FROM ticket_time_logs WHERE user_id = ? AND ticket_id IN (${TIN}) GROUP BY ticket_id`,
        [uid, ...tids]),
    ])
    for (const ev of tevs) ticketTimers.set(ev.ticket_id, ev.action === 'stop' ? 'idle' : ev.action === 'pause' ? 'paused' : 'running')
    for (const r of tlogs) ticketSecs.set(r.ticket_id, Number(r.secs))
  }

  // Build today projects
  const projects = todayItems.map(it => {
    const works = normalizeWorks(it.works).filter(w => assigned(w, empId)).map(w => {
      const st = stat(it.item_id, w.id)
      const seconds = taskSeconds.get(`${it.allotment_id}:${it.project_id}:${w.id}`) || 0
      const timer = taskTimers.get(`${it.allotment_id}:${it.project_id}:${w.id}`) || { state: 'idle', auto_paused: false }
      // A task with a live/paused timer or logged time is really in progress, even if its status
      // row was never written (e.g. a timer started before the status pipeline existed).
      const status = st.status === 'not_started' && (timer.state !== 'idle' || seconds > 0) ? 'in_progress' : st.status
      return { ...w, ...st, status, completed: status === 'completed' || status === 'closed', seconds, timer }
    })
    const projectTickets = tickets.filter(t => t.project_id === it.project_id).map(t => ({
      ...t, timer_state: ticketTimers.get(t.id) || 'idle', seconds: ticketSecs.get(t.id) || 0,
    }))
    return {
      project_id: it.project_id, project_name: it.project_name, client_name: it.client_name,
      allotment_id: it.allotment_id, item_id: it.item_id,
      allotment_date: it.allotment_date, is_today: it.allotment_date === todayStr, self_allotted: !!it.self_allotted,
      eod_submitted: eodSet.has(`${it.allotment_id}:${it.project_id}`),
      project_seconds: projSeconds.get(it.project_id) || 0,
      works: works.map(w => ({ ...w, self_added: w.by === empId })), tickets: projectTickets,
    }
  })

  // Build overdue (past uncompleted works)
  const overdue = []
  const ACTIVE = new Set(['not_started', 'in_progress', 'returned'])
  for (const it of pastItems) {
    // Overdue = carried-over work still needing attention: skip anything completed, or already in the
    // pipeline (developer-completed / in testing) — that's not the developer's to pick up.
    const incompleteWorks = normalizeWorks(it.works)
      .filter(w => assigned(w, empId) && !completedSet.has(`${it.item_id}:${w.id}`) && ACTIVE.has(stat(it.item_id, w.id).status))
    if (!incompleteWorks.length) continue
    // Skip if the same project is already in today's list
    const inToday = projects.some(p => p.project_id === it.project_id)
    overdue.push({
      project_id: it.project_id, project_name: it.project_name, client_name: it.client_name,
      allotment_id: it.allotment_id, item_id: it.item_id,
      allotment_date: it.allotment_date, in_today: inToday, project_seconds: projSeconds.get(it.project_id) || 0,
      works: incompleteWorks.map(w => {
        const st = stat(it.item_id, w.id)
        const seconds = taskSeconds.get(`${it.allotment_id}:${it.project_id}:${w.id}`) || 0
        const timer = taskTimers.get(`${it.allotment_id}:${it.project_id}:${w.id}`) || { state: 'idle', auto_paused: false }
        const status = st.status === 'not_started' && (timer.state !== 'idle' || seconds > 0) ? 'in_progress' : st.status
        return { ...w, ...st, status, completed: false, seconds, timer }
      }),
    })
  }

  // Tickets not in any project (edge case: project not in today's allotments)
  const projectsInToday = new Set(projects.map(p => p.project_id))
  const orphanTickets = tickets
    .filter(t => !projectsInToday.has(t.project_id))
    .map(t => ({ ...t, timer_state: ticketTimers.get(t.id) || 'idle', seconds: ticketSecs.get(t.id) || 0 }))

  // Can self-allot whenever they have any project (a project can be added again the same day).
  const canSelfAllot = (await query(MY_PROJECTS, [empId, empId])).length > 0

  // Status-tab counts for what this scope actually shows (overdue scope counts its own list).
  const counts = { not_started: 0, in_progress: 0, dev_completed: 0, in_testing: 0, returned: 0, completed: 0 }
  const shown = scope === 'overdue' ? overdue : projects
  for (const p of shown) for (const w of p.works) counts[w.status] = (counts[w.status] || 0) + 1

  const overdueCount = overdue.reduce((n, it) => n + it.works.length, 0)
  const rounds = await taskRounds([...new Set([...projects, ...overdue].map(p => p.item_id))])
  for (const p of [...projects, ...overdue]) for (const w of p.works) w.rounds = rounds.get(`${p.item_id}:${w.id}`) || null
  res.json({ projects, overdue, orphan_tickets: orphanTickets, can_self_allot: canSelfAllot, status_counts: counts, scope, overdue_count: overdueCount })
})

// ---- Save helpers ----
async function save(tx, allotmentId, b) {
  const pids = b.items.map(i => i.project_id)
  const found = await tx.query(`SELECT id FROM project_master WHERE id IN (${pids.map(() => '?').join(',')})`, pids)
  if (found.length !== new Set(pids).size) throw fail(400, 'One of the projects no longer exists.')
  const eids = [...new Set(b.items.flatMap(i => i.employee_ids))]
  const emps = await tx.query(`SELECT id FROM employees WHERE id IN (${eids.map(() => '?').join(',')})`, eids)
  if (emps.length !== eids.length) throw fail(400, 'One of the employees no longer exists.')

  // Testers are on every project already and get all testing work in their Testing Queue, so allotting
  // them a project only makes sense with a task of their own. A project with no task for them is refused.
  const testers = await tx.query(`SELECT e.id, e.name FROM employees e JOIN roles r ON r.id = e.role_id AND r.is_qa = 1 WHERE e.id IN (${eids.map(() => '?').join(',')})`, eids)

  // A project may land in only one of a person's allotments per day. Otherwise the same project's
  // ticket time has no single allotment to belong to, so it would show on (and be summed into) both.
  const pairs = b.items.flatMap(i => i.employee_ids.map(e => ({ pid: i.project_id, eid: e })))
  if (pairs.length) {
    const conds = pairs.map(() => '(i.project_id = ? AND m.employee_id = ?)').join(' OR ')
    const dup = await tx.query(
      `SELECT DISTINCT i.project_id FROM work_allotments a
         JOIN work_allotment_items i ON i.allotment_id = a.id
         JOIN work_allotment_members m ON m.item_id = i.id
        WHERE a.id <> ? AND ${LOCAL('a.created_at')} = ${TODAY} AND (${conds})`,
      [allotmentId, ...pairs.flatMap(p => [p.pid, p.eid])])
    if (dup.length) throw fail(409, 'One of these people already has that project in another allotment today. Add the work to the existing allotment instead.')
  }

  // Tasks a person added for themselves stay when the allotment is edited (if they are still on the project).
  const before = new Map((await tx.query('SELECT project_id, works FROM work_allotment_items WHERE allotment_id = ?', [allotmentId]))
    .map(r => [r.project_id, normalizeWorks(r.works)]))
  await tx.query('DELETE FROM work_allotment_items WHERE allotment_id = ?', [allotmentId])
  for (const it of b.items) {
    const sent = new Set(it.works.map(w => w.id).filter(Boolean))
    const kept = (before.get(it.project_id) || []).filter(w => w.by && !sent.has(w.id) && it.employee_ids.includes(w.by))
    const prev = new Map((before.get(it.project_id) || []).map(w => [w.id, w]))
    const works = [...it.works.map(w => ({ ...w, by: w.by ?? prev.get(w.id)?.by ?? null, at: prev.has(w.id) ? prev.get(w.id).at : undefined })), ...kept]
    for (const q of testers) if (it.employee_ids.includes(q.id) && !normalizeWorks(works).some(w => assigned(w, q.id)))
      throw fail(400, `${q.name} is a tester: they already get every project's testing work in their Testing Queue. Remove them from this project, or add a task for them.`)
    const { insertId } = await tx.query('INSERT INTO work_allotment_items (allotment_id, project_id, works) VALUES (?, ?, ?)',
      [allotmentId, it.project_id, serializeWorks(works)])
    for (const e of it.employee_ids) await tx.query('INSERT INTO work_allotment_members (item_id, employee_id) VALUES (?, ?)', [insertId, e])
  }
  await stopRemoved(tx, allotmentId)
}

async function stopRemoved(tx, allotmentId) {
  const gone = await tx.query(
    `SELECT ev.project_id, ev.user_id FROM allot_time_events ev
      WHERE ev.allotment_id = ? AND ev.action IN ('start','resume','pause')
        AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND user_id = ev.user_id)
        AND NOT EXISTS (SELECT 1 FROM work_allotment_items i JOIN work_allotment_members m ON m.item_id = i.id JOIN employees e ON e.id = m.employee_id
                         WHERE i.allotment_id = ev.allotment_id AND i.project_id = ev.project_id AND e.user_id = ev.user_id)`, [allotmentId])
  for (const g of gone) {
    await closeOpen(tx, 'allotment_id = ? AND project_id = ? AND user_id = ?', [allotmentId, g.project_id, g.user_id])
    await tx.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, note) VALUES (?, ?, ?, 'stop', 'Stopped automatically: removed from this allotment')",
      [allotmentId, g.project_id, g.user_id])
  }
}

// No department sent: use the department most of the picked people are in.
async function pickDepartment(b) {
  if (b.department_id) return b.department_id
  const eids = [...new Set(b.items.flatMap(i => i.employee_ids))]
  const [row] = await query(`SELECT department_id, COUNT(*) AS n FROM employees WHERE id IN (${ph(eids)}) AND department_id IS NOT NULL
                              GROUP BY department_id ORDER BY n DESC LIMIT 1`, eids)
  return row?.department_id || null
}

r.post('/', requirePerm('work_allotment', 'create'), async (req, res) => {
  const b = body.parse(req.body)
  b.department_id = await pickDepartment(b)
  const id = await transaction(async tx => {
    const { insertId } = await tx.query('INSERT INTO work_allotments (department_id, created_by) VALUES (?, ?)', [b.department_id, req.user.id])
    await save(tx, insertId, b)
    return insertId
  })
  const people = await query(
    `SELECT DISTINCT e.user_id FROM work_allotment_items i JOIN work_allotment_members m ON m.item_id = i.id
       JOIN employees e ON e.id = m.employee_id WHERE i.allotment_id = ? AND e.user_id IS NOT NULL`, [id])
  notify(people.map(p => p.user_id), { title: 'New work allotted', body: `${req.user.name} allotted you new work. Open My Tasks to start.`, url: '/my-tasks' }, req.user.id)
  res.status(201).json({ id })
})

// ---- Self-allot ----
async function myself(req) {
  const [e] = await query('SELECT e.id, e.department_id, d.name AS department_name FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE e.user_id = ? LIMIT 1', [req.user.id])
  if (!e) throw fail(400, 'Your login is not linked to an employee record.')
  return e
}
// A QA / tester (role is_qa) is a virtual member of every active project, so they get all active projects here.
const MY_PROJECTS = `SELECT p.id, p.name, p.client_name FROM project_master p
  WHERE p.status = 'active' AND (
    EXISTS (SELECT 1 FROM project_master_members pm WHERE pm.project_id = p.id AND pm.employee_id = ?)
    OR EXISTS (SELECT 1 FROM employees e JOIN roles r ON r.id = e.role_id WHERE e.id = ? AND r.is_qa = 1)
  ) ORDER BY p.name`

r.get('/self/options', requirePerm('work_allotment', 'view'), async (req, res) => {
  const me = await myself(req)
  const all = await query(MY_PROJECTS, [me.id, me.id])
  // Any project can be allotted again the same day (no one-project-per-day rule).
  const remaining = all
  // any_assigned lets the form tell "you have no projects" apart from "all already added today".
  res.json({ department_id: me.department_id, department_label: me.department_name || null, projects: remaining, any_assigned: all.length > 0 })
})

const selfWork = z.object({
  id: z.string().max(36).optional(),
  text: z.string().trim().max(500).min(1),
  priority: z.enum(['high', 'medium', 'low']).nullable().optional(),
})
const selfBody = z.object({
  items: z.array(z.object({
    project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }),
    works: z.array(z.union([z.string().trim().max(500), selfWork]))
      .transform(a => a.map(w => typeof w === 'string' ? { text: w } : w).filter(w => (w.text || '').trim()))
      .refine(a => a.length <= 50),
  })).min(1, 'Add at least one project.').max(30),
})

r.post('/self', requirePerm('work_allotment', 'view'), async (req, res) => {
  const b = selfBody.parse(req.body)
  const me = await myself(req)
  const allowed = new Set((await query(MY_PROJECTS, [me.id, me.id])).map(p => p.id))
  if (b.items.some(i => !allowed.has(i.project_id))) throw fail(403, 'You can allot yourself only projects assigned to you.')
  if (new Set(b.items.map(i => i.project_id)).size !== b.items.length) throw fail(400, 'The same project is picked twice.')
  const id = await transaction(async tx => {
    // A project already in this person's work today gets the new tasks added to it (one allotment per project
    // per day keeps its ticket time in one place); only projects not there yet make a new allotment.
    const pids = b.items.map(i => i.project_id)
    const have = await tx.query(
      `SELECT i.id, i.project_id, i.works, a.id AS allotment_id FROM work_allotments a
         JOIN work_allotment_items i ON i.allotment_id = a.id
         JOIN work_allotment_members m ON m.item_id = i.id AND m.employee_id = ?
        WHERE ${LOCAL('a.created_at')} = ${TODAY} AND i.project_id IN (${pids.map(() => '?').join(',')})`, [me.id, ...pids])
    const existing = new Map(have.map(h => [h.project_id, h]))
    let lastId = null
    for (const it of b.items.filter(i => existing.has(i.project_id))) {
      const h = existing.get(it.project_id)
      const added = it.works.map(w => ({ id: newId(), text: w.text, priority: w.priority ?? null, assignees: [me.id], by: me.id }))
      await tx.query('UPDATE work_allotment_items SET works = ? WHERE id = ?', [serializeWorks([...normalizeWorks(h.works), ...added]), h.id])
      lastId = h.allotment_id
    }
    const fresh = b.items.filter(i => !existing.has(i.project_id))
    if (fresh.length) {
      const { insertId } = await tx.query('INSERT INTO work_allotments (department_id, created_by, self_allotted) VALUES (?, ?, 1)', [me.department_id, req.user.id])
      await save(tx, insertId, { items: fresh.map(i => ({ ...i, employee_ids: [me.id], works: i.works.map(w => ({ ...w, assignees: [me.id], by: me.id })) })) })
      lastId = insertId
    }
    return lastId
  })
  res.status(201).json({ id })
})

// ---- My own tasks on a project allotted to me today ----
// The list sent replaces only the tasks this person added themselves; tasks given by the allotter stay as they are.
r.put('/items/:iid/works', requirePerm('work_allotment', 'view'), async (req, res) => {
  const iid = Number(req.params.iid)
  const { works } = z.object({
    works: z.array(z.union([z.string().trim().max(500), selfWork]))
      .transform(a => a.map(w => typeof w === 'string' ? { text: w } : w).filter(w => (w.text || '').trim()))
      .refine(a => a.length <= 50, 'At most 50 tasks.'),
  }).parse(req.body)

  // Verify the person is on this item and it belongs to today's allotment
  const [item] = await query(
    `SELECT i.id, i.works, e.id AS emp_id FROM work_allotment_items i
      JOIN work_allotment_members m ON m.item_id = i.id
      JOIN employees e ON e.id = m.employee_id AND e.user_id = ?
      JOIN work_allotments a ON a.id = i.allotment_id AND ${LOCAL('a.created_at')} = ${TODAY}
     WHERE i.id = ? LIMIT 1`, [req.user.id, iid])
  if (!item) throw fail(404, 'This project is not allotted to you today.')
  const me = item.emp_id

  const existing = normalizeWorks(item.works)
  const mine = new Map(existing.filter(w => w.by === me).map(w => [w.id, w]))
  const others = existing.filter(w => w.by !== me)
  const newMine = works.map(w => {
    const ex = w.id ? mine.get(w.id) : null
    return { id: ex?.id || newId(), text: w.text, priority: w.priority ?? ex?.priority ?? null, assignees: [me], by: me, at: ex?.at }
  })
  // A task already marked completed can't be removed or re-worded (undo the completion first).
  const done = new Set((await query('SELECT DISTINCT work_id FROM allot_work_completions WHERE item_id = ?', [iid])).map(d => d.work_id))
  const kept = new Map(newMine.map(w => [w.id, w]))
  for (const [id, ex] of mine) {
    if (!done.has(id)) continue
    const nw = kept.get(id)
    if (!nw) throw fail(400, 'A completed task can’t be removed. Reopen it first, then edit.')
    if (nw.text.trim() !== ex.text.trim()) throw fail(400, 'A completed task can’t be edited. Reopen it first, then edit.')
  }
  await query('UPDATE work_allotment_items SET works = ? WHERE id = ?', [serializeWorks([...others, ...newMine]), iid])
  res.json({ ok: true, works: newMine })
})

// ---- Admin edit/delete ----
async function assertCanChange(req, id) {
  const [a] = await query(`SELECT id, created_by, ${LOCAL('created_at')} = ${TODAY} AS is_today FROM work_allotments WHERE id = ?`, [id])
  const p = perms(req)
  if (!a || !(p.edit || (p.create && a.created_by === req.user.id))) throw fail(404, 'Allotment not found.')
  if (!a.is_today) throw fail(409, "Only today's allotments can be edited or removed. Past days are locked.")
  return a
}

r.put('/:id', requirePerm('work_allotment', ['create', 'edit']), async (req, res) => {
  const b = body.parse(req.body)
  const a = await assertCanChange(req, req.params.id)
  b.department_id = await pickDepartment(b)
  const before = await workByPerson(a.id)
  await transaction(async tx => {
    await tx.query('UPDATE work_allotments SET department_id = ? WHERE id = ?', [b.department_id, a.id])
    await save(tx, a.id, b)
  })
  // Tell only the people whose work actually changed: newly added, or their projects / tasks edited.
  const after = await workByPerson(a.id)
  const added = [...after.keys()].filter(u => !before.has(u))
  const changed = [...after.keys()].filter(u => before.has(u) && before.get(u) !== after.get(u))
  notify(added, { title: 'New work allotted', body: `${req.user.name} allotted you new work. Open My Tasks to start.`, url: '/my-tasks' }, req.user.id)
  notify(changed, { title: 'Your work was updated', body: `${req.user.name} changed the work allotted to you.`, url: '/my-tasks' }, req.user.id)
  res.json({ ok: true })
})

// Quick add: one more task on a project in today's allotment (Work Allotment list, "+ Task").
r.post('/:id/items/:iid/works', requirePerm('work_allotment', ['create', 'edit']), async (req, res) => {
  const b = z.object({
    text: z.string().trim().min(1, 'Write the task.').max(500),
    priority: z.enum(['high', 'medium', 'low']).default('medium'),
    assignees: z.array(z.coerce.number().int().positive()).min(1, 'Pick who does this task.'),
  }).parse(req.body)
  const a = await assertCanChange(req, req.params.id)
  const [item] = await query('SELECT id, works FROM work_allotment_items WHERE id = ? AND allotment_id = ?', [Number(req.params.iid), a.id])
  if (!item) throw fail(404, 'Project not found in this allotment.')
  const members = new Set((await query('SELECT employee_id FROM work_allotment_members WHERE item_id = ?', [item.id])).map(m => m.employee_id))
  const assignees = [...new Set(b.assignees)].filter(e => members.has(e))
  if (!assignees.length) throw fail(400, 'Pick someone who is on this project.')
  const works = normalizeWorks(item.works)
  if (works.length >= 50) throw fail(400, 'At most 50 tasks per project.')
  const w = { id: newId(), text: b.text, priority: b.priority, assignees }
  await query('UPDATE work_allotment_items SET works = ? WHERE id = ?', [serializeWorks([...works, w]), item.id])
  res.status(201).json(w)
})

r.delete('/:id', requirePerm('work_allotment', ['create', 'edit']), async (req, res) => {
  const a = await assertCanChange(req, req.params.id)
  await query('DELETE FROM work_allotments WHERE id = ?', [a.id])
  res.json({ ok: true })
})

// user_id → a fingerprint of the work one allotment gives that person (projects + their tasks), to spot edits.
async function workByPerson(aid) {
  const rows = await query(
    `SELECT i.project_id, i.works, e.id AS emp_id, e.user_id FROM work_allotment_items i
       JOIN work_allotment_members m ON m.item_id = i.id JOIN employees e ON e.id = m.employee_id
      WHERE i.allotment_id = ? AND e.user_id IS NOT NULL ORDER BY i.project_id`, [aid])
  const out = new Map()
  for (const r of rows) {
    const mine = normalizeWorks(r.works).filter(w => assigned(w, r.emp_id)).map(w => [w.id, w.text, w.priority])
    out.set(r.user_id, (out.get(r.user_id) || '') + JSON.stringify([r.project_id, mine]))
  }
  return out
}

// ---- Task-level timer ----
// Is the signed-in person on this allotted project today?
async function myAllotted(req) {
  const aid = Number(req.params.aid), pid = Number(req.params.pid)
  const [row] = await query(
    `SELECT a.id, ${LOCAL('a.created_at')} = ${TODAY} AS is_today, p.name AS project_name
       FROM work_allotments a
       JOIN work_allotment_items i ON i.allotment_id = a.id AND i.project_id = ?
       JOIN work_allotment_members m ON m.item_id = i.id
       JOIN employees e ON e.id = m.employee_id AND e.user_id = ?
       JOIN project_master p ON p.id = i.project_id
      WHERE a.id = ? LIMIT 1`, [pid, req.user.id, aid])
  if (!row) throw fail(404, 'This project is not allotted to you.')
  return { aid, pid, ...row, is_today: !!row.is_today }
}

// Task-level timer: POST /work-allotments/:aid/projects/:pid/tasks/:wid/timer
r.post('/:aid/projects/:pid/tasks/:wid/timer', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { action } = z.object({ action: z.enum(['start', 'pause', 'resume', 'stop']) }).parse(req.body)
  const qa = isQaUser(req)
  // Testing team can time any task that is in testing, so they needn't be on the allotment.
  const a = qa ? { aid: Number(req.params.aid), pid: Number(req.params.pid) } : await myAllotted(req)
  const uid = req.user.id
  const wid = req.params.wid

  // Verify work_id exists in this item's works
  const [itemRow] = await query(
    'SELECT i.id AS item_id, i.works FROM work_allotment_items i WHERE i.allotment_id = ? AND i.project_id = ?', [a.aid, a.pid])
  if (!itemRow) throw fail(404, 'Item not found.')
  const works = normalizeWorks(itemRow.works)
  const [meT] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [uid])
  const task = works.find(w => w.id === wid)
  const mine = !!task && assigned(task, meT?.id)
  if (!task || (!mine && !qa)) throw fail(404, 'This task is not given to you.')

  const out = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid])
    const s = await allotState(tx, a.aid, a.pid, uid, wid)
    // A task that's developer-completed or done can't be timed; one in testing can be timed only by the
    // testing team (their testing timer). This stops a stopped timer from being re-started after the task moves on.
    if (action === 'start' || action === 'resume') {
      const [cs] = await tx.query('SELECT status FROM allot_work_status WHERE item_id = ? AND work_id = ?', [itemRow.item_id, wid])
      const cst = cs?.status || 'not_started'
      if (['dev_completed', 'completed', 'closed'].includes(cst)) throw fail(409, 'This task is already completed. Reopen it to track time again.')
      if (!mine && cst !== 'in_testing') throw fail(409, 'You can time this task only while it is in testing.')
      if (cst === 'in_testing' && !qa) throw fail(409, 'This task is with the testing team. You can’t track time on it until it comes back.')
    }
    const open = async () => {
      // Starting a task auto-switches: stop whatever else (ticket or another task/project) is running first.
      await stopAllTimers(tx, uid, 'Stopped automatically: switched to another task')
      await tx.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, work_id, started_at) VALUES (?, ?, ?, ?, NOW())', [a.aid, a.pid, uid, wid])
      // Picking a task up moves it to In Progress (unless it's already past that — in testing/done).
      const [cur] = await tx.query('SELECT status FROM allot_work_status WHERE item_id = ? AND work_id = ?', [itemRow.item_id, wid])
      if (!cur || cur.status === 'not_started' || cur.status === 'returned')
        await setTaskStatus(tx, { itemId: itemRow.item_id, wid, status: 'in_progress', userId: uid })
    }
    const close = () => closeOpen(tx, 'allotment_id = ? AND project_id = ? AND user_id = ? AND work_id = ?', [a.aid, a.pid, uid, wid])
    if (action === 'start') { if (s.state !== 'idle') throw fail(409, s.state === 'running' ? 'Timer already running.' : 'Timer paused. Resume it instead.'); await open() }
    else if (action === 'resume') { if (s.state !== 'paused') throw fail(409, s.state === 'running' ? 'Timer already running.' : 'Start the timer first.'); await open() }
    else if (action === 'pause') { if (s.state !== 'running') throw fail(409, 'Timer not running.'); await close() }
    else { if (s.state === 'idle') throw fail(409, 'Timer not running.'); await close() }
    await tx.query('INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action) VALUES (?, ?, ?, ?, ?)', [a.aid, a.pid, uid, wid, action])
    return allotState(tx, a.aid, a.pid, uid, wid)
  })
  res.json(out)
})

// Mark a task complete (stops its timer if running)
r.post('/:aid/projects/:pid/tasks/:wid/complete', requirePerm('work_allotment', 'view'), async (req, res) => {
  const a = await myAllotted(req)
  const uid = req.user.id
  const wid = req.params.wid

  const [itemRow] = await query(
    'SELECT i.id AS item_id, i.works FROM work_allotment_items i WHERE i.allotment_id = ? AND i.project_id = ?', [a.aid, a.pid])
  if (!itemRow) throw fail(404, 'Item not found.')
  const works = normalizeWorks(itemRow.works)
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [uid])
  if (!me) throw fail(400, 'Employee record not found.')
  const task = works.find(w => w.id === wid)
  if (!task || !assigned(task, me.id)) throw fail(404, 'This task is not given to you.')

  // Stop running timer for this task
  const s = await allotState({ query }, a.aid, a.pid, uid, wid)
  if (s.state !== 'idle') {
    await closeOpen({ query }, 'allotment_id = ? AND project_id = ? AND user_id = ? AND work_id = ?', [a.aid, a.pid, uid, wid])
    await query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, note) VALUES (?, ?, ?, ?, 'stop', 'Stopped: task completed')", [a.aid, a.pid, uid, wid])
  }

  // Direct completion (internal task, no testing step). Moves the task to Completed for everyone.
  await setTaskStatus({ query }, { itemId: itemRow.item_id, wid, status: 'completed', userId: uid, assignees: [me.id] })
  res.json({ ok: true })
})

// Mark a task incomplete (undo complete)
r.delete('/:aid/projects/:pid/tasks/:wid/complete', requirePerm('work_allotment', 'view'), async (req, res) => {
  const uid = req.user.id
  const { aid, pid, wid } = { aid: Number(req.params.aid), pid: Number(req.params.pid), wid: req.params.wid }
  const [itemRow] = await query(
    `SELECT i.id AS item_id FROM work_allotment_items i
      JOIN work_allotment_members m ON m.item_id = i.id
      JOIN employees e ON e.id = m.employee_id AND e.user_id = ?
      WHERE i.allotment_id = ? AND i.project_id = ? LIMIT 1`, [uid, aid, pid])
  if (!itemRow) throw fail(404, 'Item not found.')
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [uid])
  // Reopen: back to In Progress (clears completion rows via setTaskStatus).
  await setTaskStatus({ query }, { itemId: itemRow.item_id, wid, status: 'in_progress', userId: uid })
  res.json({ ok: true })
})

// Also mark overdue tasks complete (from past allotments, item_id only)
r.post('/items/:iid/tasks/:wid/complete', requirePerm('work_allotment', 'view'), async (req, res) => {
  const uid = req.user.id
  const iid = Number(req.params.iid)
  const wid = req.params.wid
  const [itemRow] = await query(
    `SELECT i.id, i.works FROM work_allotment_items i
      JOIN work_allotment_members m ON m.item_id = i.id
      JOIN employees e ON e.id = m.employee_id AND e.user_id = ?
      WHERE i.id = ? LIMIT 1`, [uid, iid])
  if (!itemRow) throw fail(404, 'Item not found.')
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [uid])
  if (!me) throw fail(400, 'Employee record not found.')
  const task = normalizeWorks(itemRow.works).find(w => w.id === wid)
  if (!task || !assigned(task, me.id)) throw fail(404, 'This task is not given to you.')
  // Stop this task's timer if it is running (same as the today-route complete)
  const open = await query(
    `SELECT DISTINCT l.allotment_id, l.project_id FROM allot_time_logs l JOIN work_allotment_items i
        ON i.allotment_id = l.allotment_id AND i.project_id = l.project_id
      WHERE i.id = ? AND l.user_id = ? AND l.work_id = ? AND l.ended_at IS NULL`, [iid, uid, wid])
  for (const o of open) {
    await closeOpen({ query }, 'allotment_id = ? AND project_id = ? AND user_id = ? AND work_id = ?', [o.allotment_id, o.project_id, uid, wid])
    await query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, note) VALUES (?, ?, ?, ?, 'stop', 'Stopped: task completed')", [o.allotment_id, o.project_id, uid, wid])
  }
  await setTaskStatus({ query }, { itemId: iid, wid, status: 'completed', userId: uid, assignees: [me.id] })
  res.json({ ok: true })
})

// ---- Task status transitions (the testing pipeline) ----
// One endpoint, keyed by item_id + work_id so it works for today's and carried-over tasks.
//   developer (an assignee): to_testing | complete | reopen
//   testing team (is_qa):    qa_complete | qa_return (reason) | qa_close
const isQaUser = req => !!req.user?.is_qa

// Load the task, its item and effective assignees; returns null if the work_id is unknown.
async function loadTask(itemId) {
  const [item] = await query(
    `SELECT i.id AS item_id, i.allotment_id, i.project_id, i.works FROM work_allotment_items i WHERE i.id = ?`, [itemId])
  if (!item) return null
  const members = (await query('SELECT employee_id FROM work_allotment_members WHERE item_id = ?', [itemId])).map(m => m.employee_id)
  return { item, members, works: normalizeWorks(item.works) }
}

r.post('/items/:iid/tasks/:wid/status', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { action, reason } = z.object({
    action: z.enum(['to_testing', 'complete', 'reopen', 'qa_complete', 'qa_return', 'qa_close']),
    reason: z.string().trim().max(2000).optional(),
  }).parse(req.body)
  const iid = Number(req.params.iid)
  const wid = req.params.wid
  const uid = req.user.id

  const ctx = await loadTask(iid)
  if (!ctx) throw fail(404, 'Item not found.')
  const task = ctx.works.find(w => w.id === wid)
  if (!task) throw fail(404, 'Task not found.')
  const effAssignees = task.assignees && task.assignees.length ? task.assignees : ctx.members
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [uid])
  const amAssignee = me && effAssignees.includes(me.id)

  const [cur] = await query('SELECT status FROM allot_work_status WHERE item_id = ? AND work_id = ?', [iid, wid])
  const from = cur?.status || 'not_started'

  const qa = isQaUser(req)
  const devActions = ['to_testing', 'complete', 'reopen']
  if (devActions.includes(action) && !amAssignee && !perms(req).edit)
    throw fail(403, 'This task is not given to you.')
  if (action.startsWith('qa_') && !qa) throw fail(403, 'Only the testing team can do that.')

  // Stop any running/paused timer on this task across the item's allotment before the status moves.
  async function stopTimers(tx) {
    const open = await tx.query(
      `SELECT DISTINCT l.allotment_id, l.project_id, l.user_id FROM allot_time_logs l
        WHERE l.allotment_id = ? AND l.project_id = ? AND l.work_id = ? AND l.ended_at IS NULL`,
      [ctx.item.allotment_id, ctx.item.project_id, wid])
    for (const o of open) {
      await closeOpen(tx, 'allotment_id = ? AND project_id = ? AND user_id = ? AND work_id = ?', [o.allotment_id, o.project_id, o.user_id, wid])
      await tx.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, note) VALUES (?, ?, ?, ?, 'stop', 'Stopped: task status changed')", [o.allotment_id, o.project_id, o.user_id, wid])
    }
  }

  await transaction(async tx => {
    if (action === 'complete') {
      // Developer marks their own work done. This is NOT the final completion — it still
      // must go to testing. It can't be reached from testing/completed/closed.
      if (!['not_started', 'in_progress', 'returned'].includes(from)) throw fail(409, 'Only a task you are working on can be marked completed.')
      await stopTimers(tx)
      // A tester's own task is finished when they complete it — it does not go through the dev → testing pipeline.
      if (qa) await setTaskStatus(tx, { itemId: iid, wid, status: 'completed', userId: uid, tester: uid, assignees: effAssignees })
      else await setTaskStatus(tx, { itemId: iid, wid, status: 'dev_completed', userId: uid })
    } else if (action === 'to_testing') {
      // Moving to testing means the dev work is done; Mark completed first is optional.
      if (!['not_started', 'in_progress', 'returned', 'dev_completed'].includes(from)) throw fail(409, 'Only a task you are working on can be moved to testing.')
      await stopTimers(tx)
      await setTaskStatus(tx, { itemId: iid, wid, status: 'in_testing', userId: uid })
    } else if (action === 'reopen') {
      await setTaskStatus(tx, { itemId: iid, wid, status: 'in_progress', userId: uid })
    } else if (action === 'qa_complete') {
      if (from !== 'in_testing') throw fail(409, 'Only a task in testing can be marked completed by the testing team.')
      await setTaskStatus(tx, { itemId: iid, wid, status: 'completed', userId: uid, tester: uid, assignees: effAssignees })
    } else if (action === 'qa_return') {
      if (from !== 'in_testing') throw fail(409, 'Only a task in testing can be returned.')
      if (!reason) throw fail(400, 'Add a reason so the developer knows what to fix.')
      await setTaskStatus(tx, { itemId: iid, wid, status: 'returned', reason, userId: uid, tester: uid })
    } else if (action === 'qa_close') {
      if (!['in_testing', 'completed'].includes(from)) throw fail(409, 'Only a task in testing or completed can be closed.')
      await stopTimers(tx)
      await setTaskStatus(tx, { itemId: iid, wid, status: 'closed', userId: uid, tester: uid, assignees: effAssignees })
    }
  })
  // Pipeline notifications: to testing → testing team; passed / returned → the developers.
  if (action === 'to_testing') notify(await qaIds(), { title: 'Ready for testing', body: `${task.text} (from ${req.user.name})`, url: '/testing-queue' }, uid)
  else if (action === 'qa_return') notify(await userIdsOfEmployees(effAssignees), { title: 'Returned from testing', body: `"${task.text}": ${reason}`, url: '/my-tasks' }, uid)
  else if (action === 'qa_complete') notify(await userIdsOfEmployees(effAssignees), { title: 'Passed testing ✅', body: `"${task.text}" was passed by ${req.user.name}`, url: '/my-tasks' }, uid)
  res.json({ ok: true, status: from })
})

// ---- Testing team queue: tasks across all projects currently in the pipeline ----
r.get('/testing-queue', requirePerm('work_allotment', 'view'), async (req, res) => {
  if (!isQaUser(req)) throw fail(403, 'Only the testing team can see the testing queue.')
  const rows = await query(
    `SELECT s.item_id, s.work_id, s.status, s.returned_reason, s.moved_at, s.completed_at,
            i.allotment_id, i.project_id, i.works, p.name AS project_name, p.client_name,
            mu.name AS moved_by_name
       FROM allot_work_status s
       JOIN work_allotment_items i ON i.id = s.item_id
       JOIN project_master p ON p.id = i.project_id
       LEFT JOIN users mu ON mu.id = s.moved_by
      WHERE s.status IN ('in_testing', 'returned', 'completed')
      ORDER BY s.moved_at DESC`)
  // Which of these this tester has a running timer on ("testing now").
  const open = new Set((await query(
    `SELECT DISTINCT i.id AS item_id, l.work_id FROM allot_time_logs l
       JOIN work_allotment_items i ON i.allotment_id = l.allotment_id AND i.project_id = l.project_id
      WHERE l.user_id = ? AND l.work_id IS NOT NULL AND l.ended_at IS NULL`, [req.user.id]))
    .map(o => `${o.item_id}:${o.work_id}`))
  // This tester's own time on each task (all days, running piece included), and when anyone last started a timer
  // on it — a task in testing counts as "not started" until someone starts testing it after it arrived.
  const logs = await query(
    `SELECT allotment_id, project_id, work_id, MAX(started_at) AS last_start,
            SUM(IF(user_id = ?, IF(ended_at IS NULL, TIMESTAMPDIFF(SECOND, started_at, NOW()), seconds), 0)) AS s
       FROM allot_time_logs WHERE work_id IS NOT NULL GROUP BY allotment_id, project_id, work_id`, [req.user.id])
  const lg = new Map(logs.map(x => [`${x.allotment_id}:${x.project_id}:${x.work_id}`, { s: Number(x.s), last: x.last_start }]))
  const tasks = rows.map(r => {
    const w = normalizeWorks(r.works).find(x => x.id === r.work_id)
    const l = lg.get(`${r.allotment_id}:${r.project_id}:${r.work_id}`)
    const fresh = r.status === 'in_testing' && !(l?.last && l.last >= r.moved_at)
    return {
      kind: 'task', item_id: r.item_id, work_id: r.work_id, allotment_id: r.allotment_id, project_id: r.project_id,
      project_name: r.project_name, client_name: r.client_name,
      text: w?.text || '(task)', priority: w?.priority || null,
      status: fresh ? 'not_started' : r.status, seconds: l?.s || 0, returned_reason: r.returned_reason, moved_by_name: r.moved_by_name, moved_at: r.moved_at,
      testing_now: open.has(`${r.item_id}:${r.work_id}`),
    }
  }).filter(t => t.text !== '(task)' || true)
  // The tester's OWN work (self-allotted or given by a lead) sits in the same queue with just two states:
  // In Testing until they complete it, then Completed. No dev pipeline, so stored states are folded.
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [req.user.id])
  const own = me ? await query(
    `SELECT i.id AS item_id, i.allotment_id, i.project_id, i.works, p.name AS project_name, p.client_name,
            a.created_at, cu.name AS created_by_name
       FROM work_allotment_items i
       JOIN work_allotment_members m ON m.item_id = i.id AND m.employee_id = ?
       JOIN work_allotments a ON a.id = i.allotment_id
       JOIN project_master p ON p.id = i.project_id
       LEFT JOIN users cu ON cu.id = a.created_by
      ORDER BY a.created_at DESC`, [me.id]) : []
  const ownSt = new Map((own.length ? await query(
    `SELECT item_id, work_id, status, moved_at FROM allot_work_status WHERE item_id IN (${own.map(() => '?').join(',')})`,
    own.map(o => o.item_id)) : []).map(x => [`${x.item_id}:${x.work_id}`, x]))
  const seen = new Set(tasks.map(t => `${t.item_id}:${t.work_id}`))
  for (const o of own) for (const w of normalizeWorks(o.works)) {
    const key = `${o.item_id}:${w.id}`, st = ownSt.get(key), l = lg.get(`${o.allotment_id}:${o.project_id}:${w.id}`)
    if (seen.has(key) || st?.status === 'closed') continue
    tasks.push({
      kind: 'task', mine: true, item_id: o.item_id, work_id: w.id, allotment_id: o.allotment_id, project_id: o.project_id,
      project_name: o.project_name, client_name: o.client_name, text: w.text || '(task)', priority: w.priority || null,
      status: ['completed', 'dev_completed'].includes(st?.status) ? 'completed' : l?.s ? 'in_testing' : 'not_started', seconds: l?.s || 0,
      moved_by_name: o.created_by_name, moved_at: st?.moved_at || w.at || o.created_at, testing_now: false,
    })
  }
  // Timer state for rows the tester can time. shortcut: one query per row; fine for a small queue, batch it if the queue grows.
  for (const t of tasks) t.timer = ['in_testing', 'not_started'].includes(t.status) ? await allotState({ query }, t.allotment_id, t.project_id, req.user.id, t.work_id) : { state: 'idle' }
  const counts = { not_started: 0, in_testing: 0, returned: 0, completed: 0 }
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1
  res.json({ tasks, counts })
})

// ---- Project-level timer (backward compat) ----
r.post('/:aid/projects/:pid/timer', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { action } = z.object({ action: z.enum(['start', 'pause', 'resume', 'stop']) }).parse(req.body)
  const a = await myAllotted(req)
  const uid = req.user.id
  const out = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid])
    const s = await allotState(tx, a.aid, a.pid, uid)
    const open = async () => {
      if (!a.is_today) throw fail(409, 'Only today\'s allotted work can be timed.')
      // Starting this project auto-switches: stop whatever else (ticket or another task/project) is running first.
      await stopAllTimers(tx, uid, 'Stopped automatically: switched to another task')
      await tx.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, started_at) VALUES (?, ?, ?, NOW())', [a.aid, a.pid, uid])
    }
    const close = () => closeOpen(tx, 'allotment_id = ? AND project_id = ? AND user_id = ?', [a.aid, a.pid, uid])
    if (action === 'start') { if (s.state !== 'idle') throw fail(409, s.state === 'running' ? 'The timer is already running.' : 'The timer is paused. Resume it instead.'); await open() }
    else if (action === 'resume') { if (s.state !== 'paused') throw fail(409, s.state === 'running' ? 'The timer is already running.' : 'Start the timer first.'); await open() }
    else if (action === 'pause') { if (s.state !== 'running') throw fail(409, 'The timer is not running.'); await close() }
    else { if (s.state === 'idle') throw fail(409, 'The timer is not running.'); await close() }
    await tx.query('INSERT INTO allot_time_events (allotment_id, project_id, user_id, action) VALUES (?, ?, ?, ?)', [a.aid, a.pid, uid, action])
    return allotState(tx, a.aid, a.pid, uid)
  })
  res.json(out)
})

// End-of-day note
r.post('/:aid/projects/:pid/eod', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { points } = z.object({
    points: z.array(z.string().trim().max(1000)).transform(a => a.filter(Boolean))
      .refine(a => a.length > 0, 'Add at least one point.').refine(a => a.length <= 50, 'At most 50 points.'),
  }).parse(req.body)
  const a = await myAllotted(req)
  try {
    await query('INSERT INTO allot_eods (allotment_id, project_id, user_id, points) VALUES (?, ?, ?, ?)', [a.aid, a.pid, req.user.id, JSON.stringify(points)])
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw fail(409, 'The EOD for this project is already submitted. It cannot be changed.')
    throw e
  }
  res.status(201).json({ ok: true })
})

// ---- Timelines (admin view: project-level timers + ticket time) ----
async function timelines(ids, onlyUser) {
  const IN = ids.map(() => '?').join(',')
  const u = onlyUser ? ' AND user_id = ?' : ''
  const args = onlyUser ? [...ids, onlyUser] : ids
  // Ticket query repeats the id list in a dedupe sub-select, so it needs its own args.
  const ticketArgs = onlyUser ? [...ids, onlyUser, ...ids] : [...ids, ...ids]
  const [logs, last, eods, tickets, taskSecs, taskLast] = await Promise.all([
    query(`SELECT allotment_id, project_id, user_id, started_at, ended_at,
                  CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END AS seconds
             FROM allot_time_logs WHERE allotment_id IN (${IN})${u} ORDER BY started_at`, args),
    query(`SELECT ev.allotment_id, ev.project_id, ev.user_id, ev.action, ev.auto FROM allot_time_events ev
            WHERE ev.allotment_id IN (${IN})${u.replace('user_id', 'ev.user_id')}
              AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND user_id = ev.user_id)`, args),
    query(`SELECT allotment_id, project_id, user_id, points, submitted_at FROM allot_eods WHERE allotment_id IN (${IN})${u}`, args),
    query(`SELECT a.id AS allotment_id, t.project_id, l.user_id, t.id AS ticket_id, t.ticket_no, t.title, l.started_at, l.ended_at,
                  CASE WHEN l.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, l.started_at, NOW()) ELSE l.seconds END AS seconds
             FROM work_allotments a
             JOIN work_allotment_items i ON i.allotment_id = a.id
             JOIN tickets t ON t.project_id = i.project_id
             JOIN ticket_time_logs l ON l.ticket_id = t.id AND ${LOCAL('l.started_at')} = ${LOCAL('a.created_at')}
            WHERE a.id IN (${IN})${onlyUser ? ' AND l.user_id = ?' : ''}
              AND a.id = (SELECT MIN(a2.id) FROM work_allotments a2
                           JOIN work_allotment_items i2 ON i2.allotment_id = a2.id AND i2.project_id = t.project_id
                          WHERE ${LOCAL('a2.created_at')} = ${LOCAL('a.created_at')} AND a2.id IN (${IN}))
            ORDER BY l.started_at`, ticketArgs),
    // Per-task (per-work) seconds and latest state, so each work point shows its own hours.
    query(`SELECT allotment_id, project_id, user_id, work_id,
                  SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END) AS secs
             FROM allot_time_logs WHERE allotment_id IN (${IN})${u} AND work_id IS NOT NULL
            GROUP BY allotment_id, project_id, user_id, work_id`, args),
    query(`SELECT ev.allotment_id, ev.project_id, ev.user_id, ev.work_id, ev.action, ev.auto FROM allot_time_events ev
            WHERE ev.allotment_id IN (${IN})${u.replace('user_id', 'ev.user_id')} AND ev.work_id IS NOT NULL
              AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND user_id = ev.user_id AND work_id = ev.work_id)`, args),
  ])
  const k = (a, p, u) => `${a}:${p}:${u}`
  const group = (rows, f) => { const m = new Map(); for (const r of rows) { const key = k(r.allotment_id, r.project_id, r.user_id); m.set(key, [...(m.get(key) || []), f(r)]) } return m }
  const logBy = group(logs, r => ({ kind: 'project', started_at: r.started_at, ended_at: r.ended_at, seconds: Number(r.seconds) }))
  const tixBy = group(tickets, r => ({ kind: 'ticket', ticket_id: r.ticket_id, ticket_no: r.ticket_no, title: r.title, started_at: r.started_at, ended_at: r.ended_at, seconds: Number(r.seconds) }))
  const lastBy = new Map(last.map(r => [k(r.allotment_id, r.project_id, r.user_id), r]))
  const eodBy = new Map(eods.map(r => [k(r.allotment_id, r.project_id, r.user_id), r]))
  const taskSecBy = new Map() // a:p:u -> Map(work_id -> secs)
  for (const r of taskSecs) { const key = k(r.allotment_id, r.project_id, r.user_id); const m = taskSecBy.get(key) || new Map(); m.set(String(r.work_id), Number(r.secs)); taskSecBy.set(key, m) }
  const taskStateBy = new Map() // a:p:u -> Map(work_id -> {state, auto_paused})
  for (const r of taskLast) { const key = k(r.allotment_id, r.project_id, r.user_id); const m = taskStateBy.get(key) || new Map(); const st = r.action === 'stop' ? 'idle' : r.action === 'pause' ? 'paused' : 'running'; m.set(String(r.work_id), { state: st, auto_paused: st === 'paused' && !!r.auto }); taskStateBy.set(key, m) }
  return (aid, pid, uid) => {
    const key = k(aid, pid, uid)
    const ev = lastBy.get(key)
    const state = !ev || ev.action === 'stop' ? 'idle' : ev.action === 'pause' ? 'paused' : 'running'
    const project = logBy.get(key) || [], ticket = tixBy.get(key) || []
    const e = eodBy.get(key)
    let points = []
    if (e) { try { points = typeof e.points === 'string' ? JSON.parse(e.points) : e.points } catch { points = [] } }
    return {
      timer: { state, auto_paused: state === 'paused' && !!ev?.auto },
      project_seconds: project.reduce((n, x) => n + x.seconds, 0),
      ticket_seconds: ticket.reduce((n, x) => n + x.seconds, 0),
      timeline: [...project, ...ticket].sort((x, y) => String(x.started_at).localeCompare(String(y.started_at))),
      taskSeconds: taskSecBy.get(key) || new Map(),
      taskTimers: taskStateBy.get(key) || new Map(),
      eod: e ? { points, submitted_at: e.submitted_at } : null,
    }
  }
}

export default r
