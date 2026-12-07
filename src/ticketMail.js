// Email admins when a "New work" ticket is raised and needs approval.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendMail } from './mailer.js'

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const APP = 'ImagiNET Tracker'
const webUrl = () => (process.env.WEB_URL || 'https://time-tracker-web-staging.vercel.app').replace(/\/$/, '')
// For testing, every new-work approval mail is copied here.
const TEST_CC = 'shakina@imaginetventures.com'

const TYPE_LABEL = { new_work: 'New work', bug: 'Bug', change: 'Change', improvement: 'Improvement', feature: 'Feature', task: 'Task' }
const PRIO_LABEL = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' }

// Notify employees that a ticket has been assigned to them, with a link to its detail page.
export async function mailTicketAssigned({ ticket, project, assignedBy, recipients }) {
  try {
    const to = [...new Set((recipients || []).map(r => r.email).filter(Boolean))]
    if (!to.length) return false
    const link = `${webUrl()}/tickets/${ticket.id}`
    const subject = `Assigned to you: ${ticket.ticket_no} — ${ticket.title}`
    const row = (k, v) => `<tr><td style="padding:6px 0;color:#7A6E8F;font-size:13px;width:130px;vertical-align:top">${k}</td><td style="padding:6px 0;color:#1A0833;font-size:13px;font-weight:600">${v}</td></tr>`
    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:linear-gradient(135deg,#3B1F5C,#68428C);padding:22px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="32" height="32" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px"><div style="color:#FFFFFF;font-size:17px;font-weight:600;line-height:1.2">${COMPANY}</div><div style="color:#D9CCEB;font-size:11px;letter-spacing:2px;text-transform:uppercase">Tracker</div></td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:32px 32px 8px">
    <div style="display:inline-block;background:#EEF0FF;border:1px solid #CBD2FF;border-radius:999px;padding:4px 12px;font-size:12px;font-weight:600;color:#3B3F8C;margin-bottom:14px">Ticket assigned to you</div>
    <h1 style="margin:0 0 6px;font-size:21px;font-weight:600;color:#1A0833">${esc(ticket.ticket_no)}</h1>
    <p style="margin:0 0 20px;font-size:16px;color:#3D3250">${esc(ticket.title)}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEE8F5;border-bottom:1px solid #EEE8F5;margin-bottom:22px">
      ${row('Project', esc(project?.name || '—'))}
      ${row('Type', TYPE_LABEL[ticket.type] || esc(ticket.type))}
      ${row('Priority', PRIO_LABEL[ticket.priority] || esc(ticket.priority))}
      ${assignedBy ? row('Assigned by', esc(assignedBy)) : ''}
      ${ticket.description ? row('Details', esc(ticket.description).replace(/\n/g, '<br>')) : ''}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:28px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${link}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">Open the ticket</a>
    </td></tr></table>
    <p style="margin:0 0 4px;font-size:12px;color:#7A6E8F;word-break:break-all">${link}</p>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:18px 32px;font-size:12px;line-height:1.5;color:#7A6E8F">
    This is an automated message from ${APP}. Please do not reply to this email.<br>© ${new Date().getFullYear()} ${COMPANY}. All rights reserved.
  </td></tr>
</table></td></tr></table></body></html>`
    const text = `Ticket assigned to you — ${ticket.ticket_no}\n\n${ticket.title}\n\nProject: ${project?.name || '—'}\nType: ${TYPE_LABEL[ticket.type] || ticket.type}\nPriority: ${PRIO_LABEL[ticket.priority] || ticket.priority}\n${assignedBy ? `Assigned by: ${assignedBy}\n` : ''}${ticket.description ? `Details: ${ticket.description}\n` : ''}\nOpen the ticket: ${link}\n\nThis is an automated message from ${APP}.`
    await sendMail({ to, subject, html, text, attachments: fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : undefined })
    return true
  } catch (e) { console.error('assignee mail failed:', e.message); return false }
}

// Never throws: a mail problem must not stop the ticket being raised.
export async function mailNewWorkApproval({ ticket, project, raisedBy, admins }) {
  try {
    const to = [...new Set((admins || []).map(a => a.email).filter(Boolean))]
    if (!to.length) { console.warn('new-work mail: no admin emails'); return false }
    const link = `${webUrl()}/tickets/${ticket.id}`
    const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' IST'
    const subject = `Approval needed: ${ticket.ticket_no} — ${ticket.title}`
    const row = (k, v) => `<tr><td style="padding:6px 0;color:#7A6E8F;font-size:13px;width:130px;vertical-align:top">${k}</td><td style="padding:6px 0;color:#1A0833;font-size:13px;font-weight:600">${v}</td></tr>`
    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:linear-gradient(135deg,#3B1F5C,#68428C);padding:22px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="32" height="32" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px"><div style="color:#FFFFFF;font-size:17px;font-weight:600;line-height:1.2">${COMPANY}</div><div style="color:#D9CCEB;font-size:11px;letter-spacing:2px;text-transform:uppercase">Tracker</div></td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:32px 32px 8px">
    <div style="display:inline-block;background:#FFF8EB;border:1px solid #F5DFB3;border-radius:999px;padding:4px 12px;font-size:12px;font-weight:600;color:#6B4E16;margin-bottom:14px">New work · Awaiting approval</div>
    <h1 style="margin:0 0 6px;font-size:21px;font-weight:600;color:#1A0833">${esc(ticket.ticket_no)}</h1>
    <p style="margin:0 0 20px;font-size:16px;color:#3D3250">${esc(ticket.title)}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEE8F5;border-bottom:1px solid #EEE8F5;margin-bottom:22px">
      ${row('Project', esc(project?.name || '—'))}
      ${row('Type', TYPE_LABEL[ticket.type] || esc(ticket.type))}
      ${row('Priority', PRIO_LABEL[ticket.priority] || esc(ticket.priority))}
      ${row('Raised by', esc(raisedBy || '—'))}
      ${row('Raised on', when)}
      ${ticket.description ? row('Details', esc(ticket.description).replace(/\n/g, '<br>')) : ''}
    </table>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#3D3250">This ticket is marked <b>New work</b>. The assigned team cannot start work on it until an admin approves it. Open the ticket to review and approve.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:28px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${link}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">Review &amp; approve</a>
    </td></tr></table>
    <p style="margin:0 0 4px;font-size:12px;color:#7A6E8F;word-break:break-all">${link}</p>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:18px 32px;font-size:12px;line-height:1.5;color:#7A6E8F">
    This is an automated message from ${APP}. Please do not reply to this email.<br>© ${new Date().getFullYear()} ${COMPANY}. All rights reserved.
  </td></tr>
</table></td></tr></table></body></html>`
    const text = `Approval needed — ${ticket.ticket_no}\n\n${ticket.title}\n\nProject: ${project?.name || '—'}\nType: ${TYPE_LABEL[ticket.type] || ticket.type}\nPriority: ${PRIO_LABEL[ticket.priority] || ticket.priority}\nRaised by: ${raisedBy || '—'}\nRaised on: ${when}\n${ticket.description ? `Details: ${ticket.description}\n` : ''}\nThis ticket is marked New work. The assigned team cannot start work until an admin approves it.\n\nReview & approve: ${link}\n\nThis is an automated message from ${APP}.`
    await sendMail({ to, cc: TEST_CC, subject, html, text, attachments: fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : undefined })
    return true
  } catch (e) { console.error('new-work mail failed:', e.message); return false }
}
