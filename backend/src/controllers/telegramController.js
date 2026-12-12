const prisma = require('../lib/prisma')
const { sendTelegramToUser, sendTelegramMessage } = require('../services/telegramService')
const { handleTelegramMessage, resetIntakeSession, goalReply } = require('../services/telegramSessionService')
const { handleIntakeCallback } = require('../services/intakeCallbackService')
const { isPostDiagnosisLead, classifyFollowUpIntent } = require('../services/telegramFollowUpService')
const { processPaidEnrollment } = require('../services/academyOnboardingService')
const { handlePremiumIntakeReply } = require('../services/premiumDeliveryService')
const { maybeTriggerAutomaticConversion } = require('../services/conversionEngineService')
const { handleInboundReply, classifyInboundIntent, buildConsultInterestReply, updateConversationState } = require('../services/conversationBrainService')
const { handleAcademyMemberReply } = require('../services/academyExperienceService')
const { generateQuoteForLead } = require('../services/productQuoteService')
const { handleIncomingPhoto } = require('../services/skinImageService')
const { handleAdjustCallback, handleAdjustText } = require('../services/productAdjustmentService')
const { startDeepConsult, handleDeepConsultReply } = require('../services/deepConsultService')

// Telegram stages where we are collecting delivery details before sending the product quote
const DELIVERY_COLLECTION_STAGES = new Set([
  'collecting_delivery_name',
  'collecting_delivery_phone',
  'collecting_delivery_city',
  'collecting_delivery_address',
])

const LEAD_BOT_TOKEN    = process.env.TELEGRAM_LEAD_BOT_TOKEN
const ACADEMY_BOT_TOKEN = process.env.TELEGRAM_ACADEMY_BOT_TOKEN

// Escape keywords that exit deep_consult_active mode without closing the lead
const CONSULT_ESCAPE_WORDS = new Set(['STOP', 'EXIT', 'CANCEL', 'MENU'])

// Deep consult session timeout: reset conversationMode if no reply for this long
const CONSULT_TIMEOUT_MS = 45 * 60 * 1000 // 45 minutes

// Intents where we should NOT queue an automatic conversion offer
// (stop/thanks/greeting are terminal or noise — conversion engine shouldn't act on them)
const NO_CONVERSION_INTENTS = new Set([
  'stop_or_not_interested',
  'thanks_acknowledgement',
  'greeting',
  'academy_objection',
  'payment_question',
])

// ── Lead webhook ──────────────────────────────────────────────────────────────

/**
 * POST /api/telegram/webhook/lead
 *
 * Receives updates only from the leads bot.
 *   /start lead_<id>    → link chatId to an existing Lead, begin intake
 *   /start (no payload) → start fresh intake session
 *   any other text      → run through session state machine or conversation brain
 */
async function handleLeadWebhook(req, res) {
  res.sendStatus(200)

  try {
    const update = req.body
    if (update?.callback_query) {
      if (String(update.callback_query.data || '').startsWith('aj:')) return await handleAdjustCallback(update.callback_query, answerCallback)
      if (String(update.callback_query.data || '').startsWith('in:')) return await handleIntakeCallback(update.callback_query)
      return await handleDiagnosisCallback(update.callback_query)
    }
    const message = update?.message

    if (!message) return

    const chatId   = String(message.chat.id)
    const username = message.from?.username || null

    // ── Photo messages — only accepted during the awaiting_images stage ────────
    if (message.photo) {
      console.log(`[LeadWebhook] photo message | chatId=${chatId}`)
      const photoLead = await prisma.lead.findFirst({
        where: { telegramChatId: chatId },
        orderBy: { createdAt: 'desc' },
      })

      if (photoLead && photoLead.telegramStage === 'awaiting_images') {
        await handleIncomingPhoto(message, photoLead, chatId)
      } else {
        console.log(`[LeadWebhook] photo ignored — stage=${photoLead?.telegramStage || 'none'} | chatId=${chatId}`)
      }
      return
    }

    if (!message.text) return

    const text = message.text.trim()

    console.log(`[LeadWebhook] incoming | chatId=${chatId} username=${username || 'none'} text="${text.slice(0, 80)}"`)

    if (text.startsWith('/start')) {
      const payload = text.slice('/start'.length).trim()
      console.log(`[LeadWebhook] /start received | chatId=${chatId} username=${username || 'none'} payload="${payload || '(empty)'}"`)

      if (payload.startsWith('lead_')) {
        const leadId = payload.slice('lead_'.length)
        console.log(`[LeadWebhook] deep-link connect | leadId=${leadId} chatId=${chatId}`)
        await linkLead({ leadId, chatId, username, botToken: LEAD_BOT_TOKEN })
        return
      }

      // Unknown/missing payload — check if this chatId is already linked to a lead
      const existingLead = await prisma.lead.findFirst({
        where:   { telegramChatId: chatId },
        orderBy: { createdAt: 'desc' },
        select:  { id: true, fullName: true, telegramStage: true },
      })

      if (existingLead) {
        console.log(`[LeadWebhook] /start with no valid payload — already linked to leadId=${existingLead.id}`)
        const firstName = (existingLead.fullName || 'there').split(' ')[0]
        await sendTelegramToUser(
          chatId,
          `Welcome back, ${firstName}! 🌿 You're already connected to MICAHSKIN.\n\nReply with:\n- <b>PRODUCT</b> for your product recommendations\n- <b>CONSULT</b> for a private skin consultation\n- <b>ACADEMY</b> to learn about our Academy`,
          LEAD_BOT_TOKEN
        )
        return
      }

      if (payload && !payload.startsWith('lead_')) {
        // Unrecognised payload — could be an expired/malformed link
        console.warn(`[LeadWebhook] /start with unrecognised payload="${payload}" chatId=${chatId} — asking for contact details`)
        await sendTelegramToUser(
          chatId,
          `Hi! 👋 We couldn't find your registration from that link.\n\nPlease reply with your <b>phone number or email address</b> so we can connect your account — or visit micahskin.com to sign up.`,
          LEAD_BOT_TOKEN
        )
        return
      }

      // Plain /start with no payload and no existing account — ask how to identify them
      console.log(`[LeadWebhook] /start with no payload and no linked lead | chatId=${chatId} — asking for contact details`)
      await sendTelegramToUser(
        chatId,
        `Hi! 👋 Welcome to <b>MICAHSKIN</b>.\n\nTo connect your account, please reply with your <b>phone number or email address</b>.\n\nIf you haven't signed up yet, visit micahskin.com to get started.`,
        LEAD_BOT_TOKEN
      )
      return
    }

    // ── Post-diagnosis leads get context-aware follow-up handler ─────────────
    // Must be checked BEFORE the intake state machine to prevent a stale or
    // missing TelegramSession from routing diagnosed leads back into the intake
    // question flow (e.g. asking skin type after a check-in reply).
    // Use orderBy createdAt desc so the most-recently-created lead takes priority
    // when a user has multiple records with the same chatId.
    const lead = await prisma.lead.findFirst({
      where: { telegramChatId: chatId },
      orderBy: { createdAt: 'desc' },
    })

    console.log(
      `[LeadWebhook] lead lookup | chatId=${chatId} ` +
      `found=${!!lead} leadId=${lead?.id || 'none'} ` +
      `stage=${lead?.telegramStage || 'none'} diagnosisSent=${lead?.diagnosisSent || false}`
    )

    // Always track the latest inbound message on the lead record.
    // This powers the "Last message" line in the CRM during intake
    // (otherwise admin shows "No reply yet" for the entire 6-question flow).
    if (lead) {
      prisma.lead.update({
        where: { id: lead.id },
        data: {
          telegramLastMessage:   text,
          telegramLastMessageAt: new Date(),
        },
      }).catch(err => console.error('[LeadWebhook] message tracking failed:', err.message))
    }

    // ── Adjust My Products: a typed budget answer (only while the budget prompt is open) ──
    if (lead && await handleAdjustText(lead, text, chatId)) return

    // ── Delivery address collection (highest priority after /start) ──────────
    // Fires when lead has just paid and we're waiting for their shipping details.
    if (lead && lead.telegramStage === 'awaiting_delivery_address') {
      await handleDeliveryAddressReply(lead, text, chatId)
      return
    }

    if (lead && isPostDiagnosisLead(lead)) {
      // ── Delivery detail collection (step-by-step pre-payment intake) ──────
      if (DELIVERY_COLLECTION_STAGES.has(lead.telegramStage)) {
        await handleDeliveryCollection(lead, text, chatId)
        return
      }

      // ── AI dermatologist consult in progress ────────────────────────────────
      if (lead.conversationMode === 'deep_consult_active') {
        const upper = text.trim().toUpperCase()

        // 1. Escape hatch — exit consult without closing the lead
        if (CONSULT_ESCAPE_WORDS.has(upper)) {
          await prisma.lead.update({
            where: { id: lead.id },
            data: {
              conversationMode: 'diagnosis_sent',
              currentFlow:      'diagnosis_sent',
              lastUserIntent:   'consult_escaped',
            },
          })
          await sendTelegramToUser(
            chatId,
            'You have exited the consultation. You can type <b>CONSULT</b> to start again or continue with <b>PRODUCT</b>, <b>ACADEMY</b>, or other options.',
            LEAD_BOT_TOKEN
          ).catch(() => {})
          return
        }

        // 2. Timeout — reset stale session on next incoming message
        const lastAt  = lead.telegramLastMessageAt ? new Date(lead.telegramLastMessageAt).getTime() : 0
        const isStale = lastAt > 0 && (Date.now() - lastAt) > CONSULT_TIMEOUT_MS
        if (isStale) {
          await prisma.lead.update({
            where: { id: lead.id },
            data: {
              conversationMode: 'diagnosis_sent',
              currentFlow:      'diagnosis_sent',
              lastUserIntent:   'consult_timeout',
            },
          })
          await sendTelegramToUser(
            chatId,
            'Your consultation session timed out due to inactivity.\n\nType <b>CONSULT</b> to begin a fresh session, or <b>PRODUCT</b> / <b>ACADEMY</b> to continue.',
            LEAD_BOT_TOKEN
          ).catch(() => {})
          return
        }

        // 3. PRODUCT override — always exits consult and starts product flow
        if (upper === 'PRODUCT') {
          await prisma.lead.update({
            where: { id: lead.id },
            data: { conversationMode: 'diagnosis_sent', currentFlow: 'diagnosis_sent' },
          })
          await handleProductRequest(lead, chatId)
          return
        }

        // 4. Route answer to the consult engine
        await handleDeepConsultReply(lead, text, chatId)
        return
      }

      // ── PRODUCT keyword — begin delivery detail collection ────────────────
      if (text.trim().toUpperCase() === 'PRODUCT') {
        await handleProductRequest(lead, chatId)
        return
      }

      // ── HUMAN CONSULT / PRIVATE CONSULT — route to human consult offer ───
      // Does NOT enter the AI diagnostic engine. Sends existing WhatsApp booking link.
      {
        const upper = text.trim().toUpperCase()
        if (upper === 'HUMAN CONSULT' || upper === 'PRIVATE CONSULT') {
          await handleHumanConsultRequest(lead, chatId)
          return
        }
      }

      // ── CONSULT keyword — start AI dermatologist consultation ────────────
      // HUMAN CONSULT / PRIVATE CONSULT (handled above) routes to WhatsApp.
      // Plain CONSULT enters the 9-stage AI diagnostic engine.
      if (text.trim().toUpperCase() === 'CONSULT') {
        await startDeepConsult(lead, chatId)
        return
      }

      await handleBrainReply(lead, text, chatId)
      return
    }

    // ── All other messages → session state machine ───────────────────────────
    console.log(`[LeadWebhook] intake route | chatId=${chatId} leadId=${lead?.id || 'anonymous'}`)
    const reply = await handleTelegramMessage(chatId, text)
    if (reply) {
      // Intake replies are plain text, or { text, replyMarkup } when the question has tap options.
      const out = typeof reply === 'string' ? { text: reply } : reply
      const sendResult = await sendTelegramToUser(chatId, out.text, LEAD_BOT_TOKEN, out.replyMarkup ? { reply_markup: out.replyMarkup } : undefined)
      console.log(
        `[LeadWebhook] intake reply sent | chatId=${chatId} ` +
        `success=${sendResult.success} skipped=${sendResult.skipped || false} ` +
        `error=${sendResult.error ? JSON.stringify(sendResult.error) : 'none'}`
      )
    } else {
      console.log(`[LeadWebhook] intake returned null | chatId=${chatId} (session completed or unknown stage)`)
    }

  } catch (err) {
    console.error('[Lead Webhook] Error processing update:', err.message, err.stack)
  }
}

// Shared by the typed keywords and the post-diagnosis inline buttons (single implementation).
async function handleHumanConsultRequest(lead, chatId) {
  const reply = buildConsultInterestReply(lead)
  await sendTelegramToUser(chatId, reply, LEAD_BOT_TOKEN)
    .catch(err => console.error('[LeadWebhook] human consult offer failed:', err.message))
  await updateConversationState(lead.id, {
    conversationMode:    'consult_active',
    lastUserIntent:      'human_consult_request',
    lastBotIntent:       'human_consult_offer',
    lastMeaningfulBotAt: new Date(),
    consultOfferCount:   { increment: 1 },
  })
}

// Conversation Brain reply + automatic-conversion trigger (what ACADEMY / free text go through).
async function handleBrainReply(lead, text, chatId) {
  const brainIntent = classifyInboundIntent(text)
  console.log(`[LeadWebhook] post-diagnosis route | leadId=${lead.id} intent=${brainIntent}`)
  const reply = await handleInboundReply(lead, text)
  if (reply) {
    const sendResult = await sendTelegramToUser(chatId, reply, LEAD_BOT_TOKEN)
    console.log(`[LeadWebhook] brain reply | leadId=${lead.id} success=${sendResult.success} skipped=${sendResult.skipped}`)
  }

  // Queue automatic conversion offer only for actionable buying signals.
  if (!NO_CONVERSION_INTENTS.has(brainIntent)) {
    const conversionIntent = classifyFollowUpIntent(text)
    maybeTriggerAutomaticConversion(lead, conversionIntent).catch(err =>
      console.error('[ConversionEngine] auto trigger error:', err.message)
    )
  }
}

// ── Post-diagnosis inline buttons ─────────────────────────────────────────────

// Each button replays the equivalent typed keyword through the SAME handlers (dx:<p|c|a>:<leadId>).
const DX_KEYWORD = { p: 'PRODUCT', c: 'HUMAN CONSULT', a: 'ACADEMY' }
// Double-tap guard: in-memory (atomic per process) + recent FlowEventLog row (visible to other instances; check-then-insert, no unique key without a migration).
const recentTaps = new Map()
const TAP_WINDOW_MS = 60 * 1000

async function answerCallback(id, text) {
  if (!LEAD_BOT_TOKEN) return
  await fetch(`https://api.telegram.org/bot${LEAD_BOT_TOKEN}/answerCallbackQuery`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: id, ...(text ? { text } : {}) }),
  }).catch(() => {})
}

async function handleDiagnosisCallback(cb) {
  const [ns, kind, leadId] = String(cb.data || '').split(':')
  const chatId = String(cb.message?.chat?.id || '')
  if (ns !== 'dx' || !DX_KEYWORD[kind] || !leadId || !chatId) return answerCallback(cb.id)

  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  // Owner check + same gate as the keyword route (isPostDiagnosisLead) + Close Lead / Lock Academy respected.
  if (!lead || lead.telegramChatId !== chatId || !isPostDiagnosisLead(lead) || lead.status === 'closed' ||
      (kind === 'a' && lead.currentFlow === 'academy_locked')) {
    return answerCallback(cb.id)
  }
  // Mid-way through delivery details the next text is the answer, exactly as for typed keywords.
  if (DELIVERY_COLLECTION_STAGES.has(lead.telegramStage) || lead.telegramStage === 'awaiting_delivery_address') {
    return answerCallback(cb.id, 'Please finish the delivery details first 🙏')
  }
  // Deep consult in progress: only PRODUCT leaves it (existing override); other keywords belong to the consult.
  const inDeepConsult = lead.conversationMode === 'deep_consult_active'
  if (inDeepConsult && kind !== 'p') return answerCallback(cb.id, 'Finish your consultation or type EXIT first')

  const key = `${lead.id}:${kind}`
  const last = recentTaps.get(key)
  if (last && Date.now() - last < TAP_WINDOW_MS) return answerCallback(cb.id, 'Already sent above 👆')
  recentTaps.set(key, Date.now())
  if (recentTaps.size > 5000) recentTaps.clear()
  const eventType = `dx_button_${kind}`
  const seen = await prisma.flowEventLog.findFirst({ where: { leadId: lead.id, eventType, createdAt: { gte: new Date(Date.now() - TAP_WINDOW_MS) } } }).catch(() => null)
  if (seen) return answerCallback(cb.id, 'Already sent above 👆')
  await prisma.flowEventLog.create({ data: { leadId: lead.id, eventType, reason: 'customer tapped post-diagnosis button' } }).catch(() => {})
  await answerCallback(cb.id)

  const text = DX_KEYWORD[kind]
  console.log(`[LeadWebhook] diagnosis button | leadId=${lead.id} -> ${text}`)
  if (kind === 'p') {
    if (inDeepConsult) await prisma.lead.update({ where: { id: lead.id }, data: { conversationMode: 'diagnosis_sent', currentFlow: 'diagnosis_sent' } })
    return handleProductRequest(lead, chatId)
  }
  if (kind === 'c') return handleHumanConsultRequest(lead, chatId)
  return handleBrainReply(lead, text, chatId)
}

// ── Academy webhook ───────────────────────────────────────────────────────────

/**
 * POST /api/telegram/webhook/academy
 *
 * Receives updates only from the academy bot.
 *   /start academy_<id> → link chatId to an AcademyRegistration
 *   any other text      → route through academy reply handler
 */
async function handleAcademyWebhook(req, res) {
  res.sendStatus(200)

  try {
    const update = req.body
    const message = update?.message

    if (!message || !message.text) return

    const chatId   = String(message.chat.id)
    const username = message.from?.username || null
    const text     = message.text.trim()

    if (text.startsWith('/start')) {
      const payload = text.slice('/start'.length).trim()

      if (payload.startsWith('academy_')) {
        await linkAcademy({ registrationId: payload.slice('academy_'.length), chatId, username, botToken: ACADEMY_BOT_TOKEN })
        return
      }
      // Unrecognised /start on academy bot — ignore silently
      return
    }

    const academy = await prisma.academyRegistration.findFirst({
      where: { telegramChatId: chatId },
    })
    if (academy) {
      await handleAcademyReply({ academy, chatId, text, botToken: ACADEMY_BOT_TOKEN })
    }

  } catch (err) {
    console.error('[Academy Webhook] Error processing update:', err.message)
  }
}

// ── Academy reply handler ─────────────────────────────────────────────────────

/**
 * Routes a message from an AcademyRegistration member.
 *
 * Three-tier routing — strict priority order:
 *
 *   Tier 1 (premium): implementationClient === true
 *     → premium structured intake flow (handlePremiumIntakeReply)
 *     → never touches lesson engine
 *
 *   Tier 2 (enrolled basic member): academyStatus === 'enrolled' | 'graduated'
 *     → academy lesson experience (handleAcademyMemberReply)
 *     → hard gate: must never fall through to public lead/intake flow
 *
 *   Tier 3 (pre-enrollment / not yet paid): everything else
 *     → existing 2-step goal collection (connected → asked_goal → goal_received)
 *     → waits until payment is confirmed, then Tier 2 takes over
 */
async function handleAcademyReply({ academy, chatId, text, botToken }) {
  // ── Tier 0: revoked — block immediately ─────────────────────────────────────
  if (academy.academyStatus === 'revoked') {
    await sendTelegramToUser(chatId,
      `Your MICAHSKIN Academy access has been revoked. Please contact support if you believe this is an error.`,
      botToken
    )
    return
  }

  // ── Tier 1: premium implementation track ────────────────────────────────────
  if (academy.implementationClient === true) {
    await handlePremiumIntakeReply(academy, chatId, text)
    return
  }

  // ── Tier 2: enrolled academy member → lesson experience ────────────────────
  // academyStatus is set to 'enrolled' by processPaidEnrollment (payment confirmed).
  // 'graduated' is set by academyExperienceService once all lessons are complete.
  // Both states are hard-routed to the experience layer — no fallthrough.
  if (academy.academyStatus === 'enrolled' || academy.academyStatus === 'graduated') {
    await handleAcademyMemberReply(academy, chatId, text)
    return
  }

  // ── Tier 3: pre-enrollment — 2-step goal collection ─────────────────────────
  // Member has connected Telegram but payment is not yet confirmed.
  // Collect their goal so the team has context when onboarding fires.
  const stage = academy.telegramStage ?? 'connected'
  let newStage     = academy.telegramStage
  let autoResponse = null

  if (stage === 'connected') {
    autoResponse =
      `That\u2019s great to hear \ud83c\udf93\n\n` +
      `Quick one \u2014 what\u2019s your main goal for joining the Academy?\n\n` +
      `(e.g. building a skincare brand, learning formulation, growing a client base)`
    newStage = 'asked_goal'
  } else if (stage === 'asked_goal') {
    autoResponse =
      `Perfect \u2014 thank you! \ud83d\ude4f\n\n` +
      `Our team will reach out with your first steps. Keep an eye on this chat.`
    newStage = 'goal_received'
  }

  await prisma.academyRegistration.update({
    where: { id: academy.id },
    data: { telegramStage: newStage },
  })

  if (autoResponse) {
    await sendTelegramToUser(chatId, autoResponse, botToken)
  }

  console.log(`[Academy Webhook] Academy reply from reg ${academy.id} — stage=${newStage}`)
}

// ── Link helpers ──────────────────────────────────────────────────────────────

/**
 * Links a Telegram chatId to an existing Lead record and starts the intake flow.
 * Sends a single welcome + first question so the next user reply kicks off
 * the session state machine at ASK_GOAL.
 */
async function linkLead({ leadId, chatId, username, botToken }) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })

  if (!lead) {
    await sendTelegramToUser(
      chatId,
      "Sorry, we couldn\u2019t find your registration. Please contact us directly.",
      botToken
    )
    return
  }

  await prisma.lead.update({
    where: { id: leadId },
    data: {
      telegramChatId:      chatId,
      telegramUsername:    username,
      telegramStarted:     true,
      telegramConnectedAt: new Date(),
      telegramStage:       'connected',
    },
  })

  // Pre-seed session so the user's next message is processed at ASK_GOAL
  await resetIntakeSession(chatId) // archives any in-progress answers before resetting

  const firstName = lead.fullName.split(' ')[0]

  await sendTelegramToUser(
    chatId,
    `Hi ${firstName}! \ud83c\udf3f You\u2019re now connected to <b>MICAHSKIN</b>.\n\n` +
    `We\u2019re gathering a few details so our team can guide you properly.\n\n` +
    goalReply(leadId).text,
    botToken,
    { reply_markup: goalReply(leadId).replyMarkup }
  )

  await sendTelegramMessage(
    `\u2705 <b>Lead connected Telegram</b>\n\n` +
    `<b>Name:</b> ${lead.fullName}\n` +
    `<b>Telegram:</b> ${username ? `@${username}` : chatId}\n` +
    `<b>Chat ID:</b> ${chatId}\n` +
    `<b>Lead ID:</b> ${leadId}\n` +
    `<b>Platform:</b> ${lead.sourcePlatform}` +
    (lead.sourceType ? ` \u00b7 ${lead.sourceType}` : '') + `\n` +
    (lead.skinConcern ? `<b>Concern:</b> ${lead.skinConcern.replace(/_/g, ' ')}` : '')
  ).catch(() => {})

  console.log(`[LeadWebhook] Lead ${leadId} linked | chatId=${chatId} username=${username || 'none'}`)
}

/**
 * Links a Telegram chatId to an AcademyRegistration and sends a confirmation.
 */
async function linkAcademy({ registrationId, chatId, username, botToken }) {
  const registration = await prisma.academyRegistration.findUnique({
    where: { id: registrationId },
  })

  if (!registration) {
    await sendTelegramToUser(
      chatId,
      "Sorry, we couldn\u2019t find your academy registration. Please contact us directly.",
      botToken
    )
    return
  }

  await prisma.academyRegistration.update({
    where: { id: registrationId },
    data: {
      telegramChatId:   chatId,
      telegramUsername: username,
      telegramStarted:  true,
      telegramStage:    'connected',
    },
  })

  const firstName = registration.fullName.split(' ')[0]

  // If payment already confirmed: skip generic welcome, send onboarding instead.
  // processPaidEnrollment re-fetches the registration (which now has the chatId)
  // and handles the full onboarding delivery + CRM state update idempotently.
  if (registration.paymentStatus === 'paid' && registration.onboardingSent === false) {
    processPaidEnrollment(registrationId, registration.academyAmount || 0).catch(err =>
      console.error('[linkAcademy] processPaidEnrollment error:', err.message)
    )
  } else if (registration.paymentStatus !== 'paid') {
    // Not yet paid — send the standard pre-payment welcome
    await sendTelegramToUser(
      chatId,
      `Hi ${firstName}! \ud83c\udf93 You\u2019re now connected to <b>MICAHSKIN Academy</b> on Telegram.\n\n` +
      `Welcome \u2014 once your payment is confirmed, your academy access will be activated here.\n\n` +
      `\u2705 Masterclass modules and training content\n` +
      `\u2705 Step-by-step guidance to build your skincare brand\n` +
      `\u2705 Direct support from the MICAHSKIN team\n\n` +
      `Stay tuned \u2014 feel free to reply with any questions \ud83c\udf93`,
      botToken
    )
  }
  // else: already onboarded (onboardingSent === true) — no message needed

  await sendTelegramMessage(
    `\u2705 <b>Academy registrant connected Telegram</b>\n\n` +
    `<b>Name:</b> ${registration.fullName}\n` +
    `<b>Email:</b> ${registration.email}\n` +
    `<b>Telegram:</b> ${username ? `@${username}` : chatId}\n` +
    `<b>Chat ID:</b> ${chatId}\n` +
    `<b>Registration ID:</b> ${registrationId}\n` +
    `<b>Payment:</b> ${registration.paymentStatus || 'not started'}\n` +
    `<b>Platform:</b> ${registration.sourcePlatform}` +
    (registration.sourceType ? ` \u00b7 ${registration.sourceType}` : '')
  ).catch(() => {})

  console.log(`[Academy Webhook] Academy registration ${registrationId} linked to chatId=${chatId}`)
}

// ── Delivery address collection ───────────────────────────────────────────────

/**
 * Receives the lead's delivery details after payment confirmation.
 * Finds the most recent FulfillmentOrder awaiting an address, saves it,
 * and marks the order ready for packing.
 */
async function handleDeliveryAddressReply(lead, text, chatId) {
  console.log(`[Fulfillment] receiving address | leadId=${lead.id}`)

  const order = await prisma.fulfillmentOrder.findFirst({
    where: { leadId: lead.id, status: 'awaiting_address' },
    orderBy: { createdAt: 'desc' },
  })

  if (!order) {
    console.warn(`[Fulfillment] no awaiting_address order found | leadId=${lead.id}`)
    await prisma.lead.update({
      where: { id: lead.id },
      data: { telegramStage: 'diagnosis_sent' },
    })
    return
  }

  const now = new Date()

  await prisma.fulfillmentOrder.update({
    where: { id: order.id },
    data: {
      deliveryAddress: text,
      status:          'pending_packing',
      customerPhone:   order.customerPhone || lead.phone || null,
    },
  })

  await prisma.lead.update({
    where: { id: lead.id },
    data: { telegramStage: 'diagnosis_sent' },
  })

  console.log(`[Fulfillment] address saved | orderId=${order.id} leadId=${lead.id}`)

  await sendTelegramToUser(
    chatId,
    'Thank you! Your delivery details have been saved.\n\n' +
    'Our team will process your order and reach out once it is ready to ship. 🌿',
    LEAD_BOT_TOKEN
  ).catch(e => console.error('[Fulfillment] address confirmation send failed:', e.message))

  // Admin alert
  await sendTelegramMessage(
    `📦 <b>Delivery address received</b>\n\n` +
    `<b>Name:</b> ${lead.fullName}\n` +
    `<b>Order:</b> ...${order.id.slice(-8)}\n` +
    `<b>Details:</b>\n${text.slice(0, 400)}`
  ).catch(() => {})
}

// ── PRODUCT intent handler ────────────────────────────────────────────────────

/**
 * Entry point when a lead replies PRODUCT after receiving their diagnosis.
 * Starts the 4-step delivery detail collection flow instead of immediately
 * creating and sending the quote — humanises the experience and collects
 * shipping info before payment.
 */
async function handleProductRequest(lead, chatId) {
  console.log(`[ProductQuote] PRODUCT intent → starting delivery collection | leadId=${lead.id}`)

  await prisma.lead.update({
    where: { id: lead.id },
    data: {
      telegramStage:    'collecting_delivery_name',
      conversationMode: 'product_reco_active',
      lastUserIntent:   'product_buying_intent',
    },
  })

  await sendTelegramToUser(
    chatId,
    'Let me prepare your routine and confirm your delivery details first.\n\n' +
    'What is your full name for delivery?',
    LEAD_BOT_TOKEN
  ).catch(e => console.error('[ProductQuote] delivery prompt failed:', e.message))
}

// ── Delivery detail collection (4-step pre-payment flow) ─────────────────────

/**
 * Handles the step-by-step delivery detail collection triggered by PRODUCT.
 * Stages: collecting_delivery_name → phone → city → address
 * After address is saved, auto-generates and sends the product quote + Paystack link.
 */
async function handleDeliveryCollection(lead, text, chatId) {
  const stage = lead.telegramStage
  const now   = new Date()

  if (stage === 'collecting_delivery_name') {
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        deliveryName:          text.trim(),
        telegramStage:         'collecting_delivery_phone',
        telegramLastMessage:   text,
        telegramLastMessageAt: now,
      },
    })
    await sendTelegramToUser(
      chatId,
      'Your phone number? (e.g. +234 801 234 5678)',
      LEAD_BOT_TOKEN
    ).catch(() => {})
    return
  }

  if (stage === 'collecting_delivery_phone') {
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        deliveryPhone:         text.trim(),
        telegramStage:         'collecting_delivery_city',
        telegramLastMessage:   text,
        telegramLastMessageAt: now,
      },
    })
    await sendTelegramToUser(chatId, 'Which city are you in?', LEAD_BOT_TOKEN).catch(() => {})
    return
  }

  if (stage === 'collecting_delivery_city') {
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        deliveryCity:          text.trim(),
        telegramStage:         'collecting_delivery_address',
        telegramLastMessage:   text,
        telegramLastMessageAt: now,
      },
    })
    await sendTelegramToUser(
      chatId,
      'Your full delivery address? (street, area, any landmark)',
      LEAD_BOT_TOKEN
    ).catch(() => {})
    return
  }

  if (stage === 'collecting_delivery_address') {
    // Save final field and return to normal post-diagnosis stage
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        deliveryAddress:       text.trim(),
        telegramStage:         'diagnosis_sent',
        telegramLastMessage:   text,
        telegramLastMessageAt: now,
      },
    })

    console.log(`[ProductQuote] delivery details complete | leadId=${lead.id}`)

    // Tell the lead their details are received and quote is being prepared by the team.
    // We do NOT auto-generate a Paystack link or send a quote here.
    await sendTelegramToUser(
      chatId,
      '✅ Delivery details received.\n\n' +
      'Our skincare team is preparing your product quote.\n' +
      "We'll send the final product list and payment link after review.",
      LEAD_BOT_TOKEN
    ).catch(e => console.error('[ProductQuote] delivery confirmation send failed:', e.message))

    // Re-fetch lead so deliveryAddress is populated for quote draft generation
    const freshLead = await prisma.lead.findUnique({ where: { id: lead.id } })

    try {
      const quote = await generateQuoteForLead(freshLead.id)
      if (!quote) throw new Error('generateQuoteForLead returned null')

      // Draft created — admin must review and send from CRM. Never auto-send.
      console.log(`[ProductQuote] draft_created awaiting_admin_review | leadId=${freshLead.id} quoteId=${quote.id}`)

      await sendTelegramMessage(
        `📋 <b>Product quote ready for review</b>\n\n` +
        `<b>Name:</b> ${freshLead.fullName}\n` +
        `<b>Concern:</b> ${(freshLead.primaryConcern || freshLead.skinConcern || '—').replace(/_/g, ' ')}\n` +
        `<b>City:</b> ${freshLead.deliveryCity || '—'}\n` +
        `<b>Address:</b> ${(freshLead.deliveryAddress || '—').slice(0, 120)}\n` +
        `<b>Quote ID:</b> ...${quote.id.slice(-8)}\n` +
        `<b>Draft Total:</b> ₦${(quote.totalAmount || 0).toLocaleString('en-NG')}\n\n` +
        `⚠️ Review prices in CRM before sending.`
      ).catch(() => {})

    } catch (err) {
      console.error(`[ProductQuote] draft generation failed | leadId=${freshLead.id}:`, err.message)

      await sendTelegramMessage(
        `⚡ <b>Delivery collected — quote generation failed</b>\n\n` +
        `<b>Name:</b> ${freshLead.fullName}\n` +
        `<b>City:</b> ${freshLead.deliveryCity || '—'}\n` +
        `<b>Address:</b> ${(freshLead.deliveryAddress || '—').slice(0, 120)}\n` +
        `<b>Error:</b> ${err.message}\n\n` +
        `Please generate and send the quote manually from the CRM.`
      ).catch(() => {})
    }
  }
}

module.exports = { handleLeadWebhook, handleAcademyWebhook }
