// "Today" in the office time zone (India by default), whatever zone the server or database runs in.
import config from './config.js'

// SQL: a stored UTC time's date in the office time zone, e.g. `${officeDateSql('at')} < ?` with officeToday().
const off = config.attendance.tzOffsetMinutes
export const OFFICE_TZ = `${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`
export const officeDateSql = col => `DATE(CONVERT_TZ(${col}, '+00:00', '${OFFICE_TZ}'))`
// An ISO time (or Date) as the UTC 'YYYY-MM-DD HH:MM:SS' the database stores.
export const toDbTime = t => new Date(t).toISOString().slice(0, 19).replace('T', ' ')

export const officeToday = () => new Date(Date.now() + config.attendance.tzOffsetMinutes * 60000).toISOString().slice(0, 10)

// Past days can be viewed but not added to or changed.
export function assertNotPast(date, what) {
  if (String(date).slice(0, 10) < officeToday()) {
    throw Object.assign(new Error(`${what} in the past cannot be added or changed. Pick today or a later date.`), { status: 400 })
  }
}
