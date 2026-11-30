// Turning reminders on/off on a device, and a test notification.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db.js'
import { pushEnabled, publicKey, saveSubscription, removeSubscription, pushToUser } from '../push.js'

const r = Router()

r.get('/key', async (req, res) => {
  const [{ n }] = await query('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', [req.user.id])
  res.json({ enabled: pushEnabled, key: publicKey(), devices: n })
})

const subSchema = z.object({ endpoint: z.string().url().max(600), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) })

r.post('/subscribe', async (req, res) => {
  if (!pushEnabled) return res.status(503).json({ error: 'Reminders are not set up on the server yet.' })
  await saveSubscription(req.user.id, subSchema.parse(req.body), req.get('user-agent'))
  res.json({ ok: true })
})

r.post('/unsubscribe', async (req, res) => {
  await removeSubscription(z.object({ endpoint: z.string().max(600) }).parse(req.body).endpoint)
  res.json({ ok: true })
})

// "Send me a test": to all of my own devices.
r.post('/test', async (req, res) => {
  const out = await pushToUser(req.user.id, { title: 'Reminders are on', body: 'This is a test from ImagiNET Tracker.', url: '/attendance', tag: 'test' })
  if (!out.devices) return res.status(400).json({ error: 'Turn on reminders on this device first.' })
  res.json(out)
})

export default r
