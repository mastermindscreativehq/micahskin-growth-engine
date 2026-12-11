const prisma = require('../lib/prisma')

const TELEGRAM_LEAD_BOT_TOKEN     = process.env.TELEGRAM_LEAD_BOT_TOKEN
const TELEGRAM_LEAD_BOT_USERNAME  = process.env.TELEGRAM_LEAD_BOT_USERNAME
const TELEGRAM_ACADEMY_BOT_TOKEN  = process.env.TELEGRAM_ACADEMY_BOT_TOKEN
const TELEGRAM_ACADEMY_BOT_USERNAME = process.env.TELEGRAM_ACADEMY_BOT_USERNAME
const TELEGRAM_CHAT_ID            = process.env.TELEGRAM_CHAT_ID

async function sendTelegramMessage(text, chatIdOverride) {
  const chatId = chatIdOverride || TELEGRAM_CHAT_ID
  if (!TELEGRAM_LEAD_BOT_TOKEN || !chatId) {
    const missing = [
      !TELEGRAM_LEAD_BOT_TOKEN && 'TELEGRAM_LEAD_BOT_TOKEN',
      !chatId                  && 'TELEGRAM_CHAT_ID',
    ].filter(Boolean).join(', ')
    console.warn(`[Telegram] Admin notify skipped — missing env vars: ${missing}`)
    return { skipped: true }
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_LEAD_BOT_TOKEN}/sendMessage`

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
      }),
    })

    const data = await response.json()

    if (!response.ok) {
      console.error('Telegram API error:', data)
      return { success: false, error: data }
    }

    return { success: true, data }
  } catch (error) {
    console.error('Telegram send failed:', error.message)
    return { success: false, error: error.message }
  }
}

/**
 * Sends a Telegram message and logs the attempt to message_logs.
 * @param {string} text - HTML-formatted message text
 * @param {{ type: string, recordId: string, auto?: boolean, triggerReason?: string }} meta
 */
async function sendAndLogTelegramMessage(text, { type, recordId, auto = false, triggerReason = null }) {
  const result = await sendTelegramMessage(text)

  const logStatus = result.skipped ? 'skipped' : result.success ? 'sent' : 'failed'

  prisma.messageLog.create({
    data: {
      type,
      recordId,
      channel: 'telegram',
      status: logStatus,
      providerResponse: result.data ? JSON.stringify(result.data) : null,
      error: result.error ? String(result.error) : null,
      auto,
      triggerReason,
    },
  }).catch((e) => console.error('MessageLog write failed:', e.message))

  return result
}

const PRIORITY_EMOJI = { high: '🔴', medium: '🟡', low: '⚪' }

function fmtFollowUpTime(dt) {
  if (!dt) return '—'
  return new Date(dt).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function formatLeadTelegramMessage(lead) {
  const priority = lead.priority || 'low'
  const emoji = PRIORITY_EMOJI[priority] || '⚪'

  return (
    `${emoji} <b>New Lead — ${priority.toUpperCase()} priority</b>\n\n` +
    `<b>Name:</b> ${lead.fullName}\n` +
    (lead.email ? `<b>Email:</b> ${lead.email}\n` : '') +
    (lead.phone ? `<b>Phone:</b> ${lead.phone}\n` : '') +
    `<b>Platform:</b> ${lead.sourcePlatform}` + (lead.sourceType ? ` · ${lead.sourceType}` : '') + `\n` +
    (lead.handle ? `<b>Handle:</b> @${lead.handle}\n` : '') +
    (lead.campaign ? `<b>Campaign:</b> ${lead.campaign}\n` : '') +
    (lead.intentTag ? `<b>Intent:</b> ${lead.intentTag}\n` : '') +
    `<b>Skin Concern:</b> ${lead.skinConcern}\n` +
    `<b>Message:</b> ${lead.message}\n\n` +
    `<b>Suggested Reply:</b>\n${lead.suggestedReply || '—'}\n\n` +
    `<b>Follow-up Schedule:</b>\n` +
    `• 1h  → ${fmtFollowUpTime(lead.followUp1)}\n` +
    `• 6h  → ${fmtFollowUpTime(lead.followUp2)}\n` +
    `• 24h → ${fmtFollowUpTime(lead.followUp3)}`
  )
}

function formatAcademyTelegramMessage(registration) {
  return (
    `<b>New Academy Registration</b>\n\n` +
    `<b>Name:</b> ${registration.fullName}\n` +
    `<b>Email:</b> ${registration.email}\n` +
    (registration.phone ? `<b>Phone:</b> ${registration.phone}\n` : '') +
    (registration.businessType ? `<b>Business Type:</b> ${registration.businessType}\n` : '') +
    `<b>Experience Level:</b> ${registration.experienceLevel}\n` +
    `<b>Platform:</b> ${registration.sourcePlatform}` + (registration.sourceType ? ` · ${registration.sourceType}` : '') + `\n` +
    (registration.handle ? `<b>Handle:</b> @${registration.handle}\n` : '') +
    (registration.campaign ? `<b>Campaign:</b> ${registration.campaign}\n` : '') +
    `<b>Goals:</b> ${registration.goals}`
  )
}

// ── Deep-link builders ────────────────────────────────────────────────────────

/**
 * Returns the Telegram bot start URL that links a lead to their record.
 * Format: https://t.me/<BOT_USERNAME>?start=lead_<leadId>
 */
function buildLeadTelegramStartLink(leadId) {
  if (!TELEGRAM_LEAD_BOT_USERNAME) {
    console.warn(`[Telegram] buildLeadTelegramStartLink: TELEGRAM_LEAD_BOT_USERNAME not set — cannot build deep link for leadId=${leadId}`)
    return null
  }
  const payload = `lead_${leadId}`
  const link    = `https://t.me/${TELEGRAM_LEAD_BOT_USERNAME}?start=${payload}`
  console.log(`[Telegram] buildLeadTelegramStartLink | leadId=${leadId} botUsername=${TELEGRAM_LEAD_BOT_USERNAME} payload=${payload} link=${link}`)
  return link
}

/**
 * Returns the Telegram bot start URL that links an academy registrant to their record.
 * Format: https://t.me/<BOT_USERNAME>?start=academy_<registrationId>
 */
function buildAcademyTelegramStartLink(registrationId) {
  if (!TELEGRAM_ACADEMY_BOT_USERNAME) return null
  return `https://t.me/${TELEGRAM_ACADEMY_BOT_USERNAME}?start=academy_${registrationId}`
}

// ── Direct user messaging ─────────────────────────────────────────────────────

/**
 * Sends a Telegram message to a specific chat (user or group) by chatId.
 * Unlike sendTelegramMessage() which always goes to the admin chat, this
 * sends to any chatId — used for direct lead/academy user messaging.
 *
 * @param {string|number} chatId - The target Telegram chat ID
 * @param {string} text - HTML-formatted message text
 */
async function sendTelegramToUser(chatId, text, token, extra) {
  const resolvedToken = token || TELEGRAM_LEAD_BOT_TOKEN
  if (!resolvedToken) {
    console.warn('[Telegram] sendTelegramToUser: bot token missing — skipping send to chatId=' + chatId)
    return { skipped: true }
  }

  // Log the numeric bot ID only (never the secret portion after the colon)
  const botId = resolvedToken.split(':')[0]
  console.log(`[Telegram] sendTelegramToUser | chatId=${chatId} botId=${botId} textLen=${text.length}`)

  const url = `https://api.telegram.org/bot${resolvedToken}/sendMessage`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', ...extra }),
    })
    const data = await response.json()
    if (!response.ok) {
      console.error(`[Telegram] sendTelegramToUser FAILED | chatId=${chatId} botId=${botId} status=${response.status}`, JSON.stringify(data))
      return { success: false, error: data }
    }
    console.log(`[Telegram] sendTelegramToUser OK | chatId=${chatId} botId=${botId} messageId=${data.result?.message_id}`)
    return { success: true, data }
  } catch (error) {
    console.error(`[Telegram] sendTelegramToUser ERROR | chatId=${chatId} botId=${botId}:`, error.message)
    return { success: false, error: error.message }
  }
}

/**
 * Sends a message directly to a lead via their Telegram chat.
 * Returns { skipped: true, reason: 'no_telegram' } if the lead has not connected Telegram.
 *
 * @param {string} leadId
 * @param {string} message - Plain text or HTML message body
 * @param {{ auto?: boolean, triggerReason?: string }} [meta]
 */
async function sendTelegramToLead(leadId, message, meta = {}) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead || !lead.telegramChatId) {
    return { skipped: true, reason: 'no_telegram' }
  }
  const result = await sendTelegramToUser(lead.telegramChatId, message, TELEGRAM_LEAD_BOT_TOKEN)

  const logStatus = result.skipped ? 'skipped' : result.success ? 'sent' : 'failed'
  prisma.messageLog.create({
    data: {
      type: 'lead',
      recordId: leadId,
      channel: 'telegram',
      status: logStatus,
      providerResponse: result.data ? JSON.stringify(result.data) : null,
      error: result.error ? String(result.error) : null,
      auto: meta.auto || false,
      triggerReason: meta.triggerReason || null,
      recipient: lead.telegramChatId,
      deliveryChannel: 'telegram',
      fallbackUsed: false,
    },
  }).catch((e) => console.error('[Telegram] MessageLog write failed:', e.message))

  return result
}

/**
 * Sends a message directly to an academy registrant via their Telegram chat.
 * Returns { skipped: true, reason: 'no_telegram' } if not connected.
 *
 * @param {string} registrationId
 * @param {string} message - Plain text or HTML message body
 * @param {{ auto?: boolean, triggerReason?: string }} [meta]
 */
async function sendTelegramToAcademy(registrationId, message, meta = {}) {
  const registration = await prisma.academyRegistration.findUnique({ where: { id: registrationId } })
  if (!registration || !registration.telegramChatId) {
    return { skipped: true, reason: 'no_telegram' }
  }
  const result = await sendTelegramToUser(registration.telegramChatId, message, TELEGRAM_ACADEMY_BOT_TOKEN)

  const logStatus = result.skipped ? 'skipped' : result.success ? 'sent' : 'failed'
  prisma.messageLog.create({
    data: {
      type: 'academy',
      recordId: registrationId,
      channel: 'telegram',
      status: logStatus,
      providerResponse: result.data ? JSON.stringify(result.data) : null,
      error: result.error ? String(result.error) : null,
      auto: meta.auto || false,
      triggerReason: meta.triggerReason || null,
      recipient: registration.telegramChatId,
      deliveryChannel: 'telegram',
      fallbackUsed: false,
    },
  }).catch((e) => console.error('[Telegram] MessageLog write failed:', e.message))

  return result
}

async function sendAcademyToUser(chatId, text) {
  return sendTelegramToUser(chatId, text, TELEGRAM_ACADEMY_BOT_TOKEN)
}

module.exports = {
  sendTelegramMessage,
  sendAndLogTelegramMessage,
  formatLeadTelegramMessage,
  formatAcademyTelegramMessage,
  buildLeadTelegramStartLink,
  buildAcademyTelegramStartLink,
  sendTelegramToUser,
  sendAcademyToUser,
  sendTelegramToLead,
  sendTelegramToAcademy,
}
