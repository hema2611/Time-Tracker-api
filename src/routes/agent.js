// Desktop agent endpoints. The agent signs in once (pair) and then uses a device token,
// sent as "Authorization: Bearer <token>". No cookies are involved, so CSRF does not apply.
import { Router } from 'express'
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { query, transaction, audit } from '../db.js'
import { dayFor, today, projectSplit } from '../attendance.js'
import { allotState, closeOpen, stopAllTimers, pauseIdle, resumeIdle } from '../allotTimer.js'
import { manualCheck, undoCheckout, checkState } from './attendance.js'
import { runTicketTimer } from './tickets.js'
import config from '../config.js'
import { pinKeys } from '../pin.js'
import { toDbTime } from '../officeTime.js'
import { publicConfig, deviceChannel, authorize } from '../realtime.js'

import { eodToday } from './eods.js'
const r = Router()
const db = { query }
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')

const EVENT_TYPES = ['agent_start', 'agent_quit', 'heartbeat', 'suspend', 'resume', 'lock', 'unlock', 'idle_start', 'idle_end', 'shutdown', 'break_reason', 'flagged_use', 'location', 'agent_uninstall', 'agent_installed', 'agent_update_available', 'agent_update_ready', 'presence_asked', 'presence_confirmed', 'presence_missed', 'presence_dismissed']
// Accepted (so they never block the agent's queue) but not saved.
const NOT_STORED = new Set(['agent_update_available', 'agent_update_ready'])

// "today" in the office's timezone (stored times are UTC), to match the work-allotment routes.
const off = config.attendance.tzOffsetMinutes
const TZ = `${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`
const LOCAL = col => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ}'))`
const TODAY = `DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '${TZ}'))`

const pairLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Try again in 15 minutes.' } })

// Sign in from the agent and pair this computer. Staff now sign in with their 4-digit PIN alone
// (the PIN decides who signs in), matching the web portal; email + password is still accepted so
// older installed agents keep working. The token is returned once; the server keeps only its hash.
r.post('/pair', pairLimit, async (req, res) => {
  const b = z.object({
    pin: z.string().regex(/^\d{4}$/).optional(),
    email: z.string().trim().toLowerCase().optional(),
    password: z.string().optional(),
    deviceName: z.string().trim().min(1).max(120),
    platform: z.enum(['windows', 'mac', 'linux']),
    version: z.string().max(20).optional(),
  }).parse(req.body)
  let user, ok
  if (b.pin) {
    // Each PIN belongs to one employee; look them up by it, then check it against the stored hash.
    ;[user] = await query(
      "SELECT u.* FROM employees e JOIN users u ON u.id = e.user_id WHERE e.login_pin IN (?, ?) AND u.role <> 'client'", pinKeys(b.pin))
    ok = user?.password_hash && await bcrypt.compare(b.pin, user.password_hash)
    if (!ok) {
      await audit(db, req, 'agent_pair_failed', 'user', user?.id ?? null, { device: b.deviceName })
      return res.status(401).json({ error: 'That PIN is not right.' })
    }
    // The PIN is right but the account is switched off: say so plainly instead of blaming the PIN.
    if (user.status !== 'active') {
      await audit(db, req, 'agent_pair_refused', 'user', user.id, { reason: 'deactivated', device: b.deviceName })
      return res.status(403).json({ error: 'Your account is deactivated. Please contact your admin.' })
    }
  } else if (b.email && b.password) {
    ;[user] = await query('SELECT * FROM users WHERE email = ?', [b.email])
    ok = user?.password_hash && user.status === 'active' && await bcrypt.compare(b.password, user.password_hash)
    if (!ok) {
      await audit(db, req, 'agent_pair_failed', 'user', user?.id ?? null, { email: b.email, device: b.deviceName })
      return res.status(401).json({ error: 'Email or password is wrong.' })
    }
  } else {
    return res.status(400).json({ error: 'Enter your 4-digit PIN.' })
  }
  // Only tracked roles (team lead, developers, designers, testers) use the agent; admin, HR and clients do not.
  if (!config.attendance.trackedRoles.includes(user.role)) {
    await audit(db, req, 'agent_pair_refused', 'user', user.id, { reason: `role ${user.role} not tracked`, device: b.deviceName })
    return res.status(403).json({ error: 'Attendance is not tracked for your role, so this computer does not need the agent.' })
  }
  // Only people added in the Employee Master, still working here, can use the agent.
  const [emp] = await query("SELECT id FROM employees WHERE user_id = ? AND status IN ('active', 'notice_period')", [user.id])
  if (!emp) {
    await audit(db, req, 'agent_pair_refused', 'user', user.id, { reason: 'no active employee record', device: b.deviceName })
    return res.status(403).json({ error: 'You are not in the Employee Master yet. Ask your admin to add you, then sign in again.' })
  }
  // Admin exception: if this computer has been reserved for one named person (after the owner was
  // logged out), only that person may sign in here until they do or an admin cancels it.
  const [reserve] = await query(
    'SELECT id, assigned_user_id FROM device_reassignments WHERE device_name = ? AND platform = ? AND used_at IS NULL AND cancelled_at IS NULL ORDER BY id DESC LIMIT 1',
    [b.deviceName, b.platform])
  if (reserve && reserve.assigned_user_id !== user.id) {
    const [who] = await query('SELECT name FROM users WHERE id = ?', [reserve.assigned_user_id])
    await audit(db, req, 'agent_pair_refused', 'user', user.id, { reason: 'device reserved for someone else', device: b.deviceName })
    return res.status(403).json({ error: `Your admin has set this computer aside for ${who?.name || 'another person'}. Ask your admin if you need to sign in here.` })
  }
  const token = crypto.randomBytes(32).toString('hex')
  const { insertId } = await query(
    'INSERT INTO agent_devices (user_id, name, platform, agent_version, token_hash, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())',
    [user.id, b.deviceName, b.platform, b.version ?? null, sha256(token)])
  // Consume the reservation now that the reserved person has signed in; the computer is free again afterwards.
  if (reserve) await query('UPDATE device_reassignments SET used_at = UTC_TIMESTAMP() WHERE id = ?', [reserve.id])
  // One active sign-in per person per computer: a fresh pairing supersedes this person's older tokens for the
  // same machine, so the device list does not pile up a row for every sign-in.
  await query('UPDATE agent_devices SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND name = ? AND platform = ? AND id <> ? AND revoked_at IS NULL',
    [user.id, b.deviceName, b.platform, insertId])
  // Handover: this computer was someone else's. End their sign-in here so their hours do not keep running
  // under the new person. Revoke that person's token(s) for THIS machine; if they have no other computer
  // still signed in, stop their running timers too (a timer is per person, not per device, so only stop it
  // when they are not working anywhere else). The outgoing agent, if still open elsewhere, signs out on 401.
  const others = await query(
    'SELECT DISTINCT user_id FROM agent_devices WHERE name = ? AND platform = ? AND user_id <> ? AND revoked_at IS NULL',
    [b.deviceName, b.platform, user.id])
  if (others.length) {
    await query('UPDATE agent_devices SET revoked_at = UTC_TIMESTAMP() WHERE name = ? AND platform = ? AND user_id <> ? AND revoked_at IS NULL',
      [b.deviceName, b.platform, user.id])
    for (const o of others) {
      const [stillOn] = await query('SELECT 1 FROM agent_devices WHERE user_id = ? AND revoked_at IS NULL LIMIT 1', [o.user_id])
      if (!stillOn) { try { await stopAllTimers(db, o.user_id, 'Stopped automatically: another person signed in on this computer') } catch { /* best effort */ } }
    }
  }
  req.user = user
  await audit(db, req, 'agent_paired', 'agent_device', insertId, { device: b.deviceName, platform: b.platform })
  res.json({ token, device: { id: insertId, name: b.deviceName }, user: { id: user.id, name: user.name, email: user.email } })
})

// Every other agent call needs a valid, not-revoked device token of an active user.
// 401 only when the token is really unknown/revoked: the agent then forgets its sign-in.
// A database problem must NOT look like that (it would sign every computer out), so it is a 503.
async function requireDevice(req, res, next) {
  const signedOut = () => res.status(401).json({ error: 'This computer is not signed in. Sign in again from the agent.' })
  const token = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  if (!/^[0-9a-f]{64}$/.test(token)) return signedOut()
  let d
  try {
    [d] = await query(
      `SELECT d.id, d.user_id, d.name, u.name AS user_name, u.email AS user_email, u.status, u.role, e.id AS employee_id
         FROM agent_devices d JOIN users u ON u.id = d.user_id
         LEFT JOIN employees e ON e.user_id = u.id AND e.status IN ('active', 'notice_period')
        WHERE d.token_hash = ? AND d.revoked_at IS NULL`, [sha256(token)])
  } catch (e) {
    console.error('agent auth: database error', e.message)
    return res.status(503).json({ error: 'Server busy. Try again shortly.' })
  }
  // Removed from the Employee Master (or left) = this computer is signed out, same as a closed login.
  if (!d || d.status !== 'active' || !config.attendance.trackedRoles.includes(d.role) || !d.employee_id) return signedOut()
  req.device = d
  next()
}

// Instant sign-out through Pusher: the agent asks for the public key, then for permission to listen on its own channel.
r.get('/realtime', requireDevice, (req, res) => res.json({ pusher: publicConfig(), channel: deviceChannel(req.device.id) }))
r.post('/pusher-auth', requireDevice, (req, res) => {
  const { socket_id: socketId, channel_name: channel } = req.body || {}
  const auth = typeof socketId === 'string' && typeof channel === 'string' ? authorize(socketId, channel, req.device.id) : null
  return auth ? res.json(auth) : res.status(403).json({ error: 'Not allowed.' })
})

// The office Wi-Fi names, so the agent only reads GPS when the person is NOT on a known ImagiNET network
// (on office Wi-Fi the place is already known; off it, track location).
r.get('/office-wifi', requireDevice, async (req, res) => {
  const rows = await query("SELECT value FROM office_networks WHERE kind = 'wifi'")
  res.json({ ssids: rows.map(r => r.value) })
})

// The unproductive sites/apps this person's agent should watch for (rules that allow their role are left out).
r.get('/rules', requireDevice, async (req, res) => {
  const [u] = await query('SELECT role FROM users WHERE id = ?', [req.device.user_id])
  const rules = await query("SELECT kind, pattern, label, allow_roles FROM site_rules WHERE rating = 'unproductive'")
  res.json({ rules: rules.filter(x => !(x.allow_roles || '').split(',').includes(u?.role)).map(({ kind, pattern, label }) => ({ kind, pattern, label })) })
})

// The person's own day so far, for the agent window (timer ring, day strip, status).
r.get('/today', requireDevice, async (req, res) => {
  const d = await dayFor(req.device.user_id, today())
  res.json({ status: d.status, firstIn: d.firstIn, place: d.location?.in?.label || d.location?.in?.place || null, workMinutes: d.workMinutes, 
    idleMinutes: d.idleMinutes, breakMinutes: d.breakMinutes, pieces: d.pieces,
    officeDayMinutes: d.officeDayMinutes, remainingMinutes: d.remainingMinutes, projects: await projectSplit(req.device.user_id, today(), d),
    checkin: await checkState(req.device.user_id), // { in, out }: out set while checked out
    at: new Date().toISOString() })
})

// Check out / check in again / undo a check-out from the desktop agent — same rules as the web and phone.
r.post('/checkin', requireDevice, async (req, res) => {
  const { kind } = z.object({ kind: z.enum(['in', 'out', 'undo']) }).parse(req.body)
  req.user = req.user || { id: req.device.user_id } // so the audit log names the person
  try {
    const out = kind === 'undo' ? await undoCheckout(req, req.device.user_id)
      : await manualCheck(req, req.device.user_id, { kind }, `Desktop agent · ${req.device.name || 'PC'}`)
    res.json(out)
  } catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }) }
})

r.get('/me', requireDevice, (req, res) =>
  res.json({ device: { id: req.device.id, name: req.device.name }, user: { name: req.device.user_name, email: req.device.user_email } }))

// Is the person working on something right now, and for how long on what? Drives the widget's "no project"
// warning, the per-project time, the "today by project" breakdown, and the compulsory gate. A running TICKET
// counts (it auto-pauses the project), otherwise a running PROJECT.
// { working, kind, name, projectSeconds (time on the current item today), today:[{name,seconds,running}] }.
const SECS = col => `SUM(CASE WHEN ${col}.ended_at IS NULL THEN TIMESTAMPDIFF(SECOND, ${col}.started_at, NOW()) ELSE ${col}.seconds END)`
r.get('/active-work', requireDevice, async (req, res) => {
  const uid = req.device.user_id
  // Testing team (role is_qa): the widget shows the testing-queue count instead of nagging to start a task.
  const [role] = await query('SELECT r.is_qa FROM employees e LEFT JOIN roles r ON r.id = e.role_id WHERE e.user_id = ? LIMIT 1', [uid])
  const is_qa = !!role?.is_qa
  const [tq] = is_qa ? await query("SELECT COUNT(*) AS n FROM allot_work_status WHERE status = 'in_testing'") : [null]
  const qa = { is_qa, testing_count: is_qa ? Number(tq?.n) || 0 : 0 }
  const eod = await eodToday(uid) // { saved, submitted } today: the widget's EOD reminder
  // Today's time per project (open timers counted up to now).
  const today = await query(
    `SELECT p.name, ${SECS('l')} AS seconds, MAX(l.ended_at IS NULL) AS running
       FROM allot_time_logs l JOIN project_master p ON p.id = l.project_id
      WHERE l.user_id = ? AND ${LOCAL('l.started_at')} = ${TODAY}
      GROUP BY p.id, p.name HAVING seconds > 0 ORDER BY seconds DESC`, [uid])
  const breakdown = today.map(r => ({ name: r.name, seconds: Number(r.seconds) || 0, running: !!r.running }))

  const [tix] = await query(
    `SELECT t.id, t.ticket_no, t.title FROM ticket_time_logs l JOIN tickets t ON t.id = l.ticket_id
      WHERE l.user_id = ? AND l.ended_at IS NULL ORDER BY l.started_at DESC LIMIT 1`, [uid])
  if (tix) {
    const [ts] = await query(`SELECT ${SECS('l')} AS seconds FROM ticket_time_logs l WHERE l.user_id = ? AND l.ticket_id = ? AND ${LOCAL('l.started_at')} = ${TODAY}`, [uid, tix.id])
    return res.json({ ...qa, working: true, kind: 'ticket', name: `${tix.ticket_no}${tix.title ? ' · ' + tix.title : ''}`, projectSeconds: Number(ts?.seconds) || 0, today: breakdown, eod })
  }
  const run = breakdown.find(b => b.running)
  if (run) {
    // Running task → "Project · Task" with the time on that task today.
    const [lg] = await query(
      `SELECT l.allotment_id AS aid, l.project_id AS pid, l.work_id AS wid, i.works FROM allot_time_logs l
         JOIN work_allotment_items i ON i.allotment_id = l.allotment_id AND i.project_id = l.project_id
        WHERE l.user_id = ? AND l.ended_at IS NULL AND l.work_id IS NOT NULL ORDER BY l.started_at DESC LIMIT 1`, [uid])
    const task = lg && normalizeWorks(lg.works).find(w => w.id === lg.wid)
    if (task) {
      const [ts] = await query(`SELECT ${SECS('l')} AS seconds FROM allot_time_logs l WHERE l.user_id = ? AND l.allotment_id = ? AND l.project_id = ? AND l.work_id = ? AND ${LOCAL('l.started_at')} = ${TODAY}`, [uid, lg.aid, lg.pid, lg.wid])
      return res.json({ ...qa, working: true, kind: 'task', name: `${run.name} · ${task.text}`, projectSeconds: Number(ts?.seconds) || 0, today: breakdown, eod })
    }
    return res.json({ ...qa, working: true, kind: 'project', name: run.name, projectSeconds: run.seconds, today: breakdown, eod })
  }
  res.json({ ...qa, working: false, kind: null, name: null, projectSeconds: 0, today: breakdown, eod, paused: await lastPausedTask(uid) })
})

// The task this person last worked on today, now paused OR stopped (from the widget, the portal, or
// automatically) — so the widget keeps it on screen with a play button instead of going to "no project".
// Only tasks that can still be started from the agent (today's allotment, assigned to me, not completed).
// A paused ticket counts too; whichever was touched last is shown.
async function lastPausedTask(uid) {
  const [task, ticket] = await Promise.all([lastTask(uid), pausedTicket(uid)])
  if (task && ticket) return task.at > ticket.at ? task : ticket
  return task || ticket
}
async function pausedTicket(uid) {
  const [ev] = await query(
    `SELECT e.ticket_id, e.action, e.at, t.ticket_no, t.title FROM ticket_time_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE e.user_id = ? AND e.action <> 'manual' AND ${LOCAL('e.at')} = ${TODAY} ORDER BY e.id DESC LIMIT 1`, [uid])
  if (!ev || ev.action !== 'pause') return null
  const [open] = await query('SELECT 1 FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL LIMIT 1', [uid])
  if (open) return null
  const [ts] = await query(`SELECT ${SECS('l')} AS seconds FROM ticket_time_logs l WHERE l.user_id = ? AND l.ticket_id = ? AND ${LOCAL('l.started_at')} = ${TODAY}`, [uid, ev.ticket_id])
  return { kind: 'ticket', ticketId: ev.ticket_id, name: `${ev.ticket_no}${ev.title ? ' · ' + ev.title : ''}`, seconds: Number(ts?.seconds) || 0, state: 'paused', at: +new Date(ev.at) }
}
async function lastTask(uid) {
  const [ev] = await query(
    `SELECT e.allotment_id AS aid, e.project_id AS pid, e.work_id AS wid, e.at, i.works, p.name AS project
       FROM allot_time_events e
       JOIN work_allotment_items i ON i.allotment_id = e.allotment_id AND i.project_id = e.project_id
       JOIN project_master p ON p.id = e.project_id
      WHERE e.user_id = ? AND e.work_id IS NOT NULL AND ${LOCAL('e.at')} = ${TODAY}
      ORDER BY e.id DESC LIMIT 1`, [uid])
  if (!ev) return null
  const s = await allotState(db, ev.aid, ev.pid, uid, ev.wid)
  if (s.state === 'running') return null
  const allot = (await myProjectsToday(uid)).find(r => r.aid === ev.aid && r.pid === ev.pid)
  const task = allot && (await myTasks(allot)).find(w => w.id === ev.wid)
  if (!task) return null
  const [ts] = await query(`SELECT ${SECS('l')} AS seconds FROM allot_time_logs l WHERE l.user_id = ? AND l.allotment_id = ? AND l.project_id = ? AND l.work_id = ? AND ${LOCAL('l.started_at')} = ${TODAY}`, [uid, ev.aid, ev.pid, ev.wid])
  return { kind: 'task', at: +new Date(ev.at), aid: ev.aid, pid: ev.pid, wid: ev.wid, name: `${ev.project} · ${task.text}`, seconds: Number(ts?.seconds) || 0, state: s.state === 'paused' ? 'paused' : 'stopped' }
}

// Resume a paused ticket from the widget (same rules as the portal's ticket timer).
r.post('/resume-ticket', requireDevice, async (req, res) => {
  const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.body)
  req.user = req.user || { id: req.device.user_id }
  try { res.json(await runTicketTimer(req, id, { action: 'resume' }, { scoped: false })) }
  catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }) }
})

// Pause whatever is running (from the widget): a ticket (same as the portal's ticket pause), else task/project timers.
r.post('/pause-work', requireDevice, async (req, res) => {
  const uid = req.device.user_id
  req.user = req.user || { id: uid }
  const [tix] = await query('SELECT ticket_id FROM ticket_time_logs WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', [uid])
  if (tix) {
    try { await runTicketTimer(req, tix.ticket_id, { action: 'pause' }, { scoped: false }); return res.json({ ok: true }) }
    catch (e) { if (!e.status) throw e; return res.status(e.status).json({ error: e.message }) }
  }
  const paused = await transaction(async tx => {
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid])
    const open = await tx.query('SELECT DISTINCT allotment_id, project_id, work_id FROM allot_time_logs WHERE user_id = ? AND ended_at IS NULL', [uid])
    for (const o of open) {
      await closeOpen(tx, `allotment_id = ? AND project_id = ? AND user_id = ? AND ${o.work_id === null ? 'work_id IS NULL' : 'work_id = ?'}`,
        o.work_id === null ? [o.allotment_id, o.project_id, uid] : [o.allotment_id, o.project_id, uid, o.work_id])
      await tx.query("INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action, note) VALUES (?, ?, ?, ?, 'pause', 'Paused from the desktop widget')",
        [o.allotment_id, o.project_id, uid, o.work_id])
    }
    return open.length
  })
  if (!paused) return res.status(409).json({ error: 'No task timer is running.' })
  await audit(db, req, 'agent_paused_work', 'work_allotment', null, { count: paused })
  res.json({ ok: true })
})

// Tasks inside an allotted project (work_allotment_items.works). Same reading as routes/workAllotments.js.
const strId = t => { let h = 5381; for (const c of t) h = ((h << 5) + h + c.charCodeAt(0)) >>> 0; return h.toString(36).padStart(6, '0').slice(-6) }
const ids = a => (Array.isArray(a) ? [...new Set(a.map(Number).filter(n => n > 0))] : null)
function normalizeWorks(raw) {
  let arr = []
  try { arr = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []) } catch {}
  return arr.map(w => typeof w === 'string'
    ? { id: strId(w), text: w, assignees: null }
    : { id: w.id || strId(w.text || ''), text: w.text || '', assignees: ids(w.assignees) })
}
const assigned = (w, empId) => !w.assignees || w.assignees.includes(Number(empId))

// Today's projects allotted to this person, each with MY open tasks and each task's timer state — so the agent's
// "start your work" gate offers tasks as one-tap start buttons. Time is kept per TASK (as in the portal), never
// per bare project: a project with no task for me yet comes back with tasks:[] and the gate says to add one.
const myProjectsToday = uid => query(
  `SELECT a.id AS aid, i.project_id AS pid, i.id AS iid, i.works, p.name, e.id AS emp
     FROM work_allotments a
     JOIN work_allotment_items i ON i.allotment_id = a.id
     JOIN work_allotment_members m ON m.item_id = i.id
     JOIN employees e ON e.id = m.employee_id AND e.user_id = ?
     JOIN project_master p ON p.id = i.project_id
    WHERE ${LOCAL('a.created_at')} = ${TODAY}
    ORDER BY p.name`, [uid])

async function myTasks(row) {
  const done = new Set((await query('SELECT work_id FROM allot_work_completions WHERE item_id = ? AND employee_id = ?', [row.iid, row.emp])).map(d => d.work_id))
  // Developer-completed, in testing, completed or closed tasks are no longer "work to do": the agent must
  // not list them (so they can't be started) or keep tracking them.
  const parked = new Set((await query(
    "SELECT work_id FROM allot_work_status WHERE item_id = ? AND status IN ('dev_completed','in_testing','completed','closed')", [row.iid]
  )).map(s => s.work_id))
  return normalizeWorks(row.works).filter(w => w.text && assigned(w, row.emp) && !done.has(w.id) && !parked.has(w.id))
}

r.get('/my-projects', requireDevice, async (req, res) => {
  const uid = req.device.user_id
  const rows = await myProjectsToday(uid)
  const projects = await Promise.all(rows.map(async r => ({
    aid: r.aid, pid: r.pid, name: r.name,
    tasks: await Promise.all((await myTasks(r)).map(async w => ({ wid: w.id, name: w.text, ...(await allotState(db, r.aid, r.pid, uid, w.id)) }))),
  })))
  res.json({ projects })
})

// Start (or resume) one of MY tasks from the agent. Same rules as the portal's task timer: today's allotment,
// not after EOD, and starting it switches off whatever else is running (ticket or another task).
r.post('/start-project', requireDevice, async (req, res) => {
  const { aid, pid, wid } = z.object({ aid: z.coerce.number().int(), pid: z.coerce.number().int(), wid: z.string().max(40).optional() }).parse(req.body)
  const uid = req.device.user_id
  if (!wid) return res.status(400).json({ error: 'Pick a task to start. This version of the tracker needs an update to start tasks.' })
  const [allot] = await myProjectsToday(uid).then(rows => rows.filter(r => r.aid === aid && r.pid === pid))
  if (!allot) return res.status(404).json({ error: 'This project is not allotted to you today.' })
  const task = (await myTasks(allot)).find(w => w.id === wid)
  if (!task) return res.status(404).json({ error: 'This task is not given to you, or it is already complete.' })
  try {
    const out = await transaction(async tx => {
      await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid]) // one action at a time per person
      const s = await allotState(tx, aid, pid, uid, wid)
      if (s.state === 'running') return s
      await stopAllTimers(tx, uid, 'Stopped automatically: switched to another task')
      await tx.query('INSERT INTO allot_time_logs (allotment_id, project_id, user_id, work_id, started_at) VALUES (?, ?, ?, ?, NOW())', [aid, pid, uid, wid])
      await tx.query('INSERT INTO allot_time_events (allotment_id, project_id, user_id, work_id, action) VALUES (?, ?, ?, ?, ?)', [aid, pid, uid, wid, s.state === 'paused' ? 'resume' : 'start'])
      return allotState(tx, aid, pid, uid, wid)
    })
    await audit(db, req, 'agent_started_task', 'work_allotment', aid, { project_id: pid, work_id: wid })
    res.json(out)
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not start the timer.' })
  }
})

// A batch of events (the agent queues them while offline and sends them later).
// Re-sent events are ignored thanks to (device_id, client_id).
r.post('/events', requireDevice, async (req, res) => {
  const { events, version } = z.object({
    version: z.string().max(20).optional(),
    events: z.array(z.object({
      id: z.string().uuid(),
      type: z.string().max(40), // unknown types (a newer agent) are accepted and skipped, never block the batch
      at: z.string().datetime({ offset: true }),
      detail: z.record(z.string(), z.unknown()).optional(),
    })).min(1).max(500),
  }).parse(req.body)

  // Clocks can be off a little; anything far in the future is refused, not trusted.
  const latest = Date.now() + 5 * 60 * 1000
  // Update notices are only for the agent itself (not stored: the database column doesn't list them).
  const rows = events.filter(e => new Date(e.at).getTime() <= latest && EVENT_TYPES.includes(e.type) && !NOT_STORED.has(e.type))
  // One multi-row insert: the database is remote, and one round trip per event made a big
  // backlog take longer than the agent waits, so it kept resending the same batch.
  if (rows.length) {
    const ip = (req.ip || '').slice(0, 45)
    await query(
      'INSERT IGNORE INTO activity_events (device_id, user_id, type, occurred_at, received_at, ip, client_id, detail) VALUES ' +
        rows.map(() => '(?, ?, ?, ?, UTC_TIMESTAMP(), ?, ?, ?)').join(', '),
      rows.flatMap(e => [req.device.id, req.device.user_id, e.type, new Date(e.at).toISOString().slice(0, 23).replace('T', ' '), ip, e.id,
        e.detail ? JSON.stringify(e.detail) : null]))
  }
  await query('UPDATE agent_devices SET last_seen_at = UTC_TIMESTAMP(), last_ip = ?, agent_version = COALESCE(?, agent_version) WHERE id = ?',
    [(req.ip || '').slice(0, 45), version ?? null, req.device.id])
  // Uninstall / install mark the device so admins see which machine lost (or got back) its agent.
  const types = new Set(events.map(e => e.type))
  if (types.has('agent_start') || types.has('agent_installed')) await query('UPDATE agent_devices SET uninstalled_at = NULL WHERE id = ?', [req.device.id])
  else if (types.has('agent_uninstall')) await query('UPDATE agent_devices SET uninstalled_at = UTC_TIMESTAMP() WHERE id = ? AND uninstalled_at IS NULL', [req.device.id])
  // Auto check-out: the PC shut down or the agent was removed → stop any still-running project/ticket timers.
  if (types.has('shutdown') || types.has('agent_uninstall') || types.has('agent_quit')) {
    const off = events.filter(e => ['shutdown', 'agent_uninstall', 'agent_quit'].includes(e.type)).sort((a, b) => new Date(a.at) - new Date(b.at))[0]
    const why = off.type === 'agent_uninstall' ? 'agent uninstalled' : off.type === 'agent_quit' ? 'agent closed' : 'computer shut down'
    try { await stopAllTimers({ query }, req.device.user_id, `Stopped automatically: ${why}`, toDbTime(off.at)) } catch { /* best effort; don't fail the event batch */ }
  } else {
    // Keep task/ticket time tallying with working hours: pause the running timer when the person goes idle /
    // locks / sleeps, and resume it when they are back. Only the net latest transition in the batch matters.
    const AWAY = ['idle_start', 'lock', 'suspend'], BACK = ['idle_end', 'unlock', 'resume']
    const pres = rows.filter(e => AWAY.includes(e.type) || BACK.includes(e.type))
      .sort((a, b) => new Date(a.at) - new Date(b.at)).pop()
    if (pres) {
      // Idle: the agent reports it after 10 min without input, with idleSince = the last input → pause from then.
      const awayAt = pres.type === 'idle_start' && pres.detail?.idleSince ? pres.detail.idleSince : pres.at
      try { await (AWAY.includes(pres.type) ? pauseIdle({ query }, req.device.user_id, awayAt) : resumeIdle({ query }, req.device.user_id)) } catch { /* best effort */ }
    }
  }
  // Every event the agent sent is confirmed, so it can drop them from its queue (future-dated ones are dropped too).
  res.json({ accepted: events.map(e => e.id), stored: rows.length })
})

export default r
