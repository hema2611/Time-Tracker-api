import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import config from '../config.js'
import { query } from '../db.js'

export const COOKIE = 'pt_session'

// A fresh, random id for one sign-in. Stored on the user (users.session_token) and
// carried in the cookie; signing in again elsewhere replaces it, so the older device
// no longer matches and is signed out. One live device per user at a time.
export const newSessionToken = () => crypto.randomBytes(16).toString('hex')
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
  try {
    const { uid, sid, iat } = jwt.verify(req.cookies?.[COOKIE] || '', config.jwtSecret)
    const [user] = await query(
      `SELECT u.*, (SELECT COALESCE(r.is_qa, 0) FROM employees e JOIN roles r ON r.id = e.role_id WHERE e.user_id = u.id LIMIT 1) AS is_qa
         FROM users u WHERE u.id = ?`, [uid])
    if (!user || user.status !== 'active') throw new Error('inactive')
    // A password reset or change signs out every session started before it (times are UTC).
    if (user.password_changed_at && iat * 1000 < Date.parse(user.password_changed_at.replace(' ', 'T') + 'Z')) throw new Error('old session')
    // One live device per user: only the most recent sign-in's session id is valid. Signing in
    // on another device replaced users.session_token, so this (older) device no longer matches.
    if (sid !== user.session_token) { res.status(401).json({ error: 'Signed out: your account was used to sign in on another device.', code: 'session_superseded' }); return }
    req.user = user
    next()
  } catch {
    res.status(401).json({ error: 'Please sign in.' })
  }
}

export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'You do not have access to this.' })

// Browsers cannot add this header on a cross-site form post, so it blocks CSRF on changes.
export const requireAppHeader = (req, res, next) =>
  ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('X-Requested-With') === 'tracker-ui'
    ? next() : res.status(403).json({ error: 'Request blocked.' })
