// File storage that works both ways:
//   • Local / any server with a disk  → files are written under their folder and
//     `stored_name` is the bare filename (unchanged from before).
//   • Vercel (serverless, no persistent disk) → files go to Vercel Blob and
//     `stored_name` is the full public https URL.
// A stored_name that starts with http(s):// is a Blob URL; anything else is a disk file.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const useBlob = () => !!process.env.BLOB_READ_WRITE_TOKEN
export const isRemote = s => /^https?:\/\//i.test(s || '')

// Persist an uploaded buffer. Returns the value to save as `stored_name`.
export async function saveUpload({ dir, folder, prefix, ext = '', buffer, mimetype }) {
  const name = `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`
  if (useBlob()) {
    const { put } = await import('@vercel/blob')
    const { url } = await put(`${folder}/${name}`, buffer, { access: 'public', contentType: mimetype, addRandomSuffix: false })
    return url
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), buffer)
  return name
}

// Delete a stored file (Blob or disk). Never throws.
export async function removeUpload(dir, stored) {
  if (!stored) return
  if (isRemote(stored)) { try { const { del } = await import('@vercel/blob'); await del(stored) } catch {} return }
  try { fs.rmSync(path.join(dir, path.basename(stored)), { force: true }) } catch {}
}
