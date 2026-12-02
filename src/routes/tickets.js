// Ticketing System. Tickets per project (numbered <PREFIX>-1, -2 …), attachments, comments,
// a start / pause / resume / stop timer per user, and a full history.
//   view   = see tickets, log time, comment
//   create = raise tickets, add attachments
//   edit   = edit any ticket, change status, delete. Assignees may also change status.
import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { query, transaction } from '../db.js'
import { requirePerm } from '../middleware/permissions.js'
import config from '../config.js'
import { officeToday } from '../officeTime.js'
import { pauseForTicket, resumeAfterTicket } from '../allotTimer.js'
import { transcribe } from '../speech.js'

const r = Router()

export const TYPES = ['bug', 'change', 'feature', 'improvement', 'task']
export const PRIORITIES = ['low', 'medium', 'high', 'critical']
export const STATUSES = ['open', 'in_progress', 'in_testing', 'completed', 'closed']
export const REPORTERS = ['client', 'internal_testing', 'internal_team']
const LABEL = { open: 'Open', in_progress: 'In Progress', in_testing: 'In Testing', completed: 'Completed', closed: 'Closed' }
const DONE = "('completed','closed')"

const fail = (status, message) => Object.assign(new Error(message), { status })
const perms = req => req.perms.modules.tickets || {}
const inList = (ids, col = 'id') => `${col} IN (${ids.map(() => '?').join(',')})`

// ---------- attachments ----------
const DIR = path.resolve(config.uploadDir, '..', 'private_uploads', 'tickets')
fs.mkdirSync(DIR, { recursive: true })
const MAX_FILES = 10, MAX_MB = 2
const ALLOWED = /^(image\/(png|jpe?g|webp|gif|heic|heif)|application\/pdf|application\/vnd\.ms-excel|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|text\/csv)$/
const upload = multer({
  storage: multer.diskStorage({
    destination: DIR,
    filename: (req, f, cb) => cb(null, `tk_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${path.extname(f.originalname).toLowerCase().slice(0, 10)}`),
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: MAX_FILES },
  fileFilter: (req, f, cb) => ALLOWED.test(f.mimetype) ? cb(null, true) : cb(fail(400, `“${f.originalname}” is not an image, PDF or Excel file.`)),
})
const receive = (req, res, next) => upload.array('files', MAX_FILES)(req, res, err => {
  if (!err) return next()
  next(fail(400, err.code === 'LIMIT_FILE_SIZE' ? `Each file must be ${MAX_MB} MB or smaller.`
    : ['LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE'].includes(err.code) ? `You can attach up to ${MAX_FILES} files at a time.` : err.message))
})
const dropFiles = files => (files || []).forEach(f => fs.rm(f.path, { force: true }, () => {}))
const isUrl = v => { try { return ['http:', 'https:'].includes(new URL(v).protocol) } catch { return false } }
// links arrive as a JSON string in multipart forms
const linksField = z.preprocess(v => {
  if (Array.isArray(v)) return v
  if (typeof v === 'string' && v.trim()) { try { return JSON.parse(v) } catch { return [v] } }
  return []
}, z.array(z.string().trim().max(1000)).max(20, 'At most 20 links.').transform(a => a.filter(Boolean))
  .refine(a => a.every(isUrl), 'Each link must be a full address starting with https://'))

async function addAttachments(tx, ticketId, userId, files, links) {
  for (const f of files || []) {
    await tx.query('INSERT INTO ticket_attachments (ticket_id, kind, stored_name, original_name, mime_type, size_bytes, uploaded_by) VALUES (?, "file", ?, ?, ?, ?, ?)',
      [ticketId, f.filename, f.originalname.slice(0, 255), f.mimetype, f.size, userId])
  }
  for (const u of links || []) await tx.query('INSERT INTO ticket_attachments (ticket_id, kind, url, uploaded_by) VALUES (?, "link", ?, ?)', [ticketId, u, userId])
}

const log = (db, ticketId, userId, action, detail = null) =>
  db.query('INSERT INTO ticket_activity (ticket_id, user_id, action, detail) VALUES (?, ?, ?, ?)', [ticketId, userId, action, detail ? String(detail).slice(0, 500) : null])

// "Travel Management App" -> "TMA", "Ramco" -> "RAMC"
export function prefixFor(name) {
  const words = (name.match(/[A-Za-z0-9]+/g) || ['TK'])
  const p = words.length >= 2 ? words.map(w => w[0]).join('').slice(0, 5) : words[0].slice(0, 4)
  return p.toUpperCase() || 'TK'
}

// ---------- body schemas ----------
const ids = z.preprocess(v => (typeof v === 'string' ? (v ? (v.startsWith('[') ? JSON.parse(v) : v.split(',')) : []) : v ?? []),
  z.array(z.coerce.number().int().positive()).max(50).transform(a => [...new Set(a)]))
const opt = max => z.preprocess(v => (v === '' || v == null ? null : v), z.string().trim().max(max).nullable())
const fields = {
  title: z.string().trim().min(1, 'Issue title is required.').max(200),
  description: opt(5000),
  type: z.enum(TYPES, { errorMap: () => ({ message: 'Pick a type.' }) }),
  priority: z.enum(PRIORITIES, { errorMap: () => ({ message: 'Pick a priority.' }) }),
  reported_by: z.enum(REPORTERS, { errorMap: () => ({ message: 'Pick who reported it.' }) }),
  reporter_name: opt(160),
  due_date: z.preprocess(v => (v === '' || v == null ? null : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.').nullable()),
  assignee_ids: ids,
}
const createBody = z.object({ project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }), ...fields, links: linksField })
const editBody = z.object(fields)

// ---------- helpers ----------
// Without edit access, people only see tickets assigned to them or raised by them.
// Only admins see other people's data (owner's rule, 2026-12-01).
const MINE_SQL = '(EXISTS (SELECT 1 FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id WHERE a.ticket_id = t.id AND e.user_id = ?))'
// Clients see every ticket on their own projects (and nothing else).
const isClient = req => req.user?.role === 'client'
// ...and only the tickets clients raised (internal ones stay internal).
const CLIENT_SQL = "(t.source = 'client' AND t.project_id IN (SELECT project_id FROM project_clients WHERE user_id = ?))"
const isAdmin = req => req.user?.role === 'admin'
const scopeSql = req => (isClient(req) ? CLIENT_SQL : MINE_SQL)
const noClient = req => { if (isClient(req)) throw fail(403, 'This is not available for client logins.') }
const prefixOf = p => p.ticket_prefix || prefixFor(p.name)
async function getTicket(id, req) {
  const [t] = await query('SELECT * FROM tickets WHERE id = ?', [id])
  if (!t) throw fail(404, 'Ticket not found.')
  if (req && !isAdmin(req)) {
    const [ok] = await query(`SELECT 1 FROM tickets t WHERE t.id = ? AND ${scopeSql(req)}`, [t.id, req.user.id])
    if (!ok) throw fail(404, 'Ticket not found.')
  }
  return t
}
async function myEmployeeId(userId) {
  const [e] = await query('SELECT id FROM employees WHERE user_id = ? LIMIT 1', [userId])
  return e?.id || 0
}
async function isAssignee(ticketId, userId) {
  const [x] = await query('SELECT 1 FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id WHERE a.ticket_id = ? AND e.user_id = ?', [ticketId, userId])
  return !!x
}
// Stop these people's timers on a ticket (time kept), then resume a project timer the ticket had paused.
async function stopTimersFor(tx, ticketId, ticketNo, userIds, note) {
  for (const uid of userIds) {
    const s = await timerState(tx, ticketId, uid)
    if (s.state === 'idle') continue
    await tx.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ticket_id = ? AND user_id = ? AND ended_at IS NULL', [ticketId, uid])
    await tx.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'stop', ?)", [ticketId, uid, note])
    await resumeAfterTicket(tx, uid, ticketNo, 'stopped')
  }
}

async function setAssignees(tx, ticketId, empIds) {
  if (empIds.length) {
    const found = await tx.query(`SELECT id FROM employees WHERE ${inList(empIds)}`, empIds)
    if (found.length !== empIds.length) throw fail(400, 'One of the assignees no longer exists.')
  }
  await tx.query('DELETE FROM ticket_assignees WHERE ticket_id = ?', [ticketId])
  for (const e of empIds) await tx.query('INSERT INTO ticket_assignees (ticket_id, employee_id) VALUES (?, ?)', [ticketId, e])
  const removed = await tx.query(
    `SELECT DISTINCT ev.user_id FROM ticket_time_events ev JOIN users u ON u.id = ev.user_id AND u.role <> 'admin'
      WHERE ev.ticket_id = ? AND NOT EXISTS (SELECT 1 FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id WHERE a.ticket_id = ev.ticket_id AND e.user_id = ev.user_id)`, [ticketId])
  if (removed.length) {
    const [t] = await tx.query('SELECT ticket_no FROM tickets WHERE id = ?', [ticketId])
    await stopTimersFor(tx, ticketId, t?.ticket_no, removed.map(r => r.user_id), 'Stopped automatically: no longer assigned')
  }
}

// Timer state for one user on one ticket: running (open segment), paused (last event pause) or idle.
async function timerState(db, ticketId, userId) {
  const [open] = await db.query(
    'SELECT id, TIMESTAMPDIFF(SECOND, started_at, NOW()) AS running_for FROM ticket_time_logs WHERE ticket_id = ? AND user_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', [ticketId, userId])
  const [last] = await db.query("SELECT action FROM ticket_time_events WHERE ticket_id = ? AND user_id = ? AND action <> 'manual' ORDER BY id DESC LIMIT 1", [ticketId, userId])
  // Time of the current work session (since the last start), so the clock carries on after pause / resume.
  const [st] = await db.query("SELECT MAX(at) AS at FROM ticket_time_events WHERE ticket_id = ? AND user_id = ? AND action = 'start'", [ticketId, userId])
  const [sess] = st?.at ? await db.query(
    `SELECT COALESCE(SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END), 0) AS s
       FROM ticket_time_logs WHERE ticket_id = ? AND user_id = ? AND source = 'timer' AND started_at >= ? - INTERVAL 1 SECOND`, [ticketId, userId, st.at]) : [{ s: 0 }]
  const state = open ? 'running' : last?.action === 'pause' ? 'paused' : 'idle'
  return { state, session_seconds: state === 'idle' ? 0 : Number(sess.s), running_for: open ? Number(open.running_for) : 0 }
}

// ---------- routes ----------

// Pick lists.
// Voice to text for the Details field (browsers without built-in speech recognition send a recording).
const voice = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } })
r.post('/voice', requirePerm('tickets', ['view', 'create']), (req, res, next) => voice.single('audio')(req, res, err =>
  next(err ? fail(400, err.code === 'LIMIT_FILE_SIZE' ? 'The recording is too long. Keep it under 2 minutes.' : err.message) : undefined)), async (req, res) => {
  if (!req.file?.size) throw fail(400, 'No recording received.')
  try { res.json({ text: await transcribe(req.file.buffer) }) }
  catch (e) { if (e.status) throw e; console.error('voice', e); throw fail(503, 'Voice typing is not available right now. Please type the details instead.') }
})

r.get('/options', requirePerm('tickets', 'view'), async (req, res) => {
  if (isClient(req)) {
    const projects = await query("SELECT p.id, p.name, p.ticket_prefix, p.client_name, p.status FROM project_master p JOIN project_clients pc ON pc.project_id = p.id AND pc.user_id = ? ORDER BY p.name", [req.user.id])
    return res.json({ client: true, projects: projects.map(p => ({ ...p, prefix: prefixOf(p) })), employees: [], types: TYPES, priorities: PRIORITIES, statuses: STATUSES, reporters: REPORTERS })
  }
  const [projects, employees] = await Promise.all([
    query("SELECT id, name, ticket_prefix, client_name, status FROM project_master ORDER BY status = 'active' DESC, name"),
    query("SELECT e.id, e.name, e.emp_no, e.photo, r.name AS role_name FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.status NOT IN ('resigned','terminated') ORDER BY e.name"),
  ])
  res.json({ projects: projects.map(p => ({ ...p, prefix: prefixOf(p) })), employees, types: TYPES, priorities: PRIORITIES, statuses: STATUSES, reporters: REPORTERS })
})

// The signed-in user's running / paused timers (shown again after signing back in).
r.get('/timers/mine', requirePerm('tickets', 'view'), async (req, res) => {
  if (isClient(req)) return res.json({ timers: [] })
  const rows = await query(
    `SELECT DISTINCT t.id, t.ticket_no, t.title FROM ticket_time_events ev JOIN tickets t ON t.id = ev.ticket_id
      WHERE ev.user_id = ? AND ev.id = (SELECT MAX(id) FROM ticket_time_events WHERE ticket_id = ev.ticket_id AND user_id = ev.user_id AND action <> 'manual')
        AND ev.action IN ('start','resume','pause')`, [req.user.id])
  const out = []
  for (const t of rows) out.push({ ...t, ...(await timerState({ query }, t.id, req.user.id)) })
  res.json({ timers: out })
})

// List with counts per status. Filters: project_id, type, status, priority, q, mine=1; sort=desc|asc.
r.get('/', requirePerm('tickets', 'view'), async (req, res) => {
  const where = [], params = []
  const q = req.query
  if (Number(q.project_id)) { where.push('t.project_id = ?'); params.push(Number(q.project_id)) }
  if (TYPES.includes(q.type)) { where.push('t.type = ?'); params.push(q.type) }
  // Due filter: overdue = past its due date and not completed (office today); nodue = no due date set.
  if (q.due === 'overdue') { where.push(`t.due_date < ? AND t.status NOT IN ${DONE}`); params.push(officeToday()) }
  if (q.due === 'nodue') where.push('t.due_date IS NULL')
  // Raised by: client | internal (admins filter; clients only ever see their own).
  if (['client', 'internal'].includes(q.source) && !isClient(req)) { where.push('t.source = ?'); params.push(q.source) }
  if (PRIORITIES.includes(q.priority)) { where.push('t.priority = ?'); params.push(q.priority) }
  if (q.q?.trim()) { where.push('(t.ticket_no LIKE ? OR t.title LIKE ?)'); params.push(`%${q.q.trim()}%`, `%${q.q.trim()}%`) }
  if (q.mine === '1' || !isAdmin(req)) {
    where.push(scopeSql(req))
    params.push(req.user.id)
  }
  const base = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const countRows = await query(`SELECT t.status, COUNT(*) AS n FROM tickets t ${base} GROUP BY t.status`, params)
  const counts = Object.fromEntries(STATUSES.map(s => [s, 0]))
  for (const c of countRows) counts[c.status] = Number(c.n)

  const w2 = [...where], p2 = [...params]
  // Clients see In Progress and In Testing as one "In Progress".
  if (isClient(req) && q.status === 'in_progress') w2.push("t.status IN ('in_progress','in_testing')")
  else if (STATUSES.includes(q.status)) { w2.push('t.status = ?'); p2.push(q.status) }
  const rows = await query(
    `SELECT t.id, t.ticket_no, t.source, t.title, t.type, t.priority, t.status, t.reported_by, t.due_date, t.created_at, t.updated_at, t.created_by,
            p.name AS project_name,
            (SELECT COALESCE(SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END), 0) FROM ticket_time_logs WHERE ticket_id = t.id) AS seconds,
            (SELECT COUNT(*) FROM ticket_comments WHERE ticket_id = t.id) AS comments,
            (SELECT COUNT(*) FROM ticket_attachments WHERE ticket_id = t.id) AS attachments,
            (SELECT COUNT(*) FROM ticket_time_logs WHERE ticket_id = t.id AND ended_at IS NULL) AS running_timers
       FROM tickets t JOIN project_master p ON p.id = t.project_id
       ${w2.length ? `WHERE ${w2.join(' AND ')}` : ''}
      ORDER BY t.created_at ${q.sort === 'asc' ? 'ASC' : 'DESC'}, t.id ${q.sort === 'asc' ? 'ASC' : 'DESC'}`, p2)
  const tids = rows.map(t => t.id)
  const asg = tids.length ? await query(
    `SELECT a.ticket_id, e.id, e.name, e.photo, e.user_id FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id WHERE ${inList(tids, 'a.ticket_id')} ORDER BY e.name`, tids) : []
  const by = new Map()
  for (const a of asg) by.set(a.ticket_id, [...(by.get(a.ticket_id) || []), { id: a.id, name: a.name, photo: a.photo, user_id: a.user_id }])
  // is_mine: raised by or assigned to the signed-in user (they may drag it on the board).
  res.json({ counts, total: Object.values(counts).reduce((a, b) => a + b, 0), tickets: rows.map(t => {
    const assignees = by.get(t.id) || []
    return { ...t, seconds: Number(t.seconds), running_timers: Number(t.running_timers), assignees, is_mine: t.created_by === req.user.id || assignees.some(a => a.user_id === req.user.id) }
  }) })
})

// Raise a ticket (multipart: fields, files[], links JSON).
r.post('/', requirePerm('tickets', 'create'), receive, async (req, res) => {
  try {
    const b = createBody.parse(isClient(req)
      // Clients give project, issue, description, type (and files). The rest is filled in for them.
      ? { ...req.body, priority: 'medium', reported_by: 'client', reporter_name: req.user.name, due_date: null, assignee_ids: [] }
      : req.body)
    const out = await transaction(async tx => {
      const [p] = await tx.query('SELECT id, name, ticket_prefix FROM project_master WHERE id = ? FOR UPDATE', [b.project_id])
      if (!p) throw fail(400, 'That project no longer exists.')
      if (isClient(req)) {
        const [own] = await tx.query('SELECT 1 FROM project_clients WHERE project_id = ? AND user_id = ?', [p.id, req.user.id])
        if (!own) throw fail(403, 'You can raise tickets only on your own projects.')
      }
      // Client and internal tickets are numbered separately: ABBR-C-1, ABBR-C-2 … / ABBR-IMG-1, ABBR-IMG-2 …
      const source = isClient(req) ? 'client' : 'internal'
      const [m] = await tx.query('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM tickets WHERE project_id = ? AND source = ?', [p.id, source])
      const seq = Number(m.next)
      const mid = source === 'client' ? 'C' : 'IMG'
      let ticketNo = `${prefixOf(p)}-${mid}-${seq}`
      const [clash] = await tx.query('SELECT id FROM tickets WHERE ticket_no = ?', [ticketNo])
      if (clash) ticketNo = `${prefixOf(p)}${p.id}-${mid}-${seq}` // two projects with the same initials
      const { insertId } = await tx.query(
        `INSERT INTO tickets (project_id, seq, source, ticket_no, title, description, type, priority, reported_by, reporter_name, due_date, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [p.id, seq, source, ticketNo, b.title, b.description, b.type, b.priority, b.reported_by, b.reporter_name, b.due_date, req.user.id])
      await setAssignees(tx, insertId, b.assignee_ids)
      await addAttachments(tx, insertId, req.user.id, req.files, b.links)
      await log(tx, insertId, req.user.id, 'created', ticketNo)
      return { id: insertId, ticket_no: ticketNo }
    })
    res.status(201).json(out)
  } catch (e) { dropFiles(req.files); throw e }
})

// Full detail.
r.get('/:id', requirePerm('tickets', 'view'), async (req, res) => {
  const t = await getTicket(req.params.id, req)
  const id = t.id
  const [[proj], assignees, attachments, comments, logs, events, activity, [creator]] = await Promise.all([
    query('SELECT name, client_name FROM project_master WHERE id = ?', [t.project_id]),
    query('SELECT e.id, e.name, e.emp_no, e.photo, e.user_id, r.name AS role_name FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id LEFT JOIN roles r ON r.id = e.role_id WHERE a.ticket_id = ? ORDER BY e.name', [id]),
    query('SELECT a.id, a.kind, a.original_name, a.mime_type, a.size_bytes, a.url, a.created_at, u.name AS uploaded_by_name FROM ticket_attachments a LEFT JOIN users u ON u.id = a.uploaded_by WHERE a.ticket_id = ? ORDER BY a.id', [id]),
    query(`SELECT c.id, c.body, c.source, c.created_at, c.user_id, u.name AS user_name, e.photo, r.name AS role_name
             FROM ticket_comments c JOIN users u ON u.id = c.user_id LEFT JOIN employees e ON e.user_id = c.user_id LEFT JOIN roles r ON r.id = e.role_id
            WHERE c.ticket_id = ? ORDER BY c.id`, [id]),
    query(`SELECT l.id, l.user_id, l.started_at, l.ended_at, l.source, l.note,
                  CASE WHEN l.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, l.started_at, NOW()) ELSE l.seconds END AS seconds,
                  u.name AS user_name, e.photo, r.name AS role_name
             FROM ticket_time_logs l JOIN users u ON u.id = l.user_id LEFT JOIN employees e ON e.user_id = l.user_id LEFT JOIN roles r ON r.id = e.role_id
            WHERE l.ticket_id = ? ORDER BY l.started_at DESC, l.id DESC`, [id]),
    query(`SELECT ev.id, ev.user_id, ev.action, ev.at, ev.note, u.name AS user_name FROM ticket_time_events ev JOIN users u ON u.id = ev.user_id
            WHERE ev.ticket_id = ? ORDER BY ev.id`, [id]),
    query('SELECT a.id, a.action, a.detail, a.at, u.name AS user_name FROM ticket_activity a LEFT JOIN users u ON u.id = a.user_id WHERE a.ticket_id = ? ORDER BY a.id', [id]),
    query('SELECT name FROM users WHERE id = ?', [t.created_by]),
  ])
  // Per-user totals.
  const per = new Map()
  for (const l of logs) {
    const x = per.get(l.user_id) || { user_id: l.user_id, user_name: l.user_name, photo: l.photo, role_name: l.role_name, seconds: 0, sessions: 0, starts: 0, pauses: 0, resumes: 0, stops: 0 }
    x.seconds += Number(l.seconds); x.sessions++
    per.set(l.user_id, x)
  }
  for (const ev of events) {
    const x = per.get(ev.user_id)
    if (x && ev.action !== 'manual') x[`${ev.action}s`]++
  }
  const p = perms(req)
  const assignee = assignees.some(a => a.user_id === req.user.id)
  if (isClient(req)) {
    return res.json({
      ticket: { ...t, project_name: proj?.name, client_name: proj?.client_name, created_by_name: creator?.name || null },
      client: true, assignees: [], attachments, comments: comments.filter(c => c.source !== 'time_note'),
      time_logs: [], time_events: [], per_user: [], total_seconds: 0,
      activity: activity.filter(a => ['created', 'status', 'attached'].includes(a.action)),
      my_timer: { state: 'idle', session_seconds: 0, running_for: 0 },
      can: { edit: false, status: false, close: t.status !== 'closed', attach: true, delete: false },
    })
  }
  res.json({
    ticket: { ...t, project_name: proj?.name, client_name: proj?.client_name, created_by_name: creator?.name || null },
    assignees, attachments, comments,
    time_logs: logs.map(l => ({ ...l, seconds: Number(l.seconds) })),
    time_events: events,
    per_user: [...per.values()].sort((a, b) => b.seconds - a.seconds),
    total_seconds: logs.reduce((s, l) => s + Number(l.seconds), 0),
    activity,
    my_timer: await timerState({ query }, id, req.user.id),
    can: {
      edit: !!p.edit || t.created_by === req.user.id,
      status: t.status !== 'closed' ? (!!p.edit || assignee || t.created_by === req.user.id) : isAdmin(req),
      timer: assignee, // only assignees start / pause / stop the timer
      close: isAdmin(req), // only admins and clients close tickets
      attach: !!p.create || !!p.edit || assignee,
      delete: !!p.edit,
    },
  })
})

// Edit details.
r.put('/:id', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const t = await getTicket(req.params.id, req)
  if (!perms(req).edit && t.created_by !== req.user.id) throw fail(403, 'Only the person who raised this ticket or an editor can change it.')
  const b = editBody.parse(req.body)
  await transaction(async tx => {
    await tx.query('UPDATE tickets SET title = ?, description = ?, type = ?, priority = ?, reported_by = ?, reporter_name = ?, due_date = ? WHERE id = ?',
      [b.title, b.description, b.type, b.priority, b.reported_by, b.reporter_name, b.due_date, t.id])
    await setAssignees(tx, t.id, b.assignee_ids)
    const changed = []
    if (t.priority !== b.priority) changed.push(`priority ${t.priority} → ${b.priority}`)
    if (t.type !== b.type) changed.push(`type ${t.type} → ${b.type}`)
    if (t.title !== b.title) changed.push('title')
    if ((t.description || null) !== b.description) changed.push('description')
    await log(tx, t.id, req.user.id, 'edited', changed.join(', ') || 'details')
  })
  res.json({ ok: true })
})

// Status (editors, assignees, or whoever raised it).
r.post('/:id/status', requirePerm('tickets', 'view'), async (req, res) => {
  const { status } = z.object({ status: z.enum(STATUSES) }).parse(req.body)
  const t = await getTicket(req.params.id, req)
  // Closing (and anything about a closed ticket) is for admins and clients only; clients can only close.
  if (isClient(req) && status !== 'closed') throw fail(403, 'Clients can close a ticket; other status changes are made by our team.')
  if (!isAdmin(req) && !isClient(req) && (status === 'closed' || t.status === 'closed')) throw fail(403, 'Only an admin or the client can close a ticket, and only an admin can reopen it.')
  if (!isClient(req) && !perms(req).edit && t.created_by !== req.user.id && !(await isAssignee(t.id, req.user.id))) throw fail(403, 'Only assignees, the person who raised it or an editor can change the status.')
  if (t.status === status) return res.json({ ok: true, stopped_timers: 0 })
  let stopped = 0
  await transaction(async tx => {
    await tx.query('UPDATE tickets SET status = ?, completed_at = ?, closed_at = ? WHERE id = ?',
      [status, status === 'completed' ? new Date() : status === 'closed' ? t.completed_at : null, status === 'closed' ? new Date() : null, t.id])
    await log(tx, t.id, req.user.id, 'status', `${LABEL[t.status]} → ${LABEL[status]}`)
    // Any status change stops every running or paused timer on the ticket. Who still has one?
    const active = await tx.query(
      `SELECT DISTINCT ev.user_id FROM ticket_time_events ev
        WHERE ev.ticket_id = ? AND ev.id = (SELECT MAX(id) FROM ticket_time_events WHERE ticket_id = ev.ticket_id AND user_id = ev.user_id AND action <> 'manual')
          AND ev.action IN ('start','resume','pause')`, [t.id])
    await tx.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ticket_id = ? AND ended_at IS NULL', [t.id])
    for (const a of active) {
      await tx.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'stop', ?)", [t.id, a.user_id, `Stopped automatically: ticket moved to ${LABEL[status]}`])
      await resumeAfterTicket(tx, a.user_id, t.ticket_no, 'stopped')
    }
    stopped = active.length
  })
  return res.json({ ok: true, stopped_timers: stopped })
})

r.delete('/:id', requirePerm('tickets', 'edit'), async (req, res) => {
  const t = await getTicket(req.params.id, req)
  const files = await query("SELECT stored_name FROM ticket_attachments WHERE ticket_id = ? AND kind = 'file'", [t.id])
  await transaction(async tx => {
    const users = await tx.query('SELECT DISTINCT user_id FROM ticket_time_events WHERE ticket_id = ?', [t.id])
    // The ticket and its time logs go; anyone working on it gets their paused project timer back.
    await tx.query('DELETE FROM tickets WHERE id = ?', [t.id])
    for (const u of users) await resumeAfterTicket(tx, u.user_id, t.ticket_no, 'deleted')
  })
  files.forEach(f => fs.rm(path.join(DIR, path.basename(f.stored_name)), { force: true }, () => {}))
  res.json({ ok: true })
})

// Attachments.
r.post('/:id/attachments', requirePerm('tickets', 'view'), receive, async (req, res) => {
  try {
    const t = await getTicket(req.params.id, req)
    const p = perms(req)
    if (!p.create && !p.edit && !(await isAssignee(t.id, req.user.id))) throw fail(403, 'You cannot add attachments to this ticket.')
    const links = linksField.parse(req.body.links)
    if (!req.files?.length && !links.length) throw fail(400, 'Choose a file or enter a link.')
    await transaction(async tx => {
      await addAttachments(tx, t.id, req.user.id, req.files, links)
      await log(tx, t.id, req.user.id, 'attached', [...(req.files || []).map(f => f.originalname), ...links].join(', '))
    })
    res.status(201).json({ ok: true })
  } catch (e) { dropFiles(req.files); throw e }
})

r.delete('/:id/attachments/:aid', requirePerm('tickets', 'view'), async (req, res) => {
  const [a] = await query('SELECT * FROM ticket_attachments WHERE id = ? AND ticket_id = ?', [req.params.aid, req.params.id])
  if (!a) throw fail(404, 'Attachment not found.')
  if (!perms(req).edit && a.uploaded_by !== req.user.id) throw fail(403, 'Only the person who added it or an editor can remove it.')
  await query('DELETE FROM ticket_attachments WHERE id = ?', [a.id])
  if (a.stored_name) fs.rm(path.join(DIR, path.basename(a.stored_name)), { force: true }, () => {})
  await log({ query }, a.ticket_id, req.user.id, 'removed attachment', a.original_name || a.url)
  res.json({ ok: true })
})

r.get('/files/:aid', requirePerm('tickets', 'view'), async (req, res) => {
  const [a] = await query("SELECT * FROM ticket_attachments WHERE id = ? AND kind = 'file'", [req.params.aid])
  if (a) await getTicket(a.ticket_id, req) // only people who can see the ticket get its files
  const file = a && path.join(DIR, path.basename(a.stored_name))
  if (!a || !fs.existsSync(file)) return res.status(404).json({ error: 'File not found.' })
  res.setHeader('Content-Type', a.mime_type)
  res.setHeader('Content-Disposition', `${req.query.download || !/^(image\/|application\/pdf)/.test(a.mime_type) ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(a.original_name)}`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.sendFile(file)
})

// Comments.
r.post('/:id/comments', requirePerm('tickets', 'view'), async (req, res) => {
  const { body } = z.object({ body: z.string().trim().min(1, 'Write a comment.').max(5000) }).parse(req.body)
  const t = await getTicket(req.params.id, req)
  const { insertId } = await query('INSERT INTO ticket_comments (ticket_id, user_id, body) VALUES (?, ?, ?)', [t.id, req.user.id, body])
  res.status(201).json({ id: insertId })
})

// Timer: start / pause / resume / stop. One running timer per person across all tickets.
r.post('/:id/timer', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const b = z.object({ action: z.enum(['start', 'pause', 'resume', 'stop']), note: opt(1000), switch: z.boolean().optional() }).parse(req.body)
  const t = await getTicket(req.params.id, req)
  // Only the people assigned to the ticket run its timer (stop stays allowed so nobody is left with one running).
  if (b.action !== 'stop' && !(await isAssignee(t.id, req.user.id))) throw fail(403, 'Only the people assigned to this ticket can start, pause or resume its timer.')
  if (['completed', 'closed'].includes(t.status) && (b.action === 'start' || b.action === 'resume')) throw fail(409, `This ticket is ${LABEL[t.status].toLowerCase()}. Move it back to another status to start a timer.`)
  const out = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id]) // one click at a time per person
    const s = await timerState(tx, t.id, req.user.id)
    const closeOpen = () => tx.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ticket_id = ? AND user_id = ? AND ended_at IS NULL', [t.id, req.user.id])
    const openNew = async () => {
      const [other] = await tx.query(
        'SELECT t.id, t.ticket_no FROM ticket_time_logs l JOIN tickets t ON t.id = l.ticket_id WHERE l.user_id = ? AND l.ended_at IS NULL AND l.ticket_id <> ? LIMIT 1', [req.user.id, t.id])
      if (other && !b.switch) throw fail(409, `Your timer is running on ${other.ticket_no}. Pause or stop it first.`)
      if (other) {
        // Switching: stop the other ticket's timer (time saved), then start here.
        await tx.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ticket_id = ? AND user_id = ? AND ended_at IS NULL', [other.id, req.user.id])
        await tx.query("INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, 'stop', ?)", [other.id, req.user.id, `Stopped automatically: switched to ${t.ticket_no}`])
      }
      await tx.query('INSERT INTO ticket_time_logs (ticket_id, user_id, started_at, source) VALUES (?, ?, NOW(), "timer")', [t.id, req.user.id])
    }
    const event = () => tx.query('INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, ?, ?)', [t.id, req.user.id, b.action, b.note])

    if (b.action === 'start') {
      if (s.state !== 'idle') throw fail(409, s.state === 'running' ? 'Your timer is already running on this ticket.' : 'Your timer is paused. Resume it instead.')
      await openNew(); await event()
      if (t.status === 'open') {
        await tx.query("UPDATE tickets SET status = 'in_progress' WHERE id = ?", [t.id])
        await log(tx, t.id, req.user.id, 'status', 'Open → In Progress (timer started)')
      }
    } else if (b.action === 'pause') {
      if (s.state !== 'running') throw fail(409, 'The timer is not running.')
      await closeOpen(); await event()
    } else if (b.action === 'resume') {
      if (s.state !== 'paused') throw fail(409, s.state === 'running' ? 'The timer is already running.' : 'Start the timer first.')
      await openNew(); await event()
    } else {
      if (s.state === 'idle') throw fail(409, 'The timer is not running.')
      await closeOpen(); await event()
      if (b.note) {
        // The note goes on the last stretch of this session and into the comments.
        await tx.query('UPDATE ticket_time_logs SET note = ? WHERE ticket_id = ? AND user_id = ? AND source = "timer" ORDER BY id DESC LIMIT 1', [b.note, t.id, req.user.id])
        await tx.query('INSERT INTO ticket_comments (ticket_id, user_id, body, source) VALUES (?, ?, ?, "time_note")', [t.id, req.user.id, b.note])
      }
    }
    // Work allotment project timer follows the ticket: paused while a ticket runs, resumed after.
    if (b.action === 'start' || b.action === 'resume') await pauseForTicket(tx, req.user.id, t.ticket_no)
    else await resumeAfterTicket(tx, req.user.id, t.ticket_no, b.action === 'pause' ? 'paused' : 'stopped')
    return timerState(tx, t.id, req.user.id)
  })
  res.json(out)
})

// Log time by hand (forgot to start the timer).
r.post('/:id/time', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const b = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date.'),
    minutes: z.coerce.number().int().min(1, 'Enter the time spent.').max(24 * 60, 'At most 24 hours in one entry.'),
    note: opt(1000),
  }).parse(req.body)
  const t = await getTicket(req.params.id, req)
  const today = new Date(Date.now() + config.attendance.tzOffsetMinutes * 60000).toISOString().slice(0, 10)
  if (b.date > today) throw fail(400, 'You cannot log time for a future date.')
  // Hand-logged time is filed at 09:00 office time on that date (stored as UTC).
  const hand = new Date(Date.parse(`${b.date}T09:00:00Z`) - config.attendance.tzOffsetMinutes * 60000).toISOString().slice(0, 19).replace('T', ' ')
  await transaction(async tx => {
    await tx.query('INSERT INTO ticket_time_logs (ticket_id, user_id, started_at, ended_at, seconds, source, note) VALUES (?, ?, ?, ?, ?, "manual", ?)',
      [t.id, req.user.id, hand, hand, b.minutes * 60, b.note])
    await tx.query('INSERT INTO ticket_time_events (ticket_id, user_id, action, note) VALUES (?, ?, "manual", ?)', [t.id, req.user.id, `${b.minutes} min on ${b.date}${b.note ? ` · ${b.note}` : ''}`])
    if (b.note) await tx.query('INSERT INTO ticket_comments (ticket_id, user_id, body, source) VALUES (?, ?, ?, "time_note")', [t.id, req.user.id, b.note])
  })
  res.status(201).json({ ok: true })
})

export default r
