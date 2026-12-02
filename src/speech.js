// Speech to text on our own server (no paid service; audio never leaves this machine).
// Used by browsers without built-in speech recognition (Firefox, Safari, iPhone…).
// ffmpeg turns any recording (webm / ogg / mp4) into 16 kHz mono PCM; Whisper transcribes it.
// The model (~150 MB) downloads once on first use and is cached in .cache/models.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ffmpeg from 'ffmpeg-static'

const MODEL = process.env.SPEECH_MODEL || 'Xenova/whisper-base.en'
let loading = null

async function model() {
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

export async function transcribe(buf) {
  const audio = await toPcm(buf)
  if (audio.length < 16000 * 0.3) return '' // under 0.3 s: nothing said
  const asr = await model()
  const r = await asr(audio, { chunk_length_s: 30, stride_length_s: 5 })
  return String(r?.text || '').replace(/\[(BLANK_AUDIO|MUSIC|NOISE)[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim()
}

// Start loading at boot so the first person does not wait for the download.
export const warmUp = () => model().then(() => console.log('speech model ready'), e => console.warn('speech model not loaded:', e.message))
