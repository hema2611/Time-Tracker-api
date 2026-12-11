// "Approval needed" email to every admin when someone applies for leave or permission.
// The employee's own letter (Dear Sir/Madam … Yours faithfully) is quoted as written.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { query } from './db.js'
import { sendMail } from './mailer.js'

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const webUrl = () => (process.env.WEB_URL || 'https://time-tracker-web-staging.vercel.app').replace(/\/$/, '')
const fmtDate = d => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
const fmtTime = t => { const [h, m] = String(t).split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` }
const fmtMin = n => [Math.floor(n / 60) && `${Math.floor(n / 60)} h`, n % 60 && `${n % 60} min`].filter(Boolean).join(' ')

// req: { type, subject, reason, from_date, to_date, days, start_time, end_time, minutes, leave_type }
export async function mailAdminsForApproval(applicantUserId, req) {
  const [who] = await query(
    `SELECT u.name, u.email, e.emp_no, r.name AS role_name, d.name AS department_name
       FROM users u LEFT JOIN employees e ON e.user_id = u.id LEFT JOIN roles r ON r.id = e.role_id LEFT JOIN departments d ON d.id = e.department_id
      WHERE u.id = ?`, [applicantUserId])
  const admins = (await query("SELECT name, email FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL AND email <> '' AND id <> ?", [applicantUserId]))
  if (!admins.length || !who) return 0
  const leave = req.type === 'leave', wfh = req.type === 'wfh'
  const kind = leave ? 'Leave' : wfh ? 'Work from home' : 'Permission'
  const when = leave || wfh
    ? `${fmtDate(req.from_date)}${req.to_date !== req.from_date ? ` – ${fmtDate(req.to_date)}` : ''} · ${req.days} working day${req.days === 1 ? '' : 's'}`
    : `${fmtDate(req.from_date)} · ${fmtTime(req.start_time)} – ${fmtTime(req.end_time)} (${fmtMin(req.minutes)})`
  const row = (k, v) => (v ? `<tr><td style="padding:7px 0;color:#7A6E8F;font-size:13px;width:130px;vertical-align:top">${k}</td><td style="padding:7px 0;color:#1A0833;font-size:14px;font-weight:600">${v}</td></tr>` : '')
  const subject = `${leave ? '🗓️' : wfh ? '🏠' : '⏱️'} ${kind} approval needed: ${who.name} – ${req.subject}`
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:#4A2A6E;background:linear-gradient(135deg,#3B1F5C,#68428C);padding:18px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="28" height="28" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px;color:#FFFFFF;font-size:16px;font-weight:600">${COMPANY}</td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:28px 32px 8px">
    <div style="display:inline-block;background:#FFF4E5;color:#B45309;font-size:12px;font-weight:600;border-radius:999px;padding:4px 12px">⏳ Awaiting your approval</div>
    <h1 style="margin:14px 0 6px;font-size:21px;font-weight:600;color:#1A0833">${kind} request from ${esc(who.name)}</h1>
    <p style="margin:0 0 20px;font-size:14px;color:#7A6E8F">${esc([who.role_name, who.department_name, who.emp_no].filter(Boolean).join(' · '))}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEE8F5;border-bottom:1px solid #EEE8F5;margin-bottom:22px">
      ${row('Type', esc(leave ? `Leave · ${req.leave_type || ''}` : kind))}${row('When', esc(when))}${row('Subject', esc(req.subject))}
    </table>
    <div style="border-left:3px solid #68428C;background:#FAF8FD;border-radius:0 10px 10px 0;padding:14px 18px;margin-bottom:24px;font-size:14px;line-height:1.65;color:#3D3250;white-space:pre-line">${esc(req.reason)}</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:26px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${webUrl()}/leave" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">Review &amp; Approve</a>
    </td></tr></table>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:16px 32px;font-size:12px;color:#7A6E8F">
    Approve or decline this request in ImagiNET Tracker → Leave &amp; Permission. This is an automated message.
  </td></tr>
</table></td></tr></table></body></html>`
  const text = `${kind} request from ${who.name} (${[who.role_name, who.emp_no].filter(Boolean).join(', ')})\n\nWhen: ${when}\nSubject: ${req.subject}\n\n${req.reason}\n\nReview and approve: ${webUrl()}/leave`
  const attachments = fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : []
  let sent = 0
  for (const a of admins) {
    try { await sendMail({ to: a.email, subject, html, text, attachments }); sent++ }
    catch (x) { console.error('leave approval mail failed:', x.message) }
  }
  return sent
}
