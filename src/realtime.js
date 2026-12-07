// Instant messages to the desktop agents through Pusher (Vercel can't keep connections open itself).
// Each agent listens on its own private channel "private-device-<id>"; the API sends 'signed_out' there
// when an admin logs that computer out. Without the PUSHER_* settings this does nothing, and the agent's
// regular checks (20–60 s) still sign it out.
import Pusher from 'pusher'

const { PUSHER_APP_ID, PUSHER_KEY, PUSHER_SECRET, PUSHER_CLUSTER } = process.env
export const pusherOn = !!(PUSHER_APP_ID && PUSHER_KEY && PUSHER_SECRET && PUSHER_CLUSTER)
const pusher = pusherOn ? new Pusher({ appId: PUSHER_APP_ID, key: PUSHER_KEY, secret: PUSHER_SECRET, cluster: PUSHER_CLUSTER, useTLS: true }) : null

export const deviceChannel = id => `private-device-${id}`
export const publicConfig = () => (pusherOn ? { key: PUSHER_KEY, cluster: PUSHER_CLUSTER } : null)

// Lets an agent listen only on ITS OWN channel.
export function authorize(socketId, channel, deviceId) {
  if (!pusherOn || channel !== deviceChannel(deviceId)) return null
  return pusher.authorizeChannel(socketId, channel)
}

export async function tellDevices(ids, event, data = {}) {
  if (!pusherOn || !ids?.length) return
  try {
    // Pusher accepts up to 100 channels per call.
    const chans = ids.map(deviceChannel)
    for (let i = 0; i < chans.length; i += 100) await pusher.trigger(chans.slice(i, i + 100), event, data)
  } catch (e) { console.error('pusher: send failed', e.message) } // the regular checks still catch it
}
