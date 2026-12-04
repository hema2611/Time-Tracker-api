// Speech-to-text. Priority order:
//   1. Groq Whisper API   (GROQ_API_KEY set)   — free, whisper-large-v3-turbo, all Indian languages
//   2. OpenAI Whisper API (OPENAI_API_KEY set)  — paid fallback
//   3. Local Whisper model                      — on-device, ~150 MB download, no API key needed
// All paths auto-detect the spoken language and output English.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ffmpeg from 'ffmpeg-static'

// ── Groq Whisper (free) ───────────────────────────────────────────────────────
async function transcribeGroq(buf, filename) {
  const form = new FormData()
  form.append('file', new File([buf], filename, { type: 'audio/webm' }))
  form.append('model', 'whisper-large-v3')  // turbo doesn't support /translations; large-v3 does
  const res = await fetch('https://api.groq.com/openai/v1/audio/translations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: form,
  })
  const data = await res.json()
  if (!res.ok) throw Object.assign(new Error(data.error?.message || 'Groq Whisper failed.'), { status: 503 })
  return (data.text || '').trim()
}

// ── OpenAI Whisper (paid fallback) ───────────────────────────────────────────
async function transcribeOpenAI(buf, filename) {
  const form = new FormData()
  form.append('file', new File([buf], filename, { type: 'audio/webm' }))
  form.append('model', 'whisper-1')
  const res = await fetch('https://api.openai.com/v1/audio/translations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
  })
  const data = await res.json()
  if (!res.ok) throw Object.assign(new Error(data.error?.message || 'OpenAI Whisper failed.'), { status: 503 })
  return (data.text || '').trim()
}

// ── Local Whisper (no API key needed) ────────────────────────────────────────
const MODEL = process.env.SPEECH_MODEL || 'Xenova/whisper-base'
let loading = null
async function localModel() {
  loading ||= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers')
    env.cacheDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.cache', 'models')
    return pipeline('automatic-speech-recognition', MODEL)
  })().catch(e => { loading = null; throw e })
  return loading
}
function toPcm(buf) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'])
    const out = []
    p.stdout.on('data', c => out.push(c))
    p.on('error', reject)
    p.on('close', code => {
      if (code !== 0) return reject(Object.assign(new Error('Could not read the recording. Please try again.'), { status: 400 }))
      const b = Buffer.concat(out)
      resolve(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4)))
    })
    p.stdin.on('error', () => {})
    p.stdin.end(buf)
  })
}
async function transcribeLocal(buf) {
  const audio = await toPcm(buf)
  if (audio.length < 16000 * 0.3) return ''
  const asr = await localModel()
  const r = await asr(audio, { chunk_length_s: 30, stride_length_s: 5, task: 'translate' })
  return String(r?.text || '').replace(/\[(BLANK_AUDIO|MUSIC|NOISE)[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim()
}

// ── Public API ────────────────────────────────────────────────────────────────
export async function transcribe(buf, filename = 'audio.webm') {
  if (process.env.GROQ_API_KEY) return transcribeGroq(buf, filename)
  if (process.env.OPENAI_API_KEY) return transcribeOpenAI(buf, filename)
  return transcribeLocal(buf)
}

export const warmUp = () => {
  if (process.env.GROQ_API_KEY) { console.log('speech: using Groq whisper-large-v3 (free)'); return }
  if (process.env.OPENAI_API_KEY) { console.log('speech: using OpenAI Whisper API'); return }
  localModel().then(() => console.log('speech model ready (local)'), e => console.warn('speech model not loaded:', e.message))
}
