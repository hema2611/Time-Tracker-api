// 4-digit login PINs: generate, save (hashed on the login, readable on the employee), and email.
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import { sendMail } from './mailer.js'

export const newPin = () => String(crypto.randomInt(0, 10000)).padStart(4, '0')
export const isPin = v => /^\d{4}$/.test(String(v || ''))

// Gives the login a new PIN. Returns the PIN.
export async function setPin(db, userId) {
  const pin = newPin()
  await db.query('UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = UTC_TIMESTAMP() WHERE id = ?', [await bcrypt.hash(pin, 10), userId])
  await db.query('UPDATE employees SET login_pin = ? WHERE user_id = ?', [pin, userId])
  return pin
}

const esc = s => String(s || '').replace(/[<>&"]/g, '')
// Never throws: a mail problem must not undo the PIN (admins can still see it).
export async function mailPin(user, pin, why = 'new') {
  const first = (user.name || '').split(' ')[0] || 'there'
  const lead = why === 'forgot' ? 'You asked for a new PIN for ImagiNET Tracker. Your old PIN no longer works.' : 'Your ImagiNET Tracker login is ready.'
  try {
    await sendMail({
      to: user.email,
      subject: 'Your ImagiNET Tracker PIN',
      text: `Hi ${first},\n\n${lead}\n\nEmail: ${user.email}\nPIN: ${pin}\n\nKeep this PIN to yourself.\n\nImagiNET Tracker`,
      html: `<div style="font:14px/1.5 Inter,Segoe UI,Arial,sans-serif;color:#1A0833;max-width:480px">
        <p>Hi ${esc(first)},</p><p>${lead}</p>
        <p>Email: <b>${esc(user.email)}</b></p>
        <p style="font-size:28px;letter-spacing:10px;font-weight:600;color:#68428C;margin:8px 0">${pin}</p>
        <p style="color:#55486B">Keep this PIN to yourself.</p><p style="color:#7A6E8F;font-size:12px">ImagiNET Tracker</p></div>`,
    })
    return true
  } catch (e) { console.error('PIN mail failed:', e.message); return false }
}
