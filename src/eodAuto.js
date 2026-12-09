// Automatic EOD submit and the admins' morning digest. No fixed cut-off time: each person's day
// ends when they stop working.
//
//  1. Quiet after office hours: it is past DAY_END_HOUR (office time), the person has saved but
//     unsubmitted EODs today, and nothing has come from their PC or phone for QUIET_MIN minutes.
//     Overtime keeps the PC busy, so nothing is submitted until they really stop.
//  2. Next morning: anything still saved from an earlier day is submitted.
//  3. Digest (from DIGEST_HOUR, once a day): to every admin, yesterday's EODs: who submitted,
//     who was auto-submitted, who worked but wrote nothing.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import config from './config.js'
import { query } from './db.js'
import { sendMail } from './mailer.js'
import { officeToday } from './officeTime.js'
import { submitSaved } from './routes/eods.js'
import { fmtDate } from './eodMail.js'

const DAY_END_HOUR = +(process.env.EOD_DAY_END_HOUR || 18)
const QUIET_MIN = +(process.env.EOD_QUIET_MINUTES || 60)
const DIGEST_HOUR = +(process.env.EOD_DIGEST_HOUR || 9)
const tz = () => config.attendance.tzOffsetMinutes
const officeHour = () => new Date(Date.now() + tz() * 60000).getUTCHours()
const parse = s => Date.parse(String(s).replace(' ', 'T') + 'Z')
const clock = ms => new Date(ms + tz() * 60000).toISOString().slice(11, 16).replace(/^(\d\d):(\d\d)$/, (_, h, m) => `${(+h % 12) || 12}:${m} ${+h < 12 ? 'AM' : 'PM'}`)
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const webUrl = () => (process.env.WEB_URL || 'https://time-tracker-web-staging.vercel.app').replace(/\/$/, '')

async function lastSeen(uid) {
  const [r] = await query(
    `SELECT GREATEST(COALESCE((SELECT MAX(occurred_at) FROM activity_events WHERE user_id = ?), '1970-01-01'),
                     COALESCE((SELECT MAX(occurred_at) FROM manual_checkins WHERE user_id = ?), '1970-01-01')) AS at`, [uid, uid])
  return r?.at ? parse(r.at) : 0
}

export async function autoSubmitEods() {
  const today = officeToday()
  const pending = await query("SELECT DISTINCT user_id, DATE_FORMAT(eod_date, '%Y-%m-%d') AS d FROM eod_reports WHERE status = 'saved'")
  let done = 0
  for (const p of pending) {
    if (p.d < today) { done += await submitSaved(p.user_id, p.d, { auto: true, reason: 'Auto-submitted next morning (was left saved)' }); continue }
    if (officeHour() < DAY_END_HOUR) continue
    const seen = await lastSeen(p.user_id)
    if (Date.now() - seen < QUIET_MIN * 60000) continue
    done += await submitSaved(p.user_id, p.d, { auto: true, reason: `Auto-submitted · no activity since ${clock(seen)}` })
  }
  return done
}

// Runs from every API request at most once every 5 minutes per server (Vercel has no background loop).
let lastRun = 0
export function autoSubmitEodsSoon(req, res, next) {
  if (Date.now() - lastRun > 5 * 60 * 1000) {
    lastRun = Date.now()
    autoSubmitEods().catch(e => console.error('eod auto-submit error:', e)).finally(() => next())
  } else next()
}

// Morning digest of yesterday (the last office day with any activity is not tracked: plain yesterday).
export async function sendEodDigest({ force = false } = {}) {
  if (!force && officeHour() < DIGEST_HOUR) return { skipped: 'too early' }
  const d = new Date(Date.now() + tz() * 60000 - 86400000).toISOString().slice(0, 10)
  await autoSubmitEods() // anything still saved from yesterday goes in first
  const claim = await query('INSERT IGNORE INTO eod_digest_mails (digest_date) VALUES (?)', [d])
  if (!claim.affectedRows) return { skipped: 'already sent' }
  try {
    // People who worked yesterday: PC activity or a phone check-in that day.
    const worked = await query(
      `SELECT u.id, u.name FROM users u WHERE u.role NOT IN ('admin','client') AND u.status = 'active' AND (
          EXISTS (SELECT 1 FROM activity_events a WHERE a.user_id = u.id AND DATE(CONVERT_TZ(a.occurred_at, '+00:00', ?)) = ?)
       OR EXISTS (SELECT 1 FROM manual_checkins m WHERE m.user_id = u.id AND m.office_date = ?)) ORDER BY u.name`,
      [offset(), d, d])
    const eods = await query(
      `SELECT r.user_id, u.name, COUNT(*) AS projects, MAX(r.auto_submitted) AS auto, MAX(r.auto_reason) AS reason
         FROM eod_reports r JOIN users u ON u.id = r.user_id WHERE r.eod_date = ? AND r.status = 'submitted' GROUP BY r.user_id, u.name ORDER BY u.name`, [d])
    const have = new Set(eods.map(e => e.user_id))
    const missing = worked.filter(w => !have.has(w.id))
    const self = eods.filter(e => !Number(e.auto)), auto = eods.filter(e => Number(e.auto))
    if (!worked.length && !eods.length) return { skipped: 'nobody worked' }
    const admins = await query("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL AND email <> ''")
    const section = (title, color, rows) => rows.length ? `
      <div style="margin:0 0 16px;border:1px solid #EEE8F5;border-radius:12px;overflow:hidden">
        <div style="background:${color[0]};padding:10px 16px;font-size:14px;font-weight:600;color:${color[1]}">${title} (${rows.length})</div>
        <ul style="margin:0;padding:10px 16px 10px 34px;font-size:14px;line-height:1.8;color:#3D3250">${rows.join('')}</ul></div>` : ''
    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="580" cellpadding="0" cellspacing="0" style="max-width:580px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif">
  <tr><td style="background:#4A2A6E;background:linear-gradient(135deg,#3B1F5C,#68428C);padding:18px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="28" height="28" alt="" style="display:block"></td>
      <td style="padding-left:12px;color:#FFFFFF;font-size:16px;font-weight:600">${esc(process.env.COMPANY_NAME || 'ImagiNET Ventures')}</td></tr></table>
  </td></tr>
  <tr><td style="padding:28px 32px 8px">
    <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#68428C;font-weight:600">EOD Summary</div>
    <h1 style="margin:6px 0 18px;font-size:21px;font-weight:600;color:#1A0833">📅 ${esc(fmtDate(d))}</h1>
    ${section('✅ Submitted', ['#E9F7EF', '#1E6B3A'], self.map(e => `<li>${esc(e.name)} · ${e.projects} project${e.projects == 1 ? '' : 's'}</li>`))}
    ${section('⏱ Auto-submitted', ['#FFF4E0', '#8A5300'], auto.map(e => `<li>${esc(e.name)} · ${esc(e.reason || 'submitted automatically')}</li>`))}
    ${section('⚠️ Worked but no EOD', ['#FDECEC', '#9B1C1C'], missing.map(w => `<li>${esc(w.name)}</li>`))}
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 26px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${webUrl()}/eod" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">View EOD Reports</a></td></tr></table>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:16px 32px;font-size:12px;color:#7A6E8F">This is an automated message from ImagiNET Tracker.</td></tr>
</table></td></tr></table></body></html>`
    const text = [`EOD summary ${fmtDate(d)}`, '', `Submitted: ${self.map(e => e.name).join(', ') || '-'}`, `Auto-submitted: ${auto.map(e => e.name).join(', ') || '-'}`, `Worked but no EOD: ${missing.map(w => w.name).join(', ') || '-'}`].join('\n')
    const attachments = fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : []
    let sent = 0
    for (const a of admins) { try { await sendMail({ to: a.email, subject: `📋 EOD Summary · ${fmtDate(d)}`, html, text, attachments }); sent++ } catch (x) { console.error('eod digest mail failed:', x.message) } }
    return { sent, submitted: self.length, auto: auto.length, missing: missing.length }
  } catch (e) {
    await query('DELETE FROM eod_digest_mails WHERE digest_date = ?', [d]); throw e
  }
}
const offset = () => { const o = tz(); return `${o < 0 ? '-' : '+'}${String(Math.floor(Math.abs(o) / 60)).padStart(2, '0')}:${String(Math.abs(o) % 60).padStart(2, '0')}` }
