// Tells people about an event:
//   - an invitation email to each participant (with the Fun Friday game link when there is one);
//   - an optional summary post in a Google Chat space, when GOOGLE_CHAT_WEBHOOK is set
//     (Space → Apps & integrations → Webhooks → Add webhook, then paste the URL in the API's .env).
// Neither ever breaks saving the event.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendMail } from './mailer.js'

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const ICON = { 'Fun Friday': '🎮', 'Birthday': '🎂', 'Work Anniversary': '🏆', 'Festival Celebration': '🪔', 'Team Outing': '🚌', 'ImagiNET Shift': '🌟' }
const icon = type => ICON[type] || '🎉'

const fmtDate = d => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
const fmtTime = t => {
  if (!t) return ''
  const [h, m] = String(t).split(':').map(Number)
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}
const when = ev => [fmtDate(ev.event_date), ev.start_time && `${fmtTime(ev.start_time)}${ev.end_time ? ` – ${fmtTime(ev.end_time)}` : ''}`].filter(Boolean).join(' · ')

function inviteEmail(ev, person) {
  const name = (person.name || '').trim() || 'there'
  const row = (k, v) => (v ? `<tr><td style="padding:8px 0;color:#7A6E8F;font-size:13px;width:120px;vertical-align:top">${k}</td><td style="padding:8px 0;color:#1A0833;font-size:14px;font-weight:600">${v}</td></tr>` : '')
  const game = ev.game_link
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 26px"><tr><td style="border-radius:10px;background:#68428C">
         <a href="${esc(ev.game_link)}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">🎮 Open the Game Link</a>
       </td></tr></table>
       <p style="margin:-14px 0 24px;font-size:12px;color:#7A6E8F;word-break:break-all">${esc(ev.game_link)}</p>`
    : ''
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:#4A2A6E;background:linear-gradient(135deg,#3B1F5C,#68428C);padding:18px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="28" height="28" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px;color:#FFFFFF;font-size:16px;font-weight:600">${COMPANY}</td>
    </tr></table>
  </td></tr>
  <tr><td align="center" style="background:#F4EFFB;padding:30px 32px 24px">
    <div style="font-size:46px;line-height:1">${icon(ev.event_type)}</div>
    <div style="margin-top:10px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#68428C;font-weight:600">${esc(ev.event_type || 'Event')}</div>
    <h1 style="margin:6px 0 0;font-size:24px;font-weight:700;color:#1A0833">${esc(ev.title)}</h1>
  </td></tr>
  <tr><td style="padding:28px 32px 8px;font-size:15px;line-height:1.65;color:#3D3250">
    <p style="margin:0 0 12px">Dear ${esc(name)},</p>
    <p style="margin:0 0 20px">You are invited to <b>${esc(ev.title)}</b>. We would love to see you there!</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEE8F5;border-bottom:1px solid #EEE8F5;margin-bottom:24px">
      ${row('📅 Date', esc(fmtDate(ev.event_date)))}${row('⏰ Time', esc([fmtTime(ev.start_time), fmtTime(ev.end_time)].filter(Boolean).join(' – ')))}
      ${row('📍 Venue', esc(ev.location))}${row('👥 Participants', ev.participantCount ? `${ev.participantCount} people` : '')}
    </table>
    ${ev.description ? `<p style="margin:0 0 22px;white-space:pre-line">${esc(ev.description)}</p>` : ''}
    ${game}
    <p style="margin:0 0 4px">See you there,</p>
    <p style="margin:0 0 26px;font-weight:600;color:#1A0833">Team ImagiNET<br><span style="font-weight:400;color:#7A6E8F;font-size:13px">${COMPANY}</span></p>
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:16px 32px;font-size:12px;color:#7A6E8F;text-align:center">
    This is an automated message from ImagiNET Tracker. © ${new Date().getFullYear()} ${COMPANY}
  </td></tr>
</table></td></tr></table></body></html>`
  const text = [`Dear ${name},`, '', `You are invited to ${ev.title} (${ev.event_type || 'Event'}).`, '',
    `Date: ${fmtDate(ev.event_date)}`, ev.start_time && `Time: ${[fmtTime(ev.start_time), fmtTime(ev.end_time)].filter(Boolean).join(' – ')}`,
    ev.location && `Venue: ${ev.location}`, ev.description && `\n${ev.description}`, ev.game_link && `\nGame link: ${ev.game_link}`,
    '', 'See you there,', 'Team ImagiNET', COMPANY].filter(l => typeof l === 'string').join('\n')
  return { subject: `${icon(ev.event_type)} You're invited: ${ev.title} · ${fmtDate(ev.event_date)}`, html, text }
}

// Emails each of the given people. Returns how many were sent.
export async function mailParticipants(ev, people) {
  let sent = 0
  const attachments = fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : []
  for (const p of people) {
    if (!p.email) continue
    try { await sendMail({ to: p.email, ...inviteEmail(ev, p), attachments }); sent++ }
    catch (x) { console.error('event mail failed:', x.message) }
  }
  return sent
}

export const chatEnabled = () => !!process.env.GOOGLE_CHAT_WEBHOOK

// A summary card in the Google Chat space. Returns true when posted.
export async function postToChat(ev, people) {
  const url = process.env.GOOGLE_CHAT_WEBHOOK
  if (!url) return false
  const names = people.map(p => p.name).filter(Boolean)
  const widgets = [
    { decoratedText: { topLabel: 'Date', text: fmtDate(ev.event_date), startIcon: { knownIcon: 'INVITE' } } },
    ev.start_time && { decoratedText: { topLabel: 'Time', text: [fmtTime(ev.start_time), fmtTime(ev.end_time)].filter(Boolean).join(' – '), startIcon: { knownIcon: 'CLOCK' } } },
    ev.location && { decoratedText: { topLabel: 'Venue', text: ev.location, startIcon: { knownIcon: 'MAP_PIN' } } },
    { decoratedText: { topLabel: `Participants (${names.length})`, text: names.length ? names.join(', ') : 'Everyone', wrapText: true, startIcon: { knownIcon: 'MULTIPLE_PEOPLE' } } },
    ev.description && { textParagraph: { text: ev.description } },
    ev.game_link && { buttonList: { buttons: [{ text: '🎮 Open Game Link', onClick: { openLink: { url: ev.game_link } } }] } },
  ].filter(Boolean)
  const body = {
    text: `${icon(ev.event_type)} *${ev.title}* · ${when(ev)}`,
    cardsV2: [{ cardId: `event-${ev.id}`, card: { header: { title: `${icon(ev.event_type)} ${ev.title}`, subtitle: `${ev.event_type || 'Event'} · ${COMPANY}` }, sections: [{ widgets }] } }],
  }
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) })
    if (!r.ok) { console.error('google chat post failed:', r.status, await r.text()); return false }
    return true
  } catch (x) { console.error('google chat post failed:', x.message); return false }
}
