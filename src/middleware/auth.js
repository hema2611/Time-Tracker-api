import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import config from '../config.js'
import { query } from '../db.js'

export const COOKIE = 'pt_session'

// A fresh, random id for one sign-in. Stored on the user (users.session_token) and
// carried in the cookie; signing in again elsewhere replaces it, so the older device
// no longer matches and is signed out. One live device per user at a time.
export const newSessionToken = () => crypto.randomBytes(16).toString('hex')

// One live computer session and one live phone session per user. The cookie's sid is "p:<token>" for a
// phone (stored in users.phone_session_token) and the plain token for a computer (users.session_token).
export const isPhone = req => /Android|iPhone|iPad|iPod|Mobile/i.test(req.get('user-agent') || '')
const slot = sid => String(sid || '').startsWith('p:') ? ['phone_session_token', sid.slice(2)] : ['session_token', sid]
// New sign-in on this kind of device: replaces only the same kind's session. Returns the sid for the cookie.
// Local development shares the staging database, so a local sign-in must not replace the staging
// session (that signed people out of both). Locally the sid is "l:<token>" and is never stored:
// the one-device rule only applies on staging / live (NODE_ENV=production).
const LOCAL = config.env !== 'production'
// First come, first served: while a session of the same kind (computer / phone) is still in use, a new
// sign-in is refused. A session counts as in use until it signs out or has been idle for SESSION_HOURS.
export async function sessionBusy(userId, req) {
  if (LOCAL) return false
  const phone = isPhone(req), col = phone ? 'phone_session_token' : 'session_token', seen = phone ? 'phone_session_seen_at' : 'session_seen_at'
  const [u] = await query(`SELECT 1 FROM users WHERE id = ? AND ${col} IS NOT NULL AND ${seen} > UTC_TIMESTAMP() - INTERVAL ? HOUR`, [userId, config.sessionHours])
  return !!u
}
export const BUSY_MSG = 'This account is already signed in on another device. Sign out there first, then try again.'

export async function startSession(userId, req, extraSet = '', extraArgs = []) {
  const token = newSessionToken(), phone = isPhone(req)
  if (LOCAL) {
    if (extraSet) await query(`UPDATE users SET ${extraSet.trim().replace(/,$/, '')} WHERE id = ?`, [...extraArgs, userId])
    return `l:${token}`
  }
  await query(`UPDATE users SET ${extraSet}${phone ? 'phone_session_token = ?, phone_session_seen_at' : 'session_token = ?, session_seen_at'} = UTC_TIMESTAMP() WHERE id = ?`, [...extraArgs, token, userId])
  return phone ? `p:${token}` : token
}
export async function endSession(userId, sid) {
  if (String(sid || '').startsWith('l:')) return
  const [col, token] = slot(sid)
  await query(`UPDATE users SET ${col} = NULL WHERE id = ? AND ${col} = ?`, [userId, token])
}
const sessionLive = (user, sid) => { if (String(sid || '').startsWith('l:')) return LOCAL; const [col, token] = slot(sid); return !!token && token === user[col] }
export const cookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: config.env === 'production',
  path: '/',
  maxAge: config.sessionHours * 3600 * 1000,
}

export const signSession = (user, sid) => jwt.sign({ uid: user.id, sid }, config.jwtSecret, { expiresIn: `${config.sessionHours}h` })

export const publicUser = u => ({
  id: u.id, name: u.name, email: u.email, role: u.role,
  clientAccess: u.client_access, mustChangePassword: !!u.must_change_password,
  isQa: !!u.is_qa, // their employee role is flagged as QA / testing team
})

// The user is re-read on every request, so deactivating someone takes effect immediately.
export async function requireAuth(req, res, next) {
  let uid, sid, iat
  try {
    ({ uid, sid, iat } = jwt.verify(req.cookies?.[COOKIE] || '', config.jwtSecret))
  } catch {
    res.status(401).json({ error: 'Please sign in.' }); return
  }
  try {
    const [user] = await query(
      `SELECT u.*, (SELECT COALESCE(r.is_qa, 0) FROM employees e JOIN roles r ON r.id = e.role_id WHERE e.user_id = u.id LIMIT 1) AS is_qa
         FROM users u WHERE u.id = ?`, [uid])
    if (!user || user.status !== 'active') throw new Error('inactive')
    // A password reset or change signs out every session started before it (times are UTC).
    if (user.password_changed_at && iat * 1000 < Date.parse(user.password_changed_at.replace(' ', 'T') + 'Z')) throw new Error('old session')
    // One live computer + one live phone per user: only the latest sign-in of each kind is valid.
    if (!sessionLive(user, sid)) { res.status(401).json({ error: 'Signed out: your account was signed in on another ' + (String(sid).startsWith('p:') ? 'phone' : 'computer') + '.', code: 'session_superseded' }); return }
    // Sliding session: while the portal is in use, re-issue the cookie at most every 10 min so only
    // SESSION_HOURS of NO use signs a person out (not SESSION_HOURS after sign-in).
    if (Date.now() / 1000 - iat > 600) {
      res.cookie(COOKIE, signSession(user, sid), cookieOptions)
      // Keep the session marked as in use (see sessionBusy).
      if (!String(sid).startsWith('l:')) query(`UPDATE users SET ${String(sid).startsWith('p:') ? 'phone_session_seen_at' : 'session_seen_at'} = UTC_TIMESTAMP() WHERE id = ?`, [user.id]).catch(() => {})
    }
    req.user = user
    next()
  } catch (e) {
    if (e.message === 'inactive' || e.message === 'old session') { res.status(401).json({ error: 'Please sign in.' }); return }
    // A database blip is not a sign-out: answer 503 so the portal keeps the person signed in and retries.
    console.error('requireAuth:', e.message)
    res.status(503).json({ error: 'The server is busy. Try again in a moment.' })
  }
}

export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'You do not have access to this.' })

// Browsers cannot add this header on a cross-site form post, so it blocks CSRF on changes.
export const requireAppHeader = (req, res, next) =>
  ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('X-Requested-With') === 'tracker-ui'
    ? next() : res.status(403).json({ error: 'Request blocked.' })
