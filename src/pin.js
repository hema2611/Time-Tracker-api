// 4-digit login PINs: generate, save (keyed hash only, never the PIN itself), and email.
import 'dotenv/config'
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendMail } from './mailer.js'

export const newPin = () => String(crypto.randomInt(0, 10000)).padStart(4, '0')
export const isPin = v => /^\d{4}$/.test(String(v || ''))
// The PIN is stored only as a keyed hash: same PIN -> same hash, so sign-in can still find the person by PIN alone,
// but a database copy can't be read back without PIN_SECRET (lose that secret and every PIN stops working).
const secret = process.env.PIN_SECRET
if (!secret) throw new Error('Missing PIN_SECRET in .env')
export const pinHash = pin => crypto.createHmac('sha256', secret).update(String(pin)).digest('hex')
// shortcut: also matches a not-yet-hashed PIN; drop the raw value once scripts/hash-pins.js has run on every DB.
export const pinKeys = pin => [pinHash(pin), String(pin)]

// Gives the login a new PIN, never one another employee already has (sign-in is by PIN alone). Returns the PIN.
export async function setPin(db, userId) {
  let pin
  for (let tries = 0; ; tries++) {
    pin = newPin()
    const k = pinKeys(pin)
    const [taken] = await db.query('SELECT 1 FROM users WHERE login_pin IN (?, ?) AND id <> ? UNION SELECT 1 FROM employees WHERE login_pin IN (?, ?) AND (user_id IS NULL OR user_id <> ?)', [...k, userId, ...k, userId])
    if (!taken) break
    if (tries > 200) throw Object.assign(new Error('Could not find a free PIN. Try again.'), { status: 500 })
  }
  // A new PIN also ends every session, so the account is free to sign in again (see sessionBusy).
  await db.query('UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = UTC_TIMESTAMP(), session_token = NULL, phone_session_token = NULL WHERE id = ?', [await bcrypt.hash(pin, 10), userId])
  await db.query('UPDATE users SET login_pin = ? WHERE id = ?', [pinHash(pin), userId])
  await db.query('UPDATE employees SET login_pin = ? WHERE user_id = ?', [pinHash(pin), userId])
  return pin
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const APP = 'ImagiNET Tracker'
const webUrl = () => (process.env.WEB_URL || 'https://time-tracker-web-staging.vercel.app').replace(/\/$/, '')

// Branded, table-based HTML (what Gmail / Outlook render reliably), with a plain-text twin.
function pinEmail({ name, email, pin, why }) {
  const forgot = why === 'forgot', client = why === 'client'
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' IST'
  const title = forgot ? 'Your PIN has been reset' : `Welcome to ${APP}`
  const intro = forgot
    ? `We received a request to reset the PIN for your ${APP} account. Here is your new 4-digit PIN. Your previous PIN no longer works.`
    : client ? `${COMPANY} has given you access to ${APP} to raise and follow the tickets for your project. Use the 4-digit PIN below to sign in.`
    : `Your ${APP} account has been created by ${COMPANY}. Use the 4-digit PIN below to sign in.`
  const subject = forgot ? `Your new ${APP} PIN` : `Your ${APP} account is ready`
  const cell = d => `<td style="width:52px;height:60px;border:1px solid #D9CCEB;border-radius:10px;background:#F6F1FC;font:600 28px/60px Segoe UI,Arial,sans-serif;color:#4A2A6E;text-align:center">${d}</td><td style="width:10px"></td>`
  const row = (k, v) => `<tr><td style="padding:6px 0;color:#7A6E8F;font-size:13px;width:120px">${k}</td><td style="padding:6px 0;color:#1A0833;font-size:13px;font-weight:600">${v}</td></tr>`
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
    <h1 style="margin:0 0 16px;font-size:22px;font-weight:600;color:#1A0833">${title}</h1>
    <p style="margin:0 0 12px;font-size:15px;color:#1A0833">Dear ${esc(name)},</p>
    <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#3D3250">${intro}</p>
    <div style="font-size:12px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#7A6E8F;margin-bottom:10px">Your sign-in PIN</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:24px"><tr>${[...pin].map(cell).join('')}</tr></table>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEE8F5;border-bottom:1px solid #EEE8F5;margin-bottom:24px">
      ${row('Name', esc(name))}${row('Email', esc(email))}${row(forgot ? 'Reset on' : 'Created on', when)}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:28px"><tr><td style="border-radius:10px;background:#68428C">
      <a href="${webUrl()}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">Sign in to ${APP}</a>
    </td></tr></table>
    <div style="background:#FFF8EB;border:1px solid #F5DFB3;border-radius:10px;padding:12px 14px;font-size:13px;line-height:1.5;color:#6B4E16;margin-bottom:28px">
      <b>Keep your PIN private.</b> ${COMPANY} will never ask for your PIN by phone, chat or email.
      ${forgot ? 'If you did not request this reset, contact your administrator or HR right away.' : 'If you were not expecting this email, please contact your administrator or HR.'}
    </div>
    <p style="margin:0 0 4px;font-size:14px;color:#3D3250">Regards,</p>
    <p style="margin:0 0 28px;font-size:14px;font-weight:600;color:#1A0833">${COMPANY} – HR &amp; Admin Team</p>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:18px 32px;font-size:12px;line-height:1.5;color:#7A6E8F">
    This is an automated message from ${APP}. Please do not reply to this email.<br>© ${new Date().getFullYear()} ${COMPANY}. All rights reserved.
  </td></tr>
</table></td></tr></table></body></html>`
  const text = `${title}\n\nDear ${name},\n\n${intro}\n\nYour sign-in PIN: ${pin}\n\nName: ${name}\nEmail: ${email}\n${forgot ? 'Reset on' : 'Created on'}: ${when}\n\nSign in: ${webUrl()}\n\nKeep your PIN private. ${COMPANY} will never ask for your PIN by phone, chat or email.\n${forgot ? 'If you did not request this reset, contact your administrator or HR right away.' : ''}\n\nRegards,\n${COMPANY} – HR & Admin Team\n\nThis is an automated message from ${APP}. Please do not reply.`
  return { subject, html, text }
}

// Never throws: a mail problem must not undo the PIN (admins can still see it).
export async function mailPin(user, pin, why = 'new', { cc } = {}) {
  try {
    const m = pinEmail({ name: user.name || 'Colleague', email: user.email, pin, why })
    await sendMail({ to: user.email, cc, ...m, attachments: fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : undefined })
    return true
  } catch (e) { console.error('PIN mail failed:', e.message); return false }
}
