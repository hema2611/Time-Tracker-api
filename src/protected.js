// Locked admin logins. A user with users.is_protected = 1 cannot be edited, renamed,
// demoted, deactivated, re-linked or deleted through the portal. The flag is set by
// migration 052 on the standing admin accounts. Guard every user-mutating path with
// assertUnlocked(...) before it writes.
import { query as poolQuery } from './db.js'

export const LOCK_MSG = 'This admin profile is locked and cannot be changed from the portal.'

// q: a query function (the pool's `query`, or a transaction's `db.query`). Returns true
// when the user id belongs to a protected (locked) account.
export async function isProtectedUser(q, userId) {
  if (!userId) return false
  const run = typeof q === 'function' ? q : poolQuery
  const [u] = await run('SELECT is_protected FROM users WHERE id = ?', [userId])
  return !!u?.is_protected
}

// Throws a 403-style error (same shape employees.js `fail` uses) when the user is locked.
export async function assertUnlocked(q, userId) {
  if (await isProtectedUser(q, userId)) throw Object.assign(new Error(LOCK_MSG), { status: 403 })
}
