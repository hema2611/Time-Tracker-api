// Live push to the desktop agents over WebSocket, so an admin logging a computer out signs it out at once
// instead of on the agent's next poll. Each agent opens one socket and authenticates with its device token
// (Authorization: Bearer <token>, same token as the REST calls). We keep the open sockets per device id so a
// revoked device can be told to sign out immediately. This is only a speed-up: the agent's 401 handling stays
// the fallback when the socket is down, so nothing breaks if WebSockets are blocked.
import { WebSocketServer } from 'ws'
import crypto from 'node:crypto'
import { query } from './db.js'
import config from './config.js'

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')
const byDevice = new Map() // deviceId -> Set<ws>

// Validate a device token exactly as the REST guard does: known, not revoked, active + tracked user still in the Master.
async function deviceFor(token) {
  if (!/^[0-9a-f]{64}$/.test(token)) return null
  let d
  try {
    [d] = await query(
      `SELECT dv.id, u.status, u.role, e.id AS employee_id
         FROM agent_devices dv JOIN users u ON u.id = dv.user_id
         LEFT JOIN employees e ON e.user_id = u.id AND e.status IN ('active', 'notice_period')
        WHERE dv.token_hash = ? AND dv.revoked_at IS NULL`, [sha256(token)])
  } catch { return null } // a database hiccup is not "signed out"; let the socket close and the agent retry
  if (!d || d.status !== 'active' || !config.attendance.trackedRoles.includes(d.role) || !d.employee_id) return null
  return d
}

export function attach(server) {
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url || '').startsWith('/api/agent/ws')) return socket.destroy()
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })
  wss.on('connection', async (ws, req) => {
    const d = await deviceFor((req.headers.authorization || '').replace(/^Bearer\s+/i, ''))
    if (!d) { try { ws.send(JSON.stringify({ type: 'signed_out' })) } catch { /* closing anyway */ } return ws.close() }
    ws.deviceId = d.id
    ws.isAlive = true
    let set = byDevice.get(d.id)
    if (!set) { set = new Set(); byDevice.set(d.id, set) }
    set.add(ws)
    ws.on('pong', () => { ws.isAlive = true })
    ws.on('close', () => { set.delete(ws); if (!set.size) byDevice.delete(d.id) })
    ws.on('error', () => { try { ws.close() } catch { /* ignore */ } })
    try { ws.send(JSON.stringify({ type: 'ready' })) } catch { /* ignore */ }
  })
  // Drop sockets that stopped answering, so the device map does not leak.
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue }
      ws.isAlive = false
      try { ws.ping() } catch { /* terminated next round */ }
    }
  }, 30000)
  beat.unref?.()
  wss.on('close', () => clearInterval(beat))
  return wss
}

// Tell these device ids they have been signed out, then close their sockets. Safe to call with ids that
// have no open socket (nothing happens). Called right after an admin revokes the devices.
export function kick(deviceIds, reason = 'logged_out') {
  for (const raw of deviceIds || []) {
    const set = byDevice.get(Number(raw))
    if (!set) continue
    for (const ws of set) {
      try { ws.send(JSON.stringify({ type: 'signed_out', reason })) } catch { /* ignore */ }
      try { ws.close() } catch { /* ignore */ }
    }
    byDevice.delete(Number(raw))
  }
}
