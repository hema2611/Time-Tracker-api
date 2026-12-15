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
import { assertUnlocked, isProtectedUser, LOCK_MSG } from '../protected.js'

const r = Router()

// Slim, non-sensitive list for any signed-in user: the holiday calendar (birthdays, anniversaries)
// and the event participant picker need it even without access to the Employee master.
// Birthday is day + month only (no year, so no age); no phone, Aadhaar, bank or email.
r.get('/directory', async (req, res) => {
  const rows = await query(
    `SELECT e.id, e.emp_no, e.name, e.photo, e.status, e.join_date, r.name AS role_name, r.is_qa,
            DATE_FORMAT(e.date_of_birth, '%m-%d') AS birthday
       FROM employees e
       LEFT JOIN roles r ON r.id = e.role_id
      WHERE NOT EXISTS (SELECT 1 FROM users au WHERE au.id = e.user_id AND au.role = 'admin') -- admin is not a working employee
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

// Assets: a laptop comes with laptop accessories, a desktop with desktop parts.
export const LAPTOP_ASSETS = ['charger', 'mouse', 'keyboard', 'laptop_bag', 'headset']
export const DESKTOP_ASSETS = ['cpu', 'monitor', 'keyboard', 'mouse', 'power_cable', 'hdmi_cable', 'vga_cable', 'lan_cable', 'ups', 'webcam', 'headset', 'speakers']
const ALL_ASSETS = [...new Set([...LAPTOP_ASSETS, ...DESKTOP_ASSETS])]
const mobile = msg => z.string({ message: msg }).regex(/^\d{10}$/, msg)
const reqText = (max, msg) => z.string({ message: msg }).trim().min(1, msg).max(max)

const empSchema = z.object({
  emp_no: reqText(40, 'Employee No is required.'),
  name: reqText(160, 'Full Name is required.'),
  email: z.string({ message: 'Email is required.' }).trim().toLowerCase().min(1, 'Email is required.').max(190).email('Enter a valid email address.'),
  photo: text(255), // optional
  // Basic information
  date_of_birth: reqDate,
  gender: z.enum(['male', 'female', 'other'], { message: 'Select a gender.' }),
  marital_status: z.enum(['single', 'married', 'divorced', 'widowed'], { message: 'Select a marital status.' }),
  blood_group: z.enum(['A+', 'A-', 'A1+', 'A1-', 'A2+', 'A2-', 'B+', 'B-', 'AB+', 'AB-', 'A1B+', 'A1B-', 'A2B+', 'A2B-', 'O+', 'O-'], { message: 'Select a blood group.' }),
  phone: mobile('Enter a 10-digit mobile no.'),
  aadhar_no: z.string({ message: 'Enter a 12-digit Aadhaar no.' }).regex(/^\d{12}$/, 'Enter a 12-digit Aadhaar no.'),
  qualification: reqText(160, 'Qualification is required.'),
  experience_years: z.preprocess(v => (v === '' || v == null ? undefined : Number(v)),
    z.number({ message: 'Enter total years of experience.' }).min(0, 'Enter a valid number of years.').max(60, 'Enter a valid number of years.')),
  address: reqText(500, 'Door No & Street is required.'),
  city: reqText(80, 'City is required.'),
  state: reqText(80, 'State is required.'),
  pincode: z.string({ message: 'Enter a 6-digit pincode.' }).regex(/^\d{6}$/, 'Enter a 6-digit pincode.'),
  // Emergency information
  emergency_contact_name: reqText(160, 'Emergency Contact Name is required.'),
  emergency_contact: mobile('Enter a 10-digit mobile no.'),
  // Professional information (status is not on the form: new = active; Deactivate / Activate change it)
  department_id: z.preprocess(v => (v === '' || v == null ? null : Number(v)), z.number({ message: 'Select a department.' }).int().positive()),
  role_id: z.preprocess(v => (v === '' || v == null ? null : Number(v)), z.number({ message: 'Select a role.' }).int().positive()),
  join_date: reqDate,
  pay_scale: text(80), // optional
  // is_admin is not edited here: it is changed directly in the database.
  access_role: z.preprocess(d, z.enum(['admin', 'tl', 'developer', 'designer', 'tester'], { message: 'Select an access role.' }).nullable()),
  // Banking information — required
  bank_name: reqText(120, 'Bank Name is required.'),
  account_no: z.string({ message: 'Enter the account no.' }).trim().regex(/^\d{6,20}$/, 'Enter a valid account no (digits only).'),
  ifsc: z.string({ message: 'Enter the IFSC code.' }).trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC code, e.g. HDFC0001234.'),
  branch_name: reqText(120, 'Branch Name is required.'),
  // Assets — required: the system type; its code for office laptops and desktops; the accessories handed over
  laptop_type: z.enum(['office', 'personal', 'desktop'], { message: 'Select the system.' }),
  laptop_code: text(80),
  assets: z.preprocess(v => (Array.isArray(v) ? v : []), z.array(z.enum(ALL_ASSETS)))
    .transform(a => (a.length ? JSON.stringify([...new Set(a)]) : null)),
})
// The role must be one of the department's roles.
async function checkRole(body) {
  const [role] = await query('SELECT department_id FROM roles WHERE id = ?', [body.role_id])
  if (!role) throw Object.assign(new Error('Select a role.'), { status: 400 })
  if (role.department_id !== body.department_id) throw Object.assign(new Error('This role is not in the selected department.'), { status: 400 })
}
const parse = b => {
  const body = empSchema.parse(b)
  if (body.laptop_type === 'personal') body.laptop_code = null
  // Only the accessories that belong to the chosen system are kept.
  const fits = body.laptop_type === 'desktop' ? DESKTOP_ASSETS : LAPTOP_ASSETS
  if (body.assets) { const a = JSON.parse(body.assets).filter(x => fits.includes(x)); body.assets = a.length ? JSON.stringify(a) : null }
  return body
}

// ---- My profile: any signed-in user sees their whole employee record and edits all of it except
// Employee No, Role and Joining Date (and status, which only Deactivate / Activate change). ----
const LOCKED = ['emp_no', 'department_id', 'role_id', 'join_date', 'access_role']
const PROFILE_COLS = Object.keys(empSchema.shape).filter(c => !LOCKED.includes(c))
r.get('/me', async (req, res) => {
  const [row] = await query(
    `SELECT e.*, DATE_FORMAT(e.date_of_birth, '%Y-%m-%d') AS date_of_birth, DATE_FORMAT(e.join_date, '%Y-%m-%d') AS join_date,
            r.name AS role_name, d.name AS department_name
       FROM employees e LEFT JOIN roles r ON r.id = e.role_id LEFT JOIN departments d ON d.id = e.department_id WHERE e.user_id = ?`, [req.user.id])
  if (row) for (const k of ['login_pin', 'user_id', 'is_admin']) delete row[k]
  res.json({ profile: row || null })
})
r.put('/me', async (req, res) => {
  if (await isProtectedUser(query, req.user.id)) return res.status(403).json({ error: LOCK_MSG })
  const [emp] = await query('SELECT * FROM employees WHERE user_id = ?', [req.user.id])
  if (!emp) return res.status(404).json({ error: 'No employee record is linked to your login.' })
  // The locked fields come from the record, so the same rules as the admin's form apply to the rest.
  const body = parse({ ...req.body, emp_no: emp.emp_no, role_id: emp.role_id, join_date: String(emp.join_date).slice(0, 10), access_role: emp.access_role, department_id: emp.department_id })
  const [dupMail] = await query('SELECT id FROM users WHERE email = ? AND id <> ?', [body.email, req.user.id])
  if (dupMail) return res.status(409).json({ error: 'This email is already used by another login.' })
  await transaction(async db => {
    await db.query(`UPDATE employees SET ${PROFILE_COLS.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, [...PROFILE_COLS.map(c => body[c] ?? null), emp.id])
    // The login carries the same name and email (they sign in with the PIN; email is where it is mailed).
    await db.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [body.name, body.email, req.user.id])
    await audit(db, req, 'profile_updated', 'employee', emp.id, {})
  })
  // A changed email gets a new PIN mailed there (the old one can't be read back: only its hash is stored).
  const moved = String(req.user.email || '').trim().toLowerCase() !== String(body.email).trim().toLowerCase()
  const pin = moved && emp.login_pin ? { mailed: await mailPin({ name: body.name, email: body.email }, await setPin({ query }, req.user.id)) } : null
  res.json({ ok: true, pin })
})
r.post('/me/photo', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' })
  const stored = await saveUpload({ dir: config.uploadDir, folder: 'employees', prefix: 'emp', ext: path.extname(req.file.originalname).toLowerCase(), buffer: req.file.buffer, mimetype: req.file.mimetype })
  res.status(201).json({ photo: stored })
})

// Everything below is the Employee master itself: admin only.
r.use(requireAuth, requireRole('admin'))

// Columns the admin's form writes. Status is set to active on add and changed only by Deactivate / Activate;
// user_id is set by syncLogin (the employee's login) below.
const COLS = Object.keys(empSchema.shape)

// Photo upload -> returns the stored filename, which the form then saves on the employee.
r.post('/photo', requirePerm('employees', ['create', 'edit']), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' })
  const stored = await saveUpload({ dir: config.uploadDir, folder: 'employees', prefix: 'emp', ext: path.extname(req.file.originalname).toLowerCase(), buffer: req.file.buffer, mimetype: req.file.mimetype })
  res.status(201).json({ photo: stored })
})

r.get('/', requirePerm('employees', 'view'), async (req, res) => {
  const rows = await query(
    `SELECT e.*, r.name AS role_name, d.name AS department_name, u.status AS login_status, u.last_login_at, u.must_change_password
       FROM employees e
       LEFT JOIN roles r ON r.id = e.role_id
       LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN users u ON u.id = e.user_id
      ORDER BY e.created_at DESC`,
  )
  for (const e of rows) delete e.login_pin // the PIN is only ever emailed to the employee
  // Admin sign-ins have no employee record; list them too (read-only) so the master shows everyone with access.
  const admins = req.query.withAdmins !== '1' ? [] : await query(
    `SELECT id, name, email, status, last_login_at, created_at FROM users u
      WHERE role = 'admin' AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.user_id = u.id) ORDER BY name`)
  for (const u of admins) rows.push({ id: `u${u.id}`, user_id: u.id, admin_user: true, is_admin: 1, name: u.name, email: u.email,
    role_name: 'Admin', status: u.status === 'active' ? 'active' : 'inactive', last_login_at: u.last_login_at })
  res.json({ employees: rows })
})

// Admin sign-ins have no employee record: only their name and email are edited here (email is where Forgot PIN goes).
r.put('/admins/:uid', requirePerm('employees', 'edit'), async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1, 'Name is required.').max(120), email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(160) }).parse(req.body)
  const uid = Number(req.params.uid)
  const [u] = await query("SELECT id FROM users WHERE id = ? AND role = 'admin'", [uid])
  if (!u) return res.status(404).json({ error: 'Admin not found.' })
  await assertUnlocked(query, uid)
  const [dup] = await query('SELECT id FROM users WHERE email = ? AND id <> ?', [b.email, uid])
  if (dup) return res.status(409).json({ error: 'This email is already used by another login.' })
  await transaction(async db => {
    await db.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [b.name, b.email, uid])
    await audit(db, req, 'admin_updated', 'user', uid, {})
  })
  res.json({ ok: true })
})

r.get('/:id', requirePerm('employees', 'view'), async (req, res) => {
  const [row] = await query(
    `SELECT e.*, r.name AS role_name FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.id = ?`,
    [req.params.id],
  )
  if (!row) return res.status(404).json({ error: 'Employee not found.' })
  delete row.login_pin
  res.json({ employee: row })
})

// Working statuses keep the login open; resigned / terminated / inactive close it.
const loginOpen = status => status === 'active' || status === 'notice_period'
const fail = (status, message) => Object.assign(new Error(message), { status })

// Creates, links or updates the login that belongs to this employee.
// Returns { mailed } when a new PIN was made and emailed (true = sent); null when no PIN was made.
// The PIN itself never goes back to the portal: only the employee gets it, by email.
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
  // A locked admin login can never be renamed, demoted, deactivated or re-linked through the master.
  await assertUnlocked(db.query, emp?.user_id)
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
    // Can't pull a locked admin login into an employee record (which would then edit it).
    if (existing) await assertUnlocked(db.query, existing.id)
    if (existing) {
      const [taken] = await db.query('SELECT id FROM employees WHERE user_id = ? AND id <> ?', [existing.id, empId])
      if (taken) throw fail(409, 'This email is already linked to another employee.')
      userId = existing.id
    }
  }
  if (userId) {
    const [old] = await db.query('SELECT email FROM users WHERE id = ?', [userId])
    await db.query('UPDATE users SET name = ?, email = ?, role = ?, status = ? WHERE id = ?', [body.name, body.email, body.access_role, status, userId])
    await db.query('UPDATE employees SET user_id = ? WHERE id = ?', [userId, empId])
    await audit(db, req, 'login_updated', 'user', userId, { employee: empId, role: body.access_role, status })
    // Editing never changes an existing PIN. Only a login that has no PIN yet gets one (and the email).
    const [has] = await db.query('SELECT login_pin FROM employees WHERE id = ?', [empId])
    // A changed email gets a new PIN mailed there (only the old one's hash is stored).
    const moved = old && String(old.email).trim().toLowerCase() !== String(body.email).trim().toLowerCase()
    if (has?.login_pin) return moved && status === 'active' ? { mailed: await mailPin({ name: body.name, email: body.email }, await setPin(db, userId)) } : null
    const pin = await setPin(db, userId)
    return { mailed: status === 'active' ? await mailPin({ name: body.name, email: body.email }, pin) : false }
  }
  // New login: a 4-digit PIN, emailed to the employee (and shown once to the admin).
  const { insertId } = await db.query(
    'INSERT INTO users (name, email, password_hash, role, status, must_change_password, created_by) VALUES (?, ?, ?, ?, ?, 0, ?)',
    [body.name, body.email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), body.access_role, status, req.user.id])
  await db.query('UPDATE employees SET user_id = ? WHERE id = ?', [insertId, empId])
  const pin = await setPin(db, insertId)
  await audit(db, req, 'login_created', 'user', insertId, { employee: empId, role: body.access_role })
  return { mailed: status === 'active' ? await mailPin({ name: body.name, email: body.email }, pin) : false }
}

const dupMessage = e => e.code !== 'ER_DUP_ENTRY' ? null
  : /email/.test(e.sqlMessage || '') ? 'Another employee already uses this email.' : 'An employee with this number already exists.'


r.post('/', requirePerm('employees', 'create'), async (req, res) => {
  const body = { ...parse(req.body), status: 'active' } // a new employee is always active
  await checkRole(body)
  try {
    const out = await transaction(async db => {
      const { insertId } = await db.query(
        `INSERT INTO employees (${COLS.join(', ')}, status) VALUES (${COLS.map(() => '?').join(', ')}, 'active')`,
        COLS.map(c => body[c] ?? null),
      )
      return { id: insertId, pin: await syncLogin(db, req, insertId, body) }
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
  await checkRole(body)
  const [cur] = await query('SELECT status FROM employees WHERE id = ?', [req.params.id])
  if (!cur) return res.status(404).json({ error: 'Employee not found.' })
  body.status = cur.status // editing never changes the status; Deactivate / Activate do
  try {
    const out = await transaction(async db => {
      const { affectedRows } = await db.query(
        `UPDATE employees SET ${COLS.map(c => `${c} = ?`).join(', ')} WHERE id = ?`,
        [...COLS.map(c => body[c] ?? null), req.params.id],
      )
      if (!affectedRows) throw fail(404, 'Employee not found.')
      return { ok: true, pin: await syncLogin(db, req, +req.params.id, body) }
    })
    res.json(out)
  } catch (e) {
    const m = dupMessage(e)
    if (m) return res.status(409).json({ error: m })
    throw e
  }
})

// No admin "new PIN": a PIN changes only through Forgot PIN on the sign-in page (owner's rule, 2026-12-01).

// Deactivate / Activate a profile. Deactivated = status inactive and the login closed (history is kept).
// Every change is logged in employee_status_logs. Employees are never deleted.
for (const [path, status, action] of [['deactivate', 'inactive', 'deactivated'], ['activate', 'active', 'activated']]) {
  r.post(`/:id/${path}`, requirePerm('employees', 'edit'), async (req, res) => {
    const [emp] = await query('SELECT id, user_id, status FROM employees WHERE id = ?', [req.params.id])
    if (!emp) return res.status(404).json({ error: 'Employee not found.' })
    if (emp.user_id && await isProtectedUser(query, emp.user_id)) return res.status(403).json({ error: LOCK_MSG })
    if (action === 'deactivated' && emp.user_id && emp.user_id === req.user.id) return res.status(400).json({ error: 'You cannot deactivate your own profile.' })
    if (emp.status === status) return res.json({ ok: true, status })
    await transaction(async db => {
      await db.query('UPDATE employees SET status = ? WHERE id = ?', [status, emp.id])
      if (emp.user_id) await db.query('UPDATE users SET status = ? WHERE id = ?', [action === 'deactivated' ? 'deactivated' : 'active', emp.user_id])
      await db.query('INSERT INTO employee_status_logs (employee_id, action, by_user_id) VALUES (?, ?, ?)', [emp.id, action, req.user.id])
      await audit(db, req, `employee_${action}`, 'employee', emp.id, {})
    })
    res.json({ ok: true, status })
  })
}

// When the profile was deactivated / activated, and by whom (newest first).
r.get('/:id/status-log', requirePerm('employees', 'view'), async (req, res) => {
  const rows = await query(
    `SELECT l.action, l.at, u.name AS by_name FROM employee_status_logs l LEFT JOIN users u ON u.id = l.by_user_id
      WHERE l.employee_id = ? ORDER BY l.at DESC, l.id DESC`, [req.params.id])
  res.json({ log: rows })
})

export default r
