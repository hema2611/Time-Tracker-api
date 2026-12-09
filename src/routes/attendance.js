// Working hours from the desktop agent. Everyone on the team sees their own day;
// Admin and team leads also see anyone's day and the "team now" list.
import { Router } from 'express'
import { z } from 'zod'
import { query, audit } from '../db.js'
import ExcelJS from 'exceljs'
import { dayFor, monthFor, today, officeNetworks, placeOf, officeStartHour, officeEndHour, projectSplit, workSplit, clock12 } from '../attendance.js'
import { stopAllTimers } from '../allotTimer.js'
import { kick } from '../agentSockets.js'
import { tellDevices } from '../realtime.js'
import { submitSaved } from './eods.js'
import config from '../config.js'

const r = Router()
// Short text for a check-in / check-out place: "Office (Chennai office)", "Remote · Wi-Fi Home", map link if exact.
const placeText = p => !p ? '' : [p.place ? (p.label ? `${p.place} (${p.label})` : p.place) : null, p.wifi ? `Wi-Fi ${p.wifi}` : null].filter(Boolean).join(' · ')
const mapLink = p => (p?.lat !== undefined ? `https://www.google.com/maps?q=${p.lat},${p.lon}` : '')

const canSeeTeam = u => u.role === 'admin' || u.role === 'tl'
// Only these roles are tracked (team lead, developers, designers, testers). Admin and clients are not.
const TRACKED = config.attendance.trackedRoles
const tracked = role => TRACKED.includes(role)
const IN_TRACKED = `role IN (${TRACKED.map(() => '?').join(', ')})`
const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a valid date.').optional()

r.use((req, res, next) => req.user.role === 'client' ? res.status(403).json({ error: 'You do not have access to this.' }) : next())

// ---- Desktop agent: is the person's installed version behind the latest release? ----
// The latest published version comes from the public GitHub Releases feed (same source as the Download page),
// cached for 30 min so a page load never waits on GitHub and we don't hammer their API.
const RELEASES_API = 'https://api.github.com/repos/hema2611/time-tracker-releases/releases/latest'
let releaseCache = { at: 0, version: null }
async function latestAgentVersion() {
  if (Date.now() - releaseCache.at < 30 * 60 * 1000) return releaseCache.version
  try {
    const resp = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'time-tracker' } })
    if (resp.ok) { const d = await resp.json(); releaseCache = { at: Date.now(), version: String(d.tag_name || '').replace(/^v/, '') || null } }
  } catch { /* GitHub unreachable: keep whatever we had (possibly null) */ }
  return releaseCache.version
}
// Compare dotted numeric versions: <0 if a is older than b.
const cmpVer = (a, b) => {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x < y ? -1 : 1 }
  return 0
}
// The newest agent version the signed-in person has installed (across their computers) vs the latest release.
// `outdated` drives the portal's "update available" banner. No device → installed null → no banner.
r.get('/agent-update', async (req, res) => {
  const rows = await query(
    `SELECT agent_version AS v, platform, last_seen_at FROM agent_devices
      WHERE user_id = ? AND revoked_at IS NULL AND uninstalled_at IS NULL AND agent_version IS NOT NULL`, [req.user.id])
  let installed = null, platform = null, lastSeen = null
  for (const row of rows) if (!installed || cmpVer(row.v, installed) > 0) { installed = row.v; platform = row.platform; lastSeen = row.last_seen_at }
  const latest = await latestAgentVersion()
  res.json({ installed, platform, lastSeen: lastSeen || null, latest, outdated: !!(installed && latest && cmpVer(installed, latest) < 0) })
})

// The person's paired computers, for the "Your computers" list on the Download page. Each row carries
// enough to show its name, OS, installed version and whether it is behind the latest release.
r.get('/agent-devices', async (req, res) => {
  const rows = await query(
    `SELECT name, platform, agent_version AS version, last_seen_at AS lastSeen FROM agent_devices
      WHERE user_id = ? AND revoked_at IS NULL AND uninstalled_at IS NULL
      ORDER BY last_seen_at IS NULL, last_seen_at DESC, id DESC`, [req.user.id])
  const latest = await latestAgentVersion()
  const toIso = d => d ? new Date(String(d).replace(' ', 'T') + 'Z').toISOString() : null
  const devices = rows.map(d => ({
    name: d.name, platform: d.platform, version: d.version || null, lastSeen: toIso(d.lastSeen),
    outdated: !!(d.version && latest && cmpVer(d.version, latest) < 0),
  }))
  res.json({ latest, devices })
})

// ---- Manual check-in / check-out from the web (usually a phone) ----
// Today's state for me: when I checked in / out, if at all.
r.get('/checkin', async (req, res) => {
  if (!tracked(req.user.role)) return res.json({ tracked: false })
  const rows = await query('SELECT kind, occurred_at AS at FROM manual_checkins WHERE user_id = ? AND office_date = ? ORDER BY occurred_at, id', [req.user.id, today()])
  const isoAt = x => x ? new Date(x.at.replace(' ', 'T') + 'Z').toISOString() : null
  // in = first check-in; out = last check-out while it is the latest (after checking in again the day is open).
  const last = rows[rows.length - 1]
  const at = k => k === 'in' ? isoAt(rows.find(r => r.kind === 'in')) : isoAt(last?.kind === 'out' ? last : null)
  // For the phone check-in screen: shift, where this request comes from (office network or not), today's totals.
  const d = await dayFor(req.user.id, today())
  const here = placeOf(req.ip, null, await officeNetworks())
  res.json({ tracked: true, date: today(), in: at('in'), out: at('out'),
    shift: { start: officeStartHour, end: officeEndHour, minutes: d.officeDayMinutes },
    here: { place: here.place, label: here.label },
    day: { status: d.status, firstIn: d.firstIn, lastOut: d.lastOut, stillWorking: d.stillWorking, workMinutes: d.workMinutes,
      breakMinutes: d.breakMinutes, notAtDeskMinutes: d.manual?.notAtDeskMinutes || 0, pcStarted: !!d.firstIn,
      official: d.official, pcAfterCheckoutMinutes: d.manual?.pcAfterCheckoutMinutes || 0 } })
})

// Check in (first one of the day counts) or check out (latest one counts). The time is the server's, not the device's.
// Shared by the web (phone / PC page) and the desktop agent, so all three follow the same rules.
export async function manualCheck(req, userId, b, device) {
  const fail = (status, error) => Object.assign(new Error(error), { status })
  const date = today()
  const rows = await query('SELECT id, kind FROM manual_checkins WHERE user_id = ? AND office_date = ? ORDER BY occurred_at, id', [userId, date])
  const last = rows[rows.length - 1]
  const checkedIn = rows.some(r => r.kind === 'in')
  // Check-out works if the day started anywhere (phone check-in or the PC agent). It pauses working hours
  // until the next check-in; check in again after a check-out to resume.
  if (b.kind === 'out' && !checkedIn && !(await dayFor(userId, date)).firstIn) throw fail(400, 'Your day has not started yet: check in or turn on your PC first.')
  if (b.kind === 'in' && last?.kind === 'in') throw fail(400, 'You are already checked in.')
  const now = new Date().toISOString().slice(0, 23).replace('T', ' ')
  const hasGps = b.lat !== undefined && b.lon !== undefined
  const vals = [userId, date, b.kind, now, String(req.ip || '').slice(0, 45), hasGps ? b.lat : null, hasGps ? b.lon : null,
    hasGps && b.acc !== undefined ? Math.round(b.acc) : null, String(device || '').slice(0, 255)]
  // Two check-outs in a row: the later one moves the check-out to now (the latest counts). Otherwise a new row.
  if (b.kind === 'out' && last?.kind === 'out') {
    await query('UPDATE manual_checkins SET occurred_at = ?, ip = ?, lat = ?, lon = ?, acc = ?, device = ? WHERE id = ?', [...vals.slice(3), last.id])
  } else {
    await query('INSERT INTO manual_checkins (user_id, office_date, kind, occurred_at, ip, lat, lon, acc, device) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', vals)
  }
  await audit({ query }, req, b.kind === 'in' ? 'manual_check_in' : 'manual_check_out', 'user', userId, { gps: hasGps })
  // Checking out stops any still-running project/ticket timers, so time stops counting when they leave.
  let stopped = 0
  if (b.kind === 'out') { try { stopped = await stopAllTimers({ query }, userId, 'Stopped automatically: checked out') } catch { /* best effort */ } }
  // Checking out also submits any saved (not yet submitted) EODs of the day.
  let eodsSubmitted = 0
  if (b.kind === 'out') { try { eodsSubmitted = await submitSaved(userId, date, { auto: true, reason: 'Submitted at check-out' }) } catch (e) { console.error('eod auto-submit:', e.message) } }
  return { ok: true, kind: b.kind, at: new Date(now.replace(' ', 'T') + 'Z').toISOString(), stoppedTimers: stopped, eodsSubmitted }
}

// Undo an accidental check-out: removes the latest check-out, only within 2 minutes and only if nothing came after it.
export async function undoCheckout(req, userId) {
  const fail = (status, error) => Object.assign(new Error(error), { status })
  const [last] = await query('SELECT id, kind, occurred_at FROM manual_checkins WHERE user_id = ? AND office_date = ? ORDER BY occurred_at DESC, id DESC LIMIT 1', [userId, today()])
  if (!last || last.kind !== 'out') throw fail(400, 'There is no check-out to undo.')
  if (Date.now() - Date.parse(String(last.occurred_at).replace(' ', 'T') + 'Z') > 2 * 60 * 1000) throw fail(400, 'Too late to undo. Check in again instead.')
  await query('DELETE FROM manual_checkins WHERE id = ?', [last.id])
  await audit({ query }, req, 'manual_check_out_undo', 'user', userId, {})
  return { ok: true }
}

// Today's check-in / check-out state from manual_checkins: in = first check-in; out = last check-out while it is the latest.
export async function checkState(userId) {
  const rows = await query('SELECT kind, occurred_at AS at FROM manual_checkins WHERE user_id = ? AND office_date = ? ORDER BY occurred_at, id', [userId, today()])
  const isoAt = x => x ? new Date(String(x.at).replace(' ', 'T') + 'Z').toISOString() : null
  const last = rows[rows.length - 1]
  return { in: isoAt(rows.find(r => r.kind === 'in')), out: isoAt(last?.kind === 'out' ? last : null) }
}

r.post('/checkin', async (req, res) => {
  if (!tracked(req.user.role)) return res.status(403).json({ error: 'Attendance is not tracked for your login.' })
  const b = z.object({
    kind: z.enum(['in', 'out']),
    lat: z.number().min(-90).max(90).optional(),
    lon: z.number().min(-180).max(180).optional(),
    acc: z.number().min(0).max(100000).optional(),
  }).parse(req.body)
  try { res.json(await manualCheck(req, req.user.id, b, req.get('user-agent'))) }
  catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }) }
})

r.delete('/checkin/out', async (req, res) => {
  try { res.json(await undoCheckout(req, req.user.id)) }
  catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }) }
})

// One person's day. Default: me, today.
r.get('/day', async (req, res) => {
  const date = dateParam.parse(req.query.date) || today()
  const userId = req.query.userId ? +req.query.userId : req.user.id
  if (userId !== req.user.id && !canSeeTeam(req.user)) return res.status(403).json({ error: 'You can only see your own attendance.' })
  // Not tracked (admin): no day of their own; the page shows the team instead.
  if (userId === req.user.id && !tracked(req.user.role)) return res.json({ date, today: today(), person: null, tracked: false })
  const [person] = await query(`SELECT id, name, role FROM users WHERE id = ? AND ${IN_TRACKED}`, [userId, ...TRACKED])
  if (!person) return res.status(404).json({ error: 'Attendance is not tracked for this person.' })
  const devices = await query(
    'SELECT id, name, platform, agent_version AS version, last_seen_at AS lastSeen, uninstalled_at AS uninstalledAt FROM agent_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC', [userId])
  // Any admin "sign in only for this person" exception still waiting on one of these computers.
  if (devices.length) {
    const resv = await query(
      `SELECT r.id, r.device_name, r.platform, r.assigned_user_id, u.name AS assignedName
         FROM device_reassignments r JOIN users u ON u.id = r.assigned_user_id
        WHERE r.used_at IS NULL AND r.cancelled_at IS NULL AND (r.device_name, r.platform) IN (${devices.map(() => '(?, ?)').join(', ')})`,
      devices.flatMap(d => [d.name, d.platform]))
    for (const d of devices) {
      const m = resv.find(x => x.device_name === d.name && x.platform === d.platform)
      d.reservation = m ? { id: m.id, userId: m.assigned_user_id, name: m.assignedName } : null
    }
  }
  const day = await dayFor(userId, date)
  day.split = await workSplit(userId, date, day) // worked hours = tickets + tasks + no project (always adds up)
  day.projects = day.split.projects
  res.json({ date, today: today(), person, devices, day })
})

// ---- Admin: log a computer out of the agent, and the one-time "someone else signs in here" exception ----
const adminOnly = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Only an admin can do this.' })

// People an admin may reserve a computer for: tracked, still-working staff who can use the agent.
r.get('/assignable', adminOnly, async (req, res) => {
  const rows = await query(
    `SELECT u.id, u.name, u.role FROM users u JOIN employees e ON e.user_id = u.id
      WHERE u.${IN_TRACKED} AND u.status = 'active' AND e.status IN ('active', 'notice_period') ORDER BY u.name`, TRACKED)
  res.json({ people: rows })
})

// Log a computer out of the agent (revoke its sign-in). One physical computer can hold several device
// records (one per past sign-in), so the admin sends every id for that machine and they are all revoked
// together. The agent signs itself out on its next sync and returns to the PIN screen; any timers still
// running for that person are stopped so their hours stop here. Optional assignToUserId reserves the next
// sign-in on that computer for one named person, so borrowed time goes to the right user.
r.post('/devices/logout', adminOnly, async (req, res) => {
  const { ids, assignToUserId } = z.object({
    ids: z.array(z.coerce.number().int()).min(1).max(50),
    assignToUserId: z.coerce.number().int().optional(),
  }).parse(req.body)
  const devs = await query(
    `SELECT id, user_id, name, platform FROM agent_devices WHERE id IN (${ids.map(() => '?').join(', ')}) AND revoked_at IS NULL`, ids)
  if (!devs.length) return res.status(404).json({ error: 'That computer is not signed in.' })
  const owner = devs[0].user_id, { name, platform } = devs[0]
  if (devs.some(d => d.user_id !== owner || d.name !== name || d.platform !== platform))
    return res.status(400).json({ error: 'Those sign-ins are not all the same computer and person.' })

  let assigned = null
  if (assignToUserId !== undefined) {
    if (assignToUserId === owner) return res.status(400).json({ error: 'That is the person you are logging out. Pick someone else, or log out without reserving it.' })
    const [u] = await query(
      `SELECT u.id, u.name FROM users u JOIN employees e ON e.user_id = u.id
        WHERE u.id = ? AND u.${IN_TRACKED} AND u.status = 'active' AND e.status IN ('active', 'notice_period')`, [assignToUserId, ...TRACKED])
    if (!u) return res.status(400).json({ error: 'That person cannot use the agent, so this computer cannot be reserved for them.' })
    assigned = u
  }

  await query(`UPDATE agent_devices SET revoked_at = UTC_TIMESTAMP() WHERE id IN (${devs.map(() => '?').join(', ')})`, devs.map(d => d.id))
  await tellDevices(devs.map(d => d.id), 'signed_out', { reason: 'logged_out' }) // instant on the live site (Pusher)
  kick(devs.map(d => d.id)) // tell those agents to sign out now, over the live socket (poll/401 is the fallback)
  let stopped = 0
  try { stopped = await stopAllTimers({ query }, owner, 'Stopped automatically: logged out of the agent by admin') } catch { /* best effort */ }
  await audit({ query }, req, 'agent_device_logged_out', 'agent_device', devs[0].id, { user_id: owner, device: name, signins: devs.length })

  if (assigned) {
    // Replace any earlier pending reservation on this computer, then record the new one.
    await query('UPDATE device_reassignments SET cancelled_at = UTC_TIMESTAMP() WHERE device_name = ? AND platform = ? AND used_at IS NULL AND cancelled_at IS NULL', [name, platform])
    const { insertId } = await query(
      'INSERT INTO device_reassignments (device_name, platform, assigned_user_id, created_by) VALUES (?, ?, ?, ?)',
      [name, platform, assigned.id, req.user.id])
    await audit({ query }, req, 'agent_device_reserved', 'agent_device', devs[0].id, { device: name, for_user_id: assigned.id })
    return res.json({ ok: true, stoppedTimers: stopped, reservation: { id: insertId, userId: assigned.id, name: assigned.name } })
  }
  res.json({ ok: true, stoppedTimers: stopped, reservation: null })
})

// Cancel a pending reservation (end the exception); the computer is then free for anyone again.
r.delete('/reservations/:id', adminOnly, async (req, res) => {
  const id = z.coerce.number().int().parse(req.params.id)
  const out = await query('UPDATE device_reassignments SET cancelled_at = UTC_TIMESTAMP() WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL', [id])
  if (!out.affectedRows) return res.status(404).json({ error: 'That reservation is no longer active.' })
  await audit({ query }, req, 'agent_device_reservation_cancelled', 'device_reassignment', id, {})
  res.json({ ok: true })
})

// Everyone on the team (not clients) with their day totals and status right now.
r.get('/team', async (req, res) => {
  if (!canSeeTeam(req.user)) return res.status(403).json({ error: 'You do not have access to this.' })
  const date = dateParam.parse(req.query.date) || today()
  const people = await query(
    `SELECT u.id, u.name, u.role, COUNT(d.id) AS devices
       FROM users u LEFT JOIN agent_devices d ON d.user_id = u.id AND d.revoked_at IS NULL
      WHERE u.${IN_TRACKED} AND u.status = 'active' GROUP BY u.id ORDER BY u.name`, TRACKED)
  // Everyone's day at the same time (one after another took ~1 s per person).
  const days = await Promise.all(people.map(p => dayFor(p.id, date)))
  const rows = people.map((p, i) => {
    const d = days[i]
    return { id: p.id, name: p.name, role: p.role, hasAgent: p.devices > 0,
      status: date === today() ? d.status : null, firstIn: d.firstIn, lastOut: d.lastOut, stillWorking: d.stillWorking,
      workMinutes: d.workMinutes, deskWorkMinutes: d.deskWorkMinutes, awayWorkMinutes: d.awayWorkMinutes, awayWork: d.awayWork,
      idleMinutes: d.idleMinutes, breakMinutes: d.breakMinutes, offlineMinutes: d.offlineMinutes, flags: d.flags,
      unproductiveMinutes: d.unproductiveMinutes, unproductive: d.unproductive, location: d.location, manual: d.manual, official: d.official,
      claudeMinutes: d.claudeMinutes, officeDayMinutes: d.officeDayMinutes, extension: d.extension }
  })
  // Pending "sign in only for this person" exceptions, so an admin can see and cancel them even after
  // the logged-out device has gone from the lists.
  const reservations = await query(
    `SELECT r.id, r.device_name AS device, u.name AS forName
       FROM device_reassignments r JOIN users u ON u.id = r.assigned_user_id
      WHERE r.used_at IS NULL AND r.cancelled_at IS NULL ORDER BY r.id DESC`)
  res.json({ date, today: today(), people: rows, reservations })
})

// Month report: one row per person per day they worked, plus per-person totals.
// ?format=xlsx downloads it as Excel (flat rows, no merged cells).
r.get('/month', async (req, res) => {
  const month = z.string().regex(/^\d{4}-\d{2}$/, 'Pick a valid month.').optional().parse(req.query.month) || today().slice(0, 7)
  const lead = canSeeTeam(req.user)
  const people = lead
    ? await query(`SELECT id, name, role FROM users WHERE ${IN_TRACKED} AND status = 'active' ORDER BY name`, TRACKED)
    : tracked(req.user.role) ? [{ id: req.user.id, name: req.user.name, role: req.user.role }] : []

  const off = config.attendance.tzOffsetMinutes * 60 * 1000
  const clock = s => s ? clock12(Date.parse(s)) : '' // 12-hour, office time
  const rows = [], totals = [], away = [], unprod = [], items = []
  for (const p of people) {
    const days = await monthFor(p.id, month)
    for (const d of days) {
      d.split = await workSplit(p.id, d.date, d) // worked = tickets + tasks + no project
      for (const [kind, list] of [['Ticket', d.split.tickets], ['Task', d.split.tasks]])
        for (const x of list) items.push({ name: p.name, date: d.date, kind, item: x.label, project: x.project || '', minutes: x.minutes })
      rows.push({ userId: p.id, name: p.name, date: d.date, login: clock(d.official.start), logout: clock(d.official.end),
        loginBy: d.official.startBy || '', logoutBy: d.official.endBy || '', pcStart: clock(d.firstIn), pcEnd: clock(d.lastOut),
        workMinutes: d.workMinutes, deskWorkMinutes: d.deskWorkMinutes, awayWorkMinutes: d.awayWorkMinutes, awayWork: d.awayWork,
        idleMinutes: d.idleMinutes, breakMinutes: d.breakMinutes, offlineMinutes: d.offlineMinutes, checks: d.flagCount,
        unproductiveMinutes: d.unproductiveMinutes, unproductive: d.unproductive, location: d.location,
        inPlace: placeText(d.location?.in), outPlace: placeText(d.location?.out), inMap: mapLink(d.location?.in), outMap: mapLink(d.location?.out),
        manual: d.manual, phoneIn: clock(d.manual?.in?.at), phoneOut: clock(d.manual?.out?.at), notAtDesk: d.manual?.notAtDeskMinutes || 0,
        phoneInPlace: placeText(d.manual?.in), phoneInMap: mapLink(d.manual?.in),
        ticketMinutes: d.split.ticketMinutes, taskMinutes: d.split.taskMinutes, noProjectMinutes: d.split.noProjectMinutes })
      for (const u of d.unproductive) unprod.push({ name: p.name, date: d.date, label: u.label, minutes: u.minutes, during: u.duringWorkMinutes, how: u.how.join(', ') })
      for (const a of d.awayWork) away.push({ name: p.name, date: d.date, reason: a.reason, minutes: a.minutes })
    }
    const sum = k => days.reduce((s, d) => s + d[k], 0)
    totals.push({ userId: p.id, name: p.name, role: p.role, daysWorked: days.filter(d => d.workMinutes > 0).length,
      workMinutes: sum('workMinutes'), deskWorkMinutes: sum('deskWorkMinutes'), awayWorkMinutes: sum('awayWorkMinutes'),
      idleMinutes: sum('idleMinutes'), breakMinutes: sum('breakMinutes'), offlineMinutes: sum('offlineMinutes'), unproductiveMinutes: sum('unproductiveMinutes'),
      avgWorkMinutes: days.length ? Math.round(sum('workMinutes') / days.length) : 0,
      ticketMinutes: days.reduce((s, d) => s + d.split.ticketMinutes, 0), taskMinutes: days.reduce((s, d) => s + d.split.taskMinutes, 0),
      noProjectMinutes: days.reduce((s, d) => s + d.split.noProjectMinutes, 0) })
  }

  if (req.query.format !== 'xlsx') return res.json({ month, today: today(), people: totals, rows, items })

  const hours = m => Math.round(m / 6) / 10 // minutes -> hours with one decimal
  // Ticket + task + no project = working hours. No project is worked out from the rounded figures so the row always adds up.
  const splitH = x => { const tix = hours(x.ticketMinutes), tsk = hours(x.taskMinutes); return { tix, tsk, nop: Math.max(0, Math.round((hours(x.workMinutes) - tix - tsk) * 10) / 10) } }
  const wb = new ExcelJS.Workbook()
  const sheet = (name, cols, data) => {
    const ws = wb.addWorksheet(name)
    ws.columns = cols.map(([header, key, width]) => ({ header, key, width }))
    ws.getRow(1).font = { bold: true }
    ws.views = [{ state: 'frozen', ySplit: 1 }]
    data.forEach(d => ws.addRow(d))
  }
  sheet('Summary', [['Name', 'name', 24], ['Role', 'role', 14], ['Days worked', 'daysWorked', 13], ['Working hours (total)', 'work', 20], ['Ticket hours', 'tix', 13], ['Task hours', 'tsk', 12], ['No project hours', 'nop', 17],
    ['At desk hours', 'desk', 14], ['Away work hours', 'awayw', 16], ['Idle hours', 'idle', 12], ['Break hours', 'brk', 13], ['Offline hours', 'off', 14], /* ['Unproductive hours', 'unp', 18], */ ['Avg hours / day', 'avg', 16]],
  totals.map(t => ({ ...t, ...splitH(t), work: hours(t.workMinutes), desk: hours(t.deskWorkMinutes), awayw: hours(t.awayWorkMinutes),
    idle: hours(t.idleMinutes), brk: hours(t.breakMinutes), off: hours(t.offlineMinutes), unp: hours(t.unproductiveMinutes), avg: hours(t.avgWorkMinutes) })))
  sheet('Daily', [['Name', 'name', 24], ['Date', 'date', 12], ['Start', 'login', 9], ['Start from', 'loginBy', 11], ['End', 'logout', 9], ['End from', 'logoutBy', 10], ['Phone check-in', 'phoneIn', 15], ['PC start', 'pcStart', 10], ['PC last activity', 'pcEnd', 16], ['Phone check-out', 'phoneOut', 16], ['Checked in, not at desk (min)', 'notAtDesk', 27],
    ['Working hours (total)', 'work', 20], ['Ticket hours', 'tix', 13], ['Task hours', 'tsk', 12], ['No project hours', 'nop', 17], ['At desk hours', 'desk', 14], ['Away work hours', 'awayw', 16],
    ['Idle hours', 'idle', 12], ['Break hours', 'brk', 13], ['Offline hours', 'off', 14], /* ['Unproductive hours', 'unp', 18], */ ['Check-in place', 'inPlace', 26], ['Check-in map', 'inMap', 18], ['Check-out place', 'outPlace', 26], ['Check-out map', 'outMap', 18], ['Phone check-in place', 'phoneInPlace', 26], ['Phone check-in map', 'phoneInMap', 20], ['Checks to review', 'checks', 16]],
  rows.map(d => ({ ...d, ...splitH(d), work: hours(d.workMinutes), desk: hours(d.deskWorkMinutes), awayw: hours(d.awayWorkMinutes),
    idle: hours(d.idleMinutes), brk: hours(d.breakMinutes), off: hours(d.offlineMinutes), unp: hours(d.unproductiveMinutes) })))
  // One row per ticket / task per day: what the ticket and task hours were spent on.
  sheet('Tickets & tasks', [['Name', 'name', 24], ['Date', 'date', 12], ['Type', 'kind', 9], ['Ticket / task', 'item', 48], ['Project', 'project', 24], ['Hours', 'h', 9]],
    items.map(x => ({ ...x, h: hours(x.minutes) })))
  // One row per away-work reason per day (Meeting, Client call, ...), so it can be filtered and summed.
  sheet('Away work', [['Name', 'name', 24], ['Date', 'date', 12], ['Reason', 'reason', 26], ['Hours', 'h', 9]],
    away.map(a => ({ ...a, h: hours(a.minutes) })))
  // One row per unproductive site/app per day; 'During work' = minutes while counted as work (e.g. Claude running).
  // Unproductive sheet: hidden for now (commented out, not deleted).
  // sheet('Unproductive', [['Name', 'name', 24], ['Date', 'date', 12], ['Site / app', 'label', 22], ['Minutes', 'minutes', 10],
  //   ['During work (min)', 'during', 17], ['Seen as', 'how', 26]], unprod)

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="Attendance_${month}.xlsx"`)
  await wb.xlsx.write(res)
  res.end()
})

export default r
