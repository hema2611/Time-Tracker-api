// Birthday and work-anniversary greeting emails, sent once a day (from 9 AM office time) to the
// employee celebrating — each kind at most once a year (celebration_mails keeps track).
//   Birthday: date_of_birth month/day is today (29 Feb birthdays are greeted on 28 Feb in other years).
//   Work anniversary: join_date month/day is today and at least one full year has passed.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { query } from './db.js'
import config from './config.js'
import { sendMail } from './mailer.js'

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const SEND_FROM_HOUR = 9 // office time
const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th')
const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0

// Office "now": { y, m, d, hour, date: 'YYYY-MM-DD' }.
function officeNow() {
  const t = new Date(Date.now() + config.attendance.tzOffsetMinutes * 60000)
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), hour: t.getUTCHours(), date: t.toISOString().slice(0, 10) }
}


// Plain, professional card: brand bar, a centred heading, the message, optional facts row and the sign-off.
const SIGN = 'Team ImagiNET Ventures'
export function greetingAttachments() {
  return fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : []
}

function shell({ preheader, accent, kicker, heading, body, tiles = [] }) {
  const tile = ([big, small], i) => `<td width="${Math.floor(100 / tiles.length)}%" align="center" style="padding:14px 8px;${i ? 'border-left:1px solid #ECE6F3;' : ''}">
      <div style="font-size:18px;font-weight:700;color:#1A0833">${big}</div>
      <div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#8A7F9E;margin-top:3px">${small}</div></td>`
  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F4F2F7">
<span style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F2F7;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FFFFFF;border:1px solid #E7E2EE;border-radius:12px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif">
  <tr><td style="height:4px;line-height:4px;font-size:0;background:${accent}">&nbsp;</td></tr>
  <tr><td style="padding:22px 40px 0">
    <img src="cid:logo" width="28" height="28" alt="" style="display:inline-block;vertical-align:middle;border:0"><span style="display:inline-block;vertical-align:middle;margin-left:10px;font-size:14px;font-weight:600;color:#3B1F5C">${COMPANY}</span>
  </td></tr>
  <tr><td style="padding:30px 40px 6px">
    <div style="font-size:12px;font-weight:600;letter-spacing:2px;text-transform:uppercase;color:${accent}">${kicker}</div>
    <h1 style="margin:8px 0 0;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.3;font-weight:normal;color:#1A0833">${heading}</h1>
    <div style="width:48px;height:2px;background:${accent};margin-top:18px"></div>
  </td></tr>
  <tr><td style="padding:20px 40px 4px;font-size:15px;line-height:1.75;color:#3D3250">${body}</td></tr>
  ${tiles.length ? `<tr><td style="padding:18px 40px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #ECE6F3;border-radius:10px"><tr>${tiles.map(tile).join('')}</tr></table></td></tr>` : ''}
  <tr><td style="padding:28px 40px 36px;font-size:15px;line-height:1.6;color:#3D3250">With warm wishes,<br><b style="color:#1A0833">${SIGN}</b></td></tr>
  <tr><td style="background:#FAF9FC;border-top:1px solid #EEE9F4;padding:14px 40px;font-size:12px;color:#8A7F9E">© ${new Date().getFullYear()} ${COMPANY}</td></tr>
</table></td></tr></table></body></html>`
}

const P = 'margin:0 0 14px'

export function birthdayEmail(name) {
  const n = esc(name)
  return {
    subject: `Happy Birthday, ${name}`,
    html: shell({
      preheader: `Wishing you a wonderful birthday from all of us at ${COMPANY}.`,
      accent: '#7B3FA8', kicker: 'Birthday wishes', heading: `Happy Birthday, ${n}`,
      body: `<p style="${P}">Dear ${n},</p>
        <p style="${P}">On behalf of everyone at ${COMPANY}, we wish you a very happy birthday.</p>
        <p style="margin:0">Thank you for the energy, ideas and dedication you bring to the team every day. May the year ahead bring you good health, happiness and success in everything you do. Have a wonderful day.</p>`,
    }),
    text: `Dear ${name},\n\nOn behalf of everyone at ${COMPANY}, we wish you a very happy birthday!\n\nThank you for the energy, ideas and dedication you bring to the team every day. May the year ahead bring you good health, happiness and success in everything you do.\n\nHave a fantastic day and a wonderful year ahead!\n\nWith warm wishes,\n${SIGN}`,
  }
}

export function anniversaryEmail(name, years, joinDate) {
  const n = esc(name)
  const yrs = `${years} year${years === 1 ? '' : 's'}`
  const since = new Date(`${String(joinDate).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
  const line = years === 1
    ? 'Your first year with us has been a great one, and we are glad you chose to grow with us.'
    : years >= 5
      ? `${yrs} is a remarkable milestone. Your experience, commitment and loyalty have been a cornerstone of our journey.`
      : 'Your hard work, commitment and the way you support your colleagues make a real difference to our team.'
  return {
    subject: `Happy ${ordinal(years)} Work Anniversary, ${name}`,
    html: shell({
      preheader: `Congratulations on completing ${yrs} with ${COMPANY}.`,
      accent: '#5B2E8C', kicker: 'Work anniversary', heading: `Congratulations on ${yrs}, ${n}`,
      body: `<p style="${P}">Dear ${n},</p>
        <p style="${P}">Congratulations on completing <b>${yrs}</b> with ${COMPANY}.</p>
        <p style="${P}">${line}</p>
        <p style="margin:0">Thank you for everything you have contributed since you joined us. We look forward to many more successful years together.</p>`,
      tiles: [[yrs, 'Years of service'], [since, 'With us since']],
    }),
    text: `Dear ${name},\n\nCongratulations on completing ${yrs} with ${COMPANY}!\n\n${line}\n\nThank you for everything you have contributed since you joined us on ${since}. We look forward to many more successful years together.\n\nWith warm wishes,\n${SIGN}`,
  }
}

// The tracking table creates itself, so greetings work even where migration 042 was never run.
let tableReady
const ensureTable = () => (tableReady ||= query(`CREATE TABLE IF NOT EXISTS celebration_mails (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  employee_id INT UNSIGNED NOT NULL,
  kind ENUM('birthday','anniversary') NOT NULL,
  year SMALLINT UNSIGNED NOT NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_celebration (employee_id, kind, year)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch(e => { tableReady = null; throw e }))

// Sends today's greetings that have not gone out yet. Returns { birthdays, anniversaries }.
export async function sendCelebrations({ force = false } = {}) {
  const now = officeNow()
  if (!force && now.hour < SEND_FROM_HOUR) return { birthdays: 0, anniversaries: 0, skipped: 'before 9 AM' }
  // 29 Feb dates are celebrated on 28 Feb in non-leap years.
  const leapCatch = !isLeap(now.y) && now.m === 2 && now.d === 28
  const match = col => `((MONTH(${col}) = ? AND DAY(${col}) = ?)${leapCatch ? ` OR (MONTH(${col}) = 2 AND DAY(${col}) = 29)` : ''})`
  const people = await query(
    `SELECT e.id, e.name, e.email, e.date_of_birth, e.join_date FROM employees e
      WHERE e.status IN ('active','notice_period') AND e.email IS NOT NULL AND e.email <> ''
        AND (${match('e.date_of_birth')} OR ${match('e.join_date')})`,
    [now.m, now.d, now.m, now.d])
  const sent = { birthdays: 0, anniversaries: 0 }
  if (people.length) await ensureTable()
  for (const p of people) {
    const jobs = []
    const md = v => v && (() => { const s = String(v instanceof Date ? v.toISOString() : v).slice(0, 10); return { y: +s.slice(0, 4), m: +s.slice(5, 7), d: +s.slice(8, 10), s } })()
    const dob = md(p.date_of_birth), join = md(p.join_date)
    const today = x => x && ((x.m === now.m && x.d === now.d) || (leapCatch && x.m === 2 && x.d === 29))
    if (today(dob)) jobs.push(['birthday', () => birthdayEmail(p.name)])
    if (today(join) && now.y - join.y >= 1) jobs.push(['anniversary', () => anniversaryEmail(p.name, now.y - join.y, join.s)])
    for (const [kind, make] of jobs) {
      // Claim first so two servers never send twice; release the claim if the email fails.
      const claim = await query('INSERT IGNORE INTO celebration_mails (employee_id, kind, year) VALUES (?, ?, ?)', [p.id, kind, now.y])
      if (!claim.affectedRows) continue
      try {
        const attachments = greetingAttachments(kind)
        await sendMail({ to: p.email, ...make(), attachments })
        sent[kind === 'birthday' ? 'birthdays' : 'anniversaries']++
      } catch (x) {
        console.error(`${kind} mail to employee ${p.id} failed:`, x.message)
        await query('DELETE FROM celebration_mails WHERE employee_id = ? AND kind = ? AND year = ?', [p.id, kind, now.y])
      }
    }
  }
  return sent
}
