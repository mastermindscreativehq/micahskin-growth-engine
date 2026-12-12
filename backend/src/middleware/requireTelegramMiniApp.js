'use strict'

const prisma = require('../lib/prisma')
const { validateInitData, maxAgeFromEnv, MiniAppAuthError } = require('../services/miniAppAuthService')

// Tiny per-user fixed-window limiter (per instance) — enough to blunt scripted abuse of an authenticated endpoint.
const WINDOW_MS = 60 * 1000
const MAX_REQ = 60
const hits = new Map()
function limited(key) {
  const now = Date.now()
  const h = hits.get(key)
  if (!h || now - h.start > WINDOW_MS) { hits.set(key, { start: now, n: 1 }); if (hits.size > 5000) hits.clear(); return false }
  h.n += 1
  return h.n > MAX_REQ
}

/** Authenticates a Mini App request: `Authorization: tma <initData>` -> req.lead (the Telegram user's lead). */
async function requireTelegramMiniApp(req, res, next) {
  try {
    const header = String(req.get('authorization') || '')
    const initData = header.startsWith('tma ') ? header.slice(4) : ''
    const { user } = validateInitData(initData, process.env.TELEGRAM_LEAD_BOT_TOKEN, { maxAgeSec: maxAgeFromEnv() })
    if (limited(String(user.id))) return res.status(429).json({ success: false, message: 'Too many requests' })
    // Private-chat id === Telegram user id; the lead is linked by telegramChatId during /start.
    const lead = await prisma.lead.findFirst({ where: { telegramChatId: String(user.id) }, orderBy: { createdAt: 'desc' } })
    if (!lead) return res.status(403).json({ success: false, message: 'No account is linked to this Telegram user' })
    req.tgUser = user
    req.lead = lead
    return next()
  } catch (err) {
    if (err instanceof MiniAppAuthError) return res.status(err.status).json({ success: false, message: err.message })
    console.error('[MiniApp] auth error:', err.message)
    return res.status(500).json({ success: false, message: 'Something went wrong' })
  }
}

module.exports = requireTelegramMiniApp
module.exports.resetLimiter = () => hits.clear()
