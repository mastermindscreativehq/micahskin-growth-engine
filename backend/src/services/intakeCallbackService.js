'use strict'

/**
 * Inline-button answers for the Telegram skin intake (callback namespace `in:`).
 *
 * Safety rules:
 *  - The callback carries the lead id; it must match the lead linked to the tapping chat, and the
 *    chat must also be the chat the callback message lives in. Anything else is ignored.
 *  - The tap must match the session's CURRENT stage; taps on answered/old questions are rejected
 *    (their keyboard is removed) so a double tap or stale button can never answer twice.
 *  - Taps are serialised per chat in-process (the stage check covers the rest).
 *  - A tap runs through the SAME state machine as a typed answer (handleTelegramMessage).
 *  - The question message is edited in place; only the next question is a new message.
 */

const prisma = require('../lib/prisma')
const { sendTelegramToUser } = require('./telegramService')
const { handleTelegramMessage, getOrCreateSession, updateSession } = require('./telegramSessionService')
const { QUESTIONS, STAGE_BY_CODE, buildKeyboard } = require('./intakeQuestions')

const inFlight = new Set()
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function tg(method, payload) {
  const token = process.env.TELEGRAM_LEAD_BOT_TOKEN
  if (!token) return
  await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }).catch(() => {})
}
const answerCb = (id, text) => tg('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) })
const editMsg = (cb, text, markup) => tg('editMessageText', {
  chat_id: cb.message.chat.id, message_id: cb.message.message_id, text, parse_mode: 'HTML',
  reply_markup: markup || { inline_keyboard: [] },
})

async function sendReply(chatId, reply) {
  if (!reply) return
  const out = typeof reply === 'string' ? { text: reply } : reply
  await sendTelegramToUser(chatId, out.text, process.env.TELEGRAM_LEAD_BOT_TOKEN,
    out.replyMarkup ? { reply_markup: out.replyMarkup } : undefined)
}

async function handleIntakeCallback(cb) {
  const [, code, opt, leadId] = String(cb.data || '').split(':')
  const chatId = String(cb.message?.chat?.id || '')
  if (!chatId || !code || !opt || !leadId) return answerCb(cb.id)

  // Lead binding: the callback's lead must be the one linked to THIS chat (or no lead at all for 'x').
  const linked = await prisma.lead.findFirst({ where: { telegramChatId: chatId }, orderBy: { createdAt: 'desc' } })
  if ((leadId === 'x' ? linked : (!linked || linked.id !== leadId))) return answerCb(cb.id)

  const stage = code === 'd' ? 'ASK_GOAL' : STAGE_BY_CODE[code]
  const q = QUESTIONS[stage]
  if (!q) return answerCb(cb.id)

  if (inFlight.has(chatId)) return answerCb(cb.id)
  inFlight.add(chatId)
  try {
    const session = await getOrCreateSession(chatId)
    if (session.completed || session.stage !== stage) {
      // Already answered / old keyboard: acknowledge, drop its buttons, change nothing.
      await answerCb(cb.id, 'You have already answered this one 👍')
      if (cb.message?.message_id) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } })
      return
    }
    const lid = linked?.id || null

    // Other / Type my answer: no state change, just ask for text (typing always works anyway).
    if (opt === 'o') {
      await answerCb(cb.id)
      return editMsg(cb, `<b>${q.prompt}</b>\n\n✍️ Please type your answer below.`, q.multi ? buildKeyboard(stage, lid, session.data?.goalSel || []) : null)
    }

    if (code === 'g') { // multi-select toggle
      const idx = Number(opt)
      if (!Number.isInteger(idx) || idx < 0 || idx >= q.options.length) return answerCb(cb.id)
      const cur = Array.isArray(session.data?.goalSel) ? session.data.goalSel : []
      const next = cur.includes(idx) ? cur.filter((i) => i !== idx) : [...cur, idx]
      await updateSession(session, { data: { goalSel: next } })
      await answerCb(cb.id)
      return tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: buildKeyboard(stage, lid, next) })
    }

    if (code === 'd') { // multi-select done
      const sel = Array.isArray(session.data?.goalSel) ? session.data.goalSel : []
      if (!sel.length) return answerCb(cb.id, 'Pick at least one, or type your concern 🙂')
      const labels = sel.map((i) => q.options[i]?.label).filter(Boolean)
      await answerCb(cb.id)
      const reply = await handleTelegramMessage(chatId, '', { goalDone: true })
      await editMsg(cb, `✅ <b>${q.label}:</b> ${escapeHtml(labels.join(', '))}`)
      return sendReply(chatId, reply)
    }

    const i = Number(opt)
    if (!Number.isInteger(i) || i < 0 || i >= q.options.length) return answerCb(cb.id)
    const label = q.options[i].label
    await answerCb(cb.id)
    const reply = await handleTelegramMessage(chatId, label)
    await editMsg(cb, `✅ <b>${q.label}:</b> ${escapeHtml(label)}`)
    return sendReply(chatId, reply)
  } finally {
    inFlight.delete(chatId)
  }
}

module.exports = { handleIntakeCallback }
