// Employee master. Basic + professional information, with a photo upload.
// One person, one record: an employee with an email and an access role also has a login (users row),
// created and kept in step here. Admin only: this holds Aadhaar and bank details and creates logins.
import { Router } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import multer from 'multer'
import { z } from 'zod'
import { query, transaction, audit } from '../db.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import config from '../config.js'
import { requirePerm } from '../middleware/permissions.js'
import { setPin, mailPin } from '../pin.js'
import { saveUpload } from '../storage.js'

const r = Router()

// Slim, non-sensitive list for any signed-in user: the holiday calendar (birthdays, anniversaries)
// and the event participant picker need it even without access to the Employee master.
// Birthday is day + month only (no year, so no age); no phone, Aadhaar, bank or email.
r.get('/directory', async (req, res) => {
  const rows = await query(
    `SELECT e.id, e.emp_no, e.name, e.photo, e.status, e.join_date, r.name AS role_name,
            DATE_FORMAT(e.date_of_birth, '%m-%d') AS birthday
       FROM employees e
       LEFT JOIN roles r ON r.id = e.role_id
      ORDER BY e.name`,
  )
  res.json({ employees: rows })
})

if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.VERCEL) fs.mkdirSync(config.uploadDir, { recursive: true })

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
  fileFilter: (req, file, cb) =>
    /^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype) ? cb(null, true) : cb(Object.assign(new Error('Please upload an image (PNG, JPG, WEBP or GIF).'), { status: 400 })),
})

const d = v => (v === '' || v == null ? null : v)
const dateStr = z.preprocess(d, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.').nullable()) // optional date
const reqDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'This date is required.')
const text = max => z.preprocess(d, z.string().trim().max(max).nullable())

const empSchema = z.object({
  emp_no: z.string().trim().min(1, 'Employee number is required.').max(40),
  name: z.string().trim().min(1, 'Full name is required.').max(160),
  email: z.string({ message: 'Email is required.' }).trim().toLowerCase().min(1, 'Email is required.').max(190).email('Enter a valid email address.'),
  // Basic information — all required
  date_of_birth: reqDate,
  blood_group: z.enum(['A+', 'A-', 'A1+', 'A1-', 'A2+', 'A2-', 'B+', 'B-', 'AB+', 'AB-', 'A1B+', 'A1B-', 'A2B+', 'A2B-', 'O+', 'O-'], { message: 'Select a blood group.' }),
  phone: z.string().regex(/^\d{10}$/, 'Enter a 10-digit mobile number.'),
  emergency_contact: z.string().regex(/^\d{10}$/, 'Enter a 10-digit mobile number.'),
  emergency_contact_name: z.string().trim().min(1, 'Emergency contact name is required.').max(160),
  address: z.string().trim().min(1, 'Address is required.').max(500),
  // Assets — all optional
  laptop_type: z.preprocess(d, z.enum(['office', 'personal']).nullable()),
  laptop_code: text(80),
  assets: z.preprocess(v => (Array.isArray(v) ? v : []), z.array(z.enum(['charger', 'mouse', 'keyboard', 'laptop_bag'])))
    .transform(a => (a.length ? JSON.stringify([...new Set(a)]) : null)),
  aadhar_no: z.string().regex(/^\d{12}$/, 'Enter a 12-digit Aadhaar number.'),
  photo: text(255), // optional
  // Professional information
  role_id: z.preprocess(v => (v === '' || v == null ? null : Number(v)), z.number({ message: 'Select a role.' }).int().positive()),
  join_date: reqDate,
  last_date: dateStr, // optional
  status: z.enum(['active', 'inactive', 'notice_period', 'resigned', 'terminated']).default('active'),
  // is_admin is not edited here: it is changed directly in the database.
  // Login: both or neither. Email signs in; access role decides what they can open and whether attendance is tracked.
  email: z.preprocess(v => (v === '' || v == null ? null : String(v).trim().toLowerCase()), z.string().email('Enter a valid email.').max(190).nullable()),
  access_role: z.preprocess(d, z.enum(['admin', 'tl', 'developer', 'designer', 'tester'], { message: 'Select an access role.' }).nullable()),
  // Banking information — all optional
  bank_name: text(120),
  account_no: text(34),
  ifsc: text(15),
  branch_name: text(120),
})

// ---- My profile: any signed-in user sees and edits their whole employee record ----
// (Only is_admin and the login link stay out of reach; is_admin is changed in the database.)
const PROFILE_COLS = ['emp_no', 'name', 'email', 'photo', 'date_of_birth', 'blood_group', 'phone', 'emergency_contact_name', 'emergency_contact', 'address', 'aadhar_no',
  'role_id', 'status', 'join_date', 'last_date', 'laptop_type', 'laptop_code', 'assets', 'bank_name', 'account_no', 'ifsc', 'branch_name']
r.get('/me', async (req, res) => {
  const [row] = await query(
    `SELECT e.id, e.emp_no, e.name, e.email, e.photo, DATE_FORMAT(e.date_of_birth, '%Y-%m-%d') AS date_of_birth, e.blood_group, e.phone,
            e.emergency_contact_name, e.emergency_contact, e.address, e.aadhar_no, e.bank_name, e.account_no, e.ifsc, e.branch_name,
            DATE_FORMAT(e.join_date, '%Y-%m-%d') AS join_date, DATE_FORMAT(e.last_date, '%Y-%m-%d') AS last_date, e.status, e.role_id,
            e.laptop_type, e.laptop_code, e.assets, r.name AS role_name
       FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.user_id = ?`, [req.user.id])
  res.json({ profile: row || null })
})
// Same rules as the admin's form (empSchema), every field.
const profileSchema = empSchema.pick(Object.fromEntries(PROFILE_COLS.map(c => [c, true]))).extend({
  email: z.string({ message: 'Email is required.' }).trim().toLowerCase().min(1, 'Email is required.').max(190).email('Enter a valid email address.'),
})
r.put('/me', async (req, res) => {
  const body = profileSchema.parse(req.body)
  const [emp] = await query('SELECT id, user_id FROM employees WHERE user_id = ?', [req.user.id])
  if (!emp) return res.status(404).json({ error: 'No employee record is linked to your login.' })
  const [dupNo] = await query('SELECT id FROM employees WHERE emp_no = ? AND id <> ?', [body.emp_no, emp.id])
  if (dupNo) return res.status(409).json({ error: 'Another employee already has this employee number.' })
  const [dupMail] = await query('SELECT id FROM users WHERE email = ? AND id <> ?', [body.email, req.user.id])
  if (dupMail) return res.status(409).json({ error: 'This email is already used by another login.' })
  await transaction(async db => {
    await db.query(`UPDATE employees SET ${PROFILE_COLS.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, [...PROFILE_COLS.map(c => body[c]), emp.id])
    // The login carries the same name and email (they sign in with the PIN; email is where it is mailed).
    await db.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [body.name, body.email, req.user.id])
    await audit(db, req, 'profile_updated', 'employee', emp.id, {})
  })
  res.json({ ok: true })
})
r.post('/me/photo', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' })
  const stored = await saveUpload({ dir: config.uploadDir, folder: 'employees', prefix: 'emp', ext: path.extname(req.file.originalname).toLowerCase(), buffer: req.file.buffer, mimetype: req.file.mimetype })
  res.status(201).json({ photo: stored })
})

// Everything below is the Employee master itself: admin only.
r.use(requireAuth, requireRole('admin'))

// access_role is written here; user_id is set by syncLogin (the employee's login) below.
const COLS = ['emp_no', 'name', 'email', 'access_role', 'date_of_birth', 'blood_group', 'phone', 'emergency_contact', 'emergency_contact_name', 'address', 'laptop_type', 'laptop_code', 'assets', 'aadhar_no', 'photo', 'role_id', 'join_date', 'last_date', 'status', 'bank_name', 'account_no', 'ifsc', 'branch_name']

// Photo upload -> returns the stored filename, which the form then saves on the employee.
r.post('/photo', requirePerm('employees', ['create', 'edit']), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' })
  const stored = await saveUpload({ dir: config.uploadDir, folder: 'employees', prefix: 'emp', ext: path.extname(req.file.originalname).toLowerCase(), buffer: req.file.buffer, mimetype: req.file.mimetype })
  res.status(201).json({ photo: stored })
})

r.get('/', requirePerm('employees', 'view'), async (req, res) => {
  const rows = await query(
    `SELECT e.*, r.name AS role_name, u.status AS login_status, u.last_login_at, u.must_change_password
       FROM employees e
       LEFT JOIN roles r ON r.id = e.role_id
       LEFT JOIN users u ON u.id = e.user_id
      ORDER BY e.created_at DESC`,
  )
  res.json({ employees: rows })
})

r.get('/:id', requirePerm('employees', 'view'), async (req, res) => {
  const [row] = await query(
    `SELECT e.*, r.name AS role_name FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.id = ?`,
    [req.params.id],
  )
  if (!row) return res.status(404).json({ error: 'Employee not found.' })
  res.json({ employee: row })
})

// Working statuses keep the login open; resigned / terminated / inactive close it.
const loginOpen = status => status === 'active' || status === 'notice_period'
const fail = (status, message) => Object.assign(new Error(message), { status })

// Creates, links or updates the login that belongs to this employee.
// Returns a temporary password only when a new login was made.
async function syncLogin(db, req, empId, body) {
  // The form no longer asks for an access role: an email alone gives a regular login
  // (an existing employee keeps the access role they already have).
  if (body.email && !body.access_role) {
    const [cur] = await db.query('SELECT access_role FROM employees WHERE id = ?', [empId])
    body.access_role = cur?.access_role || 'developer'
    await db.query('UPDATE employees SET access_role = ? WHERE id = ?', [body.access_role, empId])
  }
  if (!!body.email !== !!body.access_role) throw fail(400, 'For a login, give both an email and an access role (or neither).')
  const [emp] = await db.query('SELECT user_id FROM employees WHERE id = ?', [empId])
  if (!body.email) {
    // No login wanted: close an existing one rather than delete it (attendance history stays).
    if (emp?.user_id) await db.query("UPDATE users SET status = 'deactivated' WHERE id = ?", [emp.user_id])
    return null
  }
  if (emp?.user_id === req.user.id && (body.access_role !== 'admin' || !loginOpen(body.status)))
    throw fail(400, 'You cannot remove your own admin access.')
  const status = loginOpen(body.status) ? 'active' : 'deactivated'
  let userId = emp?.user_id
  if (!userId) {
    // An existing login with this email is linked instead of making a second one.
    const [existing] = await db.query('SELECT id, role FROM users WHERE email = ?', [body.email])
    if (existing?.role === 'client') throw fail(409, 'This email belongs to a client login.')
    if (existing) {
      const [taken] = await db.query('SELECT id FROM employees WHERE user_id = ? AND id <> ?', [existing.id, empId])
      if (taken) throw fail(409, 'This email is already linked to another employee.')
      userId = existing.id
    }
  }
  if (userId) {
    await db.query('UPDATE users SET name = ?, email = ?, role = ?, status = ? WHERE id = ?', [body.name, body.email, body.access_role, status, userId])
    await db.query('UPDATE employees SET user_id = ? WHERE id = ?', [userId, empId])
    await audit(db, req, 'login_updated', 'user', userId, { employee: empId, role: body.access_role, status })
    // Editing never changes an existing PIN. Only a login that has no PIN yet gets one (and the email).
    const [has] = await db.query('SELECT login_pin FROM employees WHERE id = ?', [empId])
    if (has?.login_pin) return null
    const pin = await setPin(db, userId)
    if (status === 'active') await mailPin({ name: body.name, email: body.email }, pin)
    return pin
  }
  // New login: a 4-digit PIN, emailed to the employee (and shown once to the admin).
  const { insertId } = await db.query(
    'INSERT INTO users (name, email, password_hash, role, status, must_change_password, created_by) VALUES (?, ?, ?, ?, ?, 0, ?)',
    [body.name, body.email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), body.access_role, status, req.user.id])
  await db.query('UPDATE employees SET user_id = ? WHERE id = ?', [insertId, empId])
  const pin = await setPin(db, insertId)
  await audit(db, req, 'login_created', 'user', insertId, { employee: empId, role: body.access_role })
  if (status === 'active') await mailPin({ name: body.name, email: body.email }, pin)
  return pin
}

const dupMessage = e => e.code !== 'ER_DUP_ENTRY' ? null
  : /email/.test(e.sqlMessage || '') ? 'Another employee already uses this email.' : 'An employee with this number already exists.'

const parse = b => { const body = empSchema.parse(b); if (body.laptop_type !== 'office') body.laptop_code = null; return body }

r.post('/', requirePerm('employees', 'create'), async (req, res) => {
  const body = parse(req.body)
  try {
    const out = await transaction(async db => {
      const { insertId } = await db.query(
        `INSERT INTO employees (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})`,
        COLS.map(c => body[c] ?? null),
      )
      return { id: insertId, tempPassword: await syncLogin(db, req, insertId, body) }
    })
    res.status(201).json(out)
  } catch (e) {
    const m = dupMessage(e)
    if (m) return res.status(409).json({ error: m })
    throw e
  }
})

r.put('/:id', requirePerm('employees', 'edit'), async (req, res) => {
  const body = parse(req.body)
  try {
    const out = await transaction(async db => {
      const { affectedRows } = await db.query(
        `UPDATE employees SET ${COLS.map(c => `${c} = ?`).join(', ')} WHERE id = ?`,
        [...COLS.map(c => body[c] ?? null), req.params.id],
      )
      if (!affectedRows) throw fail(404, 'Employee not found.')
      return { ok: true, tempPassword: await syncLogin(db, req, +req.params.id, body) }
    })
    res.json(out)
  } catch (e) {
    const m = dupMessage(e)
    if (m) return res.status(409).json({ error: m })
    throw e
  }
})

// No admin "new PIN": a PIN changes only through Forgot PIN on the sign-in page (owner's rule, 2026-12-01).

// Deleting an employee closes their login (kept for attendance history), then removes the record.
r.delete('/:id', requirePerm('employees', 'edit'), async (req, res) => {
  const [emp] = await query('SELECT user_id FROM employees WHERE id = ?', [req.params.id])
  if (!emp) return res.status(404).json({ error: 'Employee not found.' })
  if (emp.user_id && emp.user_id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own employee record.' })
  await transaction(async db => {
    if (emp.user_id) await db.query("UPDATE users SET status = 'deactivated' WHERE id = ?", [emp.user_id])
    await db.query('DELETE FROM employees WHERE id = ?', [req.params.id])
  })
  res.json({ ok: true })
})

export default r
