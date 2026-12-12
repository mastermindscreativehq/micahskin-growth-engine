'use strict'

/**
 * Telegram Mini App (WebApp) authentication.
 * Validates `initData` exactly as documented by Telegram: HMAC-SHA256 of the sorted data-check-string, keyed with
 * HMAC-SHA256("WebAppData", botToken). The bot token is read from the environment here and never logged/returned.
 */

const crypto = require('crypto')

const DEFAULT_MAX_AGE_SEC = 60 * 60 // initData older than this is rejected
const FUTURE_SKEW_SEC = 60

class MiniAppAuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status }
}

function validateInitData(initData, botToken, { maxAgeSec = DEFAULT_MAX_AGE_SEC, now = Date.now() } = {}) {
  if (!botToken) throw new MiniAppAuthError('Mini App is not configured', 503)
  if (!initData || typeof initData !== 'string' || initData.length > 4096) throw new MiniAppAuthError('Missing Telegram authentication')
  const params = new URLSearchParams(initData)
  const hash = params.get('hash')
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) throw new MiniAppAuthError('Invalid Telegram authentication')
  params.delete('hash')
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n')
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = crypto.createHmac('sha256', secret).update(check).digest()
  const given = Buffer.from(hash, 'hex')
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new MiniAppAuthError('Invalid Telegram authentication')

  const authDate = Number(params.get('auth_date'))
  if (!Number.isFinite(authDate) || authDate <= 0) throw new MiniAppAuthError('Invalid Telegram authentication')
  const ageSec = now / 1000 - authDate
  if (ageSec > maxAgeSec || ageSec < -FUTURE_SKEW_SEC) throw new MiniAppAuthError('Session expired — please reopen the editor from Telegram')

  let user
  try { user = JSON.parse(params.get('user') || '') } catch { user = null }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw new MiniAppAuthError('Invalid Telegram user')
  return { user, authDate }
}

/** HTTPS URL of the hosted Mini App page, or null when MINIAPP_BASE_URL is not configured (-> callback fallback). */
function miniAppUrl(quoteId) {
  const base = String(process.env.MINIAPP_BASE_URL || '').trim().replace(/\/+$/, '')
  if (!/^https:\/\/[^\s/]+/i.test(base) || !quoteId) return null
  return `${base}/miniapp/adjust?q=${encodeURIComponent(quoteId)}`
}

const maxAgeFromEnv = () => {
  const n = Number(process.env.MINIAPP_AUTH_MAX_AGE_SECONDS)
  return Number.isFinite(n) && n >= 60 ? n : DEFAULT_MAX_AGE_SEC
}

module.exports = { validateInitData, miniAppUrl, maxAgeFromEnv, MiniAppAuthError }
