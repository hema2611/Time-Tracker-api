// Admins: the latest email attempts, to see why a mail didn't go out.
import { Router } from 'express'
import { query } from '../db.js'

const r = Router()

r.get('/', async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only admins can see email logs.' })
  const status = ['sent', 'failed', 'not_sent'].includes(req.query.status) ? req.query.status : null
  const logs = await query(
    `SELECT id, to_addr, cc_addr, subject, status, error, created_at FROM email_logs ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 500`,
    status ? [status] : [])
  const [{ failed }] = await query("SELECT COUNT(*) AS failed FROM email_logs WHERE status = 'failed' AND created_at >= NOW() - INTERVAL 7 DAY")
  res.json({ logs, failed_7d: Number(failed) })
})

export default r
