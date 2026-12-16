// Project master: details, type, contacts, documents, client logins (by email, 4-digit PIN) and assigned employees.
// Projects are never deleted (set inactive). Client PINs are emailed only from the key button (resend-client-pins).
import { Router } from 'express'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import multer from 'multer'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import config from '../config.js'
import { requirePerm } from '../middleware/permissions.js'
import { setPin, mailPin } from '../pin.js'
import { saveUpload, removeUpload, isRemote } from '../storage.js'
import { mailAssigned } from '../projectMail.js'

const r = Router()
const fail = (status, message) => Object.assign(new Error(message), { status })
// For now, copy every client login PIN to this address for visibility/testing.
const opt = max => z.preprocess(v => (v === '' || v == null ? null : v), z.string().trim().max(max).nullable())
const dial = z.preprocess(v => (v === '' || v == null ? null : v), z.string().regex(/^\+\d{1,4}$/, 'Pick a country code.').nullable())
const phoneNo = z.preprocess(v => (v === '' || v == null ? null : String(v).replace(/\D/g, '')), z.string().regex(/^\d{4,15}$/, 'Enter a valid contact no.').nullable())

const schema = z.object({
  name: z.string({ message: 'Project Name is required.' }).trim().min(1, 'Project Name is required.').max(160),
  ticket_prefix: z.string({ message: 'Ticket Abbreviation is required.' }).trim().toUpperCase().regex(/^[A-Z0-9]{1,10}$/, 'Ticket Abbreviation: letters and numbers only (up to 10).'),
  project_type: z.string({ message: 'Select the type of project.' }).trim().min(1, 'Select the type of project.').max(80),
  client_name: z.string({ message: 'Company Name is required.' }).trim().min(1, 'Company Name is required.').max(160),
  address: opt(255),
  contact_person: z.string({ message: 'Contact Person is required.' }).trim().min(1, 'Contact Person is required.').max(160),
  contact_dial: dial,
  contact_phone: phoneNo,
  secondary_contact_person: opt(160),
  secondary_contact_dial: dial,
  secondary_contact_phone: phoneNo,
  status: z.enum(['active', 'inactive']).default('active'),
  client_emails: z.array(z.string().trim().toLowerCase().email('Enter valid client emails.').max(190)).min(1, 'Add at least one client email.').max(30)
    .transform(a => [...new Set(a)]),
}).superRefine((v, ctx) => {
  if (v.contact_phone && !v.contact_dial) ctx.addIssue({ code: 'custom', path: ['contact_dial'], message: 'Pick a country code.' })
  if (v.secondary_contact_phone && !v.secondary_contact_person) ctx.addIssue({ code: 'custom', path: ['secondary_contact_person'], message: 'Enter the secondary contact person.' })
  if (v.secondary_contact_phone && !v.secondary_contact_dial) ctx.addIssue({ code: 'custom', path: ['secondary_contact_dial'], message: 'Pick a country code.' })
})
const COLS = ['name', 'ticket_prefix', 'project_type', 'client_name', 'address', 'contact_person', 'contact_dial', 'contact_phone',
  'secondary_contact_person', 'secondary_contact_dial', 'secondary_contact_phone', 'status']

const group = (list, f) => list.reduce((m, x) => m.set(x.project_id, [...(m.get(x.project_id) || []), f(x)]), new Map())
const docOut = d => ({ id: d.id, name: d.original_name, size: d.size_bytes, mime: d.mime, created_at: d.created_at })

r.get('/', requirePerm('projects', 'view'), async (req, res) => {
  const activeOnly = req.query.status === 'active'
  const [rows, clients, members, docs] = await Promise.all([
    query(`SELECT id, ${COLS.join(', ')}, created_at, updated_at FROM project_master ${activeOnly ? "WHERE status = 'active' ORDER BY name" : 'ORDER BY id DESC'}`),
    query('SELECT pc.project_id, u.email FROM project_clients pc JOIN users u ON u.id = pc.user_id ORDER BY u.email'),
    // QA / testers are virtual members of every active project (never stored as rows), so they show on each team.
    query(`SELECT project_id, id, name, photo, emp_no, email, role_name, is_qa FROM (
             SELECT pm.project_id, e.id, e.name, e.photo, e.emp_no, e.email, r.name AS role_name, r.is_qa
               FROM project_master_members pm JOIN employees e ON e.id = pm.employee_id LEFT JOIN roles r ON r.id = e.role_id
             UNION
             SELECT p.id AS project_id, e.id, e.name, e.photo, e.emp_no, e.email, r.name AS role_name, r.is_qa
               FROM project_master p JOIN roles r ON r.is_qa = 1 JOIN employees e ON e.role_id = r.id
              WHERE p.status = 'active' AND e.status NOT IN ('resigned','terminated','inactive')
           ) m ORDER BY name`),
    query('SELECT * FROM project_documents ORDER BY id'),
  ])
  const cBy = group(clients, c => c.email), dBy = group(docs, docOut)
  const mBy = group(members, m => ({ id: m.id, name: m.name, photo: m.photo, emp_no: m.emp_no, email: m.email, role_name: m.role_name, is_qa: m.is_qa }))
  res.json({ projects: rows.map(p => ({ ...p, client_emails: cBy.get(p.id) || [], members: mBy.get(p.id) || [], documents: dBy.get(p.id) || [] })) })
})

// ---- Type of project: the dropdown list; anyone who can add a project may add a new type ----
r.get('/types', requirePerm('projects', 'view'), async (req, res) => {
  res.json({ types: (await query('SELECT name FROM project_types ORDER BY id')).map(t => t.name) })
})
r.post('/types', requirePerm('projects', ['create', 'edit']), async (req, res) => {
  const { name } = z.object({ name: z.string({ message: 'Enter the type of project.' }).trim().min(1, 'Enter the type of project.').max(80) }).parse(req.body)
  await query('INSERT IGNORE INTO project_types (name) VALUES (?)', [name])
  res.status(201).json({ name })
})

// Each client email gets one client login (shared across their projects). A new client gets a PIN
// by email when the project is saved; an existing client keeps theirs.
async function syncClients(tx, req, projectId, emails) {
  const ids = [], fresh = []
  for (const email of emails) {
    const [u] = await tx.query('SELECT id, role, status, name, login_pin FROM users WHERE email = ?', [email])
    if (u && u.role !== 'client') throw fail(409, `${email} already belongs to an employee login. Use a different client email.`)
    let id = u?.id
    if (!id) {
      const name = email.split('@')[0]
      ;({ insertId: id } = await tx.query(
        "INSERT INTO users (name, email, password_hash, role, status, must_change_password, created_by) VALUES (?, ?, ?, 'client', 'active', 0, ?)",
        [name, email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), req.user.id]))
    } else if (u.status !== 'active') await tx.query("UPDATE users SET status = 'active' WHERE id = ?", [id])
    ids.push(id)
    // A client with no PIN yet gets one now; it is emailed once the save has gone through.
    if (!u?.login_pin) fresh.push({ name: u?.name || email.split('@')[0], email, pin: await setPin(tx, id) })
  }
  const before = await tx.query('SELECT user_id FROM project_clients WHERE project_id = ?', [projectId])
  await tx.query('DELETE FROM project_clients WHERE project_id = ?', [projectId])
  for (const id of ids) await tx.query('INSERT INTO project_clients (project_id, user_id) VALUES (?, ?)', [projectId, id])
  // A client left with no project can no longer sign in.
  for (const b of before) {
    if (ids.includes(b.user_id)) continue
    const [still] = await tx.query('SELECT 1 FROM project_clients WHERE user_id = ? LIMIT 1', [b.user_id])
    if (!still) await tx.query("UPDATE users SET status = 'deactivated' WHERE id = ? AND role = 'client'", [b.user_id])
  }
  return fresh
}

const save = async (req, id) => {
  const body = schema.parse(req.body)
  const [dup] = await query('SELECT name FROM project_master WHERE ticket_prefix = ? AND id <> ?', [body.ticket_prefix, id || 0])
  let fresh = []
  if (dup) throw fail(409, `Ticket Abbreviation ${body.ticket_prefix} is already used by “${dup.name}”.`)
  await transaction(async tx => {
    if (id) {
      const { affectedRows } = await tx.query(`UPDATE project_master SET ${COLS.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, [...COLS.map(c => body[c]), id])
      if (!affectedRows) throw fail(404, 'Project not found.')
    } else {
      ;({ insertId: id } = await tx.query(`INSERT INTO project_master (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})`, COLS.map(c => body[c])))
    }
    fresh = await syncClients(tx, req, id, body.client_emails)
  })
  let pinsMailed = 0
  if (!req.body?.skip_pin_mail) for (const c of fresh) if (await mailPin(c, c.pin, 'client')) pinsMailed++
  return { id, newClients: fresh.length, pinsMailed }
}

r.post('/', requirePerm('projects', 'create'), async (req, res) => res.status(201).json(await save(req, null)))
r.put('/:id', requirePerm('projects', 'edit'), async (req, res) => res.json({ ok: true, ...(await save(req, Number(req.params.id))) }))

// Email login PINs to exactly the addresses listed (body.emails). Nothing is added to the project:
// each address gets its own email with its own PIN, and no one is copied. An address that already
// has a login keeps its PIN (a login without one gets a new PIN); an address with no login gets a
// new client login (not linked to any project) and a new PIN.
r.post('/:id/resend-client-pins', requirePerm('projects', 'edit'), async (req, res) => {
  const pid = Number(req.params.id)
  const [proj] = await query('SELECT id, name FROM project_master WHERE id = ?', [pid])
  if (!proj) throw fail(404, 'Project not found.')
  const { emails } = z.object({ emails: z.array(z.string().trim().toLowerCase().email('Enter valid email addresses.')).min(1, 'Add at least one email.').max(100) }).parse(req.body)
  const mails = await transaction(async tx => {
    const out = []
    for (const email of [...new Set(emails)]) {
      let [u] = await tx.query('SELECT id, name, email, role, status, login_pin FROM users WHERE email = ?', [email])
      if (!u) {
        const { insertId } = await tx.query(
          "INSERT INTO users (name, email, password_hash, role, status, must_change_password, created_by) VALUES (?, ?, ?, 'client', 'active', 0, ?)",
          [email.split('@')[0], email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), req.user.id])
        u = { id: insertId, name: email.split('@')[0], email }
      } else if (u.role === 'client' && u.status !== 'active') await tx.query("UPDATE users SET status = 'active' WHERE id = ?", [u.id])
      // Only the PIN's hash is stored, so a re-invite gets a fresh PIN.
      out.push({ name: u.name, email: u.email, pin: await setPin(tx, u.id), why: u.role === 'client' || !u.role ? 'client' : 'new' })
    }
    return out
  })
  let sent = 0
  for (const m of mails) if (await mailPin({ name: m.name, email: m.email }, m.pin, m.why)) sent++
  res.json({ ok: true, clients: mails.length, sent })
})

// Employees assigned to the project.
r.put('/:id/members', requirePerm('projects', 'edit'), async (req, res) => {
  const { employee_ids } = z.object({ employee_ids: z.array(z.coerce.number().int().positive()).max(500) }).parse(req.body)
  // QA / testers are virtual members of every project — never store them as explicit rows (no assignment email, nothing to unassign).
  const qaIds = new Set((await query('SELECT e.id FROM employees e JOIN roles r ON r.id = e.role_id WHERE r.is_qa = 1')).map(r => r.id))
  const ids = [...new Set(employee_ids)].filter(id => !qaIds.has(id))
  const before = new Set((await query('SELECT employee_id FROM project_master_members WHERE project_id = ?', [req.params.id])).map(m => m.employee_id))
  await transaction(async tx => {
    const [p] = await tx.query('SELECT id FROM project_master WHERE id = ?', [req.params.id])
    if (!p) throw fail(404, 'Project not found.')
    if (ids.length) {
      const found = await tx.query(`SELECT id FROM employees WHERE id IN (${ids.map(() => '?').join(',')})`, ids)
      if (found.length !== ids.length) throw fail(400, 'One of the employees no longer exists.')
    }
    await tx.query('DELETE FROM project_master_members WHERE project_id = ?', [p.id])
    for (const e of ids) await tx.query('INSERT INTO project_master_members (project_id, employee_id) VALUES (?, ?)', [p.id, e])
  })
  // Everyone newly assigned gets the project details, with its documents attached.
  const added = ids.filter(id => !before.has(id))
  let mailed = 0
  if (added.length) {
    const [project] = await query('SELECT * FROM project_master WHERE id = ?', [req.params.id])
    const employees = await query(`SELECT name, email FROM employees WHERE id IN (${added.map(() => '?').join(',')})`, added)
    const docs = await query('SELECT * FROM project_documents WHERE project_id = ? ORDER BY id', [req.params.id])
    mailed = await mailAssigned({ employees, project, docs, assignedBy: req.user.name })
  }
  res.json({ ok: true, added: added.length, mailed })
})

// ---- Documents: up to 2 MB each; shown in View details and attached to the assignment email ----
const DOC_DIR = path.join(config.uploadDir, 'projects')
const DOC_TYPES = /^(application\/(pdf|msword|vnd\.openxmlformats-officedocument\.[\w.]+|vnd\.ms-excel|vnd\.ms-powerpoint|zip|x-zip-compressed)|image\/(png|jpe?g|webp|gif)|text\/(plain|csv))$/
const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => (DOC_TYPES.test(file.mimetype) ? cb(null, true)
    : cb(Object.assign(new Error('Upload a PDF, Word, Excel, PowerPoint, image, text or ZIP file.'), { status: 400 }))),
})
const uploadOne = (req, res, next) => docUpload.single('file')(req, res, e => (e?.code === 'LIMIT_FILE_SIZE' ? next(fail(400, 'Each document must be 2 MB or smaller.')) : next(e)))

r.post('/:id/documents', requirePerm('projects', ['create', 'edit']), uploadOne, async (req, res) => {
  if (!req.file) throw fail(400, 'No file received.')
  const [p] = await query('SELECT id FROM project_master WHERE id = ?', [req.params.id])
  if (!p) throw fail(404, 'Project not found.')
  const stored = await saveUpload({ dir: DOC_DIR, folder: 'projects', prefix: `proj${p.id}`, ext: path.extname(req.file.originalname).toLowerCase(), buffer: req.file.buffer, mimetype: req.file.mimetype })
  const { insertId } = await query('INSERT INTO project_documents (project_id, stored_name, original_name, mime, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
    [p.id, stored, req.file.originalname.slice(0, 255), req.file.mimetype, req.file.size, req.user.id])
  res.status(201).json({ id: insertId, name: req.file.originalname, size: req.file.size })
})

// Download / open a document (signed-in users who can view projects).
r.get('/:id/documents/:docId', requirePerm('projects', 'view'), async (req, res) => {
  const [d] = await query('SELECT * FROM project_documents WHERE id = ? AND project_id = ?', [req.params.docId, req.params.id])
  if (!d) throw fail(404, 'Document not found.')
  if (isRemote(d.stored_name)) return res.redirect(d.stored_name)
  const file = path.join(DOC_DIR, path.basename(d.stored_name))
  if (!fs.existsSync(file)) throw fail(404, 'Document file is missing.')
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(d.original_name)}"`)
  res.type(d.mime || 'application/octet-stream').sendFile(file)
})

// Remove one attached document (from the edit form).
r.delete('/:id/documents/:docId', requirePerm('projects', 'edit'), async (req, res) => {
  const [d] = await query('SELECT * FROM project_documents WHERE id = ? AND project_id = ?', [req.params.docId, req.params.id])
  if (!d) throw fail(404, 'Document not found.')
  await query('DELETE FROM project_documents WHERE id = ?', [d.id])
  await removeUpload(DOC_DIR, d.stored_name)
  res.json({ ok: true })
})

export default r
