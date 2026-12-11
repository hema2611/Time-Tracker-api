// Fingerprint / face / Windows Hello sign-in (WebAuthn passkeys).
// The device checks the finger and signs a one-time challenge with its private key;
// we only keep the public key and check the signature. No fingerprint data ever reaches us.
import { Router } from 'express'
import jwt from 'jsonwebtoken'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server'
import config from '../config.js'
import { query, audit } from '../db.js'
import { COOKIE, cookieOptions, signSession, startSession, endSession, publicUser, requireAuth, sessionBusy, BUSY_MSG } from '../middleware/auth.js'

const r = Router()
const db = { query }
const RP_NAME = 'ImagiNET Tracker'
const CHALLENGE_COOKIE = 'pt_wa'
const CHALLENGE_MINUTES = 5

// Only these web addresses may register or use a fingerprint. Passkeys need HTTPS or localhost
// (a bare IP such as 192.168.x.x does not work). Add the live address to WEBAUTHN_ORIGINS when hosting.
const allowedOrigins = () => [...new Set([
  'http://localhost:5180', 'http://localhost:5181',
  'https://time-tracker-web-staging.vercel.app',
  process.env.WEB_URL,
  ...(process.env.WEBAUTHN_ORIGINS || '').split(','),
].map(s => (s || '').trim().replace(/\/$/, '')).filter(Boolean))]

// Works out which site the request came from; refuses any site not on the list.
function site(req) {
  const origin = (req.get('Origin') || '').replace(/\/$/, '')
  if (!allowedOrigins().includes(origin)) throw Object.assign(new Error('Fingerprint sign-in is not set up for this address.'), { status: 400 })
  return { origin, rpID: new URL(origin).hostname }
}

// The one-time challenge travels in a short-lived signed cookie, so the server keeps no state.
const putChallenge = (res, challenge, extra = {}) =>
  res.cookie(CHALLENGE_COOKIE, jwt.sign({ c: challenge, ...extra }, config.jwtSecret, { expiresIn: `${CHALLENGE_MINUTES}m` }),
    { ...cookieOptions, maxAge: CHALLENGE_MINUTES * 60 * 1000 })
function takeChallenge(req, res) {
  res.clearCookie(CHALLENGE_COOKIE, { ...cookieOptions, maxAge: undefined })
  try { return jwt.verify(req.cookies?.[CHALLENGE_COOKIE] || '', config.jwtSecret) } catch {
    throw Object.assign(new Error('That took too long. Please try again.'), { status: 400 })
  }
}

const deviceName = req => (req.get('User-Agent') || '').slice(0, 255)
const responseShape = z.object({ id: z.string().max(1024) }).passthrough()

// ---- Signed in: manage my fingerprint devices ----
r.get('/', requireAuth, async (req, res) => {
  const rows = await query('SELECT id, credential_id, device, created_at, last_used_at FROM webauthn_credentials WHERE user_id = ? ORDER BY id', [req.user.id])
  res.json({ devices: rows })
})

r.post('/register/options', requireAuth, async (req, res) => {
  const { rpID } = site(req)
  const existing = await query('SELECT credential_id, transports FROM webauthn_credentials WHERE user_id = ?', [req.user.id])
  const options = await generateRegistrationOptions({
    rpName: RP_NAME, rpID,
    userName: req.user.email, userDisplayName: req.user.name || req.user.email,
    userID: new TextEncoder().encode(String(req.user.id)),
    attestationType: 'none',
    excludeCredentials: existing.map(c => ({ id: c.credential_id, transports: c.transports ? c.transports.split(',') : undefined })),
    // Built-in sensor of this device (fingerprint / face / Windows Hello), stored on the device so no PIN is needed later.
    authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
  })
  putChallenge(res, options.challenge, { uid: req.user.id })
  res.json(options)
})

r.post('/register/verify', requireAuth, async (req, res) => {
  const { origin, rpID } = site(req)
  const saved = takeChallenge(req, res)
  if (saved.uid !== req.user.id) return res.status(400).json({ error: 'Please try again.' })
  let v
  try {
    v = await verifyRegistrationResponse({ response: responseShape.parse(req.body), expectedChallenge: saved.c, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true })
  } catch { v = { verified: false } }
  if (!v.verified) return res.status(400).json({ error: 'Could not set up fingerprint sign-in. Please try again.' })
  const { credential } = v.registrationInfo
  await query('INSERT INTO webauthn_credentials (user_id, credential_id, public_key, counter, transports, device, created_at) VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())',
    [req.user.id, credential.id, Buffer.from(credential.publicKey), credential.counter, (credential.transports || []).join(',') || null, deviceName(req)])
  await audit(db, req, 'fingerprint_added', 'user', req.user.id)
  res.json({ ok: true })
})

r.delete('/:id', requireAuth, async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const out = await query('DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?', [id, req.user.id])
  if (!out.affectedRows) return res.status(404).json({ error: 'Not found.' })
  await audit(db, req, 'fingerprint_removed', 'user', req.user.id, { id })
  res.json({ ok: true })
})

// ---- Signed out: sign in with a fingerprint ----
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in 15 minutes.' } })

r.post('/login/options', loginLimit, async (req, res) => {
  const { rpID } = site(req)
  // A device that knows its own passkey names it, so the phone goes straight to the fingerprint sheet.
  // Otherwise no allowCredentials: the device offers the passkey it holds for this site, which tells us who it is.
  const { credentialId } = z.object({ credentialId: z.string().max(1024).optional() }).parse(req.body || {})
  const [known] = credentialId ? await query('SELECT credential_id, transports FROM webauthn_credentials WHERE credential_id = ?', [credentialId]) : []
  const options = await generateAuthenticationOptions({
    rpID, userVerification: 'required',
    allowCredentials: known ? [{ id: known.credential_id, transports: known.transports ? known.transports.split(',') : ['internal'] }] : undefined,
  })
  putChallenge(res, options.challenge)
  res.json(options)
})

r.post('/login/verify', loginLimit, async (req, res) => {
  const { origin, rpID } = site(req)
  const saved = takeChallenge(req, res)
  const response = responseShape.parse(req.body)
  const fail = async () => {
    await audit(db, req, 'login_failed', 'user', null, { method: 'fingerprint' })
    res.status(401).json({ error: 'Fingerprint sign-in did not work. Use your PIN.' })
  }
  const [cred] = await query(
    'SELECT c.*, u.status, u.role FROM webauthn_credentials c JOIN users u ON u.id = c.user_id WHERE c.credential_id = ?', [response.id])
  if (!cred || cred.status !== 'active' || cred.role === 'client') return fail()
  let v
  try {
    v = await verifyAuthenticationResponse({
      response, expectedChallenge: saved.c, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id: cred.credential_id, publicKey: new Uint8Array(cred.public_key), counter: Number(cred.counter), transports: cred.transports ? cred.transports.split(',') : undefined },
    })
  } catch { v = { verified: false } }
  if (!v.verified) return fail()
  await query('UPDATE webauthn_credentials SET counter = ?, last_used_at = UTC_TIMESTAMP() WHERE id = ?', [v.authenticationInfo.newCounter, cred.id])
  const [user] = await query('SELECT * FROM users WHERE id = ?', [cred.user_id])
  // First come, first served: refused while the account is in use on another device of the same kind.
  if (await sessionBusy(user.id, req)) {
    await audit(db, req, 'login_busy', 'user', user.id, {})
    return res.status(409).json({ error: BUSY_MSG, code: 'session_busy' })
  }
  const sid = await startSession(user.id, req, 'last_login_at = NOW(), ')
  req.user = user
  await audit(db, req, 'login', 'user', user.id, { method: 'fingerprint' })
  res.cookie(COOKIE, signSession(user, sid), cookieOptions).json({ user: publicUser(user) })
})

export default r
