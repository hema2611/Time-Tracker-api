// AI text generation helper.
// Priority: Groq (free) → OpenAI (paid) → Gemini → null
import config from './config.js'

const cleanMsg = (msg = '') => {
  if (/leaked|invalid.*key|api.*key|PERMISSION_DENIED|invalid_api_key/i.test(msg))
    return 'AI is unavailable: the API key needs to be updated in .env.'
  if (/quota|rate.?limit|RESOURCE_EXHAUSTED|insufficient_quota/i.test(msg))
    return 'AI is temporarily unavailable (quota exceeded). Please try again later.'
  return 'AI is unavailable right now. Please try again or type manually.'
}

async function groqGenerate(prompt) {
  console.log('groqGenerate called, key starts:', process.env.GROQ_API_KEY?.slice(0, 8))
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-oss-120b', messages: [{ role: 'user', content: prompt }], temperature: 0.3 }),
  })
  let data
  try { data = await res.json() } catch (e) { data = {} }
  if (!res.ok) {
    console.log('Groq text HTTP', res.status, JSON.stringify(data))
    throw Object.assign(new Error(cleanMsg(data.error?.message)), { status: 503 })
  }
  return (data.choices?.[0]?.message?.content || '').trim()
}

async function openaiGenerate(prompt) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }], temperature: 0.3 }),
  })
  const data = await res.json()
  if (!res.ok) throw Object.assign(new Error(cleanMsg(data.error?.message)), { status: 503 })
  return (data.choices?.[0]?.message?.content || '').trim()
}

async function geminiGenerate(prompt) {
  const { GoogleGenAI } = await import('@google/genai')
  const ai = new GoogleGenAI({ apiKey: config.ai.geminiKey })
  try {
    const r = await ai.models.generateContent({ model: config.ai.geminiModel, contents: prompt })
    return (r.text || '').trim()
  } catch (e) {
    throw Object.assign(new Error(cleanMsg(e?.message)), { status: 503 })
  }
}

// Returns generated text, or null if no AI is configured.
export async function aiGenerate(prompt) {
  if (process.env.GROQ_API_KEY) return groqGenerate(prompt)
  if (process.env.OPENAI_API_KEY) return openaiGenerate(prompt)
  if (config.ai.geminiKey) return geminiGenerate(prompt)
  return null
}
