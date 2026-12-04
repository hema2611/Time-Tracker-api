// Project master: details, ticket abbreviation, client logins (by email, 4-digit PIN) and assigned employees.
import { Router } from 'express'
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { requirePerm } from '../middleware/permissions.js'
import { setPin, mailPin } from '../pin.js'

const r = Router()
const fail = (status, message) => Object.assign(new Error(message), { status })
// For now, copy every client login PIN to this address for visibility/testing.
const TEST_CC = 'shakina@imaginetventures.com'
const opt = max => z.preprocess(v => (v === '' || v == null ? null : v), z.string().trim().max(max).nullable())

const schema = z.object({
  name: z.string().trim().min(1, 'Project name is required.').max(160),
  ticket_prefix: z.preprocess(v => (v === '' || v == null ? null : String(v).trim().toUpperCase()),
    z.string().regex(/^[A-Z0-9]{1,10}$/, 'Use letters and numbers only (up to 10).').nullable()),
  client_name: z.string().trim().min(1, 'Client name is required.').max(160),
  address: opt(255),
  contact_person: z.string().trim().min(1, 'Contact person is required.').max(160),
  contact_phone: opt(20),
  status: z.enum(['active', 'inactive']).default('active'),
  client_emails: z.array(z.string().trim().toLowerCase().email('Enter valid client emails.').max(190)).min(1, 'Add at least one client email.').max(30)
    .transform(a => [...new Set(a)]),
})
const COLS = ['name', 'ticket_prefix', 'client_name', 'address', 'contact_person', 'contact_phone', 'status']

r.get('/', requirePerm('projects', 'view'), async (req, res) => {
  const activeOnly = req.query.status === 'active'
  const [rows, clients, members] = await Promise.all([
    query(`SELECT id, name, ticket_prefix, client_name, address, contact_person, contact_phone, status, created_at, updated_at
             FROM project_master ${activeOnly ? "WHERE status = 'active'" : ''} ORDER BY name`),
    query('SELECT pc.project_id, u.email FROM project_clients pc JOIN users u ON u.id = pc.user_id ORDER BY u.email'),
    query('SELECT pm.project_id, e.id, e.name, e.photo FROM project_master_members pm JOIN employees e ON e.id = pm.employee_id ORDER BY e.name'),
  ])
  const group = (list, f) => list.reduce((m, x) => m.set(x.project_id, [...(m.get(x.project_id) || []), f(x)]), new Map())
  const cBy = group(clients, c => c.email), mBy = group(members, m => ({ id: m.id, name: m.name, photo: m.photo }))
  res.json({ projects: rows.map(p => ({ ...p, client_emails: cBy.get(p.id) || [], members: mBy.get(p.id) || [] })) })
})

// Each client email gets one client login (shared across their projects) with a 4-digit PIN, emailed once.
async function syncClients(tx, req, projectId, emails, projectName) {
  const mails = []
  const ids = []
  for (const email of emails) {
    const [u] = await tx.query('SELECT id, role, status, name FROM users WHERE email = ?', [email])
    if (u && u.role !== 'client') throw fail(409, `${email} already belongs to an employee login. Use a different client email.`)
    let id = u?.id
    if (!id) {
      const name = email.split('@')[0]
      ;({ insertId: id } = await tx.query(
        "INSERT INTO users (name, email, password_hash, role, status, must_change_password, created_by) VALUES (?, ?, ?, 'client', 'active', 0, ?)",
        [name, email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), req.user.id]))
      mails.push({ name, email, pin: await setPin(tx, id) })
    } else if (u.status !== 'active') await tx.query("UPDATE users SET status = 'active' WHERE id = ?", [id])
    ids.push(id)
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
  return mails
}

const save = async (req, id) => {
  const body = schema.parse(req.body)
  const mails = await transaction(async tx => {
    if (id) {
      const { affectedRows } = await tx.query(`UPDATE project_master SET ${COLS.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, [...COLS.map(c => body[c]), id])
      if (!affectedRows) throw fail(404, 'Project not found.')
    } else {
      ;({ insertId: id } = await tx.query(`INSERT INTO project_master (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})`, COLS.map(c => body[c])))
    }
    return syncClients(tx, req, id, body.client_emails, body.name)
  })
  // Emails go after the save is committed.
  for (const m of mails) await mailPin({ name: m.name, email: m.email }, m.pin, 'client', { cc: TEST_CC }).catch(() => {})
  return { id, clients_created: mails.length }
}

r.post('/', requirePerm('projects', 'create'), async (req, res) => res.status(201).json(await save(req, null)))
r.put('/:id', requirePerm('projects', 'edit'), async (req, res) => res.json({ ok: true, ...(await save(req, Number(req.params.id))) }))

// Re-issue and email login PINs to a project's existing clients (e.g. clients added before PIN emails,
// or who lost their PIN). Each gets a fresh PIN; a copy is cc'd to shakina@imaginetventures.com for now.
r.post('/:id/resend-client-pins', requirePerm('projects', 'edit'), async (req, res) => {
  const pid = Number(req.params.id)
  const [proj] = await query('SELECT id, name FROM project_master WHERE id = ?', [pid])
  if (!proj) throw fail(404, 'Project not found.')
  const clients = await query(
    `SELECT u.id, u.name, u.email FROM project_clients pc JOIN users u ON u.id = pc.user_id
      WHERE pc.project_id = ? AND u.role = 'client' ORDER BY u.email`, [pid])
  if (!clients.length) throw fail(404, 'This project has no client logins to send a PIN to.')
  const mails = await transaction(async tx => {
    const out = []
    for (const c of clients) {
      await tx.query("UPDATE users SET status = 'active' WHERE id = ? AND role = 'client'", [c.id])
      out.push({ ...c, pin: await setPin(tx, c.id) })
    }
    return out
  })
  let sent = 0
  for (const m of mails) if (await mailPin({ name: m.name, email: m.email }, m.pin, 'client', { cc: TEST_CC })) sent++
  res.json({ ok: true, clients: mails.length, sent })
})

// Employees assigned to the project.
r.put('/:id/members', requirePerm('projects', 'edit'), async (req, res) => {
  const { employee_ids } = z.object({ employee_ids: z.array(z.coerce.number().int().positive()).max(500) }).parse(req.body)
  const ids = [...new Set(employee_ids)]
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
  res.json({ ok: true })
})

r.delete('/:id', requirePerm('projects', 'edit'), async (req, res) => {
  try {
    const { affectedRows } = await query('DELETE FROM project_master WHERE id = ?', [req.params.id])
    if (!affectedRows) return res.status(404).json({ error: 'Project not found.' })
  } catch (e) {
    if (e.code === 'ER_ROW_IS_REFERENCED_2') throw fail(409, 'This project has tickets, links or allotted work, so it cannot be deleted. Make it inactive instead.')
    throw e
  }
  res.json({ ok: true })
})

export default r
