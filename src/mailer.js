// Sends email (password reset for now). Configure SMTP in .env:
//   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASSWORD, SMTP_SECURE (true for port 465),
//   MAIL_FROM  e.g. "ImagiNET Tracker <no-reply@imaginetventures.com>"
// Without SMTP_HOST (local testing only) the message is printed to the API console instead of sent.
// In production a missing SMTP_HOST is an error: a reset link must never end up in a log.
import nodemailer from 'nodemailer'
import config from './config.js'
import { query } from './db.js'

const smtp = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: +(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    })
  : null

export const mailReady = () => !!smtp

export async function sendMail({ to, cc, subject, text, html, attachments }) {
  try {
    if (smtp) {
      const info = await smtp.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, cc, subject, text, html, attachments })
      logMail({ to, cc, subject, status: 'sent', messageId: info?.messageId })
      return info
    }
    if (config.env === 'production') throw new Error('Email is not set up (SMTP_HOST missing).')
    logMail({ to, cc, subject, status: 'not_sent', error: 'SMTP is not set up (local testing): printed to the API console.' })
    console.log(`\n[mail — not sent, SMTP not set up] To: ${to}\nSubject: ${subject}\n${text}\n`)
  } catch (e) {
    logMail({ to, cc, subject, status: 'failed', error: [e.code, e.responseCode, e.message].filter(Boolean).join(' · ') })
    throw e
  }
}

// Every attempt is logged (never the body: PIN emails carry the PIN). Logging never breaks sending.
const list = v => (Array.isArray(v) ? v.map(x => x?.address || x).join(', ') : String(v?.address || v || '')).slice(0, 500)
function logMail({ to, cc, subject, status, error = null, messageId = null }) {
  query('INSERT INTO email_logs (to_addr, cc_addr, subject, status, error, message_id) VALUES (?, ?, ?, ?, ?, ?)',
    [list(to), cc ? list(cc) : null, String(subject || '').slice(0, 255), status, error ? String(error).slice(0, 1000) : null, messageId ? String(messageId).slice(0, 255) : null])
    .catch(e => console.error('email log failed:', e.message))
}
