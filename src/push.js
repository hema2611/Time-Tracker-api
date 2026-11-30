// Web push to phones and laptops (reminders such as "You haven't checked in yet").
import crypto from 'node:crypto'
import * as webpush from 'web-push'
import { query } from './db.js'

const PUBLIC = process.env.VAPID_PUBLIC_KEY || ''
const PRIVATE = process.env.VAPID_PRIVATE_KEY || ''
export const pushEnabled = !!(PUBLIC && PRIVATE)
if (pushEnabled) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', PUBLIC, PRIVATE)
export const publicKey = () => PUBLIC

const hash = s => crypto.createHash('sha256').update(s).digest('hex')

export async function saveSubscription(userId, sub, device) {
  await query(
    `INSERT INTO push_subscriptions (user_id, endpoint, endpoint_hash, p256dh, auth, device) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth), device = VALUES(device)`,
    [userId, sub.endpoint, hash(sub.endpoint), sub.keys.p256dh, sub.keys.auth, String(device || '').slice(0, 255)])
}

export async function removeSubscription(endpoint) {
  await query('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [hash(endpoint)])
}

// Sends to every device of one person. Devices that are gone (unsubscribed / app removed) are deleted.
// Returns { sent, failed, devices }.
export async function pushToUser(userId, payload) {
  if (!pushEnabled) return { sent: 0, failed: 0, devices: 0, error: 'Push keys are not set on the server.' }
  const subs = await query('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?', [userId])
  let sent = 0, failed = 0
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 60 * 60 })
      await query('UPDATE push_subscriptions SET last_ok_at = UTC_TIMESTAMP() WHERE id = ?', [s.id])
      sent++
    } catch (e) {
      failed++
      if (e.statusCode === 404 || e.statusCode === 410) await query('DELETE FROM push_subscriptions WHERE id = ?', [s.id])
      else console.error('push failed', e.statusCode, e.body || e.message)
    }
  }
  return { sent, failed, devices: subs.length }
}
