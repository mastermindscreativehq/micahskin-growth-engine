'use strict'

/**
 * Customer "🛍️ Adjust My Products" flow (Telegram).
 *
 * The customer edits a private DRAFT (TelegramSession row keyed `adj:<leadId>` — the existing session
 * table, no new schema). Nothing here touches an existing quote, catalogue prices, payment links or lead
 * state. "Submit Changes to Admin" creates a NEW pending_review ProductQuote through
 * productQuoteService.createCustomerRevisionQuote; the Super Admin then edits/approves/sends it with
 * the existing quote editor (quote:approve is Super Admin only). Nothing is ever sent automatically.
 *
 * Callback data (<= 64 bytes): aj:o:<quoteId> | aj:v | aj:p:<page> | aj:a:<productId> |
 *   aj:q:<idx>:<u|d>:<ver> | aj:r:<idx>:<ver> | aj:b | aj:s:<ver> | aj:x
 * <ver> is the draft version the customer saw, so taps on a stale panel are re-rendered, not applied.
 */

const prisma = require('../lib/prisma')
const { sendTelegramToUser, sendTelegramMessage } = require('./telegramService')
const { createCustomerRevisionQuote, QuoteEditError, MAX_ITEM_QTY } = require('./productQuoteService')
const { listEligibleProducts, getEligibleProductsByIds } = require('./productEligibilityService')
const { miniAppUrl } = require('./miniAppAuthService')

const NS = 'aj'
const PAGE_SIZE = 5
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000
const BUDGET_PROMPT_TTL_MS = 30 * 60 * 1000
const MIN_BUDGET = 1000
const MAX_BUDGET = 100000000
const BLOCKED_STAGES = new Set([
  'collecting_delivery_name', 'collecting_delivery_phone', 'collecting_delivery_city',
  'collecting_delivery_address', 'awaiting_delivery_address',
])

const sessionKey = (leadId) => `adj:${leadId}`
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const naira = (n) => `₦${Number(n || 0).toLocaleString('en-NG')}`
const botToken = () => process.env.TELEGRAM_LEAD_BOT_TOKEN
const say = (chatId, text, extra) => sendTelegramToUser(chatId, text, botToken(), extra)

function draftTotal(draft) {
  return draft.items.reduce((s, i) => s + i.price * i.qty, 0)
}

function parseBudget(text) {
  const t = String(text || '').toLowerCase().replace(/[₦,\s]|ngn|naira/g, '')
  const m = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(t)
  if (!m) return null
  const n = Math.round(Number(m[1]) * (m[2] === 'k' ? 1000 : m[2] === 'm' ? 1000000 : 1))
  return n >= MIN_BUDGET && n <= MAX_BUDGET ? n : null
}

// ── Draft storage ─────────────────────────────────────────────────────────────

async function loadSession(leadId) {
  return prisma.telegramSession.findUnique({ where: { userId: sessionKey(leadId) } })
}

async function saveDraft(leadId, draft) {
  draft.ver = (draft.ver || 0) + 1
  const row = { stage: 'ADJUST', data: draft, completed: false }
  await prisma.telegramSession.upsert({ where: { userId: sessionKey(leadId) }, update: row, create: { userId: sessionKey(leadId), ...row } })
  return draft
}

async function dropDraft(leadId) {
  await prisma.telegramSession.deleteMany({ where: { userId: sessionKey(leadId) } }).catch(() => {})
}

async function loadActiveDraft(leadId) {
  const s = await loadSession(leadId)
  if (!s || s.stage !== 'ADJUST' || !s.data || !Array.isArray(s.data.items)) return null
  if (Date.now() - (s.data.createdAt || 0) > DRAFT_TTL_MS) { await dropDraft(leadId); return null }
  return s.data
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function panel(draft) {
  const lines = ['🛍️ <b>Adjust My Products</b>', '']
  draft.items.forEach((i, idx) => lines.push(`${idx + 1}. ${esc(i.name)} × ${i.qty} — ${naira(i.price * i.qty)}`))
  lines.push('', `<b>Estimated total: ${naira(draftTotal(draft))}</b>`)
  lines.push(`Preferred budget: ${draft.budget ? naira(draft.budget) : 'not set'}`)
  lines.push('', '<i>Final prices are confirmed by our team. Your changes are only a request until our team approves them.</i>')

  const kb = draft.items.map((i, idx) => [
    { text: `➖ ${idx + 1}`, callback_data: `${NS}:q:${idx}:d:${draft.ver}` },
    { text: `➕ ${idx + 1}`, callback_data: `${NS}:q:${idx}:u:${draft.ver}` },
    { text: `🗑 ${idx + 1}`, callback_data: `${NS}:r:${idx}:${draft.ver}` },
  ])
  kb.push([{ text: '➕ Add a Product', callback_data: `${NS}:p:0` }, { text: '💰 Set Budget', callback_data: `${NS}:b` }])
  kb.push([{ text: '✅ Submit Changes to Admin', callback_data: `${NS}:s:${draft.ver}` }])
  kb.push([{ text: '✖ Cancel', callback_data: `${NS}:x` }])
  return { text: lines.join('\n'), extra: { reply_markup: { inline_keyboard: kb } } }
}

const showPanel = (chatId, draft) => { const p = panel(draft); return say(chatId, p.text, p.extra) }

async function showCatalogue(chatId, draft, page, lead) {
  const inDraft = new Set(draft.items.map(i => i.productId).filter(Boolean))
  // Concern-aware: only products eligible for THIS customer's recorded concerns (never the whole catalogue).
  const { products } = await listEligibleProducts(lead.id, { limit: 50, excludeIds: [...inDraft] })
  const all = products.filter(p => `${NS}:a:${p.id}`.length <= 64)
  const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE))
  const pg = Math.min(Math.max(0, page), pages - 1)
  const slice = all.slice(pg * PAGE_SIZE, pg * PAGE_SIZE + PAGE_SIZE)
  if (!slice.length) return say(chatId, 'No more products matching your skin concerns are available to add right now.', { reply_markup: { inline_keyboard: [[{ text: '⬅️ Back to my list', callback_data: `${NS}:v` }]] } })
  const kb = slice.map(p => [{ text: `➕ ${String(p.name).slice(0, 40)} — ${naira(p.price)}`, callback_data: `${NS}:a:${p.id}` }])
  const nav = []
  if (pg > 0) nav.push({ text: '◀️ Prev', callback_data: `${NS}:p:${pg - 1}` })
  if (pg < pages - 1) nav.push({ text: 'Next ▶️', callback_data: `${NS}:p:${pg + 1}` })
  if (nav.length) kb.push(nav)
  kb.push([{ text: '⬅️ Back to my list', callback_data: `${NS}:v` }])
  return say(chatId, `<b>Add a product</b> (page ${pg + 1}/${pages})\nProducts matched to your recorded skin concerns. Tap one to add it.`, { reply_markup: { inline_keyboard: kb } })
}

// ── Gate ──────────────────────────────────────────────────────────────────────

async function resolveLead(chatId) {
  return prisma.lead.findFirst({ where: { telegramChatId: chatId }, orderBy: { createdAt: 'desc' } })
}

function blockedReason(lead) {
  if (!lead || lead.status === 'closed') return 'unavailable'
  if (BLOCKED_STAGES.has(lead.telegramStage)) return 'Please finish the delivery details first 🙏'
  if (lead.conversationMode === 'deep_consult_active') return 'Finish your consultation or type EXIT first'
  return null
}

async function audit(leadId, eventType, metadata, reason) {
  await prisma.flowEventLog.create({ data: { leadId, eventType, reason, metadata } }).catch(() => {})
}

async function hasPendingReview(leadId) {
  return (await prisma.productQuote.findMany({ where: { leadId, status: 'pending_review' } })).length > 0
}

// ── Callback entry point ──────────────────────────────────────────────────────

/**
 * @param {object} cb Telegram callback_query
 * @param {(id:string, text?:string)=>Promise<any>} answer answers the callback (stops the spinner)
 */
async function handleAdjustCallback(cb, answer) {
  const [, act, a1, a2, a3] = String(cb.data || '').split(':')
  const chatId = String(cb.message?.chat?.id || '')
  if (!chatId) return answer(cb.id)

  const lead = await resolveLead(chatId)
  const block = blockedReason(lead)
  if (block) return answer(cb.id, block === 'unavailable' ? undefined : block)

  if (act === 'o') return openAdjust(cb, answer, lead, chatId, a1)

  const draft = await loadActiveDraft(lead.id)
  if (!draft) return answer(cb.id, 'This request has expired. Tap "🛍️ Adjust My Products" on your quote to start again.')

  switch (act) {
    case 'v': await answer(cb.id); return showPanel(chatId, draft)
    case 'p': await answer(cb.id); return showCatalogue(chatId, draft, Number(a1) || 0, lead)
    case 'a': return addProduct(cb, answer, lead, chatId, draft, a1)
    case 'q': case 'r': return editItem(cb, answer, lead, chatId, draft, act, a1, a2, a3)
    case 'b': {
      draft.awaitingBudget = Date.now()
      await saveDraft(lead.id, draft)
      await answer(cb.id)
      return say(chatId, '💰 What is your preferred budget in Naira? Reply with a number, e.g. <b>25000</b>.\nType <b>SKIP</b> to leave it out or <b>CANCEL</b> to go back.')
    }
    case 's': return submit(cb, answer, lead, chatId, a1)
    case 'x': {
      await dropDraft(lead.id)
      await answer(cb.id, 'Cancelled')
      return say(chatId, 'No problem — your quote is unchanged. 🌿')
    }
    default: return answer(cb.id)
  }
}

async function openAdjust(cb, answer, lead, chatId, quoteId) {
  const quote = quoteId ? await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } }) : null
  if (!quote || quote.leadId !== lead.id || quote.status !== 'sent') return answer(cb.id, 'This quote can no longer be adjusted here.')
  if (quote.paymentStatus === 'paid' || quote.paidAt) return answer(cb.id, 'This order is already paid. Please message our team for any changes.')
  if (await hasPendingReview(lead.id)) return answer(cb.id, 'Our team is already reviewing your changes 🌿')

  // Mini App configured: ONE compact message with a web_app button replaces the callback panel.
  const url = miniAppUrl(quote.id)
  if (url) {
    await answer(cb.id)
    return say(chatId, '🛍️ <b>Adjust My Products</b>\nTap below to edit quantities, remove items, add matching products and set your budget — then submit everything in one go.', {
      reply_markup: { inline_keyboard: [[{ text: '🛍️ Open Product Editor', web_app: { url } }]] },
    })
  }

  let draft = await loadActiveDraft(lead.id)
  if (!draft || draft.baseQuoteId !== quote.id) {
    draft = {
      baseQuoteId: quote.id, ver: 0, budget: null, awaitingBudget: null, createdAt: Date.now(),
      items: quote.items.map(i => ({
        baseItemId: i.id, productId: i.productId || null, name: i.productName,
        qty: i.quantity, price: i.editedPrice != null ? i.editedPrice : i.unitPrice,
      })),
    }
    await audit(lead.id, 'customer_adjust_opened', { baseQuoteId: quote.id }, 'customer opened Adjust My Products')
  }
  await saveDraft(lead.id, draft)
  await answer(cb.id)
  return showPanel(chatId, draft)
}

async function addProduct(cb, answer, lead, chatId, draft, productId) {
  const product = productId ? await prisma.skincareProduct.findUnique({ where: { id: productId } }) : null
  const eligible = productId ? (await getEligibleProductsByIds(lead.id, [productId])).get(productId) : null
  if (!product || !eligible) {
    return answer(cb.id, 'That product is not available for your skin concerns')
  }
  if (draft.items.some(i => i.productId === product.id)) { await answer(cb.id, 'Already in your list'); return showPanel(chatId, draft) }
  if (draft.items.length >= 20) return answer(cb.id, 'Your list is full')
  draft.items.push({ baseItemId: null, productId: product.id, name: product.productName, qty: 1, price: product.price })
  await saveDraft(lead.id, draft)
  await answer(cb.id, 'Added')
  return showPanel(chatId, draft)
}

async function editItem(cb, answer, lead, chatId, draft, act, idxRaw, a2, a3) {
  const dir = act === 'q' ? a2 : null
  const ver = Number(act === 'q' ? a3 : a2)
  const idx = Number(idxRaw)
  if (ver !== draft.ver || !Number.isInteger(idx) || !draft.items[idx]) { await answer(cb.id); return showPanel(chatId, draft) } // stale panel: show the current list
  if (act === 'r') {
    if (draft.items.length === 1) { await answer(cb.id, 'Keep at least one product, or cancel your request'); return showPanel(chatId, draft) }
    draft.items.splice(idx, 1)
  } else {
    const next = draft.items[idx].qty + (dir === 'u' ? 1 : -1)
    draft.items[idx].qty = Math.min(MAX_ITEM_QTY, Math.max(1, next))
  }
  await saveDraft(lead.id, draft)
  await answer(cb.id)
  return showPanel(chatId, draft)
}

async function submit(cb, answer, lead, chatId, verRaw) {
  const key = sessionKey(lead.id)
  // Atomic claim: only one tap (across instances) can move ADJUST -> SUBMITTING.
  const claim = await prisma.telegramSession.updateMany({ where: { userId: key, stage: 'ADJUST' }, data: { stage: 'SUBMITTING' } })
  if (claim.count !== 1) return answer(cb.id, 'Already submitted — our team is reviewing it 🌿')

  const release = () => prisma.telegramSession.updateMany({ where: { userId: key, stage: 'SUBMITTING' }, data: { stage: 'ADJUST' } }).catch(() => {})
  try {
    const session = await loadSession(lead.id)
    const draft = session?.data
    if (!draft || Number(verRaw) !== draft.ver) { await release(); await answer(cb.id, 'Your list changed — please review it again'); return draft ? showPanel(chatId, draft) : null }

    const selections = draft.items.map(i => ({ baseItemId: i.baseItemId || undefined, productId: i.baseItemId ? undefined : i.productId, quantity: i.qty }))
    const newIds = selections.filter(x => x.productId).map(x => x.productId)
    if (newIds.length) {
      const ok = await getEligibleProductsByIds(lead.id, newIds)
      if (newIds.some(id => !ok.has(id))) throw new QuoteEditError('A selected product is not available for your skin concerns', 422)
    }
    await submitRevision({ lead, chatId, baseQuoteId: draft.baseQuoteId, selections, budget: draft.budget, channel: 'telegram_buttons' })
    await answer(cb.id, 'Submitted ✅')
    return null
  } catch (err) {
    await release()
    if (err instanceof QuoteEditError) {
      console.warn(`[ProductAdjust] submit rejected | leadId=${lead.id}: ${err.message}`)
      if (err.status === 409) { await dropDraft(lead.id); return answer(cb.id, 'Our team is already reviewing changes for you 🌿') }
      return answer(cb.id, err.message.slice(0, 180))
    }
    console.error('[ProductAdjust] submit failed:', err.message)
    return answer(cb.id, 'Something went wrong — please try again')
  }
}

/**
 * Single place that turns validated selections into a customer revision: creates the pending_review quote via the
 * existing revision/supersede logic, audits, sends ONE confirmation to the customer and notifies admin.
 * Shared by the legacy button flow and the Telegram Mini App. Never approves or sends a quote.
 */
async function submitRevision({ lead, chatId, baseQuoteId, selections, budget, channel }) {
  const base = await prisma.productQuote.findUnique({ where: { id: baseQuoteId }, include: { items: true } })
  const revision = await createCustomerRevisionQuote({ leadId: lead.id, baseQuoteId, budget, selections })
  await dropDraft(lead.id)

  await audit(lead.id, 'quote_superseded', { quoteId: baseQuoteId, supersededBy: revision.id, paymentStatus: base?.paymentStatus || null }, 'original unpaid quote superseded by customer revision; payment records preserved')
  await audit(lead.id, 'customer_quote_revision_submitted', {
    baseQuoteId, revisionQuoteId: revision.id, budget: budget || null, channel,
    itemCount: revision.items.length, originalTotal: base?.totalAmount ?? null, revisedTotal: revision.totalAmount,
  }, 'customer submitted product adjustments for admin review')

  await say(chatId,
    `✅ <b>Thank you!</b> Your requested changes have been sent to our team for review.\n\nWe'll confirm your updated quote shortly — nothing changes until our team approves it.\n\n⚠️ Please don't pay using your previous payment link while your changes are being reviewed; we'll send you a fresh one with your updated quote. 🌿`)
  sendTelegramMessage(
    `🛍️ <b>Customer product adjustment request</b>\n\n` +
    `<b>Lead:</b> ${esc(lead.fullName)}\n` +
    `<b>Original quote:</b> ...${String(baseQuoteId).slice(-8)} (${naira(base?.totalAmount)})\n` +
    `<b>Revised request:</b> ...${String(revision.id).slice(-8)} (${naira(revision.totalAmount)})\n` +
    `<b>Preferred budget:</b> ${budget ? naira(budget) : 'not specified'}\n\n` +
    `Review in CRM → Product Quote (Super Admin approval required).`
  ).catch(() => {})
  return revision
}

// ── Budget text capture ───────────────────────────────────────────────────────

/** Returns true when the text was consumed as an answer to the budget prompt. */
async function handleAdjustText(lead, text, chatId) {
  try { return await consumeBudgetText(lead, text, chatId) } catch (err) {
    console.error('[ProductAdjust] budget text handling failed:', err.message)
    return false
  }
}

async function consumeBudgetText(lead, text, chatId) {
  if (blockedReason(lead)) return false
  const draft = await loadActiveDraft(lead.id)
  if (!draft || !draft.awaitingBudget) return false
  if (Date.now() - draft.awaitingBudget > BUDGET_PROMPT_TTL_MS) { draft.awaitingBudget = null; await saveDraft(lead.id, draft); return false }

  const upper = String(text).trim().toUpperCase()
  if (upper === 'SKIP' || upper === 'CANCEL' || upper === 'BACK') {
    draft.awaitingBudget = null
    if (upper === 'SKIP') draft.budget = null
    await saveDraft(lead.id, draft)
    await showPanel(chatId, draft)
    return true
  }
  const budget = parseBudget(text)
  if (!budget) {
    await say(chatId, `Please send your budget as a number between ${naira(MIN_BUDGET)} and ${naira(MAX_BUDGET)}, e.g. <b>25000</b> — or type <b>SKIP</b>.`)
    return true
  }
  draft.budget = budget
  draft.awaitingBudget = null
  await saveDraft(lead.id, draft)
  await showPanel(chatId, draft)
  return true
}

module.exports = { handleAdjustCallback, handleAdjustText, parseBudget, NS, submitRevision, resolveLead, blockedReason, hasPendingReview, MIN_BUDGET, MAX_BUDGET }
