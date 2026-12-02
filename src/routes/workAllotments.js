// Work Allotment: assign works on projects to employees, grouped by team.
//   view   = see the work allotted to you
//   create = assign work (and see what you assigned)
//   edit   = see, change and remove everyone's allotments
import { Router } from 'express'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { requirePerm } from '../middleware/permissions.js'
import config from '../config.js'
import { allotState, closeOpen } from '../allotTimer.js'

// Stored times are UTC; "today" and dates are the office's (India by default).
const off = config.attendance.tzOffsetMinutes
const TZ = `${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`
const LOCAL = col => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ}'))`
const TODAY = `DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '${TZ}'))`

const r = Router()

export const TEAMS = { website: 'Website Team', application: 'Application Development', both: 'Website & Application', administration: 'Administration' }

const item = z.object({
  project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }),
  employee_ids: z.array(z.coerce.number().int().positive()).min(1, 'Pick at least one employee for each project.')
    .transform(a => [...new Set(a)]),
  works: z.array(z.string().trim().max(500)).transform(a => a.filter(Boolean))
    .refine(a => a.length > 0, 'Enter at least one work for each project.').refine(a => a.length <= 50, 'At most 50 works per project.'),
})
const body = z.object({
  team: z.enum(Object.keys(TEAMS), { errorMap: () => ({ message: 'Pick a team.' }) }),
  items: z.array(item).min(1, 'Add at least one project.').max(30),
}).superRefine((v, ctx) => {
  const seen = new Set()
  v.items.forEach((it, i) => {
    if (seen.has(it.project_id)) ctx.addIssue({ code: 'custom', path: ['items', i, 'project_id'], message: 'The same project is picked twice. Put all its employees and works in one block.' })
    seen.add(it.project_id)
  })
})

const fail = (status, message) => Object.assign(new Error(message), { status })
const perms = req => req.perms.modules.work_allotment || {}

// Projects and active employees to pick from.
r.get('/options', requirePerm('work_allotment', ['create', 'edit']), async (req, res) => {
  const [projects, employees] = await Promise.all([
    query("SELECT id, name, client_name FROM project_master WHERE status = 'active' ORDER BY name"),
    query("SELECT id, name, emp_no, photo FROM employees WHERE status NOT IN ('resigned','terminated') ORDER BY name"),
  ])
  res.json({ teams: TEAMS, projects, employees })
})

// List. Everyone sees work allotted to them; creators also see what they assigned; editors see all.
// scope=mine limits to the signed-in user's own work even for editors.
// Only admins see other people's data (owner's rule, 2026-12-01).
const isAdmin = req => req.user?.role === 'admin'
r.get('/', requirePerm('work_allotment', 'view'), async (req, res) => {
  const p = perms(req)
  const [me] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [req.user.id])
  const myEmp = me?.id || 0
  const mine = req.query.scope === 'mine' || !isAdmin(req)

  const where = [], params = []
  if (mine) {
    where.push('EXISTS (SELECT 1 FROM work_allotment_items i2 JOIN work_allotment_members m2 ON m2.item_id = i2.id WHERE i2.allotment_id = a.id AND m2.employee_id = ?)')
    params.push(myEmp)
  } else if (!p.edit) {
    where.push('(a.created_by = ? OR EXISTS (SELECT 1 FROM work_allotment_items i2 JOIN work_allotment_members m2 ON m2.item_id = i2.id WHERE i2.allotment_id = a.id AND m2.employee_id = ?))')
    params.push(req.user.id, myEmp)
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '')) { where.push(`${LOCAL('a.created_at')} = ?`); params.push(req.query.date) }
  if (TEAMS[req.query.team]) { where.push('a.team = ?'); params.push(req.query.team) }

  const allotments = await query(
    `SELECT a.id, a.team, a.self_allotted, a.created_by, a.created_at, a.updated_at, u.name AS created_by_name, ${LOCAL('a.created_at')} = ${TODAY} AS is_today
       FROM work_allotments a LEFT JOIN users u ON u.id = a.created_by
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY a.created_at DESC, a.id DESC`, params)
  if (!allotments.length) return res.json({ teams: TEAMS, allotments: [] })

  const ids = allotments.map(a => a.id)
  const items = await query(
    `SELECT i.id, i.allotment_id, i.project_id, i.works, p.name AS project_name, p.client_name
       FROM work_allotment_items i JOIN project_master p ON p.id = i.project_id
      WHERE i.allotment_id IN (${ids.map(() => '?').join(',')}) ORDER BY i.id`, ids)
  const members = items.length ? await query(
    `SELECT m.item_id, e.id, e.user_id, e.name, e.emp_no, e.photo FROM work_allotment_members m JOIN employees e ON e.id = m.employee_id
      WHERE m.item_id IN (${items.map(() => '?').join(',')}) ORDER BY e.name`, items.map(i => i.id)) : []

  const memBy = new Map()
  for (const m of members) memBy.set(m.item_id, [...(memBy.get(m.item_id) || []), { id: m.id, user_id: m.user_id, name: m.name, emp_no: m.emp_no, photo: m.photo }])
  const itemBy = new Map()
  for (const i of items) {
    let works = []
    try { works = JSON.parse(i.works) } catch { works = [i.works] }
    itemBy.set(i.allotment_id, [...(itemBy.get(i.allotment_id) || []), {
      id: i.id, project_id: i.project_id, project_name: i.project_name, client_name: i.client_name, works, employees: memBy.get(i.id) || [],
    }])
  }
  // "My work" (every non-admin): only my own projects in each allotment, and only me on them.
  // A trimmed allotment can't be edited from here, or saving would drop everyone else's part.
  const own = list => list
    .filter(i => i.employees.some(e => e.id === myEmp))
    .map(i => ({ ...i, employees: i.employees.filter(e => e.id === myEmp) }))
  const tl = await timelines(ids, mine ? req.user.id : null)
  const withWork = (a, list) => list.map(i => ({ ...i, employees: i.employees.map(e => ({ ...e, ...tl(a.id, i.project_id, e.user_id) })) }))
  res.json({
    teams: TEAMS,
    allotments: allotments.map(a => ({
      ...a, items: withWork(a, mine ? own(itemBy.get(a.id) || []) : itemBy.get(a.id) || []),
      is_today: !!a.is_today,
      can_edit: !mine && !!a.is_today && (!!p.edit || (!!p.create && a.created_by === req.user.id)),
    })).filter(a => a.items.length),
  })
})

async function save(tx, allotmentId, b) {
  const pids = b.items.map(i => i.project_id)
  const found = await tx.query(`SELECT id FROM project_master WHERE id IN (${pids.map(() => '?').join(',')})`, pids)
  if (found.length !== new Set(pids).size) throw fail(400, 'One of the projects no longer exists.')
  const eids = [...new Set(b.items.flatMap(i => i.employee_ids))]
  const emps = await tx.query(`SELECT id FROM employees WHERE id IN (${eids.map(() => '?').join(',')})`, eids)
  if (emps.length !== eids.length) throw fail(400, 'One of the employees no longer exists.')

  await tx.query('DELETE FROM work_allotment_items WHERE allotment_id = ?', [allotmentId]) // members go with them (cascade)
  for (const it of b.items) {
    const { insertId } = await tx.query('INSERT INTO work_allotment_items (allotment_id, project_id, works) VALUES (?, ?, ?)',
      [allotmentId, it.project_id, JSON.stringify(it.works)])
    for (const e of it.employee_ids) await tx.query('INSERT INTO work_allotment_members (item_id, employee_id) VALUES (?, ?)', [insertId, e])
  }
  await stopRemoved(tx, allotmentId)
}

// Anyone no longer on a project of this allotment: stop their timer there (time so far is kept).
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

r.post('/', requirePerm('work_allotment', 'create'), async (req, res) => {
  const b = body.parse(req.body)
  const id = await transaction(async tx => {
    const { insertId } = await tx.query('INSERT INTO work_allotments (team, created_by) VALUES (?, ?)', [b.team, req.user.id])
    await save(tx, insertId, b)
    return insertId
  })
  res.status(201).json({ id })
})

// ---------- Allot yourself ----------
// Anyone with Work Allotment view can allot work to themselves for today, on projects assigned to them
// (Projects → assign employees). The team comes from their role.
async function myself(req) {
  const [e] = await query('SELECT e.id, r.team FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.user_id = ? LIMIT 1', [req.user.id])
  if (!e) throw fail(400, 'Your login is not linked to an employee record.')
  return e
}
const MY_PROJECTS = `SELECT p.id, p.name, p.client_name FROM project_master p JOIN project_master_members pm ON pm.project_id = p.id
  WHERE pm.employee_id = ? AND p.status = 'active' ORDER BY p.name`

r.get('/self/options', requirePerm('work_allotment', 'view'), async (req, res) => {
  const me = await myself(req)
  res.json({ team: me.team, team_label: TEAMS[me.team] || null, projects: await query(MY_PROJECTS, [me.id]) })
})

const selfBody = z.object({
  items: z.array(z.object({
    project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }),
    works: item.shape.works,
  })).min(1, 'Add at least one project.').max(30),
})
r.post('/self', requirePerm('work_allotment', 'view'), async (req, res) => {
  const b = selfBody.parse(req.body)
  const me = await myself(req)
  const allowed = new Set((await query(MY_PROJECTS, [me.id])).map(p => p.id))
  if (b.items.some(i => !allowed.has(i.project_id))) throw fail(403, 'You can allot yourself only projects assigned to you.')
  if (new Set(b.items.map(i => i.project_id)).size !== b.items.length) throw fail(400, 'The same project is picked twice. Put all its works in one block.')
  const [has] = await query(`SELECT 1 FROM work_allotments a JOIN work_allotment_items i ON i.allotment_id = a.id JOIN work_allotment_members m ON m.item_id = i.id
    WHERE m.employee_id = ? AND ${LOCAL('a.created_at')} = ${TODAY} LIMIT 1`, [me.id])
  if (has) throw fail(409, 'You already have work allotted for today.')
  const id = await transaction(async tx => {
    const { insertId } = await tx.query('INSERT INTO work_allotments (team, created_by, self_allotted) VALUES (?, ?, 1)', [me.team, req.user.id])
    await save(tx, insertId, { items: b.items.map(i => ({ ...i, employee_ids: [me.id] })) })
    return insertId
  })
  res.status(201).json({ id })
})

// Change: editors any; creators their own. Only today's allotments; past days are locked.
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
  await transaction(async tx => {
    await tx.query('UPDATE work_allotments SET team = ? WHERE id = ?', [b.team, a.id])
    await save(tx, a.id, b)
  })
  res.json({ ok: true })
})

r.delete('/:id', requirePerm('work_allotment', ['create', 'edit']), async (req, res) => {
  const a = await assertCanChange(req, req.params.id)
  await query('DELETE FROM work_allotments WHERE id = ?', [a.id])
  res.json({ ok: true })
})

// ---------- Project timer, timelines and EOD ----------
// One timer per person per allotted project. Ticket time on the same project, the same day, joins the timeline.

async function timelines(ids, onlyUser) {
  const IN = ids.map(() => '?').join(',')
  const u = onlyUser ? ' AND user_id = ?' : ''
  const args = onlyUser ? [...ids, onlyUser] : ids
  const [logs, last, eods, tickets] = await Promise.all([
    query(`SELECT allotment_id, project_id, user_id, started_at, ended_at,
                  CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END AS seconds
             FROM allot_time_logs WHERE allotment_id IN (${IN})${u} ORDER BY started_at`, args),
    query(`SELECT ev.allotment_id, ev.project_id, ev.user_id, ev.action, ev.auto FROM allot_time_events ev
            WHERE ev.allotment_id IN (${IN})${u.replace('user_id', 'ev.user_id')}
              AND ev.id = (SELECT MAX(id) FROM allot_time_events WHERE allotment_id = ev.allotment_id AND project_id = ev.project_id AND user_id = ev.user_id)`, args),
    query(`SELECT allotment_id, project_id, user_id, points, submitted_at FROM allot_eods WHERE allotment_id IN (${IN})${u}`, args),
    // ticket work on the same project, on the allotment's office day
    query(`SELECT a.id AS allotment_id, t.project_id, l.user_id, t.id AS ticket_id, t.ticket_no, t.title, l.started_at, l.ended_at,
                  CASE WHEN l.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, l.started_at, NOW()) ELSE l.seconds END AS seconds
             FROM work_allotments a
             JOIN work_allotment_items i ON i.allotment_id = a.id
             JOIN tickets t ON t.project_id = i.project_id
             JOIN ticket_time_logs l ON l.ticket_id = t.id AND ${LOCAL('l.started_at')} = ${LOCAL('a.created_at')}
            WHERE a.id IN (${IN})${onlyUser ? ' AND l.user_id = ?' : ''} ORDER BY l.started_at`, args),
  ])
  const k = (a, p, u) => `${a}:${p}:${u}`
  const group = (rows, f) => { const m = new Map(); for (const r of rows) { const key = k(r.allotment_id, r.project_id, r.user_id); m.set(key, [...(m.get(key) || []), f(r)]) } return m }
  const logBy = group(logs, r => ({ kind: 'project', started_at: r.started_at, ended_at: r.ended_at, seconds: Number(r.seconds) }))
  const tixBy = group(tickets, r => ({ kind: 'ticket', ticket_id: r.ticket_id, ticket_no: r.ticket_no, title: r.title, started_at: r.started_at, ended_at: r.ended_at, seconds: Number(r.seconds) }))
  const lastBy = new Map(last.map(r => [k(r.allotment_id, r.project_id, r.user_id), r]))
  const eodBy = new Map(eods.map(r => [k(r.allotment_id, r.project_id, r.user_id), r]))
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
      eod: e ? { points, submitted_at: e.submitted_at } : null,
    }
  }
}

// Is the signed-in person on this allotted project? Returns the allotment (with is_today) or fails.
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

r.post('/:aid/projects/:pid/timer', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { action } = z.object({ action: z.enum(['start', 'pause', 'resume', 'stop']) }).parse(req.body)
  const a = await myAllotted(req)
  const uid = req.user.id
  const out = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid]) // one click at a time per person
    const s = await allotState(tx, a.aid, a.pid, uid)
    const open = async () => {
      if (!a.is_today) throw fail(409, 'Only today\'s allotted work can be timed.')
      const [eod] = await tx.query('SELECT 1 FROM allot_eods WHERE allotment_id = ? AND project_id = ? AND user_id = ?', [a.aid, a.pid, uid])
      if (eod) throw fail(409, 'Your EOD for this project is submitted, so the task is closed for today.')
      const [tix] = await tx.query('SELECT t.ticket_no FROM ticket_time_logs l JOIN tickets t ON t.id = l.ticket_id WHERE l.user_id = ? AND l.ended_at IS NULL LIMIT 1', [uid])
      if (tix) throw fail(409, `Your ticket timer is running on ${tix.ticket_no}. Pause or stop it first; this project resumes by itself when you do.`)
      const [other] = await tx.query(
        `SELECT p.name FROM allot_time_logs l JOIN project_master p ON p.id = l.project_id
          WHERE l.user_id = ? AND l.ended_at IS NULL AND NOT (l.allotment_id = ? AND l.project_id = ?) LIMIT 1`, [uid, a.aid, a.pid])
      if (other) throw fail(409, `Your timer is running on ${other.name}. Pause or stop it first.`)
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

// End-of-day note for one allotted project. Once submitted it cannot be changed.
r.post('/:aid/projects/:pid/eod', requirePerm('work_allotment', 'view'), async (req, res) => {
  const { points } = z.object({
    points: z.array(z.string().trim().max(1000)).transform(a => a.filter(Boolean))
      .refine(a => a.length > 0, 'Add at least one point.').refine(a => a.length <= 50, 'At most 50 points.'),
  }).parse(req.body)
  const a = await myAllotted(req)
  try {
    // Submitting the EOD closes the task: a running or paused timer stops (time kept).
    const s = await allotState({ query }, a.aid, a.pid, req.user.id)
    if (s.state !== 'idle') {
      await closeOpen({ query }, 'allotment_id = ? AND project_id = ? AND user_id = ?', [a.aid, a.pid, req.user.id])
      await query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, action, note) VALUES (?, ?, ?, 'stop', 'Stopped automatically: EOD submitted')", [a.aid, a.pid, req.user.id])
    }
    await query('INSERT INTO allot_eods (allotment_id, project_id, user_id, points) VALUES (?, ?, ?, ?)', [a.aid, a.pid, req.user.id, JSON.stringify(points)])
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw fail(409, 'The EOD for this project is already submitted. It cannot be changed.')
    throw e
  }
  res.status(201).json({ ok: true })
})

export default r
