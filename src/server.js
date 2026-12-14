import rateLimit from 'express-rate-limit'
import fs from 'node:fs'
import express from 'express'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { ZodError } from 'zod'
import multer from 'multer'
import config from './config.js'
import { requireAppHeader, requireAuth } from './middleware/auth.js'
import authRoutes from './routes/auth.js'
import webauthnRoutes from './routes/webauthn.js'
import agentRoutes from './routes/agent.js'
import attendanceRoutes from './routes/attendance.js'
import pushRoutes from './routes/push.js'
import badgeRoutes from './routes/badges.js'
import notificationRoutes from './routes/notifications.js'
import emailLogRoutes from './routes/emailLogs.js'
import siteRuleRoutes from './routes/siteRules.js'
import officeNetworkRoutes from './routes/officeNetworks.js'
import roleRoutes from './routes/roles.js'
import departmentRoutes from './routes/departments.js'
import employeeRoutes from './routes/employees.js'
import projectRoutes from './routes/projectMaster.js'
import configRoutes from './routes/config.js'
import holidayRoutes from './routes/holidays.js'
import eventRoutes from './routes/events.js'
import announcementRoutes from './routes/announcements.js'
import permissionRoutes from './routes/permissions.js'
import leaveRoutes from './routes/leaves.js'
import projectRepoRoutes from './routes/projectRepositories.js'
import reimbursementRoutes from './routes/reimbursements.js'
import workAllotmentRoutes from './routes/workAllotments.js'
import ticketRoutes from './routes/tickets.js'
import { closeStaleTimers, closeStaleTimersSoon } from './closeStaleTimers.js'
import { sendCelebrations } from './celebrations.js'
import eodRoutes from './routes/eods.js'
import { autoSubmitEodsSoon, autoSubmitEods, sendEodDigest } from './eodAuto.js'
import { runReminders, runRemindersSoon } from './reminders.js'

const app = express()
app.set('trust proxy', 1)
app.use(helmet())
app.use(express.json({ limit: '1mb' }))
app.use(cookieParser())
// Every 5xx reply gets one line in the server log (Vercel Runtime Logs), even when a route answered it itself.
app.use((req, res, next) => {
  res.on('finish', () => { if (res.statusCode >= 500) console.error('HTTP %s %s %s user=%s', res.statusCode, req.method, req.originalUrl, req.user?.id || '-') })
  next()
})
// The desktop agent uses a device token, not the browser cookie, so it is mounted before the CSRF header check.
app.use('/api', closeStaleTimersSoon) // no timer keeps running past midnight or on a switched-off PC
app.use('/api', autoSubmitEodsSoon) // saved EODs go in once the person's day is over (see eodAuto.js)
app.use('/api', runRemindersSoon) // check-in / EOD / approval reminders (see reminders.js)
app.use('/api/agent', agentRoutes)

app.get('/api/health', (req, res) => res.json({ ok: true }))

// Scheduler hook (Vercel Cron) to close timers left running across days — no app header / session.
// Protect with CRON_SECRET when set: Vercel Cron sends "Authorization: Bearer <CRON_SECRET>".
app.get('/api/internal/close-stale-timers', async (req, res) => {
  const secret = process.env.CRON_SECRET
  if (secret && req.get('authorization') !== `Bearer ${secret}` && req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' })
  try { await closeStaleTimers(); const eods = await autoSubmitEods(); res.json({ ok: true, eods }) } catch (e) { console.error('cron close-stale-timers:', e); res.status(500).json({ error: String(e?.message || e) }) }
})

// Daily birthday / work-anniversary greetings (Vercel Cron at 04:00 UTC = 9:30 AM IST; on the Hobby plan it may fire any time in that hour, still after 9 AM).
app.get('/api/internal/celebrations', async (req, res) => {
  const secret = process.env.CRON_SECRET
  if (secret && req.get('authorization') !== `Bearer ${secret}` && req.query.key !== secret) return res.status(401).json({ error: 'Unauthorized.' })
  try { res.json({ ok: true, ...(await sendCelebrations()), eodDigest: await sendEodDigest() }) } catch (e) { console.error('cron celebrations:', e); res.status(500).json({ error: String(e?.message || e) }) }
})

// Uploaded employee photos (read-only, same origin through the dev proxy).
app.use('/api/uploads', express.static(config.uploadDir))

app.use('/api', requireAppHeader)

// The web app reports its own crashes here so they show in the same server log. No sign-in needed (a crash can be on the login page).
app.post('/api/client-errors', rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false }), (req, res) => {
  const cut = (v, n) => String(v ?? '').slice(0, n)
  const b = req.body || {}
  console.error('WEB ERROR %s | %s | page=%s ua=%s\n%s', cut(b.kind, 20), cut(b.message, 500), cut(b.url, 300), cut(req.get('user-agent'), 200), cut(b.stack, 3000))
  res.status(204).end()
})

// Login/logout is owned by a colleague; masters require a signed-in session.
app.use('/api/auth/fingerprint', webauthnRoutes)
app.use('/api/auth', authRoutes)
app.use('/api/departments', requireAuth, departmentRoutes)
app.use('/api/roles', requireAuth, roleRoutes)
app.use('/api/permissions', requireAuth, permissionRoutes)
app.use('/api/employees', requireAuth, employeeRoutes)
app.use('/api/project-master', requireAuth, projectRoutes)
app.use('/api/config', requireAuth, configRoutes)
app.use('/api/holidays', holidayRoutes)
app.use('/api/events', eventRoutes)
app.use('/api/announcements', requireAuth, announcementRoutes)
app.use('/api/leaves', requireAuth, leaveRoutes)
app.use('/api/project-repositories', requireAuth, projectRepoRoutes)
app.use('/api/reimbursements', requireAuth, reimbursementRoutes)
app.use('/api/work-allotments', requireAuth, workAllotmentRoutes)
app.use('/api/eods', requireAuth, eodRoutes)
app.use('/api/tickets', requireAuth, ticketRoutes)
app.use('/api/attendance', requireAuth, attendanceRoutes)
app.use('/api/push', requireAuth, pushRoutes)
app.use('/api/badges', requireAuth, badgeRoutes)
app.use('/api/notifications', requireAuth, notificationRoutes)
app.use('/api/email-logs', requireAuth, emailLogRoutes)
app.use('/api/site-rules', requireAuth, siteRuleRoutes)
app.use('/api/office-networks', requireAuth, officeNetworkRoutes)

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }))

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof ZodError) return res.status(400).json({ error: err.issues[0]?.message || 'Check the details and try again.' })
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The file is too large (max 2 MB).' : 'Upload failed.' })
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message })
  if (err.status && err.status < 600) { console.error('ERR %s %s %s', err.status, req.method, req.originalUrl, err); return res.status(err.status).json({ error: err.message }) }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' })
  console.error('UNHANDLED ERR status=%s message=%s', err.status, err.message, err)
  // Also kept in logs/errors.log (git-ignored) so problems can be looked at after the fact.
  try { fs.mkdirSync('logs', { recursive: true }); fs.appendFileSync('logs/errors.log', `${new Date().toISOString()} ${req.method} ${req.originalUrl} user=${req.user?.id || '-'}
${err.stack || err}

`) } catch { /* logging must never break the reply */ }
  res.status(500).json({ error: 'Something went wrong. Please try again.' })
})

// Crashes outside a request (background jobs, stray promises) still reach the log instead of vanishing.
process.on('unhandledRejection', e => console.error('UNHANDLED REJECTION', e))
process.on('uncaughtExceptionMonitor', e => console.error('UNCAUGHT EXCEPTION', e)) // logs only; Node still exits as usual

// On a normal server we listen and run the background bits. On Vercel (serverless) we only
// export the app — Vercel invokes it per request, and the stale-timer job runs via Vercel Cron.
if (!process.env.VERCEL) {
  const server = app.listen(config.port, () => {
    console.log(`imaginet-tracker-api listening on ${config.port} (${config.env})`)
    import('./speech.js').then(m => m.warmUp())
    closeStaleTimers().catch(e => console.error('closeStaleTimers error:', e))
  // Also run every 5 minutes so timers on switched-off PCs / left overnight are closed without a server restart.
  // Greetings: checked hourly; each one goes out once, from 9 AM office time.
  const greet = () => { sendCelebrations().catch(e => console.error('celebrations error:', e)); sendEodDigest().catch(e => console.error('eod digest error:', e)) }
  greet(); setInterval(greet, 60 * 60 * 1000)
  setInterval(() => { closeStaleTimers().catch(e => console.error('closeStaleTimers error:', e)); autoSubmitEods().catch(e => console.error('eod auto-submit error:', e)); runReminders().catch(e => console.error('reminders error:', e)) }, 5 * 60 * 1000)
  })
  // Live push to the desktop agents (instant sign-out when an admin logs a computer out).
  import('./agentSockets.js').then(m => m.attach(server))
}

export default app
