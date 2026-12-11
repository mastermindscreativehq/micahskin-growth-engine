'use strict'

/**
 * Vision analysis of customer skin photos with a real vision-capable model.
 *
 * Output is deliberately NON-DIAGNOSTIC: short visual observations plus coded risk flags. Any risk flag
 * (or a diagnostic-sounding model answer that mentions cancer) forces the assessment to `escalated` for
 * human review; nothing here is ever sent to a customer by itself.
 *
 * PRIVACY: photos are sent to the configured third-party model provider. The feature is OFF unless
 * SKIN_VISION_ENABLED=true; enable it only once your privacy notice / customer consent covers it.
 *
 * Env: SKIN_VISION_ENABLED, SKIN_VISION_PROVIDER (anthropic|openai, default anthropic),
 *      SKIN_VISION_MODEL (default per provider), ANTHROPIC_API_KEY | OPENAI_API_KEY, TELEGRAM_LEAD_BOT_TOKEN.
 */

const prisma = require('../lib/prisma')

const PROMPT_VERSION = 1
const DEFAULT_MODELS = { anthropic: 'claude-sonnet-5-5', openai: 'gpt-4.1' }
const REQUEST_TIMEOUT_MS = 60 * 1000

const RISK_FLAGS = [
  'changing_or_irregular_mole', 'suspicious_pigmented_lesion', 'non_healing_sore', 'bleeding_or_ulcerated_lesion',
  'rapid_growth', 'signs_of_infection', 'severe_swelling', 'widespread_blistering', 'eye_area_involvement',
  'severe_inflammation_or_pus', 'other_warning_sign',
]
const QUALITY_ISSUES = ['blurry', 'too_dark', 'too_bright', 'not_skin', 'too_far', 'too_close', 'obstructed']

const SYSTEM_PROMPT = `You assist a cosmetic skincare team by describing a customer's photo. You are NOT a doctor and must NEVER diagnose.
Rules:
- Describe only what is visibly present (colour, texture, distribution, dryness, shine, visible bumps, marks, redness) in neutral words.
- Never name a disease or condition, never say "you have", never suggest treatments or products.
- If you see anything that could need medical attention, add the matching risk flag. Be conservative: when unsure, flag it.
- If the photo is unusable (blurry, dark, not skin), say so in imageQuality and give no observations.
Reply with ONLY a JSON object:
{"imageQuality":{"usable":boolean,"issues":[${QUALITY_ISSUES.map((q) => `"${q}"`).join('|')}]},
 "observations":[{"area":"short area name","description":"one neutral sentence","confidence":"low|medium|high"}],
 "uncertainty":"one sentence on what limits this read (lighting, angle, resolution, ambiguity)",
 "riskFlags":[${RISK_FLAGS.map((q) => `"${q}"`).join('|')}]}
At most 6 observations.`

// ── Output hardening ──────────────────────────────────────────────────────────

const DIAGNOSTIC_RE = /\b(diagnos\w*|melanoma|carcinoma|cancer\w*|malignan\w*|psoriasis|eczema|dermatitis|rosacea|vitiligo|lupus|scabies|ringworm|impetigo|herpes|shingles|you (have|are suffering)|suffer\w*)\b/i
const CANCER_RE = /\b(melanoma|carcinoma|cancer\w*|malignan\w*)\b/i

const clean = (s, max) => String(s ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)

/** Turns arbitrary model text into the safe structure. Never throws: unparseable output = failure. */
function sanitize(raw) {
  let obj
  try {
    const t = String(raw || '')
    obj = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
  } catch {
    return null
  }
  const riskFlags = new Set()
  for (const f of Array.isArray(obj.riskFlags) ? obj.riskFlags : []) {
    riskFlags.add(RISK_FLAGS.includes(f) ? f : 'other_warning_sign') // an unknown warning is still a warning
  }
  const observations = []
  let filtered = 0
  for (const o of (Array.isArray(obj.observations) ? obj.observations : []).slice(0, 6)) {
    const description = clean(o?.description, 240)
    if (!description) continue
    if (CANCER_RE.test(description)) riskFlags.add('other_warning_sign')
    if (DIAGNOSTIC_RE.test(description) || DIAGNOSTIC_RE.test(clean(o?.area, 60))) { filtered++; continue } // never relay diagnostic language
    observations.push({ area: clean(o?.area, 60) || 'skin', description, confidence: ['low', 'medium', 'high'].includes(o?.confidence) ? o.confidence : 'low' }) // unknown = low
  }
  const q = obj.imageQuality && typeof obj.imageQuality === 'object' ? obj.imageQuality : {}
  const imageQuality = {
    usable: q.usable !== false,
    issues: (Array.isArray(q.issues) ? q.issues : []).filter((i) => QUALITY_ISSUES.includes(i)),
  }
  if (!imageQuality.usable) observations.length = 0
  const uncertainty = clean(obj.uncertainty, 240) || 'Photo-based observation only; cannot be confirmed without in-person examination.'
  return { observations, riskFlags: [...riskFlags], imageQuality, uncertainty, filteredDiagnosticStatements: filtered }
}

// ── Providers ─────────────────────────────────────────────────────────────────

const enabled = () => process.env.SKIN_VISION_ENABLED === 'true'
const providerName = () => (process.env.SKIN_VISION_PROVIDER || 'anthropic').toLowerCase()
const modelName = () => process.env.SKIN_VISION_MODEL || DEFAULT_MODELS[providerName()] || DEFAULT_MODELS.anthropic

async function callAnthropic(buffer, mime, model) {
  const Anthropic = require('@anthropic-ai/sdk')
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  const res = await client.messages.create({
    model, max_tokens: 700, system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mime, data: buffer.toString('base64') } },
      { type: 'text', text: 'Describe this photo following the rules. JSON only.' },
    ] }],
  }, { timeout: REQUEST_TIMEOUT_MS })
  return (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
}

async function callOpenAI(buffer, mime, model) {
  const OpenAI = require('openai')
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  const res = await client.chat.completions.create({
    model, max_tokens: 700,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: [
        { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` } },
        { type: 'text', text: 'Describe this photo following the rules. JSON only.' },
      ] },
    ],
  }, { timeout: REQUEST_TIMEOUT_MS })
  return res.choices?.[0]?.message?.content || ''
}

/** (buffer, mime) -> raw model text. Replaceable in tests so no network/provider is needed. */
let modelCall = async (buffer, mime) => {
  const model = modelName()
  if (providerName() === 'openai') return callOpenAI(buffer, mime, model)
  return callAnthropic(buffer, mime, model)
}
let imageLoader = async (image) => {
  const { fetchTelegramImage } = require('../controllers/skinImageFileController')
  const token = process.env.TELEGRAM_LEAD_BOT_TOKEN
  if (!token) throw new Error('telegram_token_missing')
  return fetchTelegramImage(image.telegramFileId, token)
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Analyses a lead's photos (those not analysed yet, or all with force). Per-image failures are recorded
 * and never abort the batch. Returns an aggregate; an unanalysed photo is NEVER treated as "clear".
 */
async function analyzeLeadImages(leadId, { force = false } = {}) {
  const empty = { enabled: enabled(), analysed: 0, failed: 0, skipped: 0, imageIds: [], observations: [], riskFlags: [], imageQuality: [], model: null }
  const images = await prisma.leadSkinImage.findMany({ where: { leadId } })
  if (!images.length) return empty
  if (!enabled()) return { ...empty, skipped: images.length }

  const model = modelName()
  const out = { ...empty, model }
  const flags = new Set()
  for (const img of images) {
    let result = img.analysisStatus === 'done' && !force ? img.analysis : null
    if (!result) {
      try {
        const { buffer, contentType } = await imageLoader(img)
        result = sanitize(await modelCall(buffer, contentType))
        if (!result) throw new Error('unparseable_model_output')
        result = { ...result, model, promptVersion: PROMPT_VERSION }
        await prisma.leadSkinImage.update({ where: { id: img.id }, data: { analysis: result, analysisStatus: 'done', analyzedAt: new Date(), analysisModel: model } })
      } catch (err) {
        out.failed++
        // Error class/message only: never the image, URL or token.
        console.warn(`[VisionAnalysis] image ${img.id} failed: ${String(err.message || err.name).slice(0, 120)}`)
        await prisma.leadSkinImage.update({ where: { id: img.id }, data: { analysisStatus: 'failed', analyzedAt: new Date() } }).catch(() => {})
        continue
      }
    }
    out.analysed++
    out.imageIds.push(img.id)
    out.imageQuality.push({ imageId: img.id, ...result.imageQuality })
    result.observations.forEach((o) => out.observations.push({ imageId: img.id, ...o }))
    result.riskFlags.forEach((f) => flags.add(f))
  }
  out.riskFlags = [...flags]
  return out
}

module.exports = {
  analyzeLeadImages, sanitize, RISK_FLAGS, QUALITY_ISSUES,
  isEnabled: enabled,
  _setForTests: ({ call, loader } = {}) => { if (call) modelCall = call; if (loader) imageLoader = loader },
}
