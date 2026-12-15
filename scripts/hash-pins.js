// One-off, safe to re-run: replaces every plain 4-digit login PIN with its keyed hash. Run after migration 061.
import { query, pool } from '../src/db.js'
import { pinHash } from '../src/pin.js'

for (const t of ['users', 'employees']) {
  const rows = await query(`SELECT id, login_pin FROM ${t} WHERE login_pin REGEXP '^[0-9]{4}$'`)
  for (const r of rows) await query(`UPDATE ${t} SET login_pin = ? WHERE id = ?`, [pinHash(r.login_pin), r.id])
  const [left] = await query(`SELECT COUNT(*) n FROM ${t} WHERE login_pin REGEXP '^[0-9]{4}$'`)
  console.log(`${t}: hashed ${rows.length}, plain left ${left.n}`)
}
await pool.end()
