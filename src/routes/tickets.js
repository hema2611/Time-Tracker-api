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
import { notify, qaIds, userIdsOfEmployees } from '../notify.js'
import { requirePerm } from '../middleware/permissions.js'
import config from '../config.js'
import { officeToday, officeDateSql } from '../officeTime.js'
import { pauseForTicket, resumeAfterTicket, stopAllTimers } from '../allotTimer.js'
import { transcribe } from '../speech.js'
import { aiGenerate } from '../aiHelper.js'
import { mailNewWorkApproval, mailTicketAssigned } from '../ticketMail.js'
import { saveUpload, removeUpload, isRemote } from '../storage.js'

const r = Router()

export const TYPES = ['bug', 'change', 'feature', 'improvement', 'task', 'new_work']
export const PRIORITIES = ['low', 'medium', 'high', 'critical']
export const STATUSES = ['open', 'in_progress', 'dev_completed', 'in_testing', 'completed', 'closed']
export const REPORTERS = ['client', 'internal_testing', 'internal_team']
const LABEL = { open: 'Open', in_progress: 'In Progress', dev_completed: 'Work Completed', in_testing: 'In Testing', completed: 'Completed', closed: 'Closed' }
const DONE = "('completed','closed')"

const fail = (status, message) => Object.assign(new Error(message), { status })
const perms = req => req.perms.modules.tickets || {}
const inList = (ids, col = 'id') => `${col} IN (${ids.map(() => '?').join(',')})`

// ---------- attachments ----------
const DIR = path.resolve(config.uploadDir, '..', 'private_uploads', 'tickets')
if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.VERCEL) fs.mkdirSync(DIR, { recursive: true })
const MAX_FILES = 10, MAX_MB = 2
const ALLOWED = /^(image\/(png|jpe?g|webp|gif|heic|heif)|application\/pdf|application\/vnd\.ms-excel|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|text\/csv)$/
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: MAX_FILES },
  fileFilter: (req, f, cb) => ALLOWED.test(f.mimetype) ? cb(null, true) : cb(fail(400, `“${f.originalname}” is not an image, PDF or Excel file.`)),
})
const receive = (req, res, next) => upload.array('files', MAX_FILES)(req, res, err => {
  if (!err) return next()
  next(fail(400, err.code === 'LIMIT_FILE_SIZE' ? `Each file must be ${MAX_MB} MB or smaller.`
    : ['LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE'].includes(err.code) ? `You can attach up to ${MAX_FILES} files at a time.` : err.message))
})
const dropFiles = files => (files || []).forEach(f => { if (f?.path) fs.rm(f.path, { force: true }, () => {}) })

// ---------- voice notes ----------
// The spoken audio behind the auto-translated ticket details. Stored privately, hidden from clients.
const VOICE_DIR = path.resolve(config.uploadDir, '..', 'private_uploads', 'ticket_voice')
if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.VERCEL) fs.mkdirSync(VOICE_DIR, { recursive: true })
// Accept a generous number of voice parts (an older client may send several); we keep only the first.
const MAX_VOICE = 50, MAX_VOICE_MB = 10
const VOICE_ALLOWED = /^audio\//
const voiceExt = m => /mp4|m4a|aac/.test(m) ? '.m4a' : /ogg/.test(m) ? '.ogg' : /mpeg|mp3/.test(m) ? '.mp3' : /wav/.test(m) ? '.wav' : '.webm'
// Create accepts attachment files (field "files") and voice recordings (field "voice") together.
const uploadCreate = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VOICE_MB * 1024 * 1024, files: MAX_FILES + MAX_VOICE },
  fileFilter: (req, f, cb) => f.fieldname === 'voice'
    ? (VOICE_ALLOWED.test(f.mimetype) ? cb(null, true) : cb(null, false))
    : (ALLOWED.test(f.mimetype) ? cb(null, true) : cb(fail(400, `“${f.originalname}” is not an image, PDF or Excel file.`))),
})
const receiveCreate = (req, res, next) => uploadCreate.fields([{ name: 'files', maxCount: MAX_FILES }, { name: 'voice', maxCount: MAX_VOICE }])(req, res, err => {
  if (!err) return next()
  const tooMany = ['LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE'].includes(err.code)
  next(fail(400, err.code === 'LIMIT_FILE_SIZE' ? `Each file must be ${MAX_MB} MB or smaller.`
    : tooMany && err.field === 'voice' ? 'Only one voice recording is kept per ticket.'
    : tooMany ? `You can attach up to ${MAX_FILES} files at a time.` : err.message))
})
async function addVoiceNotes(tx, ticketId, userId, files) {
  for (const f of files || []) {
    const stored = await saveUpload({ dir: VOICE_DIR, folder: 'ticket_voice', prefix: 'vn', ext: voiceExt(f.mimetype), buffer: f.buffer, mimetype: f.mimetype })
    await tx.query('INSERT INTO ticket_voice_notes (ticket_id, stored_name, mime_type, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?)',
      [ticketId, stored, f.mimetype, f.size, userId])
  }
}
const dropVoice = files => (files || []).forEach(f => { if (f?.path) fs.rm(f.path, { force: true }, () => {}) })
// One voice recording, stored to disk — used when a client raises a change on a delivered ticket.
const uploadOneVoice = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VOICE_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, f, cb) => VOICE_ALLOWED.test(f.mimetype) ? cb(null, true) : cb(null, false),
})
const receiveOneVoice = (req, res, next) => uploadOneVoice.single('voice')(req, res, err =>
  next(err ? fail(400, err.code === 'LIMIT_FILE_SIZE' ? 'The recording is too long. Keep it under 2 minutes.' : err.message) : undefined))

// ---------- new-work timeline ----------
const TIMELINE_DIR = path.resolve(config.uploadDir, '..', 'private_uploads', 'ticket_timeline')
if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.VERCEL) fs.mkdirSync(TIMELINE_DIR, { recursive: true })
const uploadTimeline = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, f, cb) => ALLOWED.test(f.mimetype) ? cb(null, true) : cb(fail(400, `“${f.originalname}” is not an image, PDF or Excel file.`)),
})
const receiveTimeline = (req, res, next) => uploadTimeline.single('file')(req, res, err =>
  next(err ? fail(400, err.code === 'LIMIT_FILE_SIZE' ? `Each file must be ${MAX_MB} MB or smaller.` : err.message) : undefined))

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
    const stored = await saveUpload({ dir: DIR, folder: 'tickets', prefix: 'tk', ext: path.extname(f.originalname).toLowerCase().slice(0, 10), buffer: f.buffer, mimetype: f.mimetype })
    await tx.query('INSERT INTO ticket_attachments (ticket_id, kind, stored_name, original_name, mime_type, size_bytes, uploaded_by) VALUES (?, "file", ?, ?, ?, ?, ?)',
      [ticketId, stored, f.originalname.slice(0, 255), f.mimetype, f.size, userId])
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
// Raising a ticket needs its details.
const createBody = z.object({ project_id: z.coerce.number().int().positive({ message: 'Pick a project.' }), ...fields, description: z.string().trim().min(1, 'Details are required.').max(5000), links: linksField })
const editBody = z.object(fields)

// ---------- helpers ----------
// Without edit access, people only see tickets assigned to them or raised by them.
// Only admins see other people's data (owner's rule, 2026-12-01).
// Everyone else: tickets assigned to them, plus every ticket on the projects they are assigned to.
const MINE_SQL = `(EXISTS (SELECT 1 FROM employees me WHERE me.user_id = ? AND (
    EXISTS (SELECT 1 FROM ticket_assignees a WHERE a.ticket_id = t.id AND a.employee_id = me.id)
    OR EXISTS (SELECT 1 FROM project_master_members pm WHERE pm.project_id = t.project_id AND pm.employee_id = me.id))))`
// Clients see every ticket on their own projects (and nothing else).
const isClient = req => req.user?.role === 'client'
// ...and only the tickets clients raised (internal ones stay internal).
const CLIENT_SQL = "(t.source = 'client' AND t.project_id IN (SELECT project_id FROM project_clients WHERE user_id = ?))"
const isAdmin = req => req.user?.role === 'admin'
const isQa = req => !!req.user?.is_qa // their employee role is flagged QA / testing team
// Admins and the testing team see every ticket.
const seeAll = req => isAdmin(req) || (isQa(req) && !isClient(req))
const scopeSql = req => (isClient(req) ? CLIENT_SQL : MINE_SQL)
const noClient = req => { if (isClient(req)) throw fail(403, 'This is not available for client logins.') }
const prefixOf = p => p.ticket_prefix || prefixFor(p.name)
async function getTicket(id, req) {
  const [t] = await query('SELECT * FROM tickets WHERE id = ?', [id])
  if (!t) throw fail(404, 'Ticket not found.')
  if (t.status === 'deleted') throw fail(404, 'Ticket not found.') // soft-deleted: hidden in the UI
  if (req && !seeAll(req)) {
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
    // Reassigned away: stop this person's running timers everywhere — this ticket, other tickets and
    // work allotments — but keep every logged second (their time still shows on the ticket).
    for (const r of removed) await stopAllTimers(tx, r.user_id, 'Stopped automatically: reassigned off a ticket')
  }
}

// User ids of a ticket's assignees (for notifications).
const ticketPeople = async id => (await query('SELECT e.user_id FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id WHERE a.ticket_id = ? AND e.user_id IS NOT NULL', [id])).map(r => r.user_id)

// Email the given employees that a ticket was assigned to them (non-blocking; never throws).
async function notifyAssignees(ticketMeta, project, empIds, assignedBy, actorId = null) {
  if (!empIds?.length) return
  notify(await userIdsOfEmployees(empIds), { title: 'New ticket assigned', body: `${assignedBy} assigned you ${ticketMeta.ticket_no}: ${ticketMeta.title}`, url: `/tickets/${ticketMeta.id}` }, actorId)
  const recipients = await query(
    `SELECT u.email FROM employees e JOIN users u ON u.id = e.user_id WHERE ${inList(empIds)} AND u.email IS NOT NULL AND u.email <> '' AND u.status = 'active'`, empIds)
  if (recipients.length) mailTicketAssigned({ ticket: ticketMeta, project, assignedBy, recipients }).catch(() => {})
}

// Timer state for one user on one ticket: running (open segment), paused (last event pause) or idle.
async function timerState(db, ticketId, userId) {
  const [open] = await db.query(
    'SELECT id, TIMESTAMPDIFF(SECOND, started_at, NOW()) AS running_for FROM ticket_time_logs WHERE ticket_id = ? AND user_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', [ticketId, userId])
  const [last] = await db.query(`SELECT action, ${officeDateSql('at')} < ? AS old FROM ticket_time_events WHERE ticket_id = ? AND user_id = ? AND action <> 'manual' ORDER BY id DESC LIMIT 1`, [officeToday(), ticketId, userId])
  // Time of the current work session (since the last start), so the clock carries on after pause / resume.
  const [st] = await db.query("SELECT MAX(at) AS at FROM ticket_time_events WHERE ticket_id = ? AND user_id = ? AND action = 'start'", [ticketId, userId])
  const [sess] = st?.at ? await db.query(
    `SELECT COALESCE(SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END), 0) AS s
       FROM ticket_time_logs WHERE ticket_id = ? AND user_id = ? AND source = 'timer' AND started_at >= ? - INTERVAL 1 SECOND`, [ticketId, userId, st.at]) : [{ s: 0 }]
  // A pause left from an earlier day counts as not started: the ticket carries over and is simply started again.
  const state = open ? 'running' : last?.action === 'pause' && !Number(last.old) ? 'paused' : 'idle'
  return { state, session_seconds: state === 'idle' ? 0 : Number(sess.s), running_for: open ? Number(open.running_for) : 0 }
}

// ---------- routes ----------

// Pick lists.
// Voice to text: OpenAI Whisper API (when OPENAI_API_KEY set) or local Whisper as fallback.
// Either path auto-detects the spoken language (Tamil, Hindi, Telugu, etc.) and outputs English.
// AI then polishes the transcript into proper English sentences.
const voice = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } })
r.post('/voice', requirePerm('tickets', ['view', 'create']), (req, res, next) => voice.single('audio')(req, res, err =>
  next(err ? fail(400, err.code === 'LIMIT_FILE_SIZE' ? 'The recording is too long. Keep it under 2 minutes.' : err.message) : undefined)), async (req, res) => {
  if (!req.file?.size) throw fail(400, 'No recording received.')
  let text
  try { text = await transcribe(req.file.buffer, req.file.originalname || 'audio.webm') }
  catch (e) { if (e.status) throw e; console.error('voice', e); throw fail(503, 'Voice typing is not available right now. Please type the details instead.') }
  if (!text) return res.json({ text: '' })
  // Polish raw transcript into proper English (grammar, punctuation, clarity). Falls back silently.
  const cleaned = await aiGenerate(
    `You are a transcription editor. The following text was produced by speech-to-text from spoken audio (possibly translated from an Indian language). Correct the grammar, spelling, and punctuation so it reads as natural, professional English. Keep the original meaning exactly — do not add or remove any content. Output only the corrected text, nothing else.\n\nTranscript:\n${text}`,
  ).catch(() => null)
  res.json({ text: cleaned || text })
})

// AI: split a free-form description into individual task bullet points (English output).
r.post('/split-tasks', requirePerm('tickets', ['view', 'create']), async (req, res) => {
  // Available to clients too — it only helps phrase the description they are already typing.
  const { text } = z.object({ text: z.string().trim().min(1, 'Add a description first.').max(5000) }).parse(req.body)
  const tasks = await aiGenerate(
    `You are a software project manager. The following is a ticket or issue description (possibly in any language — always respond in English).\n\nExtract every individual task, work item, or action point. Output them as a concise bullet list — one task per line, each starting with "• ". No introduction, no summary, no commentary. Only the bullet points.\n\nDescription:\n${text}`,
  )
  if (!tasks) throw fail(503, 'AI is not configured. Add GROQ_API_KEY to .env to enable this feature.')
  res.json({ tasks })
})

r.get('/options', requirePerm('tickets', 'view'), async (req, res) => {
  if (isClient(req)) {
    const projects = await query("SELECT p.id, p.name, p.ticket_prefix, p.client_name, p.status FROM project_master p JOIN project_clients pc ON pc.project_id = p.id AND pc.user_id = ? ORDER BY p.name", [req.user.id])
    return res.json({ client: true, projects: projects.map(p => ({ ...p, prefix: prefixOf(p) })), employees: [], types: TYPES, priorities: PRIORITIES, statuses: STATUSES, reporters: REPORTERS })
  }
  const [projects, employees, members] = await Promise.all([
    query("SELECT id, name, ticket_prefix, client_name, status FROM project_master ORDER BY status = 'active' DESC, name"),
    query("SELECT e.id, e.name, e.emp_no, e.photo, e.user_id, r.name AS role_name FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.status NOT IN ('resigned','terminated') AND NOT EXISTS (SELECT 1 FROM users au WHERE au.id = e.user_id AND au.role = 'admin') ORDER BY e.name"),
    // QA / testers are virtual members of every active project, so they surface in the assignee picker too.
    query(`SELECT project_id, employee_id FROM project_master_members
           UNION
           SELECT p.id AS project_id, e.id AS employee_id FROM project_master p JOIN roles r ON r.is_qa = 1 JOIN employees e ON e.role_id = r.id
            WHERE p.status = 'active' AND e.status NOT IN ('resigned','terminated')`),
  ])
  // Employees assigned to each project, so the assignee picker can surface them first.
  const byProject = new Map()
  for (const m of members) byProject.set(m.project_id, [...(byProject.get(m.project_id) || []), m.employee_id])
  // Non-admins: the create picker offers only projects they belong to; the list filter offers only
  // the projects their assigned tickets are on. Admins get every project for both.
  let createProjects = projects
  let filterProjects = null
  if (!seeAll(req)) {
    const empId = await myEmployeeId(req.user.id)
    createProjects = projects.filter(p => (byProject.get(p.id) || []).includes(empId))
    const fp = await query(
      `SELECT DISTINCT p.id, p.name, p.ticket_prefix, p.client_name, p.status
         FROM tickets t JOIN project_master p ON p.id = t.project_id
        WHERE ${scopeSql(req)} ORDER BY p.name`, [req.user.id])
    filterProjects = fp.map(p => ({ ...p, prefix: prefixOf(p) }))
  }
  res.json({
    projects: createProjects.map(p => ({ ...p, prefix: prefixOf(p), members: byProject.get(p.id) || [] })),
    ...(filterProjects ? { filterProjects } : {}),
    employees, types: TYPES, priorities: PRIORITIES, statuses: STATUSES, reporters: REPORTERS,
  })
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
  const where = ["t.status <> 'deleted'"], params = []
  const q = req.query
  if (Number(q.project_id)) { where.push('t.project_id = ?'); params.push(Number(q.project_id)) }
  if (TYPES.includes(q.type)) { where.push('t.type = ?'); params.push(q.type) }
  // Due filter: overdue = past its due date and not completed (office today); nodue = no due date set.
  if (q.due === 'overdue') { where.push(`t.due_date < ? AND t.status NOT IN ${DONE}`); params.push(officeToday()) }
  if (q.due === 'nodue') where.push('t.due_date IS NULL')
  // Raised by: client | internal (admins filter; clients only ever see their own).
  if (PRIORITIES.includes(q.priority)) { where.push('t.priority = ?'); params.push(q.priority) }
  if (q.q?.trim()) { where.push('(t.ticket_no LIKE ? OR t.title LIKE ?)'); params.push(`%${q.q.trim()}%`, `%${q.q.trim()}%`) }
  // Raised-on date range (inclusive). Everyone defaults to the current month on the UI side.
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '')
  if (isDate(q.from)) { where.push('t.created_at >= ?'); params.push(`${q.from} 00:00:00`) }
  if (isDate(q.to)) { where.push('t.created_at <= ?'); params.push(`${q.to} 23:59:59`) }
  if (q.mine === '1' || !seeAll(req)) {
    where.push(scopeSql(req))
    params.push(req.user.id)
  }
  // Top cards (the same on every tab): per status and unassigned, each split into client / internal.
  const cardRows = await query(
    `SELECT t.status, t.source, COUNT(*) AS n, SUM(NOT EXISTS (SELECT 1 FROM ticket_assignees a WHERE a.ticket_id = t.id)) AS un
       FROM tickets t ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY t.status, t.source`, params)
  const blankSplit = () => ({ total: 0, client: 0, internal: 0 })
  const cards = { all: blankSplit(), unassigned: blankSplit(), ...Object.fromEntries(STATUSES.map(x => [x, blankSplit()])) }
  for (const c of cardRows) {
    const n = Number(c.n), un = Number(c.un) || 0
    for (const [k, v] of [['all', n], [c.status, n], ['unassigned', un]]) {
      if (!cards[k]) continue
      cards[k].total += v; cards[k][c.source] += v
    }
  }
  const summary = { total: cards.all.total, client: cards.all.client, internal: cards.all.internal, unassigned: cards.unassigned.total }
  // Tab: client / internal (clients only ever see client tickets anyway).
  if (['client', 'internal'].includes(q.source) && !isClient(req)) { where.push('t.source = ?'); params.push(q.source) }
  if (q.assigned === 'none') where.push('NOT EXISTS (SELECT 1 FROM ticket_assignees a WHERE a.ticket_id = t.id)')
  const base = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const countRows = await query(`SELECT t.status, COUNT(*) AS n FROM tickets t ${base} GROUP BY t.status`, params)
  const counts = Object.fromEntries(STATUSES.map(s => [s, 0]))
  for (const c of countRows) counts[c.status] = Number(c.n)

  const w2 = [...where], p2 = [...params]
  // Clients don't see internal stages: everything still being worked (open / in progress / in testing)
  // is one "Open" group; "completed" is their To-review list; "closed" is history.
  if (isClient(req) && q.status === 'open') w2.push("t.status IN ('open','in_progress','dev_completed','in_testing')")
  else if (isClient(req) && q.status === 'in_progress') w2.push("t.status IN ('in_progress','dev_completed','in_testing')")
  else if (STATUSES.includes(q.status)) { w2.push('t.status = ?'); p2.push(q.status) }
  // Pages: limit 10 / 25 / 50 / 100 (default 25).
  const limit = [10, 25, 50, 100].includes(Number(q.limit)) ? Number(q.limit) : 25
  const [{ n: matched }] = await query(`SELECT COUNT(*) AS n FROM tickets t ${w2.length ? `WHERE ${w2.join(' AND ')}` : ''}`, p2)
  const pages = Math.max(1, Math.ceil(Number(matched) / limit))
  const page = Math.min(Math.max(1, Number(q.page) || 1), pages)
  const rows = await query(
    `SELECT t.id, t.ticket_no, t.source, t.title, t.type, t.priority, t.status, t.reported_by, t.due_date, t.created_at, t.updated_at, t.created_by,
            p.name AS project_name,
            (SELECT name FROM users WHERE id = t.created_by) AS created_by_name,
            (SELECT u.name FROM ticket_activity a JOIN users u ON u.id = a.user_id WHERE a.ticket_id = t.id AND a.action = 'status' AND a.detail LIKE 'In Testing →%' ORDER BY a.id DESC LIMIT 1) AS tested_by_name,
            (SELECT u.name FROM ticket_activity a JOIN users u ON u.id = a.user_id WHERE a.ticket_id = t.id AND a.action = 'status' AND a.detail LIKE CONCAT('%→ ', CASE t.status WHEN 'closed' THEN 'Closed' ELSE 'Completed' END, '%') AND t.status IN ('completed', 'closed') ORDER BY a.id DESC LIMIT 1) AS done_by_name,
            (SELECT COALESCE(SUM(CASE WHEN ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) ELSE seconds END), 0) FROM ticket_time_logs WHERE ticket_id = t.id) AS seconds,
            (SELECT COUNT(*) FROM ticket_comments WHERE ticket_id = t.id) AS comments,
            (SELECT COUNT(*) FROM ticket_attachments WHERE ticket_id = t.id) AS attachments,
            (SELECT COUNT(*) FROM ticket_time_logs WHERE ticket_id = t.id AND ended_at IS NULL) AS running_timers
       FROM tickets t JOIN project_master p ON p.id = t.project_id
       ${w2.length ? `WHERE ${w2.join(' AND ')}` : ''}
      ORDER BY t.created_at ${q.sort === 'asc' ? 'ASC' : 'DESC'}, t.id ${q.sort === 'asc' ? 'ASC' : 'DESC'}
      LIMIT ${limit} OFFSET ${(page - 1) * limit}`, p2)
  const tids = rows.map(t => t.id)
  const asg = tids.length ? await query(
    `SELECT a.ticket_id, e.id, e.name, e.photo, e.user_id FROM ticket_assignees a JOIN employees e ON e.id = a.employee_id WHERE ${inList(tids, 'a.ticket_id')} ORDER BY e.name`, tids) : []
  const by = new Map()
  for (const a of asg) by.set(a.ticket_id, [...(by.get(a.ticket_id) || []), { id: a.id, name: a.name, photo: a.photo, user_id: a.user_id }])
  // is_mine: raised by or assigned to the signed-in user (they may drag it on the board).
  res.json({ counts, summary, cards, page, pages, limit, matched: Number(matched), total: Object.values(counts).reduce((a, b) => a + b, 0), tickets: rows.map(t => {
    const assignees = by.get(t.id) || []
    return { ...t, seconds: Number(t.seconds), running_timers: Number(t.running_timers), assignees, is_mine: t.created_by === req.user.id || assignees.some(a => a.user_id === req.user.id) }
  }) })
})

// Raise a ticket (multipart: fields, files[], links JSON).
r.post('/', requirePerm('tickets', 'create'), receiveCreate, async (req, res) => {
  const attFiles = req.files?.files || []
  // Only one voice recording is kept per ticket; discard any extra parts an older client may send.
  const allVoice = req.files?.voice || []
  const voiceFiles = allVoice.slice(0, 1)
  dropVoice(allVoice.slice(1))
  try {
    const big = attFiles.find(f => f.size > MAX_MB * 1024 * 1024)
    if (big) throw fail(400, `Each file must be ${MAX_MB} MB or smaller.`)
    const b = createBody.parse(isClient(req)
      // Clients only give project, issue, description (and files). They do NOT pick a type — our office
      // classifies it later (New work / Bug / …). It starts as 'bug'; the rest is filled in for them.
      ? { ...req.body, type: 'bug', priority: 'medium', reported_by: 'client', reporter_name: req.user.name, due_date: null, assignee_ids: [] }
      : req.body)
    if (b.due_date && b.due_date < officeToday()) throw fail(400, 'Due date must be today or a future date.')
    // A tester raising a bug doesn't own the fix: it goes to the project's unassigned list for the team
    // (or a lead / admin) to pick up. They never see or pick an assignee.
    if (req.user.is_qa) {
      b.assignee_ids = []
    }
    // Other staff without the "Raise tickets for others" access always get the ticket themselves (as the form shows).
    else if (!isAdmin(req) && !isClient(req) && !req.perms?.modules?.tickets_for_others?.create) {
      const me = await myEmployeeId(req.user.id)
      b.assignee_ids = me ? [me] : []
    }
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
      // "New work" (internal) needs an admin's approval before its timer can run.
      const approval = (b.type === 'new_work' && source === 'internal') ? 'pending' : 'none'
      const { insertId } = await tx.query(
        `INSERT INTO tickets (project_id, seq, source, ticket_no, title, description, type, priority, reported_by, reporter_name, due_date, created_by, approval)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [p.id, seq, source, ticketNo, b.title, b.description, b.type, b.priority, b.reported_by, b.reporter_name, b.due_date, req.user.id, approval])
      await setAssignees(tx, insertId, b.assignee_ids)
      await addAttachments(tx, insertId, req.user.id, attFiles, b.links)
      await addVoiceNotes(tx, insertId, req.user.id, voiceFiles)
      await log(tx, insertId, req.user.id, 'created', ticketNo)
      return { id: insertId, ticket_no: ticketNo, approval, project: p, type: b.type, title: b.title, priority: b.priority, description: b.description, assignee_ids: b.assignee_ids }
    })
    const ticketMeta = { id: out.id, ticket_no: out.ticket_no, title: out.title, type: out.type, priority: out.priority, description: out.description }
    // New work: email admins for approval (after commit, non-blocking — never fails the raise).
    if (out.approval === 'pending') {
      const admins = await query("SELECT email FROM users WHERE role = 'admin' AND email IS NOT NULL AND email <> ''")
      mailNewWorkApproval({ ticket: ticketMeta, project: out.project, raisedBy: req.user.name, admins }).catch(() => {})
    }
    // Email assignees now — UNLESS it's awaiting approval. New-work assignees are told only once an admin approves.
    if (out.approval !== 'pending') notifyAssignees(ticketMeta, out.project, out.assignee_ids, req.user.name, req.user.id).catch(() => {})
    res.status(201).json({ id: out.id, ticket_no: out.ticket_no })
  } catch (e) { dropFiles(attFiles); dropVoice(voiceFiles); throw e }
})

// Assign an unassigned ticket to yourself (anyone on the team who can see it).
r.post('/:id/assign-me', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const t = await getTicket(req.params.id, req)
  const me = await myEmployeeId(req.user.id)
  if (!me) throw fail(400, 'Your login is not linked to an employee record.')
  const [taken] = await query('SELECT 1 FROM ticket_assignees WHERE ticket_id = ?', [t.id])
  if (taken) throw fail(409, 'This ticket has already been assigned. Refresh to see who has it.')
  await transaction(async tx => {
    await tx.query('INSERT INTO ticket_assignees (ticket_id, employee_id) VALUES (?, ?)', [t.id, me])
    await log(tx, t.id, req.user.id, 'edited', `assigned to ${req.user.name} (self)`)
  })
  // The usual assignment email, to themselves.
  const [proj] = await query('SELECT id, name FROM project_master WHERE id = ?', [t.project_id])
  if (t.approval !== 'pending') notifyAssignees({ id: t.id, ticket_no: t.ticket_no, title: t.title, type: t.type, priority: t.priority, description: t.description }, proj, [me], req.user.name, req.user.id).catch(() => {})
  res.json({ ok: true })
})

// Admin: set who a ticket is assigned to (from the list). Newly added people get the usual email.
r.post('/:id/assignees', requirePerm('tickets', 'view'), async (req, res) => {
  if (!isAdmin(req)) throw fail(403, 'Only an admin can assign tickets to others.')
  const t = await getTicket(req.params.id, req)
  const { employee_ids } = z.object({ employee_ids: ids }).parse(req.body)
  const before = (await query('SELECT employee_id FROM ticket_assignees WHERE ticket_id = ?', [t.id])).map(r => r.employee_id)
  await transaction(async tx => {
    await setAssignees(tx, t.id, employee_ids)
    await log(tx, t.id, req.user.id, 'edited', 'assignees')
  })
  const added = employee_ids.filter(id => !before.includes(id))
  const [proj] = await query('SELECT id, name FROM project_master WHERE id = ?', [t.project_id])
  if (t.approval !== 'pending') notifyAssignees({ id: t.id, ticket_no: t.ticket_no, title: t.title, type: t.type, priority: t.priority, description: t.description }, proj, added, req.user.name, req.user.id).catch(() => {})
  res.json({ ok: true })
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
  // Voice recordings are internal only — never returned to client logins.
  const voice_notes = isClient(req) ? [] : await query(
    'SELECT v.id, v.mime_type, v.size_bytes, v.created_at, u.name AS uploaded_by_name FROM ticket_voice_notes v LEFT JOIN users u ON u.id = v.uploaded_by WHERE v.ticket_id = ? ORDER BY v.id', [id])
  // New-work approval timeline (internal only).
  const timeline = isClient(req) ? [] : await query(
    'SELECT tl.id, tl.kind, tl.work, tl.minutes, tl.original_name, tl.mime_type, tl.size_bytes, tl.created_at, u.name AS created_by_name FROM ticket_timeline tl LEFT JOIN users u ON u.id = tl.created_by WHERE tl.ticket_id = ? ORDER BY tl.id', [id])
  const [approver] = t.approved_by ? await query('SELECT name FROM users WHERE id = ?', [t.approved_by]) : [null]
  if (isClient(req)) {
    return res.json({
      ticket: { ...t, project_name: proj?.name, client_name: proj?.client_name, created_by_name: creator?.name || null },
      // Clients see only the details and attachments — no comments, timers, logs or who is working.
      client: true, assignees: [], attachments, voice_notes: [], timeline: [], comments: [],
      time_logs: [], time_events: [], per_user: [], total_seconds: 0,
      activity: [],
      my_timer: { state: 'idle', session_seconds: 0, running_for: 0 },
      can: { edit: false, status: false, close: t.status !== 'closed', change: t.status !== 'deleted', attach: false, delete: false },
    })
  }
  res.json({
    ticket: { ...t, project_name: proj?.name, client_name: proj?.client_name, created_by_name: creator?.name || null, approved_by_name: approver?.name || null },
    assignees, attachments, voice_notes, timeline, comments,
    time_logs: logs.map(l => ({ ...l, seconds: Number(l.seconds) })),
    time_events: events,
    per_user: [...per.values()].sort((a, b) => b.seconds - a.seconds),
    total_seconds: logs.reduce((s, l) => s + Number(l.seconds), 0),
    activity,
    my_timer: await timerState({ query }, id, req.user.id),
    can: {
      edit: isAdmin(req) || t.created_by === req.user.id, // only an admin or whoever raised it
      status: t.status !== 'closed' ? (!!p.edit || assignee || t.created_by === req.user.id) : isAdmin(req),
      timer: assignee || (isQa(req) && t.status === 'in_testing'), // assignees, or a tester on a ticket in testing
      close: isAdmin(req), // only admins and clients close tickets
      attach: !!p.create || !!p.edit || assignee,
      delete: !!p.edit,
      approve: isAdmin(req) && t.approval === 'pending', // only admins approve New work
      timeline: isAdmin(req), // only admins build the timeline
    },
  })
})

// Edit details.
r.put('/:id', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const t = await getTicket(req.params.id, req)
  if (!isAdmin(req) && t.created_by !== req.user.id) throw fail(403, 'Only an admin or the person who raised this ticket can edit it.')
  const b = editBody.parse(req.body)
  // Approval follows the type: becoming "New work" starts it pending; moving off clears a pending one.
  let approval = t.approval
  if (b.type === 'new_work' && t.approval === 'none') approval = 'pending'
  else if (b.type !== 'new_work' && t.approval === 'pending') approval = 'none'
  const nowPending = approval === 'pending' && t.approval !== 'pending'
  const before = (await query('SELECT employee_id FROM ticket_assignees WHERE ticket_id = ?', [t.id])).map(r => r.employee_id)
  const added = b.assignee_ids.filter(id => !before.includes(id))
  await transaction(async tx => {
    await tx.query('UPDATE tickets SET title = ?, description = ?, type = ?, priority = ?, reported_by = ?, reporter_name = ?, due_date = ?, approval = ? WHERE id = ?',
      [b.title, b.description, b.type, b.priority, b.reported_by, b.reporter_name, b.due_date, approval, t.id])
    await setAssignees(tx, t.id, b.assignee_ids)
    const changed = []
    if (t.priority !== b.priority) changed.push(`priority ${t.priority} → ${b.priority}`)
    if (t.type !== b.type) changed.push(`type ${t.type} → ${b.type}`)
    if (t.title !== b.title) changed.push('title')
    if ((t.description || null) !== b.description) changed.push('description')
    await log(tx, t.id, req.user.id, 'edited', changed.join(', ') || 'details')
  })
  const [proj] = await query('SELECT id, name FROM project_master WHERE id = ?', [t.project_id])
  const ticketMeta = { id: t.id, ticket_no: t.ticket_no, title: b.title, type: b.type, priority: b.priority, description: b.description }
  // Newly classified as New work → email admins for approval.
  if (nowPending) {
    const admins = await query("SELECT email FROM users WHERE role = 'admin' AND email IS NOT NULL AND email <> ''")
    mailNewWorkApproval({ ticket: ticketMeta, project: proj, raisedBy: req.user.name, admins }).catch(() => {})
  }
  // Newly assigned people get a mail with the ticket link — unless it's still awaiting approval
  // (new-work assignees are told only once approved).
  if (approval !== 'pending') notifyAssignees(ticketMeta, proj, added, req.user.name, req.user.id).catch(() => {})
  res.json({ ok: true })
})

// Status (editors, assignees, or whoever raised it).
r.post('/:id/status', requirePerm('tickets', 'view'), async (req, res) => {
  // An optional note travels with the change — the testing team uses it to say why a ticket is sent back.
  let { status, note } = z.object({ status: z.enum(STATUSES), note: z.string().trim().max(2000).optional() }).parse(req.body)
  const t = await getTicket(req.params.id, req)
  // Closing a ticket: a client-raised ticket is closed by the client (or an admin); an internal
  // ticket (not raised by a client) is closed by the testing team or an admin. Clients can only close.
  const qaCanClose = isQa(req) && t.source !== 'client'
  if (isClient(req) && status !== 'closed') throw fail(403, 'Clients can close a ticket; other status changes are made by our team.')
  if (isClient(req) && status === 'closed' && t.status !== 'completed') throw fail(400, 'You can close a ticket only once it is marked completed.')
  if (!isAdmin(req) && !isClient(req) && !qaCanClose && (status === 'closed' || t.status === 'closed')) throw fail(403, 'Only an admin, the client, or the testing team (internal tickets only) can close a ticket.')
  // Reopening a closed ticket: a client ticket only by the client (through "Not working — reopen"); an internal one by the testing team (or an admin).
  if (t.status === 'closed' && t.source === 'client' && !isClient(req)) throw fail(403, 'This client ticket was closed by the client. Only the client can reopen it.')
  if (t.status === 'closed' && t.source !== 'client' && !isQa(req) && !isAdmin(req)) throw fail(403, 'Only the testing team can reopen a closed internal ticket.')
  if (!isClient(req) && !isQa(req) && !perms(req).edit && t.created_by !== req.user.id && !(await isAssignee(t.id, req.user.id))) throw fail(403, 'Only assignees, the person who raised it or an editor can change the status.')
  // Developer (an assignee/raiser who isn't the testing team, an admin or an editor) follows the strict
  // pipeline: they can work it, mark it developer-completed, and hand it to testing — but can't mark it
  // fully completed (only the testing team does) and can't skip testing.
  const devOnly = !isClient(req) && !isQa(req) && !isAdmin(req) && !perms(req).edit
  if (devOnly) {
    if (!['in_progress', 'dev_completed', 'in_testing'].includes(status))
      throw fail(403, 'You can mark a ticket developer-completed and move it to testing; the testing team marks it completed and the client closes it.')
    // Moving to testing means the dev work is done; Mark completed first is optional.
    if (status === 'in_testing' && !['open', 'in_progress', 'dev_completed'].includes(t.status))
      throw fail(409, 'Only a ticket being worked on can be moved to testing.')
  }
  // An internal ticket has no client to sign it off: when the testing team passes it, it is closed straight away.
  const passClose = isQa(req) && status === 'completed' && t.source !== 'client'
  if (passClose) status = 'closed'
  if (t.status === status) return res.json({ ok: true, stopped_timers: 0 })
  let stopped = 0
  await transaction(async tx => {
    await tx.query('UPDATE tickets SET status = ?, completed_at = ?, closed_at = ? WHERE id = ?',
      [status, status === 'completed' ? new Date() : status === 'closed' ? (passClose ? new Date() : t.completed_at) : null, status === 'closed' ? new Date() : null, t.id])
    await log(tx, t.id, req.user.id, 'status', `${LABEL[t.status]} → ${LABEL[status]}`)
    // The note (e.g. why the testing team sent it back) goes into the thread so the developer sees it.
    if (note) await tx.query("INSERT INTO ticket_comments (ticket_id, user_id, body, source) VALUES (?, ?, ?, 'comment')", [t.id, req.user.id, note])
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
  // Moved to testing → the testing team picks it up; any other change → the assignees and whoever raised it.
  const link = `/tickets/${t.id}`
  if (status === 'in_testing') notify(await qaIds(), { title: 'Ready for testing', body: `${t.ticket_no}: ${t.title} (from ${req.user.name})`, url: link }, req.user.id)
  // A client who raised it hears only about delivery, never the internal steps.
  const [raiser] = await query("SELECT role FROM users WHERE id = ?", [t.created_by])
  const tellRaiser = raiser?.role !== "client" || ["completed", "closed"].includes(status)
  if (status !== "in_testing") notify([...(await ticketPeople(t.id)), ...(tellRaiser ? [t.created_by] : [])], { title: `${t.ticket_no} is ${LABEL[status]}`, body: `${req.user.name} moved "${t.title}" to ${LABEL[status]}${note ? `: ${note}` : ''}`, url: link }, req.user.id)
  return res.json({ ok: true, stopped_timers: stopped })
})

// Client raises a change on a delivered ticket ("not working" / changes needed): reopens it to Open
// and records their note and a voice recording (same voice feature as raising a ticket). The team
// then works on it again. All voice recordings are kept and shown to the team on the detail page.
r.post('/:id/client-change', requirePerm('tickets', 'view'), receiveOneVoice, async (req, res) => {
  try {
    if (!isClient(req)) throw fail(403, 'This is available only for client logins.')
    const t = await getTicket(req.params.id, req)
    const { note } = z.object({ note: opt(5000) }).parse(req.body)
    if (!note && !req.file) throw fail(400, 'Add a note or a voice recording describing the change needed.')
    await transaction(async tx => {
      if (t.status !== 'open') {
        await tx.query("UPDATE tickets SET status = 'open', completed_at = NULL, closed_at = NULL WHERE id = ?", [t.id])
        await log(tx, t.id, req.user.id, 'status', `${LABEL[t.status] || t.status} → Open (client: changes needed)`)
      }
      if (note) await tx.query("INSERT INTO ticket_comments (ticket_id, user_id, body, source) VALUES (?, ?, ?, 'comment')", [t.id, req.user.id, note])
      if (req.file) {
        const stored = await saveUpload({ dir: VOICE_DIR, folder: 'ticket_voice', prefix: 'vn', ext: voiceExt(req.file.mimetype), buffer: req.file.buffer, mimetype: req.file.mimetype })
        await tx.query('INSERT INTO ticket_voice_notes (ticket_id, stored_name, mime_type, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?)',
          [t.id, stored, req.file.mimetype, req.file.size, req.user.id])
      }
      await log(tx, t.id, req.user.id, 'client changes', note ? note.slice(0, 120) : 'voice note')
    })
    res.json({ ok: true })
  } catch (e) { if (req.file?.path) fs.rm(req.file.path, { force: true }, () => {}); throw e }
})

// Tickets are never deleted (owner's rule, 2026-12-08): close them instead.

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
  if (a.stored_name) await removeUpload(DIR, a.stored_name)
  await log({ query }, a.ticket_id, req.user.id, 'removed attachment', a.original_name || a.url)
  res.json({ ok: true })
})

r.get('/files/:aid', requirePerm('tickets', 'view'), async (req, res) => {
  const [a] = await query("SELECT * FROM ticket_attachments WHERE id = ? AND kind = 'file'", [req.params.aid])
  if (a) await getTicket(a.ticket_id, req) // only people who can see the ticket get its files
  if (!a) return res.status(404).json({ error: 'File not found.' })
  if (isRemote(a.stored_name)) return res.redirect(a.stored_name) // stored in Blob
  const file = path.join(DIR, path.basename(a.stored_name))
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'File not found.' })
  res.setHeader('Content-Type', a.mime_type)
  res.setHeader('Content-Disposition', `${req.query.download || !/^(image\/|application\/pdf)/.test(a.mime_type) ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(a.original_name)}`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.sendFile(file)
})

// Voice recordings — internal only (never for client logins), play or download.
r.get('/voice-notes/:vid', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const [v] = await query('SELECT * FROM ticket_voice_notes WHERE id = ?', [req.params.vid])
  if (v) await getTicket(v.ticket_id, req) // only people who can see the ticket get its recordings
  if (!v) return res.status(404).json({ error: 'Recording not found.' })
  if (isRemote(v.stored_name)) return res.redirect(v.stored_name)
  const file = path.join(VOICE_DIR, path.basename(v.stored_name))
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Recording not found.' })
  res.setHeader('Content-Type', v.mime_type || 'audio/webm')
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(`voice-${v.id}${path.extname(v.stored_name)}`)}`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Accept-Ranges', 'bytes')
  res.sendFile(file)
})

// ---------- New-work approval + timeline (admins only) ----------
// Approve a pending "New work" ticket so its timer can run.
r.post('/:id/approve', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  if (!isAdmin(req)) throw fail(403, 'Only an admin can approve a ticket.')
  const t = await getTicket(req.params.id, req)
  if (t.approval !== 'pending') throw fail(400, t.approval === 'approved' ? 'This ticket is already approved.' : 'This ticket does not need approval.')
  await transaction(async tx => {
    await tx.query("UPDATE tickets SET approval = 'approved', approved_by = ?, approved_at = NOW() WHERE id = ?", [req.user.id, t.id])
    await log(tx, t.id, req.user.id, 'approved', t.ticket_no)
  })
  // Now that it's approved, the assigned team gets its "assigned to you" mail (held back while pending).
  const assignees = (await query('SELECT employee_id FROM ticket_assignees WHERE ticket_id = ?', [t.id])).map(r => r.employee_id)
  const [proj] = await query('SELECT id, name FROM project_master WHERE id = ?', [t.project_id])
  const ticketMeta = { id: t.id, ticket_no: t.ticket_no, title: t.title, type: t.type, priority: t.priority, description: t.description }
  notifyAssignees(ticketMeta, proj, assignees, req.user.name, req.user.id).catch(() => {})
  res.json({ ok: true })
})

// Add a timeline entry: a manual work+time line, or an uploaded file (image / PDF / Excel).
r.post('/:id/timeline', requirePerm('tickets', 'view'), receiveTimeline, async (req, res) => {
  try {
    noClient(req)
    if (!isAdmin(req)) throw fail(403, 'Only an admin can add timeline entries.')
    const t = await getTicket(req.params.id, req)
    if (req.file) {
      const stored = await saveUpload({ dir: TIMELINE_DIR, folder: 'ticket_timeline', prefix: 'tl', ext: path.extname(req.file.originalname).toLowerCase().slice(0, 10), buffer: req.file.buffer, mimetype: req.file.mimetype })
      await query('INSERT INTO ticket_timeline (ticket_id, kind, stored_name, original_name, mime_type, size_bytes, created_by) VALUES (?, "file", ?, ?, ?, ?, ?)',
        [t.id, stored, req.file.originalname.slice(0, 255), req.file.mimetype, req.file.size, req.user.id])
    } else {
      const b = z.object({ work: z.string().trim().min(1, 'Describe the work.').max(500), minutes: z.coerce.number().int().min(0).max(100000).default(0) }).parse(req.body)
      await query('INSERT INTO ticket_timeline (ticket_id, kind, work, minutes, created_by) VALUES (?, "manual", ?, ?, ?)', [t.id, b.work, b.minutes, req.user.id])
    }
    res.status(201).json({ ok: true })
  } catch (e) { if (req.file?.path) fs.rm(req.file.path, { force: true }, () => {}); throw e }
})

r.delete('/:id/timeline/:tid', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  if (!isAdmin(req)) throw fail(403, 'Only an admin can remove timeline entries.')
  const [e] = await query('SELECT * FROM ticket_timeline WHERE id = ? AND ticket_id = ?', [req.params.tid, req.params.id])
  if (!e) throw fail(404, 'Timeline entry not found.')
  await query('DELETE FROM ticket_timeline WHERE id = ?', [e.id])
  if (e.stored_name) await removeUpload(TIMELINE_DIR, e.stored_name)
  res.json({ ok: true })
})

// Download / view a timeline file (internal only).
r.get('/timeline-files/:tid', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const [e] = await query("SELECT * FROM ticket_timeline WHERE id = ? AND kind = 'file'", [req.params.tid])
  if (e) await getTicket(e.ticket_id, req)
  if (!e) return res.status(404).json({ error: 'File not found.' })
  if (isRemote(e.stored_name)) return res.redirect(e.stored_name)
  const file = path.join(TIMELINE_DIR, path.basename(e.stored_name))
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'File not found.' })
  res.setHeader('Content-Type', e.mime_type)
  res.setHeader('Content-Disposition', `${req.query.download || !/^(image\/|application\/pdf)/.test(e.mime_type) ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(e.original_name)}`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.sendFile(file)
})

// Comments.
r.post('/:id/comments', requirePerm('tickets', 'view'), async (req, res) => {
  const { body } = z.object({ body: z.string().trim().min(1, 'Write a comment.').max(5000) }).parse(req.body)
  const t = await getTicket(req.params.id, req)
  const { insertId } = await query('INSERT INTO ticket_comments (ticket_id, user_id, body) VALUES (?, ?, ?)', [t.id, req.user.id, body])
  notify([...(await ticketPeople(t.id)), t.created_by], { title: `New comment on ${t.ticket_no}`, body: `${req.user.name}: ${body.slice(0, 120)}`, url: `/tickets/${t.id}` }, req.user.id)
  res.status(201).json({ id: insertId })
})

// Timer: start / pause / resume / stop. One running timer per person across all tickets.
// Start / pause / resume / stop my timer on a ticket. Shared by the web route below and the desktop agent.
export async function runTicketTimer(req, ticketId, b, { scoped = true } = {}) {
  const t = await getTicket(ticketId, scoped ? req : null) // the agent skips the list scope: the assignee check below is the rule
  // Only the people assigned to the ticket run its timer (stop stays allowed so nobody is left with one running).
  // Testers aren't assignees, but they time the testing of any ticket that is in testing.
  const qaTesting = isQa(req) && t.status === 'in_testing'
  if (b.action !== 'stop' && !qaTesting && !(await isAssignee(t.id, req.user.id))) throw fail(403, 'Only the people assigned to this ticket can start, pause or resume its timer.')
  if (t.approval === 'pending' && (b.action === 'start' || b.action === 'resume')) throw fail(409, 'This “New work” ticket is waiting for an admin’s approval before work can start.')
  if ((b.action === 'start' || b.action === 'resume')) {
    // Developer-completed or done tickets can't be timed; one in testing can be timed only by the testing team.
    if (['dev_completed', 'completed', 'closed'].includes(t.status)) throw fail(409, `This ticket is ${LABEL[t.status].toLowerCase()}. Move it back to another status to start a timer.`)
    if (t.status === 'in_testing' && !isQa(req)) throw fail(409, 'This ticket is with the testing team. You can’t track time on it until it comes back.')
  }
  const out = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id]) // one click at a time per person
    const s = await timerState(tx, t.id, req.user.id)
    const closeOpen = () => tx.query('UPDATE ticket_time_logs SET ended_at = NOW(), seconds = TIMESTAMPDIFF(SECOND, started_at, NOW()) WHERE ticket_id = ? AND user_id = ? AND ended_at IS NULL', [t.id, req.user.id])
    const openNew = async () => {
      const [other] = await tx.query(
        'SELECT t.id, t.ticket_no FROM ticket_time_logs l JOIN tickets t ON t.id = l.ticket_id WHERE l.user_id = ? AND l.ended_at IS NULL AND l.ticket_id <> ? LIMIT 1', [req.user.id, t.id])
      if (other) {
        // Auto-switch: stop the other ticket's timer (time saved), then start here.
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
  return out
}

r.post('/:id/timer', requirePerm('tickets', 'view'), async (req, res) => {
  noClient(req)
  const b = z.object({ action: z.enum(['start', 'pause', 'resume', 'stop']), note: opt(1000), switch: z.boolean().optional() }).parse(req.body)
  res.json(await runTicketTimer(req, req.params.id, b))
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
