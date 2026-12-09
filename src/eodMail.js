// "EOD submitted" email to every admin: who, which day, and the points for each project.
// The same template feeds the preview people see before they submit or check out.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { query } from './db.js'
import { sendMail } from './mailer.js'

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const webUrl = () => (process.env.WEB_URL || 'https://time-tracker-web-staging.vercel.app').replace(/\/$/, '')
export const fmtDate = d => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
const parse = v => (typeof v === 'string' ? JSON.parse(v) : v) || []

// Who the EOD is from (name line + role/department/emp no).
async function person(userId) {
  const [who] = await query(
    `SELECT u.name, e.emp_no, r.name AS role_name, d.name AS department_name FROM users u
       LEFT JOIN employees e ON e.user_id = u.id LEFT JOIN roles r ON r.id = e.role_id LEFT JOIN departments d ON d.id = e.department_id WHERE u.id = ?`, [userId])
  return who
}

// The EOD email itself. reports = [{ project_name, points }]. note = the grey line under the date
// (e.g. "submitted at check-out"). logoSrc: 'cid:logo' in the real email, a data: URL in the preview.
export function eodEmail(who, date, reports, { note = '', logoSrc = 'cid:logo' } = {}) {
  const blocks = reports.map(x => `
    <div style="margin:0 0 18px;border:1px solid #EEE8F5;border-radius:12px;overflow:hidden">
      <div style="background:#F4EFFB;padding:10px 16px;font-size:14px;font-weight:600;color:#4A2A6E">📁 ${esc(x.project_name)}</div>
      <ol style="margin:0;padding:12px 16px 12px 36px;font-size:14px;line-height:1.7;color:#3D3250">${parse(x.points).map((pt, i) => x.from > 0 && i >= x.from
        ? `<li><span style="display:inline-block;background:#E9F7EF;color:#1E6B3A;border-radius:6px;padding:0 6px;font-size:11px;font-weight:600;margin-right:6px">NEW</span>${esc(pt)}</li>`
        : `<li${x.from > 0 ? ' style="color:#9A90AB"' : ''}>${esc(pt)}</li>`).join('')}</ol>
    </div>`).join('')
  const update = reports.some(x => x.from > 0)
  const subject = `📝 EOD ${update ? 'Update' : 'Report'}: ${who.name} · ${fmtDate(date)}`
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="580" cellpadding="0" cellspacing="0" style="max-width:580px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:#4A2A6E;background:linear-gradient(135deg,#3B1F5C,#68428C);padding:18px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="${logoSrc}" width="28" height="28" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px;color:#FFFFFF;font-size:16px;font-weight:600">${COMPANY}</td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:28px 32px 8px">
    <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#68428C;font-weight:600">End of Day Report${update ? ' · Update' : ''}</div>
    <h1 style="margin:6px 0 4px;font-size:21px;font-weight:600;color:#1A0833">${esc(who.name)}</h1>
    <p style="margin:0 0 4px;font-size:13px;color:#7A6E8F">${esc([who.role_name, who.department_name, who.emp_no].filter(Boolean).join(' · '))}</p>
    <p style="margin:0 0 ${note ? 10 : 22}px;font-size:13px;color:#7A6E8F">📅 ${esc(fmtDate(date))} · ${reports.length} project${reports.length === 1 ? '' : 's'}</p>
    ${note ? `<p style="margin:0 0 22px"><span style="display:inline-block;background:#FFF4E0;color:#8A5300;border-radius:20px;padding:4px 12px;font-size:12px;font-weight:600">⏱ ${esc(note)}</span></p>` : ''}
    ${blocks}
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 26px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${webUrl()}/eod" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">View EOD Reports</a>
    </td></tr></table>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:16px 32px;font-size:12px;color:#7A6E8F">This is an automated message from ImagiNET Tracker.</td></tr>
</table></td></tr></table></body></html>`
  const text = [`EOD Report: ${who.name} (${fmtDate(date)})`, ...(note ? [note] : []), '', ...reports.flatMap(x => [x.project_name, ...parse(x.points).map((pt, i) => `  ${i + 1}. ${pt}`), '']), `View: ${webUrl()}/eod`].join('\n')
  return { subject, html, text }
}

// The exact email admins would get, for the preview before submitting / checking out.
export async function eodPreview(userId, date, reports, { note = '' } = {}) {
  const who = await person(userId)
  const logoSrc = fs.existsSync(LOGO) ? `data:image/png;base64,${fs.readFileSync(LOGO).toString('base64')}` : ''
  const admins = await query("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL AND email <> '' AND id <> ?", [userId])
  return { ...eodEmail(who || { name: '' }, date, reports, { note, logoSrc }), recipients: Number(admins[0]?.n || 0) }
}

export async function mailEodToAdmins(userId, date, reportIds, { note = '', sentBefore = {} } = {}) {
  if (!reportIds.length) return 0
  const who = await person(userId)
  const reports = await query(
    `SELECT x.id, p.name AS project_name, x.points FROM eod_reports x JOIN project_master p ON p.id = x.project_id
      WHERE x.id IN (${reportIds.map(() => '?').join(',')}) ORDER BY p.name`, reportIds)
  const admins = await query("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL AND email <> '' AND id <> ?", [userId])
  if (!admins.length || !who) return 0
  const { subject, html, text } = eodEmail(who, date, reports.map(x => ({ ...x, from: sentBefore[x.id] || 0 })), { note })
  const attachments = fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : []
  let sent = 0
  for (const a of admins) { try { await sendMail({ to: a.email, subject, html, text, attachments }); sent++ } catch (x) { console.error('eod mail failed:', x.message) } }
  return sent
}
