// Bulk onboarding: node scripts/onboard.js people.txt [--go]
// Each line: "Name <email> role" (role: admin|tl|developer|designer|tester). Without --go it only prints the plan.
// Existing people: name + role updated, PIN kept. New people: bare employee + login, PIN emailed;
// they fill the rest from My Profile.
import fs from 'node:fs'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import { query, transaction, pool } from '../src/db.js'
import { setPin, mailPin } from '../src/pin.js'

const ROLE = { developer: [1, 2], tl: [12, 2], tester: [4, 3], designer: [5, 3], admin: [null, null] } // [role_id, department_id]
const [file, go] = [process.argv[2], process.argv.includes('--go')]
const people = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim()).map(l => {
  const m = l.match(/^\s*(.+?)\s*<([^>]+)>\s*(\w+)\s*$/)
  if (!m || !ROLE[m[3].toLowerCase()]) throw new Error(`Bad line: ${l}`)
  return { name: m[1], email: m[2].trim().toLowerCase(), role: m[3].toLowerCase() }
})

let n = +(await query("SELECT MAX(CAST(SUBSTRING(emp_no, 4) AS UNSIGNED)) n FROM employees WHERE emp_no REGEXP '^IMG[0-9]+$'"))[0].n || 0
for (const p of people) {
  const [u] = await query('SELECT id, role FROM users WHERE email = ?', [p.email])
  const [e] = await query('SELECT id FROM employees WHERE email = ? OR (user_id IS NOT NULL AND user_id = ?)', [p.email, u?.id ?? 0])
  const [roleId, deptId] = ROLE[p.role]
  if (u?.role === 'client') { console.log(`SKIP  ${p.email}: is a client login`); continue }
  if (u && e) {
    console.log(`UPDATE ${p.email}: name "${p.name}", role ${p.role} (PIN kept)`)
    if (go) await transaction(async db => {
      await db.query('UPDATE users SET name = ?, role = ? WHERE id = ?', [p.name, p.role, u.id])
      await db.query('UPDATE employees SET name = ?, access_role = ?, role_id = COALESCE(?, role_id), department_id = COALESCE(?, department_id) WHERE id = ?', [p.name, p.role, roleId, deptId, e.id])
    })
    continue
  }
  if (u || e) { console.log(`SKIP  ${p.email}: half set up (login or employee only), fix by hand`); continue }
  const empNo = `IMG${String(++n).padStart(3, '0')}`
  console.log(`CREATE ${p.email}: ${p.name}, ${p.role}, ${empNo}, PIN emailed`)
  if (!go) continue
  const pin = await transaction(async db => {
    const { insertId: uid } = await db.query(
      "INSERT INTO users (name, email, password_hash, role, status, must_change_password) VALUES (?, ?, ?, ?, 'active', 0)",
      [p.name, p.email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), p.role])
    await db.query("INSERT INTO employees (emp_no, name, email, user_id, access_role, role_id, department_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'active')",
      [empNo, p.name, p.email, uid, p.role, roleId, deptId])
    return setPin(db, uid)
  })
  console.log(`       mailed: ${await mailPin({ name: p.name, email: p.email }, pin)}`)
}
await pool.end()
