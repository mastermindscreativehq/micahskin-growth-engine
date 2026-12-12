'use strict'

/**
 * Backend for the Telegram Mini App "Adjust My Products" editor.
 * All edits live in the Mini App; the backend only (1) serves the quote + concern-eligible products and
 * (2) accepts ONE submission, re-validating everything server-side:
 *   lead <- Telegram user, quote ownership/state, every added product vs the customer's eligible set,
 *   quantities, budget, and prices (always recomputed from the database — client prices are ignored).
 * The submission goes through the existing revision/supersede logic (submitRevision ->
 * createCustomerRevisionQuote): a NEW pending_review quote; Super Admin approval stays mandatory.
 */

const prisma = require('../lib/prisma')
const { QuoteEditError, MAX_ITEM_QTY } = require('./productQuoteService')
const { listEligibleProducts, getEligibleProductsByIds } = require('./productEligibilityService')
const { submitRevision, blockedReason, hasPendingReview, parseBudget, MIN_BUDGET, MAX_BUDGET } = require('./productAdjustmentService')

const MAX_ITEMS = 20

const unitPrice = (i) => (i.editedPrice != null ? i.editedPrice : i.unitPrice)

async function loadOwnedQuote(lead, quoteId) {
  const block = blockedReason(lead)
  if (block) throw new QuoteEditError(block === 'unavailable' ? 'Not available' : block, 403)
  const quote = typeof quoteId === 'string' && quoteId ? await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } }) : null
  // Same response for "missing" and "someone else's" so quote ids cannot be probed.
  if (!quote || quote.leadId !== lead.id) throw new QuoteEditError('Quote not found', 404)
  return quote
}

function adjustability(quote) {
  if (quote.paymentStatus === 'paid' || quote.paidAt) return 'This order is already paid. Please message our team for any changes.'
  if (quote.status !== 'sent') return quote.status === 'superseded' || quote.status === 'pending_review'
    ? 'Our team is already reviewing your changes 🌿' : 'This quote can no longer be adjusted here.'
  return null
}

async function getAdjustState(lead, quoteId) {
  const quote = await loadOwnedQuote(lead, quoteId)
  let blocked = adjustability(quote)
  if (!blocked && await hasPendingReview(lead.id)) blocked = 'Our team is already reviewing your changes 🌿'
  const ids = quote.items.map((i) => i.productId).filter(Boolean)
  const imgs = ids.length ? await prisma.skincareProduct.findMany({ where: { id: { in: ids } } }) : []
  const imageBy = new Map(imgs.map((p) => [p.id, p.imageUrl || null]))
  const elig = await listEligibleProducts(lead.id, { limit: 1 })
  return {
    quoteId: quote.id,
    currency: quote.currency || 'NGN',
    canAdjust: !blocked,
    blockedReason: blocked,
    limits: { maxQuantity: MAX_ITEM_QTY, maxItems: MAX_ITEMS, minBudget: MIN_BUDGET, maxBudget: MAX_BUDGET },
    concerns: elig.concerns,
    addProductsUnavailableReason: elig.reason,
    items: quote.items.map((i) => ({
      baseItemId: i.id, productId: i.productId || null, name: i.productName,
      imageUrl: i.productId ? imageBy.get(i.productId) || null : null,
      unitPrice: unitPrice(i), quantity: i.quantity,
    })),
  }
}

async function getEligibleCatalogue(lead, quoteId, query) {
  const quote = await loadOwnedQuote(lead, quoteId)
  const exclude = quote.items.map((i) => i.productId).filter(Boolean)
  return listEligibleProducts(lead.id, {
    cursor: typeof query.cursor === 'string' ? query.cursor.slice(0, 64) : null,
    limit: query.limit, search: query.q, category: query.category, excludeIds: exclude,
  })
}

/** Strict shape validation of the untrusted body. Returns clean selections + budget. */
function parseSubmission(body) {
  const items = body && body.items
  if (!Array.isArray(items) || items.length === 0) throw new QuoteEditError('Keep at least one product, or close the editor to leave your quote unchanged.')
  if (items.length > MAX_ITEMS) throw new QuoteEditError('Too many products selected')
  const selections = items.map((it) => {
    const qty = Number(it && it.quantity)
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_ITEM_QTY) throw new QuoteEditError(`Quantity must be between 1 and ${MAX_ITEM_QTY}`)
    const baseItemId = typeof it.baseItemId === 'string' && it.baseItemId ? it.baseItemId : undefined
    const productId = typeof it.productId === 'string' && it.productId ? it.productId : undefined
    if (!baseItemId && !productId) throw new QuoteEditError('Invalid product selection')
    return baseItemId ? { baseItemId, quantity: qty } : { productId, quantity: qty }
  })
  let budget = null
  if (body.budget !== null && body.budget !== undefined && body.budget !== '') {
    budget = typeof body.budget === 'number' ? Math.round(body.budget) : parseBudget(body.budget)
    if (!Number.isFinite(budget) || budget < MIN_BUDGET || budget > MAX_BUDGET) {
      throw new QuoteEditError(`Budget must be between ₦${MIN_BUDGET.toLocaleString('en-NG')} and ₦${MAX_BUDGET.toLocaleString('en-NG')}`)
    }
  }
  return { selections, budget }
}

async function submitAdjustment(lead, quoteId, body) {
  const quote = await loadOwnedQuote(lead, quoteId)
  const blocked = adjustability(quote)
  if (blocked) throw new QuoteEditError(blocked, 409)
  const { selections, budget } = parseSubmission(body)

  // A "new" product that is already on the quote must be edited via its quote item, never re-added.
  const onQuote = new Set(quote.items.map((i) => i.productId).filter(Boolean))
  const added = selections.filter((s) => s.productId)
  if (added.some((s) => onQuote.has(s.productId))) throw new QuoteEditError('Invalid product selection')

  const eligible = await getEligibleProductsByIds(lead.id, added.map((s) => s.productId))
  if (added.some((s) => !eligible.has(s.productId))) throw new QuoteEditError('A selected product is not available for your skin concerns', 422)

  const revision = await submitRevision({ lead, chatId: String(lead.telegramChatId), baseQuoteId: quote.id, selections, budget, channel: 'telegram_mini_app' })
  return { revisionId: revision.id, estimatedTotal: revision.totalAmount, currency: revision.currency || 'NGN' }
}

module.exports = { getAdjustState, getEligibleCatalogue, submitAdjustment, parseSubmission }
