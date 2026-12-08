// "You have been assigned to a project" email: the project's details, with its documents attached.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import config from './config.js'
import { sendMail } from './mailer.js'
import { isRemote } from './storage.js'

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const APP = 'ImagiNET Tracker'
const webUrl = () => (process.env.WEB_URL || 'https://time-tracker-web-staging.vercel.app').replace(/\/$/, '')
const phone = (dial, no) => (no ? `${dial ? `${dial} ` : ''}${no}` : '')

// A stored document as a mail attachment (a disk file, or a Blob URL nodemailer fetches).
export const docAttachment = d => ({
  filename: d.original_name,
  path: isRemote(d.stored_name) ? d.stored_name : path.join(config.uploadDir, 'projects', path.basename(d.stored_name)),
  contentType: d.mime || undefined,
})

function assignedEmail({ employee, project, docs, assignedBy }) {
  const first = (employee.name || '').trim() || 'there'
  const row = (k, v) => (v ? `<tr><td style="padding:7px 0;color:#7A6E8F;font-size:13px;width:170px;vertical-align:top">${k}</td><td style="padding:7px 0;color:#1A0833;font-size:13px;font-weight:600">${v}</td></tr>` : '')
  const contact = [esc(project.contact_person), esc(phone(project.contact_dial, project.contact_phone))].filter(Boolean).join(' · ')
  const second = [esc(project.secondary_contact_person), esc(phone(project.secondary_contact_dial, project.secondary_contact_phone))].filter(Boolean).join(' · ')
  const docList = docs.length
    ? `<p style="margin:0 0 8px;font-size:14px;color:#3D3250">The project documents are attached to this email for your reference:</p>
       <ul style="margin:0 0 24px;padding-left:20px;font-size:13px;line-height:1.7;color:#3D3250">${docs.map(d => `<li>${esc(d.original_name)}</li>`).join('')}</ul>`
    : ''
  const subject = `Project assignment: ${project.name}`
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:#4A2A6E;background:linear-gradient(135deg,#3B1F5C,#68428C);padding:22px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="32" height="32" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px"><div style="color:#FFFFFF;font-size:17px;font-weight:600;line-height:1.2">${COMPANY}</div><div style="color:#D9CCEB;font-size:11px;letter-spacing:2px;text-transform:uppercase">Tracker</div></td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:32px 32px 8px">
    <h1 style="margin:0 0 16px;font-size:22px;font-weight:600;color:#1A0833">You have been assigned to a new project</h1>
    <p style="margin:0 0 12px;font-size:15px;color:#1A0833">Dear ${esc(first)},</p>
    <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#3D3250">You have been assigned to <b>${esc(project.name)}</b>${assignedBy ? ` by ${esc(assignedBy)}` : ''}. Please find the project details below.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEE8F5;border-bottom:1px solid #EEE8F5;margin-bottom:24px">
      ${row('Project', esc(project.name))}${row('Type of Project', esc(project.project_type))}${row('Ticket Abbreviation', esc(project.ticket_prefix))}
      ${row('Company', esc(project.client_name))}${row('Single Point of Contact', contact)}${row('Secondary Contact', second)}
    </table>
    ${docList}
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:28px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${webUrl()}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">Open ${APP}</a>
    </td></tr></table>
    <p style="margin:0 0 28px;font-size:14px;line-height:1.6;color:#3D3250">If you have any questions about this project, please reach out to your reporting manager.</p>
    <p style="margin:0 0 4px;font-size:14px;color:#3D3250">Regards,</p>
    <p style="margin:0 0 28px;font-size:14px;font-weight:600;color:#1A0833">${COMPANY} – Project Management Team</p>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:18px 32px;font-size:12px;line-height:1.5;color:#7A6E8F">
    This is an automated message from ${APP}. Please do not reply to this email.<br>© ${new Date().getFullYear()} ${COMPANY}. All rights reserved.
  </td></tr>
</table></td></tr></table></body></html>`
  const lines = [
    `Dear ${first},`, '', `You have been assigned to ${project.name}${assignedBy ? ` by ${assignedBy}` : ''}. Please find the project details below.`, '',
    `Project: ${project.name}`, project.project_type && `Type of Project: ${project.project_type}`, project.ticket_prefix && `Ticket Abbreviation: ${project.ticket_prefix}`,
    project.client_name && `Company: ${project.client_name}`, contact && `Single Point of Contact: ${[project.contact_person, phone(project.contact_dial, project.contact_phone)].filter(Boolean).join(' · ')}`,
    second && `Secondary Contact: ${[project.secondary_contact_person, phone(project.secondary_contact_dial, project.secondary_contact_phone)].filter(Boolean).join(' · ')}`,
    '', docs.length ? `Attached documents: ${docs.map(d => d.original_name).join(', ')}` : '', '', `Open ${APP}: ${webUrl()}`, '',
    'If you have any questions about this project, please reach out to your reporting manager.', '', 'Regards,', `${COMPANY} – Project Management Team`,
  ].filter(l => l !== false && l != null)
  return { subject, html, text: lines.join('\n') }
}

// Emails each newly assigned employee. Returns how many were sent; a failed send never breaks the save.
export async function mailAssigned({ employees, project, docs, assignedBy }) {
  let sent = 0
  for (const e of employees) {
    if (!e.email) continue
    try {
      const m = assignedEmail({ employee: e, project, docs, assignedBy })
      const attachments = [...docs.map(docAttachment), ...(fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : [])]
      await sendMail({ to: e.email, ...m, attachments })
      sent++
    } catch (x) { console.error('project assignment mail failed:', x.message) }
  }
  return sent
}
