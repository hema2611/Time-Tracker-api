// Turns a person's raw agent events into a day: work / break / offline pieces and totals.
// Nothing is stored; the day is worked out fresh from the events every time.
import config from './config.js'
import { query } from './db.js'

const { tzOffsetMinutes, minBreakMinutes, gapMinutes } = config.attendance
// Office-time clock in 12-hour form (4:31 PM) for the texts people read.
export const clock12 = ms => { const d = new Date(ms + tzOffsetMinutes * 60000); const h = d.getUTCHours(); return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` }
const unproductiveLimitMinutes = config.attendance.unproductiveLimitMinutes
// Office hours (9 AM – 6 PM, 9 hours) and how long the agent may be silent in them before it is flagged.
export const officeStartHour = +(process.env.OFFICE_START_HOUR || 9)
export const officeEndHour = +(process.env.OFFICE_END_HOUR || 18)
const silentMinutes = +(process.env.AGENT_SILENT_MINUTES || 15)
const MIN = 60 * 1000
const toMs = s => Date.parse(s.replace(' ', 'T') + 'Z') // DB times are UTC
const iso = ms => new Date(ms).toISOString()

// Office day "YYYY-MM-DD" -> [start, end) in UTC milliseconds.
export function dayBounds(date) {
  const start = Date.parse(`${date}T00:00:00Z`) - tzOffsetMinutes * MIN
  return [start, start + 24 * 60 * MIN]
}
export const today = () => new Date(Date.now() + tzOffsetMinutes * MIN).toISOString().slice(0, 10)

const AWAY = { lock: 'Screen locked', suspend: 'Sleep', idle_start: 'Idle' }

// Answers to the agent's "what was this break?" question. work: true = it was work away from the desk.
export const BREAK_REASONS = {
  tea: { label: 'Tea / coffee break' }, lunch: { label: 'Lunch / meal break' }, personal: { label: 'Personal' },
  meeting: { label: 'Team meeting / discussion', work: true }, client_call: { label: 'Client meeting / call', work: true },
  training: { label: 'Learning / research', work: true },
  office_event: { label: 'Office event' }, // not work and not a personal break: listed under its own name
  // No longer offered by the agent (removed Dec 2026). Kept so answers already given still count as work.
  work_away: { label: 'Work away from desk', work: true },
  pc_issue: { label: 'PC / power / internet problem' },
  other: { label: 'Other' }, // the person types the reason; counted as a break
}
const OFF = { shutdown: 'Shut down', agent_quit: 'Agent closed', agent_uninstall: 'Agent uninstalled', phone_out: 'Checked out' }

// events: [{ type, at (ms), idleSince? (ms) }] sorted by time, all of the person's computers together.
// officeEvents: [{ from, to, label }] logged office events (Fun Friday...) that day; marked over whatever the PC showed.
export function buildDay(events, { now = Date.now(), dayEnd, officeEvents = [] } = {}) {
  let pieces = []
  let state = null, since = null, reason = '', lastAt = null

  const close = at => { if (state && at > since) pieces.push({ kind: state, start: since, end: at, reason }) }
  // Already away? Stay in the same piece: going idle while the screen is locked is still the same break.
  const go = (next, at, why = '') => { if (state === next && (reason === why || next !== 'work')) return; close(at); state = next; since = at; reason = why }

  const answers = []
  for (const e of events) {
    if (e.type === 'break_reason') { answers.push(e); continue } // applied after the pieces are built
    if (e.type === 'flagged_use' || e.type === 'location' || e.type === 'agent_installed' || e.type.startsWith('presence_')) continue // reported apart; they never change work/idle/break
    // No sign of life for too long while "working": the agent was not running (or the PC was off).
    if (state === 'work' && lastAt !== null && e.at - lastAt > gapMinutes * MIN) {
      go('offline', lastAt + MIN, 'Agent not running')
    }
    if (AWAY[e.type]) {
      // Idle is noticed late; the break really started when input stopped.
      const at = e.type === 'idle_start' && e.idleSince && state === 'work' && e.idleSince > (since ?? 0) ? e.idleSince : e.at
      go('break', at, AWAY[e.type])
    } else if (OFF[e.type]) {
      go('offline', e.at, OFF[e.type])
    } else if (e.type === 'heartbeat') {
      // A heartbeat while away keeps the break; after a gap it means work again.
      if (state === null || state === 'offline') go('work', e.at)
    } else {
      go('work', e.at) // agent_start, unlock, resume, idle_end
    }
    lastAt = e.at
  }

  // Still going: extend to now if the agent was heard from recently, else end at the last sign of life.
  const live = lastAt !== null && now - lastAt <= gapMinutes * MIN
  if (state) close(live ? Math.min(now, dayEnd ?? now) : (state === 'work' ? lastAt + MIN : lastAt))

  // The person's own answer wins: a break (or sleep / PC off) inside the answered time gets that reason,
  // and "Meeting" / "Work away from desk" turn it into work.
  for (const a of answers) {
    const r = BREAK_REASONS[a.reason]
    if (!r || !a.from || !a.to) continue
    for (const p of pieces) {
      if (p.kind === 'work' || p.start < a.from - MIN || p.end > a.to + MIN) continue
      p.reason = a.reason === 'other' && a.note ? `Other: ${String(a.note).slice(0, 200)}` : r.label
      p.answered = true
      if (r.work) p.kind = 'work'
    }
  }

  // A logged office event wins over whatever the PC showed: its stretch becomes its own "event" piece,
  // only for people whose day started before the event and who had not checked out / gone offline by its start.
  for (const ev of officeEvents) {
    const there = pieces[0]?.start <= ev.from && pieces.some(p => p.kind !== 'offline' && p.end > ev.from)
    if (!there) continue
    const out = []
    for (const p of pieces) {
      if (p.end <= ev.from || p.start >= ev.to) { out.push(p); continue }
      if (p.start < ev.from) out.push({ ...p, end: ev.from })
      if (p.end > ev.to) out.push({ ...p, start: ev.to })
    }
    out.push({ kind: 'event', start: ev.from, end: ev.to, reason: ev.label })
    pieces = out.sort((a, b) => a.start - b.start)
  }

  // Short breaks count as work; then join touching pieces of the same kind.
  for (const p of pieces) if (p.kind === 'break' && !p.answered && p.end - p.start < minBreakMinutes * MIN) { p.kind = 'work'; p.reason = '' }
  // Idle (PC on and unlocked, no activity) is its own category, apart from real breaks
  // (locked, sleep, or answered Lunch / Tea / ...). Once the person gives a reason, it is that reason instead.
  for (const p of pieces) if (p.kind === 'break' && !p.answered && p.reason === AWAY.idle_start) p.kind = 'idle'
  const merged = []
  for (const p of pieces) {
    const last = merged[merged.length - 1]
    if (last && last.kind === p.kind && (last.reason || '') === (p.reason || '') && last.end >= p.start) last.end = Math.max(last.end, p.end)
    else merged.push({ ...p })
  }
  while (merged.length && !['work', 'event'].includes(merged[merged.length - 1].kind)) merged.pop() // nothing after the last work (or event) counts

  const work = merged.filter(p => p.kind === 'work')
  const sum = kind => Math.round(merged.filter(p => p.kind === kind).reduce((s, p) => s + p.end - p.start, 0) / MIN)
  const nowState = !live ? 'offline' : state === 'work' ? 'working' : state === 'break' ? (reason === AWAY.idle_start ? 'idle' : 'on_break') : 'offline'

  // Unproductive sites/apps (YouTube, games, ...): one report per thing per minute from the agent.
  // Kept as work when Claude was working (as agreed), but always listed, including how much was during work.
  const inWork = t => merged.some(p => p.kind === 'work' && p.start <= t && p.end > t)
  const useBy = {}
  const usedMinutes = new Set()
  for (const e of events) {
    if (e.type !== 'flagged_use' || !e.use?.label) continue
    const u = (useBy[e.use.label] ||= { label: e.use.label, kind: e.use.kind, secs: 0, workSecs: 0, how: new Set() })
    const s = Math.min(60, Math.max(0, e.use.secs || 60))
    u.secs += s
    if (inWork(e.at)) u.workSecs += s
    if (e.use.how) u.how.add(e.use.how)
    usedMinutes.add(Math.floor(e.at / MIN))
  }
  const unproductive = Object.values(useBy)
    .map(u => ({ label: u.label, kind: u.kind, minutes: Math.round(u.secs / 60), duringWorkMinutes: Math.round(u.workSecs / 60), how: [...u.how] }))
    .filter(u => u.minutes > 0).sort((a, b) => b.minutes - a.minutes)

  return {
    unproductive,
    unproductiveMinutes: usedMinutes.size, // minutes with at least one unproductive site/app (not double-counted)
    firstIn: work.length ? iso(work[0].start) : null,
    lastOut: work.length ? iso(work[work.length - 1].end) : null,
    stillWorking: live && state === 'work',
    status: nowState,
    workMinutes: sum('work'),
    idleMinutes: sum('idle'),
    breakMinutes: sum('break'),
    eventMinutes: sum('event'),
    offlineMinutes: sum('offline'),
    pieces: merged.map(p => ({ kind: p.kind, start: iso(p.start), end: iso(p.end), reason: p.reason || undefined })),
  }
}

const dbTime = ms => iso(ms).slice(0, 23).replace('T', ' ')
const officeDate = ms => new Date(ms + tzOffsetMinutes * MIN).toISOString().slice(0, 10)

// A person's events between two UTC times, oldest first.
async function eventsBetween(userId, start, end) {
  const rows = await query(
    `SELECT type, occurred_at, received_at, ip, device_id, detail
       FROM activity_events WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at, id`,
    [userId, dbTime(start), dbTime(end)])
  const ms = s => (s ? Date.parse(s) || null : null)
  return rows.map(r => {
    const d = (typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail) || {}
    return { type: r.type, at: toMs(r.occurred_at), receivedAt: r.received_at ? toMs(r.received_at) : null, ip: r.ip, device: r.device_id,
      idleSince: ms(d.idleSince), reason: d.reason, note: d.note, from: ms(d.from), to: ms(d.to),
      signals: 'idle' in d ? { idle: d.idle, ai: !!d.ai, up: d.up, browser: d.browser, ext: d.ext } : null,
      use: r.type === 'flagged_use' ? { label: d.label, kind: d.kind, how: d.how, secs: d.secs } : null,
      inst: r.type === 'agent_installed' || r.type === 'agent_uninstall' ? { version: d.version, previous: d.previous, kind: d.kind } : null,
      loc: r.type === 'location' ? { wifi: d.wifi, lat: d.lat, lon: d.lon, acc: d.acc } : null }
  })
}

// A phone check-out pauses working hours until the next phone check-in (or for the rest of the day).
// PC activity inside a paused stretch is left out, and a 'phone_out' event ends the work there.
export function pausedWindows(m, dayEnd) {
  const list = m?.list || []
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (list[i].kind !== 'out') continue
    const next = list.slice(i + 1).find(x => x.kind === 'in')
    out.push([list[i].at, next ? next.at : dayEnd])
  }
  return out
}
export function withCheckouts(events, m, dayEnd) {
  const wins = pausedWindows(m, dayEnd)
  if (!wins.length) return events
  const paused = t => wins.some(([a, b]) => t >= a && t < b)
  // Checked in again while the PC is on (heard from in the last few minutes): work resumes at the check-in,
  // not at the PC's next once-a-minute heartbeat (otherwise the first minute shows "PC offline").
  const resumes = wins.filter(([, b]) => b < dayEnd && events.some(e => e.at <= b && e.at > b - 3 * MIN))
    .map(([, b]) => ({ type: 'phone_in', at: b }))
  return [...events.filter(e => !paused(e.at)), ...wins.map(([a]) => ({ type: 'phone_out', at: a })), ...resumes].sort((x, y) => x.at - y.at)
}

// One office day for one person, with the checks the manager should look at.
export async function dayFor(userId, date) {
  const [start, end] = dayBounds(date)
  const raw = await eventsBetween(userId, start, end)
  const m = (await manualBetween(userId, start, end))[date]
  const events = withCheckouts(raw, m, end)
  const day = buildDay(events, { dayEnd: end, officeEvents: (await officeEventsBetween(date, date))[date] })
  const offices = await officeNetworks()
  day.location = locationOf(events, day, offices)
  day.manual = manualSummary(m, day, offices, end, Date.now(), raw)
  day.flags = await dayFlags(userId, events, day, start, end)
  if (day.manual?.flags) day.flags.push(...day.manual.flags)
  day.official = officialTimes(day)
  Object.assign(day, agentDetails(events, day))
  if ((await wfhDates(userId, date, date)).has(date)) markWfh(day)
  return day
}

// Office events with logged hours, by office date: { 'YYYY-MM-DD': [{ from, to, label }] } (UTC ms).
export async function officeEventsBetween(from, to) {
  const rows = await query(
    `SELECT e.event_date, e.logged_start, e.logged_end, e.title, c.label AS type FROM events e
       LEFT JOIN config_options c ON c.id = e.event_type_id
      WHERE e.event_date BETWEEN ? AND ? AND e.logged_start IS NOT NULL AND e.logged_end IS NOT NULL`, [from, to])
  const at = (date, t) => dayBounds(date)[0] + (+t.slice(0, 2) * 60 + +t.slice(3, 5)) * MIN
  const out = {}
  for (const r of rows) {
    const date = String(r.event_date).slice(0, 10)
    ;(out[date] ||= []).push({ from: at(date, r.logged_start), to: at(date, r.logged_end), label: `Event � ${r.type || r.title}` })
  }
  return out
}

// Approved work-from-home days (office dates) for one person in from..to.
export async function wfhDates(userId, from, to) {
  const rows = await query(
    "SELECT from_date, to_date FROM leave_requests WHERE user_id = ? AND type = 'wfh' AND status = 'approved' AND from_date <= ? AND to_date >= ?", [userId, to, from])
  const out = new Set()
  for (const r of rows) for (let d = String(r.from_date).slice(0, 10); d <= String(r.to_date).slice(0, 10); d = new Date(Date.parse(d + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10)) out.add(d)
  return out
}
// An approved WFH day: working away from the office is expected, so say "Work from home" instead of
// "Remote" and drop the home-and-office network hint.
function markWfh(day) {
  day.wfh = true
  for (const p of [day.location?.in, day.location?.out, day.manual?.in, day.manual?.out]) if (p && p.place !== 'Office') { p.place = 'Work from home'; p.label = null }
}

// What the desktop agent shows its user, so the web page matches it:
// the 8-hour working day, time with Claude working, and whether the browser extension is reporting.
const OFFICE_DAY_MINUTES = +(process.env.OFFICE_DAY_MINUTES || 8 * 60) // 8 working hours; the 9–6 shift includes a 1-hour break
function agentDetails(events, day) {
  const beats = events.filter(e => e.type === 'heartbeat' && e.signals)
  const inWork = t => day.pieces.some(p => p.kind !== 'idle' && p.kind !== 'break' && p.kind !== 'offline' && Date.parse(p.start) <= t && Date.parse(p.end) > t)
  // One heartbeat a minute, so heartbeats with Claude working inside work time ≈ minutes.
  const claudeMinutes = beats.filter(e => e.signals.ai && inWork(e.at)).length
  const last = beats[beats.length - 1]
  const recent = beats.filter(e => e.signals.browser).slice(-30)
  const browser = !recent.length ? null
    : recent.some(e => e.signals.ext) ? 'on' : recent.some(e => e.signals.browser === 'other') ? 'other' : 'off'
  return {
    officeDayMinutes: OFFICE_DAY_MINUTES,
    remainingMinutes: Math.max(0, OFFICE_DAY_MINUTES - day.workMinutes),
    claudeMinutes,
    extension: browser, // 'on' | 'off' (browser used, extension silent) | 'other' (unsupported browser) | null (no browser seen)
    lastSignalAt: last ? new Date(last.at).toISOString() : null,
  }
}

// What the worked time was spent on, from the ticket and task timers — counted ONLY inside the day's
// worked time (PC work + answered meetings), so ticket + task + no-project always adds up to the worked hours:
// a timer left running through lunch, idle or a switched-off PC adds nothing. Tickets win if two overlap.
// Returns { workMinutes, ticketMinutes, taskMinutes, noProjectMinutes, tickets: [...], tasks: [...], projects: [...] }.
export async function workSplit(userId, date, day) {
  const [start, end] = dayBounds(date)
  const fmt = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
  const P = v => Date.parse(String(v).replace(' ', 'T') + 'Z')
  const now = Date.now()
  const [tix, tasks] = await Promise.all([
    query(`SELECT l.started_at, l.ended_at, t.id, t.ticket_no, t.title, p.id AS pid, p.name AS pname
             FROM ticket_time_logs l JOIN tickets t ON t.id = l.ticket_id LEFT JOIN project_master p ON p.id = t.project_id
            WHERE l.user_id = ? AND l.source = 'timer' AND l.started_at < ? AND (l.ended_at IS NULL OR l.ended_at > ?)`, [userId, fmt(end), fmt(start)]),
    query(`SELECT l.started_at, l.ended_at, l.allotment_id, l.project_id AS pid, l.work_id, p.name AS pname, i.works
             FROM allot_time_logs l JOIN project_master p ON p.id = l.project_id
             LEFT JOIN work_allotment_items i ON i.allotment_id = l.allotment_id AND i.project_id = l.project_id
            WHERE l.user_id = ? AND l.started_at < ? AND (l.ended_at IS NULL OR l.ended_at > ?)`, [userId, fmt(end), fmt(start)]),
  ])
  // Worked stretches of the day (PC work + answered meetings), as [from, to] in ms.
  const work = (day.pieces || []).filter(p => p.kind === 'work').map(p => [Date.parse(p.start), Date.parse(p.end)])
  const clip = (a, b, list) => { const out = []; for (const [x, y] of list) { const f = Math.max(a, x), t = Math.min(b, y); if (t > f) out.push([f, t]) } return out }
  const minus = (parts, used) => { // parts minus the stretches already given to another timer
    let res = parts
    for (const [x, y] of used) res = res.flatMap(([f, t]) => (y <= f || x >= t) ? [[f, t]] : [...(x > f ? [[f, x]] : []), ...(y < t ? [[y, t]] : [])])
    return res
  }
  const len = list => list.reduce((s, [f, t]) => s + (t - f), 0)
  const used = []
  const group = (rows, key, label) => {
    const by = new Map()
    for (const r of rows) {
      const a = Math.max(P(r.started_at), start), b = Math.min(r.ended_at ? P(r.ended_at) : now, end)
      const parts = minus(clip(a, b, work), used)
      used.push(...parts)
      const k = key(r), g = by.get(k) || { ...label(r), ms: 0 }
      g.ms += len(parts); by.set(k, g)
    }
    return [...by.values()]
  }
  const taskName = r => {
    try { const w = (typeof r.works === 'string' ? JSON.parse(r.works) : r.works || []).find(x => x && x.id === r.work_id); return w?.text || null } catch { return null }
  }
  const T = group(tix, r => r.id, r => ({ label: `${r.ticket_no} · ${r.title}`, project: r.pname || null, pid: r.pid }))
  const K = group(tasks, r => `${r.allotment_id}:${r.pid}:${r.work_id || ''}`, r => ({ label: taskName(r) || `${r.pname} (project work)`, project: r.pname, pid: r.pid }))
  const toMin = ms => Math.round(ms / 60000)
  const out = list => list.map(({ ms, ...x }) => ({ ...x, minutes: toMin(ms) })).filter(x => x.minutes > 0).sort((a, b) => b.minutes - a.minutes)
  const tickets = out(T), taskList = out(K)
  const ticketMinutes = toMin(T.reduce((s, x) => s + x.ms, 0)), taskMinutes = toMin(K.reduce((s, x) => s + x.ms, 0))
  const workMinutes = day.workMinutes || 0
  const byProject = new Map()
  for (const x of [...T, ...K]) if (x.pid) { const g = byProject.get(x.pid) || { name: x.project, ms: 0 }; g.ms += x.ms; byProject.set(x.pid, g) }
  return {
    workMinutes, ticketMinutes, taskMinutes,
    noProjectMinutes: Math.max(0, workMinutes - ticketMinutes - taskMinutes),
    tickets, tasks: taskList,
    projects: [...byProject.values()].map(g => ({ name: g.name, minutes: toMin(g.ms) })).filter(x => x.minutes > 0).sort((a, b) => b.minutes - a.minutes),
  }
}

// Kept for callers that only want the per-project list; same numbers as workSplit.
export async function projectSplit(userId, date, day = null) {
  return (await workSplit(userId, date, day || await dayFor(userId, date))).projects
}

// ---- Check-in / check-out location (only what was available: network, Wi-Fi name, exact place) ----
let officeCache = { at: 0, list: [] }
export async function officeNetworks() {
  if (Date.now() - officeCache.at > 60 * 1000) officeCache = { at: Date.now(), list: await query('SELECT kind, value, label FROM office_networks') }
  return officeCache.list
}
const normIp = ip => String(ip || '').replace(/^::ffff:/, '')
export function placeOf(ip, wifi, offices) {
  const o = offices.find(n => (n.kind === 'ip' && normIp(ip) === n.value) || (n.kind === 'wifi' && wifi && wifi.toLowerCase() === n.value.toLowerCase()))
  if (o) return { place: 'Office', label: o.label }
  // "Remote" only when there was something to compare: a Wi-Fi name, or office internet addresses to match the IP against.
  // With only an IP and an office list of Wi-Fi names, the place is not known yet (not "Remote").
  const comparable = offices.some(n => n.kind === 'ip') || (wifi && offices.some(n => n.kind === 'wifi'))
  return { place: comparable ? 'Remote' : null, label: null }
}
export function locationOf(events, day, offices) {
  if (!day.firstIn) return null
  const inAt = Date.parse(day.firstIn), outAt = Date.parse(day.lastOut)
  const locs = events.filter(e => e.type === 'location')
  const withIp = events.filter(e => e.ip)
  const nearest = (list, t, first) => (first ? list.find(e => e.at >= t - 5 * MIN) : [...list].reverse().find(e => e.at <= t + 5 * MIN)) || (first ? list[0] : list[list.length - 1])
  const point = (t, first) => {
    const l = locs.length ? nearest(locs, t, first) : null
    const n = withIp.length ? nearest(withIp, t, first) : null
    if (!l && !n) return null
    const ip = n?.ip || l?.ip || null, wifi = l?.loc?.wifi || null
    return { at: iso(t), ip: normIp(ip) || null, wifi, ...(l?.loc?.lat !== undefined ? { lat: l.loc.lat, lon: l.loc.lon, acc: l.loc.acc } : {}), ...placeOf(ip, wifi, offices) }
  }
  return { in: point(inAt, true), out: point(outAt, false) }
}

// ---- Checks against forged or scripted activity (shown to the manager, nothing is blocked) ----
// Each check returns { code, text }. They are hints to look closer, not proof.
export function patternFlags(events, day) {
  const flags = []
  const real = events.filter(e => e.type !== 'break_reason')

  // PC clock: an event "happened" clearly after it arrived = the PC clock is ahead.
  const ahead = real.filter(e => e.receivedAt && e.at - e.receivedAt > 2 * MIN)
  if (ahead.length) flags.push({ code: 'clock', text: 'The computer clock is set wrong, so some times may be off.' })

  // Too perfect: 4+ hours of work with no lock, idle, sleep or break at all, and input never paused 30 s.
  const pauses = real.filter(e => ['lock', 'unlock', 'idle_start', 'idle_end', 'suspend', 'resume'].includes(e.type)).length
  const beats = real.filter(e => e.type === 'heartbeat')
  const withSignals = beats.filter(e => e.signals)
  if (day.workMinutes >= 240 && !pauses && withSignals.length >= 60 && withSignals.every(e => e.signals.idle < 30)) {
    flags.push({ code: 'too_perfect', text: 'Non-stop activity for over 4 hours without a single pause. A person normally stops now and then; a mouse-moving gadget or script does not.' })
  }
  // Signals missing: an up-to-date agent always sends them; heartbeats without them may come from a script.
  if (withSignals.length && beats.length - withSignals.length > 10) {
    flags.push({ code: 'no_signals', text: `The agent sent ${beats.length - withSignals.length} updates without the usual details. It may be an old or changed copy of the agent.` })
  }
  // Two computers reporting for the same person in the same minutes (agent on a second PC or a VM).
  const byMinute = {}
  for (const e of beats) if (e.device) (byMinute[Math.floor(e.at / MIN)] ||= new Set()).add(e.device)
  const both = Object.values(byMinute).filter(s => s.size > 1).length
  if (both >= 5) flags.push({ code: 'two_pcs', text: `Two computers were in use for this person at the same time (${both} min).` })

  // Unproductive sites/apps over the daily limit.
  // Turned off for now (commented out, not deleted).
  // if (day.unproductiveMinutes >= unproductiveLimitMinutes) {
  //   const top = day.unproductive.slice(0, 3).map(u => `${u.label} ${u.minutes}m`).join(', ')
  //   flags.push({ code: 'unproductive', text: `${day.unproductiveMinutes} min on non-work sites or apps (${top}).` })
  // }
  // Browser extension: a browser in front but no report from the extension = removed or turned off.
  const noExt = withSignals.filter(e => e.signals.browser && e.signals.ext === false).length
  // Extension / browser checks: turned off for now with unproductive sites (commented out, not deleted).
  // if (noExt >= 10) flags.push({ code: 'no_extension', text: `The browser was used for ${noExt} min without the tracker extension. It may have been removed or turned off.` })
  const other = withSignals.filter(e => e.signals.browser === 'other').length
  // if (other >= 10) flags.push({ code: 'other_browser', text: `${other} min in a browser the tracker cannot see (not Chrome or Edge).` })

  return { flags, aiBeats: withSignals.filter(e => e.signals.ai).length, hasSignals: withSignals.length > 0 }
}

// Silent stretches inside office hours, after the first sign of the agent that day. The event before the
// silence says why: sleep, shut down, closed, uninstalled - or nothing (ended by force, blocked, crashed, PC lost power).
const CAUSE = { suspend: 'PC asleep', shutdown: 'PC shut down', agent_quit: 'agent closed', agent_uninstall: 'agent uninstalled' }
export function untrackedGaps(events, dayStart, until) {
  const oStart = dayStart + officeStartHour * 60 * MIN, oEnd = dayStart + officeEndHour * 60 * MIN
  const agent = events.filter(e => e.type !== 'break_reason' && e.type !== 'phone_in' && e.type !== 'phone_out')
  const gaps = []
  const add = (prev, to) => {
    const from = Math.max(prev.at, oStart), end = Math.min(to, oEnd, until)
    if (end - from > silentMinutes * MIN) gaps.push({ from, to: end, minutes: Math.round((end - from) / MIN), cause: CAUSE[prev.type] || 'agent stopped without closing' })
  }
  for (let i = 1; i < agent.length; i++) add(agent[i - 1], agent[i].at)
  // A finished day: silence from the last event to office end counts too. Today the live 'silent' flag covers it.
  if (agent.length && until >= dayStart + 24 * 60 * MIN) add(agent[agent.length - 1], oEnd)
  return gaps
}

async function dayFlags(userId, events, day, start, end) {
  if (!events.length) return []
  const { flags, aiBeats, hasSignals } = patternFlags(events, day)

  // Network: addresses used today vs the last 14 days.
  // Local addresses (this PC itself, home/office routers) are not internet connections: leave them out.
  const local = ip => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:127\.|fe80:)/i.test(ip)
  const today = [...new Set(events.map(e => e.ip).filter(ip => ip && !local(ip)))]
  if (today.length) {
    const before = await query(
      'SELECT DISTINCT ip FROM activity_events WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ? AND ip IS NOT NULL',
      [userId, dbTime(start - 14 * 24 * 60 * MIN), dbTime(start)])
    const known = new Set(before.map(r => r.ip))
    const fresh = today.filter(ip => !known.has(ip))
    // New-connection hint: turned off (not useful to admins). Kept for later.
    if (false && before.length && fresh.length) flags.push({ code: 'new_network', text: `Used an internet connection today that this person has not used in the last 2 weeks.` })
  }

  // Agent silent during office hours today (ended, uninstalled, blocked, or the PC switched off) after the person started.
  const now = Date.now()
  if (now >= start && now < end && day.firstIn) {
    const hour = new Date(now + tzOffsetMinutes * MIN).getUTCHours()
    const lastAt = Math.max(...events.map(e => e.at))
    if (hour >= officeStartHour && hour < officeEndHour && now - lastAt > silentMinutes * MIN) {
      const since = clock12(lastAt)
      flags.push({ code: 'silent', text: `No word from the agent since ${since} (${Math.round((now - lastAt) / MIN)} min) during office hours. The computer or the agent may be off.` })
    }
  }

  // Agent removed or installed again today (reported by the uninstaller / the agent itself).
  const at = clock12
  const removed = events.filter(e => e.type === 'agent_uninstall')
  if (removed.length) flags.push({ code: 'uninstalled', text: `The agent was uninstalled at ${removed.map(e => at(e.at)).join(', ')}.` })
  const again = events.filter(e => e.type === 'agent_installed' && (e.inst?.kind === 'reinstall' || (e.inst?.kind === 'first' && removed.length)))
  if (again.length) flags.push({ code: 'reinstalled', text: `The agent was installed again at ${again.map(e => at(e.at)).join(', ')}.` })

  // Not tracked: stretches in office hours with no word from the agent, and why it stopped (if it said).
  // A silent stretch the person explained afterwards (lunch, meeting… from the break question) is not "not tracked":
  // only the unexplained parts are kept, and only if still longer than the silence limit.
  const explained = (day.pieces || []).filter(p => p.kind === 'break' || (p.kind === 'work' && p.reason)).map(p => [Date.parse(p.start), Date.parse(p.end)])
  const gaps = untrackedGaps(events, start, Math.min(now, end)).flatMap(g => {
    let parts = [[g.from, g.to]]
    for (const [a, b] of explained) parts = parts.flatMap(([x, y]) => b <= x || a >= y ? [[x, y]] : [[x, Math.min(a, y)], [Math.max(b, x), y]])
    return parts.filter(([x, y]) => y - x > silentMinutes * MIN).map(([from, to]) => ({ ...g, from, to, minutes: Math.round((to - from) / MIN) }))
  })
  if (gaps.length) {
    const mins = gaps.reduce((s, g) => s + g.minutes, 0)
    flags.push({ code: 'untracked', text: `Not tracked for ${mins} min in office hours: ` +
      gaps.map(g => `${at(g.from)}–${at(g.to)} (${g.cause})`).join('; ') + '.', gaps })
  }

  // A computer signed in for this person for the first time today, while they already had another one.
  const pcs = await query('SELECT name, created_at >= ? AS fresh FROM agent_devices WHERE user_id = ? AND revoked_at IS NULL AND created_at < ?',
    [dbTime(start), userId, dbTime(end)])
  const fresh = pcs.filter(p => p.fresh)
  if (fresh.length && pcs.length > fresh.length) {
    flags.push({ code: 'new_pc', text: `Signed in on a new computer today: ${[...new Set(fresh.map(p => p.name))].join(', ')}.` })
  }

  // Real work: long hours but nothing done in the tracker and (when known) no Claude activity.
  if (day.workMinutes >= 240) {
    const [{ n }] = await query(
      `SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ? AND action NOT IN ('login', 'login_failed', 'manual_check_in', 'manual_check_out')
         AND CONVERT_TZ(created_at, 'SYSTEM', '+00:00') >= ? AND CONVERT_TZ(created_at, 'SYSTEM', '+00:00') < ?`,
      [userId, dbTime(start), dbTime(end)])
    if (!n && (!hasSignals || !aiBeats)) {
      flags.push({ code: 'no_output', text: `${Math.round(day.workMinutes / 60)}+ hours at work, but no updates in the tracker${hasSignals ? ' and no Claude use' : ''}.` })
    }
  }
  return flags
}

// Every day of a month ("YYYY-MM") for one person, read in one query. Days with no activity are left out.
export async function monthFor(userId, month) {
  const [y, m] = month.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return rangeFor(userId, `${month}-01`, `${month}-${String(last).padStart(2, '0')}`)
}

// Every recorded day from `from` to `to` (YYYY-MM-DD, both included).
export async function rangeFor(userId, from, to) {
  const [start] = dayBounds(from)
  const [, end] = dayBounds(to)
  const byDay = {}
  for (const e of await eventsBetween(userId, start, end)) (byDay[officeDate(e.at)] ||= []).push(e)
  const offices = await officeNetworks()
  const manual = await manualBetween(userId, start, end)
  // A day with only a phone check-in (PC never on) is still a day to report.
  const dates = [...new Set([...Object.keys(byDay), ...Object.keys(manual)])].sort()
  const wfh = await wfhDates(userId, from, to)
  const officeEvents = await officeEventsBetween(from, to)
  return dates.map(date => {
    const evs = withCheckouts(byDay[date] || [], manual[date], dayBounds(date)[1])
    const day = buildDay(evs, { dayEnd: dayBounds(date)[1], officeEvents: officeEvents[date] })
    day.location = locationOf(evs, day, offices)
    day.manual = manualSummary(manual[date], day, offices, dayBounds(date)[1], Date.now(), byDay[date] || [])
    const flagCount = patternFlags(evs, day).flags.length + (day.manual?.flags.length || 0) // quick checks only (no extra queries)
    if (wfh.has(date)) markWfh(day)
    return { date, ...day, official: officialTimes(day), flagCount }
  })
}

// ---- Manual check-in / check-out (web, usually a phone) ----
// Kept apart from the agent: it never changes work/idle/break. The time between the phone check-in and the
// first PC activity is "Checked in, not at desk" (and the same after the PC's last activity until check-out).
const { checkinGapFlagMinutes } = config.attendance
export async function manualBetween(userId, start, end) {
  const rows = await query(
    `SELECT office_date, kind, occurred_at, ip, lat, lon, acc FROM manual_checkins
      WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ?`, [userId, dbTime(start), dbTime(end)])
  const byDay = {}
  for (const r of rows) {
    const date = String(r.office_date).slice(0, 10)
    ;(byDay[date] ||= { list: [] }).list.push({ kind: r.kind, at: toMs(r.occurred_at), ip: r.ip,
      ...(r.lat !== null ? { lat: +r.lat, lon: +r.lon, acc: r.acc } : {}) })
  }
  // in = the first check-in; out = the last check-out, only while it is the latest (checked in again = day open).
  for (const d of Object.values(byDay)) {
    d.list.sort((a, b) => a.at - b.at)
    d.in = d.list.find(x => x.kind === 'in')
    const last = d.list[d.list.length - 1]
    d.out = last?.kind === 'out' ? last : undefined
  }
  return byDay
}
export function manualSummary(m, day, offices, dayEnd, now = Date.now(), rawEvents = null) {
  if (!m) return null
  const point = p => p && { at: iso(p.at), ip: normIp(p.ip) || null, ...(p.lat !== undefined ? { lat: p.lat, lon: p.lon, acc: p.acc } : {}), ...placeOf(p.ip, null, offices) }
  const deskIn = day.firstIn ? Date.parse(day.firstIn) : null
  const deskOut = day.lastOut && !day.stillWorking ? Date.parse(day.lastOut) : null
  // Before the desk: check-in → first PC activity (or → now / check-out / day end if the PC never came on).
  let beforeDesk = 0
  if (m.in) {
    const until = deskIn ?? Math.min(m.out?.at ?? Infinity, now, dayEnd)
    beforeDesk = Math.max(0, Math.round((until - m.in.at) / MIN))
  }
  const afterDesk = m.out && deskOut ? Math.max(0, Math.round((m.out.at - deskOut) / MIN)) : 0
  const clock = clock12
  const flags = []
  if (m.in && !deskIn && beforeDesk >= checkinGapFlagMinutes) {
    flags.push({ code: 'checkin_no_pc', text: `Checked in on the phone at ${clock(m.in.at)}, but the PC has not been used since (${beforeDesk} min).` })
  } else if (m.in && beforeDesk >= checkinGapFlagMinutes) {
    flags.push({ code: 'checkin_gap', text: `Checked in on the phone at ${clock(m.in.at)}, PC started at ${clock(deskIn)}: ${beforeDesk} min checked in, not at desk.` })
  }
  // The PC kept working after the phone check-out (laptop left on, worked on, or used by someone else).
  // Raw agent activity (before the pause), so PC use after the check-out is still seen and flagged.
  const alive = (rawEvents || []).filter(e => ['heartbeat', 'unlock', 'idle_end', 'resume', 'agent_start'].includes(e.type)).map(e => e.at)
  const lastPc = alive.length ? Math.max(...alive) : (day.lastOut ? Date.parse(day.lastOut) : null)
  const pcAfterOut = m.out && lastPc ? Math.round((lastPc - m.out.at) / MIN) : 0
  if (pcAfterOut >= checkinGapFlagMinutes) {
    flags.push({ code: 'pc_after_checkout', text: `Checked out on the phone at ${clock(m.out.at)}, but the PC was active until ${clock(lastPc)} (${pcAfterOut} min later).` })
  }
  return { in: point(m.in), out: point(m.out), beforeDeskMinutes: beforeDesk, afterDeskMinutes: afterDesk,
    notAtDeskMinutes: beforeDesk + afterDesk, pcAfterCheckoutMinutes: Math.max(0, pcAfterOut), pcStarted: !!deskIn, flags }
}

// Official start / end of a day: the earliest of phone check-in and PC start, the latest of phone check-out and PC's
// last activity. Working hours never come from these: only from the PC.
export function officialTimes(day) {
  const m = day.manual
  const starts = [m?.in?.at, day.firstIn].filter(Boolean).map(Date.parse)
  const ends = [m?.out?.at, day.stillWorking ? null : day.lastOut].filter(Boolean).map(Date.parse)
  return {
    start: starts.length ? iso(Math.min(...starts)) : null,
    startBy: !starts.length ? null : m?.in && Date.parse(m.in.at) === Math.min(...starts) ? 'phone' : 'pc',
    end: ends.length ? iso(Math.max(...ends)) : null,
    endBy: !ends.length ? null : m?.out && Date.parse(m.out.at) === Math.max(...ends) ? 'phone' : 'pc',
  }
}
