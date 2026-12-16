import { Router } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { query, transaction } from '../db.js'
import { requirePerm, permissionsFor } from '../middleware/permissions.js'
import { sendMail } from '../mailer.js'
import { notify } from '../notify.js'
import { aiGenerate } from '../aiHelper.js'

const r = Router()
const schema = z.object({
  subject: z.string().trim().min(1, 'Email subject is required.').max(200),
  body: z.string().trim().min(1, 'Email body is required.').max(50000),
  recipient_ids: z.array(z.coerce.number().int().positive()).min(1, 'Select at least one recipient.').max(1000),
  attachments: z.array(z.object({ name: z.string().trim().min(1).max(160), type: z.string().max(120), data: z.string().max(850000) })).max(5).default([]),
})
const getRecipients = async ids => ids.length ? query(`SELECT u.id, u.name, u.email FROM users u JOIN employees e ON e.user_id = u.id WHERE u.id IN (${ids.map(() => '?').join(',')}) AND u.status = 'active' AND e.status NOT IN ('resigned','terminated') AND u.email IS NOT NULL AND u.email <> ''`, ids) : []
const safeHtml = body => {
  const tags = new Set(['p','br','strong','b','em','i','u','s','ul','ol','li','h1','h2','h3','blockquote','a'])
  return `<div style="font-family:Arial,sans-serif;line-height:1.6">${String(body).replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<\/?([a-z0-9]+)([^>]*)>/gi, (all, name, attrs) => {
    name = name.toLowerCase(); if (!tags.has(name)) return ''
    if (all.startsWith('</')) return `</${name}>`
    if (name !== 'a') return `<${name}>`
    const href = attrs.match(/href\s*=\s*(["'])(.*?)\1/i)?.[2] || ''
    return /^https?:\/\//i.test(href) ? `<a href="${href.replace(/[&\"]+/g, c => c === '&' ? '&amp;' : '&quot;')}" rel="noopener noreferrer">` : '<a>'
  })}</div>`
}

// One announcement for its reader: a recipient (any role) or anyone who can view announcements.
// ?id= from new notifications; ?subject= for older ones that only linked to the page.
r.get('/view', async (req, res) => {
  const byId = !!req.query.id
  const rows = await query(`SELECT id, subject, body, attachments, recipient_ids, created_at, sent_at FROM announcements WHERE ${byId ? 'id' : 'subject'} = ? ORDER BY id DESC LIMIT 20`,
    [byId ? Number(req.query.id) : String(req.query.subject || '')])
  const canView = !!(await permissionsFor(req.user)).modules?.announcements?.view
  const a = rows.find(x => canView || JSON.parse(x.recipient_ids || '[]').map(Number).includes(req.user.id))
  if (!a) return res.status(404).json({ error: 'Announcement not found.' })
  res.json({ announcement: { id: a.id, subject: a.subject, body: safeHtml(a.body), attachments: JSON.parse(a.attachments || '[]'), created_at: a.created_at, sent_at: a.sent_at } })
})

r.get('/recipients', requirePerm('announcements', 'view'), async (_req, res) => {
  const employees = await query(`SELECT u.id, u.name, u.email, r.name AS role_name, d.name AS department_name FROM users u JOIN employees e ON e.user_id = u.id LEFT JOIN roles r ON r.id = e.role_id LEFT JOIN departments d ON d.id = r.department_id WHERE u.status = 'active' AND e.status NOT IN ('resigned','terminated') AND u.role <> 'client' AND u.email IS NOT NULL AND u.email <> '' ORDER BY u.name`)
  res.json({ employees })
})

// View-only users (no create/edit) see just the announcements sent to them, without the recipient lists.
r.get('/', requirePerm('announcements', 'view'), async (req, res) => {
  const perm = req.perms.modules.announcements, mineOnly = !(perm.create || perm.edit)
  const rows = (await query(`SELECT a.id, a.subject, a.body, a.recipient_ids, a.attachments, a.created_at, a.updated_at, a.sent_at, a.sent_count, u.name AS created_by_name FROM announcements a JOIN users u ON u.id = a.created_by ORDER BY a.created_at DESC`)).filter(x => !mineOnly || JSON.parse(x.recipient_ids || '[]').map(Number).includes(req.user.id))
  const ids = [...new Set(rows.flatMap(x => { try { return JSON.parse(x.recipient_ids || '[]') } catch { return [] } }))]
  const people = ids.length ? await query(`SELECT id, name FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids) : []
  const names = Object.fromEntries(people.map(p => [p.id, p.name]))
  // Read state: mine (unread dot) and, for managers, who of the recipients opened each one.
  const reads = rows.length ? await query(`SELECT announcement_id, user_id FROM announcement_reads WHERE announcement_id IN (${rows.map(() => '?').join(',')})`, rows.map(x => x.id)) : []
  const readBy = new Map()
  for (const x of reads) { if (!readBy.has(x.announcement_id)) readBy.set(x.announcement_id, new Set()); readBy.get(x.announcement_id).add(Number(x.user_id)) }
  res.json({ announcements: rows.map(x => { let recipient_ids = [], attachments = []; try { recipient_ids = JSON.parse(x.recipient_ids || '[]') } catch {} try { attachments = JSON.parse(x.attachments || '[]') } catch {} const by = readBy.get(x.id) || new Set(), mine = recipient_ids.map(Number).includes(req.user.id)
    return { ...x, body: safeHtml(x.body), attachments, recipient_ids, mine, read: !mine || by.has(req.user.id), ...(mineOnly ? {} : { read_names: recipient_ids.filter(id => by.has(Number(id))).map(id => names[id]).filter(Boolean) }), ...(mineOnly ? { recipient_ids: [], recipient_names: [] } : { recipient_names: recipient_ids.map(id => names[id]).filter(Boolean) }) } }) })
})

// Branded email around the announcement body (same look as the app's other emails).
const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'mail-logo.png')
const COMPANY = process.env.COMPANY_NAME || 'ImagiNET Ventures'
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const mailHtml = (subject, body, files) => `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#F3F0F8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F0F8;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;font-family:Segoe UI,Inter,Arial,sans-serif;box-shadow:0 2px 12px rgba(46,16,82,.08)">
  <tr><td style="background:#4A2A6E;background:linear-gradient(135deg,#3B1F5C,#68428C);padding:18px 32px">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="background:#FFFFFF;border-radius:10px;padding:6px;line-height:0"><img src="cid:logo" width="28" height="28" alt="${COMPANY}" style="display:block"></td>
      <td style="padding-left:12px;color:#FFFFFF;font-size:16px;font-weight:600">${COMPANY}</td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:28px 32px 28px">
    <div style="display:inline-block;background:#F3EDFA;color:#5B2E8C;font-size:12px;font-weight:600;border-radius:999px;padding:4px 12px">📢 Announcement</div>
    <h1 style="margin:14px 0 18px;font-size:21px;font-weight:600;color:#1A0833">${esc(subject)}</h1>
    <div style="font-size:14px;line-height:1.7;color:#3D3250;border-top:1px solid #EEE8F5;padding-top:18px">${body}</div>
    ${files ? `<p style="margin:20px 0 0;font-size:13px;color:#7A6E8F">📎 ${files} attachment${files === 1 ? '' : 's'} included with this email.</p>` : ''}
  </td></tr>
  <tr><td style="background:#FAF8FD;border-top:1px solid #EEE8F5;padding:16px 32px;font-size:12px;color:#7A6E8F">Sent by ${COMPANY} via ImagiNET Tracker. This is an automated message.</td></tr>
</table></td></tr></table></body></html>`

async function deliver(a, actorId) {
  const recipients = await getRecipients(a.recipient_ids)
  if (!recipients.length) throw Object.assign(new Error('None of the selected recipients have an active email address.'), { status: 400 })
  const attachments = (a.attachments || []).map(f => ({ filename: f.name, content: Buffer.from(f.data, 'base64'), contentType: f.type }))
  const results = await Promise.allSettled(recipients.map(p => sendMail({ to: p.email, subject: a.subject, text: a.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), html: mailHtml(a.subject, safeHtml(a.body), attachments.length), attachments: [...(fs.existsSync(LOGO) ? [{ filename: 'logo.png', path: LOGO, cid: 'logo' }] : []), ...attachments] })))
  const sent = recipients.filter((_, i) => results[i].status === 'fulfilled')
  await transaction(async db => {
    await db.query('UPDATE announcements SET sent_at = NOW(), sent_count = ? WHERE id = ?', [sent.length, a.id])
    await db.query('DELETE FROM announcement_recipients WHERE announcement_id = ?', [a.id])
    for (const p of recipients) await db.query('INSERT INTO announcement_recipients (announcement_id, user_id, email, delivery_status) VALUES (?, ?, ?, ?)', [a.id, p.id, p.email, results[recipients.indexOf(p)].status === 'fulfilled' ? 'sent' : 'failed'])
  })
  await notify(sent.map(p => p.id), { title: a.subject, body: a.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240), url: `/announcements/${a.id}` }, actorId)
  return { sent: sent.length, failed: recipients.length - sent.length, recipients: recipients.length }
}

r.post('/', requirePerm('announcements', 'create'), async (req, res) => {
  const b = schema.parse(req.body)
  b.body = safeHtml(b.body)
  const ids = [...new Set(b.recipient_ids)]
  if (JSON.stringify(b.attachments).length > 700000) return res.status(400).json({ error: 'Attachments are too large. Keep the total below 500 KB.' })
  const { insertId } = await query('INSERT INTO announcements (subject, body, recipient_ids, attachments, created_by) VALUES (?, ?, ?, ?, ?)', [b.subject, b.body, JSON.stringify(ids), JSON.stringify(b.attachments), req.user.id])
  const result = await deliver({ id: insertId, ...b, recipient_ids: ids }, req.user.id)
  res.status(201).json({ id: insertId, ...result })
})

r.put('/:id', requirePerm('announcements', 'edit'), async (req, res) => {
  const b = schema.parse(req.body)
  b.body = safeHtml(b.body)
  const ids = [...new Set(b.recipient_ids)]
  if (JSON.stringify(b.attachments).length > 700000) return res.status(400).json({ error: 'Attachments are too large. Keep the total below 500 KB.' })
  const { affectedRows } = await query('UPDATE announcements SET subject = ?, body = ?, recipient_ids = ?, attachments = ? WHERE id = ?', [b.subject, b.body, JSON.stringify(ids), JSON.stringify(b.attachments), req.params.id])
  if (!affectedRows) return res.status(404).json({ error: 'Announcement not found.' })
  const result = await deliver({ id: Number(req.params.id), ...b, recipient_ids: ids }, req.user.id)
  res.json({ ok: true, ...result })
})

r.post('/:id/resend', requirePerm('announcements', 'edit'), async (req, res) => {
  const [a] = await query('SELECT id, subject, body, recipient_ids, attachments FROM announcements WHERE id = ?', [req.params.id])
  if (!a) return res.status(404).json({ error: 'Announcement not found.' })
  res.json(await deliver({ ...a, recipient_ids: JSON.parse(a.recipient_ids || '[]'), attachments: JSON.parse(a.attachments || '[]') }, req.user.id))
})

// Mark read / unread (opening one marks it read); 'all' marks everything sent to me as read.
r.post('/read', async (req, res) => {
  const { id, read } = z.object({ id: z.union([z.number().int().positive(), z.literal('all')]), read: z.boolean().default(true) }).parse(req.body)
  if (id === 'all') {
    const mine = (await query('SELECT id, recipient_ids FROM announcements')).filter(a => JSON.parse(a.recipient_ids || '[]').map(Number).includes(req.user.id))
    for (const a of mine) await query('INSERT IGNORE INTO announcement_reads (announcement_id, user_id) VALUES (?, ?)', [a.id, req.user.id])
  } else if (read) await query('INSERT IGNORE INTO announcement_reads (announcement_id, user_id) SELECT id, ? FROM announcements WHERE id = ?', [req.user.id, id])
  else await query('DELETE FROM announcement_reads WHERE announcement_id = ? AND user_id = ?', [id, req.user.id])
  res.json({ ok: true })
})

// AI: rough notes -> subject + a clear announcement body (styles like the Leave letter).
// The AI writes plain text; paragraphs and "- " bullet lines become safe HTML here.
r.post('/write', requirePerm('announcements', ['create', 'edit']), async (req, res) => {
  const { text, style } = z.object({
    text: z.string().trim().min(3, 'Type a few words about the announcement first.').max(4000),
    style: z.enum(['write', 'polish', 'formal', 'shorter', 'simpler', 'warmer']).default('write'),
  }).parse(req.body)
  const HOW = {
    write: 'Turn the notes into a clear, friendly, professional company announcement: a short opening line, the key details, and what people should do (if the notes say so).',
    polish: 'Keep the wording close to the original. Only fix grammar, spelling and flow.',
    formal: 'Make it more formal, suitable for an official company notice.',
    shorter: 'Make it shorter, keeping every fact, date, time and place.',
    simpler: 'Use simple, plain English with short sentences anyone can read.',
    warmer: 'Make it warmer and friendlier, still professional.',
  }[style]
  const out = await aiGenerate(`You write internal announcements for a company's employees. ${HOW}
Use only facts from the notes: do not invent dates, times, places, names, rules or promises. Keep every date, time and place from the notes exactly.
Return ONLY JSON: {"subject": "<email subject, max 10 words, no quotes>", "body": "<the announcement text>"}.
In "body": no greeting like "Dear all" and no sign-off; separate paragraphs with a blank line; put a list as lines starting with "- ".

Notes:
${text}`)
  if (!out) return res.status(503).json({ error: 'AI is not configured. Add GROQ_API_KEY to .env to enable this feature.' })
  let j = null
  try { j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) } catch { /* below */ }
  if (!j || typeof j.body !== 'string' || !j.body.trim()) return res.status(502).json({ error: 'The AI reply was not usable. Try again.' })
  const html = j.body.trim().split(/\n\s*\n/).map(block => {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean)
    return lines.every(l => /^[-•*]\s+/.test(l))
      ? `<ul>${lines.map(l => `<li>${esc(l.replace(/^[-•*]\s+/, ''))}</li>`).join('')}</ul>`
      : `<p>${lines.map(esc).join('<br>')}</p>`
  }).join('')
  res.json({ subject: String(j.subject || '').trim().replace(/^["']|["']$/g, '').slice(0, 200), body: html }) // built only from escaped text; the email is cleaned again on send
})

r.get('/recipient-history', requirePerm('announcements', 'view'), async (_req, res) => {
  res.json({ rows: await query(`SELECT ar.announcement_id, ar.user_id, ar.email, ar.delivery_status, a.subject FROM announcement_recipients ar JOIN announcements a ON a.id = ar.announcement_id`) })
})

export default r
