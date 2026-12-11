// Notifications: one row per person for the in-app bell, plus a web push to each of their devices.
// Never throws — a failed notification must not fail the action that caused it.
import { query } from './db.js'
import { pushToUser } from './push.js'

// userIds: who to tell. actorId: whoever did it (never notified of their own action).
export async function notify(userIds, { title, body = '', url = '/' }, actorId = null) {
  try {
    const ids = [...new Set((userIds || []).map(Number).filter(id => id && id !== Number(actorId)))]
    for (const id of ids) {
      const { insertId } = await query('INSERT INTO notifications (user_id, title, body, url) VALUES (?, ?, ?, ?)',
        [id, String(title).slice(0, 160), String(body).slice(0, 500), String(url).slice(0, 255)])
      pushToUser(id, { title, body, url, tag: `n${insertId}` }).catch(e => console.error('notify push:', e.message))
    }
  } catch (e) { console.error('notify:', e.message) }
}

// Common recipient lists.
export const adminIds = async () => (await query("SELECT id FROM users WHERE role = 'admin' AND status = 'active'")).map(r => r.id)
export const qaIds = async () => (await query(
  `SELECT u.id FROM users u JOIN employees e ON e.user_id = u.id JOIN roles r ON r.id = e.role_id
    WHERE r.is_qa = 1 AND u.status = 'active'`)).map(r => r.id)
export const userIdsOfEmployees = async empIds => !empIds?.length ? [] : (await query(
  `SELECT user_id FROM employees WHERE id IN (${empIds.map(() => '?').join(',')}) AND user_id IS NOT NULL`, empIds)).map(r => r.user_id)
