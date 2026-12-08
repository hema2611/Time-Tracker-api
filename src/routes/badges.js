// Small counts for the phone app's bottom tabs (red number on Leave / Tasks).
//   leave: requests waiting for a decision (admins and leave managers: others' pending; everyone else: their own pending)
//   tasks: tickets assigned to me that are still open or in progress
import { Router } from 'express'
import { query } from '../db.js'
import { permissionsFor } from '../middleware/permissions.js'

const r = Router()

r.get('/', async (req, res) => {
  const admin = req.user.role === 'admin' || !!(await permissionsFor(req.user)).modules?.leave?.edit
  const [[leave], [tasks]] = await Promise.all([
    admin
      ? query("SELECT COUNT(*) AS n FROM leave_requests WHERE status = 'pending' AND user_id <> ?", [req.user.id])
      : query("SELECT COUNT(*) AS n FROM leave_requests WHERE status = 'pending' AND user_id = ?", [req.user.id]),
    query(`SELECT COUNT(DISTINCT t.id) AS n FROM tickets t
             JOIN ticket_assignees ta ON ta.ticket_id = t.id
             JOIN employees e ON e.id = ta.employee_id
            WHERE e.user_id = ? AND t.status IN ('open','in_progress')`, [req.user.id]),
  ])
  res.json({ leave: Number(leave?.n || 0), tasks: Number(tasks?.n || 0) })
})

export default r
