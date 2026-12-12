'use strict'

const { miniAppUrl } = require('./miniAppAuthService')

const https  = require('https')
const crypto = require('crypto')
const prisma = require('../lib/prisma')
const { matchProductsForLeadId } = require('./productMatchService')
const { sendTelegramToUser, sendTelegramMessage } = require('./telegramService')

const LEAD_BOT_TOKEN = process.env.TELEGRAM_LEAD_BOT_TOKEN
const WHATSAPP_LINK  = process.env.WHATSAPP_LINK || 'https://wa.me/+2348140468759'

// ── Paystack helper ────────────────────────────────────────────────────────────

function paystackPost(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const options = {
      hostname: 'api.paystack.co',
      port: 443,
      path,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }
    const req = https.request(options, (res) => {
      let raw = ''
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(raw)) } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

// ── Generate Paystack payment link for a quote ────────────────────────────────

/**
 * Initialises a fresh Paystack transaction for the quote.
 * Always generates a unique reference — never reuses an old authorization_url.
 * Saves the reference and checkout URL back to the ProductQuote row.
 * Returns the authorization_url or null on failure.
 */
async function generatePaymentLink(lead, quote) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY
  if (!secretKey) {
    console.warn('[QuoteService] PAYSTACK_SECRET_KEY not set — skipping payment link')
    return null
  }
  if (!lead.email) {
    console.warn(`[QuoteService] Lead ${lead.id} has no email — skipping Paystack link`)
    return null
  }
  if (!quote.totalAmount || quote.totalAmount <= 0) {
    console.warn(`[QuoteService] Quote ${quote.id} total is 0 — skipping Paystack link`)
    return null
  }

  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173'
  const callbackUrl = `${frontendUrl}/?productQuote=${quote.id}`
  // Always generate a unique reference so old auth URLs are never reused
  const reference = `msk_${quote.id.slice(-8)}_${crypto.randomBytes(4).toString('hex')}`
  const amountKobo = Math.round(quote.totalAmount * 100)

  console.log(`[QuoteService] Paystack init | quoteId=${quote.id} leadId=${lead.id} amount=₦${quote.totalAmount} (${amountKobo} kobo) reference=${reference}`)

  try {
    const res = await paystackPost('/transaction/initialize', {
      email:        lead.email,
      amount:       amountKobo,
      reference,
      metadata: {
        leadId:   lead.id,
        quoteId:  quote.id,
        type:     'product_quote',
        fullName: lead.fullName,
      },
      callback_url: callbackUrl,
    })

    console.log(`[QuoteService] Paystack response | quoteId=${quote.id} status=${res.status} message=${res.message || 'n/a'}`)

    if (res.status && res.data?.authorization_url) {
      const authUrl = res.data.authorization_url
      const ref     = res.data.reference || reference

      // Persist reference + checkout URL so admin can inspect and we never reuse stale links
      await prisma.productQuote.update({
        where: { id: quote.id },
        data:  { paymentReference: ref, checkoutUrl: authUrl },
      }).catch(e => console.error(`[QuoteService] failed to save checkout URL | quoteId=${quote.id}:`, e.message))

      console.log(`[QuoteService] Paystack link generated | quoteId=${quote.id} reference=${ref} url=${authUrl}`)
      return authUrl
    }

    console.error(`[QuoteService] Paystack init failed | quoteId=${quote.id} response=${JSON.stringify(res)}`)
    return null
  } catch (err) {
    console.error(`[QuoteService] Paystack error | quoteId=${quote.id}:`, err.message)
    return null
  }
}

// ── Build the unified Telegram message ────────────────────────────────────────

function buildDiagnosisAndQuoteMessage(lead, quote, paymentLink) {
  const firstName = (lead.fullName || 'there').split(' ')[0]

  const lines = []

  lines.push(`Hi ${firstName} 🌿`)
  lines.push('')
  lines.push("Here's your product quote from our team:")


  if (quote.items && quote.items.length > 0) {
    lines.push('')
    lines.push('<b>Your Product List:</b>')
    for (const item of quote.items) {
      const price = item.editedPrice != null ? item.editedPrice : item.unitPrice
      const step  = item.routineStep ? ` (${item.routineStep})` : ''
      const qty   = item.quantity > 1 ? ` × ${item.quantity}` : ''
      const priceStr = price > 0 ? ` — ₦${price.toLocaleString('en-NG')}` : ''
      lines.push(`• ${item.productName}${step}${qty}${priceStr}`)
    }

    lines.push('')
    lines.push(`<b>Total: ₦${quote.totalAmount.toLocaleString('en-NG')}</b>`)
  }

  if (paymentLink) {
    lines.push('')
    lines.push('Ready to get started? Pay securely here:')
    lines.push(`👉 ${paymentLink}`)
  } else {
    lines.push('')
    lines.push('To place your order, message us directly:')
    lines.push(`👉 ${WHATSAPP_LINK}`)
  }

  lines.push('')
  lines.push('Reply:')
  lines.push('- <b>PRODUCT</b> for product questions')
  lines.push('- <b>CONSULT</b> for private consultation')
  lines.push('- <b>ACADEMY</b> to learn about the academy')

  return lines.join('\n')
}

// ── Core functions ─────────────────────────────────────────────────────────────

async function generateQuoteForLead(leadId, matchResult) {
  const match = matchResult || await matchProductsForLeadId(leadId)
  if (!match) throw new Error(`Lead ${leadId} not found`)

  const allProducts = [...match.morning, ...match.night, ...match.addons]
  const seen  = new Set()
  const items = []

  for (const p of allProducts) {
    if (seen.has(p.id)) continue
    seen.add(p.id)
    const unitPrice = p.price || 0
    items.push({
      productId:   p.id,
      productName: p.productName,
      routineStep: p.category,
      quantity:    1,
      unitPrice,
      editedPrice: null,
      subtotal:    unitPrice,
      notes:       p.description ? p.description.slice(0, 100) : null,
    })
  }

  const totalAmount = items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)

  const quote = await prisma.productQuote.create({
    data: {
      leadId,
      status:      'pending_review',
      totalAmount,
      currency:    'NGN',
      items: { create: items },
    },
    include: { items: true },
  })

  await prisma.lead.update({
    where: { id: leadId },
    data:  { quoteStatus: 'pending_review' },
  })

  console.log(`[ProductQuote] draft_created awaiting_admin_review | quoteId=${quote.id} leadId=${leadId} items=${items.length} total=₦${totalAmount}`)
  return quote
}

async function recomputeQuoteTotal(quoteId) {
  const items = await prisma.productQuoteItem.findMany({ where: { quoteId } })
  const totalAmount = items.reduce((sum, i) => {
    const price = i.editedPrice != null ? i.editedPrice : i.unitPrice
    return sum + price * i.quantity
  }, 0)
  return prisma.productQuote.update({
    where: { id: quoteId },
    data:  { totalAmount, updatedAt: new Date() },
  })
}

async function updateQuoteItem(quoteId, itemId, fields) {
  if (fields.quantity != null) {
    const q = Number(fields.quantity)
    if (!Number.isInteger(q) || q < 1) throw new Error('Quantity must be a whole number of at least 1')
  }
  if (fields.editedPrice != null) {
    const p = Number(fields.editedPrice)
    if (!Number.isFinite(p) || p < 0) throw new Error('Price must be a number of at least 0')
  }

  // Edits only while pending review, so approved prices can't change behind the approval.
  const quote = await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
  if (!quote) throw new QuoteEditError('Quote not found', 404)
  if (quote.status !== 'pending_review') {
    throw new QuoteEditError(`Quote is ${quote.status} and can no longer be edited — only quotes pending review can be changed`, 409)
  }
  if (!quote.items.some(i => i.id === itemId)) throw new QuoteEditError('Item not found on this quote', 404)

  const updated = await prisma.productQuoteItem.update({
    where: { id: itemId },
    data: {
      ...(fields.editedPrice != null ? { editedPrice: Number(fields.editedPrice) } : {}),
      ...(fields.quantity    != null ? { quantity:    Number(fields.quantity) }     : {}),
      ...(fields.notes !== undefined ? { notes: fields.notes }                      : {}),
    },
  })

  const effectivePrice = updated.editedPrice != null ? updated.editedPrice : updated.unitPrice
  await prisma.productQuoteItem.update({
    where: { id: itemId },
    data:  { subtotal: effectivePrice * updated.quantity },
  })

  await recomputeQuoteTotal(quoteId)

  // A price edit changes this quote item only; the catalogue price is never modified here.
  console.log(`[ProductQuote] item_updated | quoteId=${quoteId} itemId=${itemId}`)
  return updated
}

// ── Admin quote editing: add / remove products ────────────────────────────────

class QuoteEditError extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

// Products may only be added/removed while the quote awaits admin review, so an
// approved/sent quote can never change without going back through approval.
async function loadEditableQuote(quoteId) {
  const quote = await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
  if (!quote) throw new QuoteEditError('Quote not found', 404)
  if (quote.status !== 'pending_review') {
    throw new QuoteEditError(`Quote is ${quote.status} and can no longer be edited — only quotes pending review can be changed`, 409)
  }
  return quote
}

/**
 * Adds a product from the EXISTING catalogue (SkincareProduct) to a pending-review quote.
 * Catalogue name/category/price are copied the same way generateQuoteForLead does.
 */
async function addQuoteItem(quoteId, productId, quantity = 1) {
  const qty = Number(quantity)
  if (!Number.isInteger(qty) || qty < 1) throw new QuoteEditError('Quantity must be a whole number of at least 1')
  if (!productId) throw new QuoteEditError('productId is required')

  const quote = await loadEditableQuote(quoteId)
  if (quote.items.some(i => i.productId === productId)) {
    throw new QuoteEditError('This product is already in the quote — adjust its quantity instead', 409)
  }

  const product = await prisma.skincareProduct.findUnique({ where: { id: productId } })
  if (!product || product.isActive === false || (product.reviewStatus && product.reviewStatus !== 'approved')) {
    throw new QuoteEditError('Product not found in the active catalogue', 404)
  }

  const unitPrice = product.price || 0
  const item = await prisma.productQuoteItem.create({
    data: {
      quoteId,
      productId:   product.id,
      productName: product.productName,
      routineStep: product.category,
      quantity:    qty,
      unitPrice,
      editedPrice: null,
      subtotal:    unitPrice * qty,
      notes:       product.description ? product.description.slice(0, 100) : null,
    },
  })
  await recomputeQuoteTotal(quoteId)
  console.log(`[ProductQuote] item_added | quoteId=${quoteId} productId=${productId} qty=${qty}`)
  return item
}

async function removeQuoteItem(quoteId, itemId) {
  const quote = await loadEditableQuote(quoteId)
  if (!quote.items.some(i => i.id === itemId)) throw new QuoteEditError('Item not found on this quote', 404)
  await prisma.productQuoteItem.delete({ where: { id: itemId } })
  await recomputeQuoteTotal(quoteId)
  console.log(`[ProductQuote] item_removed | quoteId=${quoteId} itemId=${itemId}`)
}

// A quote must have at least one item and a positive total to be approved or sent.
function assertQuoteValid(quote) {
  const items = quote.items || []
  if (items.length === 0) throw new QuoteEditError('Quote is empty — add at least one product before approving')
  const total = items.reduce((s, i) => s + (i.editedPrice != null ? i.editedPrice : i.unitPrice) * i.quantity, 0)
  if (!(total > 0)) throw new QuoteEditError('Quote total must be greater than ₦0 — set a price for each product')
}

// update() guarded by the expected current status (Prisma raises P2025 when the row no longer matches).
async function updateIfStatus(quoteId, expectedStatus, data) {
  try {
    return await prisma.productQuote.update({ where: { id: quoteId, status: expectedStatus }, data, include: { items: true } })
  } catch (err) {
    if (err && (err.code === 'P2025' || /not found/i.test(err.message))) throw new QuoteEditError('Quote status changed while processing — refresh and try again', 409)
    throw err
  }
}

async function approveQuote(quoteId, reviewedBy) {
  const existing = await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
  if (!existing) throw new QuoteEditError('Quote not found', 404)
  if (existing.status !== 'pending_review') {
    throw new QuoteEditError(`Quote is ${existing.status} — only quotes pending review can be approved`, 409)
  }
  assertQuoteValid(existing)
  // Conditional on the status read above, so a concurrent restore/cancel cannot be overwritten.
  const quote = await updateIfStatus(quoteId, 'pending_review', {
    status:     'approved',
    reviewedBy: reviewedBy || 'admin',
    reviewedAt: new Date(),
  })

  await prisma.lead.update({
    where: { id: quote.leadId },
    data:  { quoteStatus: 'approved' },
  })

  console.log(`[QuoteService] Quote approved | quoteId=${quoteId} by=${reviewedBy}`)
  return quote
}

async function markQuoteSent(quoteId) {
  const existing = await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
  if (!existing) throw new QuoteEditError('Quote not found', 404)
  // Never mark as sent unless Super Admin approval happened first.
  if (existing.status !== 'approved' || !existing.reviewedAt) {
    throw new QuoteEditError('Quote must be approved by admin before it can be marked as sent', 403)
  }
  assertQuoteValid(existing)
  const quote = await updateIfStatus(quoteId, 'approved', { status: 'sent', sentAt: new Date() })

  await prisma.lead.update({
    where: { id: quote.leadId },
    data:  { quoteStatus: 'sent', productQuoteSentAt: new Date() },
  })

  return quote
}

// ── Customer-requested revisions ──────────────────────────────────────────────
//
// A customer adjustment (Telegram "Adjust My Products") NEVER edits an existing quote.
// It creates a NEW pending_review ProductQuote that the Super Admin reviews/edits/approves/sends
// through the normal quote editor. The link to the original quote and the customer's preferred
// budget live in `notes` (no schema change): "[customer-revision of:<quoteId> budget:<naira|none>] ...".

const REVISION_MARKER = /^\[customer-revision of:([^\s\]]+) budget:(\d+|none)\]/
const MAX_ITEM_QTY = 10

function parseRevisionNotes(notes) {
  const m = REVISION_MARKER.exec(String(notes || ''))
  if (!m) return null
  return { baseQuoteId: m[1], budget: m[2] === 'none' ? null : Number(m[2]) }
}

function isOpenRevisionFor(quote) {
  return quote.status === 'pending_review'
}

/**
 * Creates the pending-review revision from a customer's selection.
 * Only the selection (which items, quantities) and budget come from the customer. Names, prices and
 * categories are ALWAYS re-read server-side: from the original quote item (admin-approved snapshot)
 * or from the active catalogue. Lead state, the original quote and its payments are not touched.
 *
 * @param {{leadId:string, baseQuoteId:string, selections:Array<{baseItemId?:string, productId?:string, quantity:number}>, budget?:number|null}} args
 */
async function createCustomerRevisionQuote({ leadId, baseQuoteId, selections, budget }) {
  const base = await prisma.productQuote.findUnique({ where: { id: baseQuoteId }, include: { items: true } })
  if (!base || base.leadId !== leadId) throw new QuoteEditError('Original quote not found', 404)
  if (base.status !== 'sent') throw new QuoteEditError('Only a quote that has been sent can be adjusted', 409)
  if (base.paymentStatus === 'paid' || base.paidAt) throw new QuoteEditError('This quote has already been paid for', 409)

  // One open request at a time: any quote already awaiting admin review blocks a new revision.
  const open = (await prisma.productQuote.findMany({ where: { leadId, status: 'pending_review' } })).filter(isOpenRevisionFor)
  if (open.length > 0) throw new QuoteEditError('Changes for this customer are already awaiting admin review', 409)

  if (!Array.isArray(selections) || selections.length === 0) throw new QuoteEditError('Select at least one product')
  const budgetValue = budget != null && Number.isFinite(Number(budget)) && Number(budget) > 0 ? Math.round(Number(budget)) : null

  const seenProducts = new Set()
  const seenBase = new Set()
  const items = []
  for (const sel of selections) {
    const qty = Number(sel.quantity)
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_ITEM_QTY) throw new QuoteEditError(`Quantity must be between 1 and ${MAX_ITEM_QTY}`)
    if (sel.baseItemId) {
      const orig = base.items.find(i => i.id === sel.baseItemId)
      if (!orig) throw new QuoteEditError('Item not found on the original quote', 404)
      if (seenBase.has(orig.id)) throw new QuoteEditError('Duplicate item in selection')
      seenBase.add(orig.id)
      if (orig.productId) seenProducts.add(orig.productId)
      const price = orig.editedPrice != null ? orig.editedPrice : orig.unitPrice
      items.push({
        productId: orig.productId, productName: orig.productName, routineStep: orig.routineStep,
        quantity: qty, unitPrice: orig.unitPrice, editedPrice: orig.editedPrice, subtotal: price * qty, notes: orig.notes,
      })
    } else {
      if (!sel.productId || seenProducts.has(sel.productId)) throw new QuoteEditError('Duplicate or missing product in selection')
      seenProducts.add(sel.productId)
      const product = await prisma.skincareProduct.findUnique({ where: { id: sel.productId } })
      if (!product || product.isActive === false || (product.reviewStatus && product.reviewStatus !== 'approved') || !(product.price > 0)) {
        throw new QuoteEditError('A selected product is no longer available', 404)
      }
      items.push({
        productId: product.id, productName: product.productName, routineStep: product.category,
        quantity: qty, unitPrice: product.price, editedPrice: null, subtotal: product.price * qty,
        notes: product.description ? product.description.slice(0, 100) : null,
      })
    }
  }

  const totalAmount = items.reduce((s, i) => s + (i.editedPrice != null ? i.editedPrice : i.unitPrice) * i.quantity, 0)

  // Payment protection: the moment a revision exists, the original UNPAID quote stops being payable.
  // Atomic claim — it only succeeds while the quote is still sent and unpaid, so a completed payment
  // is never touched, and payment records / checkoutUrl / paymentReference are left exactly as they are.
  // Paystack has no API to cancel an initialised transaction, so the old link cannot be killed at the
  // provider; instead the webhook treats a charge on a superseded quote as "held" (see paystackController).
  const claim = await prisma.productQuote.updateMany({
    where: { id: base.id, status: 'sent', paymentStatus: { not: 'paid' }, paidAt: null },
    data:  { status: 'superseded' },
  })
  if (claim.count !== 1) throw new QuoteEditError('This quote can no longer be adjusted (already paid or changed)', 409)

  const budgetNote = budgetValue ? `₦${budgetValue.toLocaleString('en-NG')}` : 'not specified'
  let revision
  try {
    revision = await prisma.productQuote.create({
      data: {
        leadId,
        status:      'pending_review',
        totalAmount,
        currency:    base.currency || 'NGN',
        notes:       `[customer-revision of:${base.id} budget:${budgetValue || 'none'}] Customer requested changes via Telegram. Preferred budget: ${budgetNote}.`,
        items:       { create: items },
      },
      include: { items: true },
    })
  } catch (err) {
    // Creating the revision failed: put the original back so the customer is not left with a dead quote.
    await prisma.productQuote.updateMany({ where: { id: base.id, status: 'superseded' }, data: { status: 'sent' } }).catch(() => {})
    throw err
  }
  console.log(`[ProductQuote] customer_revision_created awaiting_admin_review | quoteId=${revision.id} baseQuoteId=${base.id} leadId=${leadId} items=${items.length} total=₦${totalAmount}`)
  return revision
}

/**
 * Super Admin: cancel a customer-requested revision that has not been sent or paid, and put the
 * original (superseded) quote back to 'sent' so its existing payment link is payable again.
 * Products, amounts, link/reference and payment history of the original are not modified — only status.
 * Two atomic status claims make repeated/concurrent requests safe: only one caller can move the
 * revision to 'cancelled', and the original only returns from 'superseded' while it is still unpaid.
 */
async function restoreOriginalQuote(revisionId, actor = 'admin') {
  const rev = await prisma.productQuote.findUnique({ where: { id: revisionId } })
  if (!rev) throw new QuoteEditError('Quote not found', 404)
  const info = parseRevisionNotes(rev.notes)
  if (!info) throw new QuoteEditError('This quote is not a customer-requested revision', 409)
  if (rev.status === 'cancelled') throw new QuoteEditError('This revision has already been cancelled — the original was restored', 409)
  if (rev.status === 'sent' || rev.sentAt) throw new QuoteEditError('This revision has already been sent to the customer and cannot be cancelled here', 409)
  if (rev.status === 'paid' || rev.paymentStatus === 'paid' || rev.paidAt) throw new QuoteEditError('This revision has already been paid', 409)
  if (rev.status !== 'pending_review' && rev.status !== 'approved') throw new QuoteEditError(`Revision is ${rev.status} and cannot be cancelled`, 409)

  const base = await prisma.productQuote.findUnique({ where: { id: info.baseQuoteId } })
  if (!base || base.leadId !== rev.leadId) throw new QuoteEditError('Original quote not found', 404)
  if (base.status === 'sent') throw new QuoteEditError('The original quote is already active', 409)
  if (base.status !== 'superseded') throw new QuoteEditError(`Original quote is ${base.status} and cannot be restored`, 409)
  if (base.paymentStatus === 'paid' || base.paidAt) throw new QuoteEditError('The original quote has already been paid', 409)
  const held = await prisma.paymentTransaction.findFirst({ where: { quoteId: base.id, status: 'held_superseded' } })
  if (held) throw new QuoteEditError('A payment was received on the original quote while it was superseded — reconcile that payment before restoring', 409)

  const prior = rev.status
  const cancel = await prisma.productQuote.updateMany({
    where: { id: rev.id, status: prior, sentAt: null, paidAt: null },
    data:  { status: 'cancelled' },
  })
  if (cancel.count !== 1) throw new QuoteEditError('This revision was changed or already handled — refresh and try again', 409)

  const restore = await prisma.productQuote.updateMany({
    where: { id: base.id, status: 'superseded', paymentStatus: { not: 'paid' }, paidAt: null },
    data:  { status: 'sent' },
  })
  if (restore.count !== 1) {
    await prisma.productQuote.updateMany({ where: { id: rev.id, status: 'cancelled' }, data: { status: prior } }).catch(() => {})
    throw new QuoteEditError('The original quote could not be restored (it changed or was paid) — nothing was changed', 409)
  }

  await prisma.flowEventLog.create({
    data: {
      leadId: rev.leadId, eventType: 'quote_original_restored', fromFlow: null, toFlow: null,
      reason: `Super Admin cancelled customer revision and restored the original quote (${actor})`,
      metadata: { originalQuoteId: base.id, cancelledRevisionId: rev.id, revisionStatusBefore: prior, actor },
    },
  }).catch(() => {})
  console.log(`[ProductQuote] original_restored | originalQuoteId=${base.id} cancelledRevisionId=${rev.id} by=${actor}`)
  return { originalQuoteId: base.id, cancelledRevisionId: rev.id }
}

async function getQuotesForLead(leadId) {
  return prisma.productQuote.findMany({
    where:   { leadId },
    include: { items: true },
    orderBy: { createdAt: 'desc' },
  })
}

async function getLatestActiveQuote(leadId) {
  return prisma.productQuote.findFirst({
    where:   { leadId, status: { notIn: ['cancelled', 'superseded'] } },
    include: { items: true },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * Send unified Diagnosis + Quote message to lead via Telegram.
 * Generates a Paystack payment link if lead has email and quote total > 0.
 * Marks the quote as sent and updates Lead record.
 */
async function sendDiagnosisAndQuote(leadId, quoteId) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead) throw new Error(`Lead ${leadId} not found`)

  // Warn if already sent but do NOT block — admin may need to resend with a fresh Paystack link
  if (lead.productQuoteSentAt) {
    console.warn(`[QuoteService] re-send requested | leadId=${leadId} previousSentAt=${lead.productQuoteSentAt.toISOString()} — generating fresh Paystack link`)
  }

  if (!lead.telegramChatId) {
    throw new Error('Lead has no Telegram connection — cannot send quote')
  }

  const quote = quoteId
    ? await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
    : await getLatestActiveQuote(leadId)

  if (!quote) throw new Error('No active quote found for this lead')
  // Allow resend even if previously sent — fresh Paystack link will be generated below
  if (quote.status === 'sent') {
    console.warn(`[QuoteService] quote status=sent but resend requested | quoteId=${quote.id} leadId=${leadId}`)
  }

  // Hard guard — quote must be approved by admin before it can be sent.
  // This prevents any automated path from sending prices that haven't been reviewed.
  if (quote.status === 'superseded') {
    throw new Error('Quote has been superseded by a customer revision and can no longer be sent — send the revised quote instead')
  }
  if (quote.status === 'pending_review') {
    console.log(`[ProductQuote] blocked_auto_send_requires_admin_review | leadId=${leadId} quoteId=${quote.id}`)
    throw new Error('Quote must be approved by admin before sending — please review prices in CRM first')
  }

  assertQuoteValid(quote)

  // Refresh total from items before sending
  await recomputeQuoteTotal(quote.id)
  const freshQuote = await prisma.productQuote.findUnique({ where: { id: quote.id }, include: { items: true } })

  // Generate a fresh Paystack link — never reuse old authorization_url
  const paymentLink = await generatePaymentLink(lead, freshQuote)

  if (!paymentLink) {
    // Notify admin so they can resend manually once Paystack is resolved
    sendTelegramMessage(
      `⚠️ <b>Paystack link could not be generated</b>\n\n` +
      `<b>Lead:</b> ${lead.fullName}\n` +
      `<b>Quote ID:</b> ...${freshQuote.id.slice(-8)}\n` +
      `<b>Total:</b> ₦${(freshQuote.totalAmount || 0).toLocaleString('en-NG')}\n` +
      `<b>Email:</b> ${lead.email || '—'}\n\n` +
      `Quote message sent with WhatsApp fallback. Regenerate from CRM once Paystack is available.`
    ).catch(() => {})
    console.warn(`[QuoteService] Paystack link generation failed | quoteId=${freshQuote.id} leadId=${leadId} — falling back to WhatsApp link`)
  }

  const message = buildDiagnosisAndQuoteMessage(lead, freshQuote, paymentLink)

  console.log(`[QuoteService] sending diagnosis+quote | leadId=${leadId} quoteId=${freshQuote.id} total=₦${freshQuote.totalAmount} hasPaymentLink=${!!paymentLink} checkoutUrl=${freshQuote.checkoutUrl || 'n/a'}`)

  const sendResult = await sendTelegramToUser(lead.telegramChatId, message, LEAD_BOT_TOKEN, {
    // Mini App (web_app) button when MINIAPP_BASE_URL is configured; otherwise the callback fallback.
    reply_markup: { inline_keyboard: [[miniAppUrl(quote.id)
      ? { text: '🛍️ Adjust My Products', web_app: { url: miniAppUrl(quote.id) } }
      : { text: '🛍️ Adjust My Products', callback_data: `aj:o:${quote.id}` }]] },
  })
  const now = new Date()

  if (sendResult?.skipped) {
    throw new Error('Telegram bot token not configured')
  }

  if (!sendResult?.success) {
    const errMsg = JSON.stringify(sendResult?.error || 'unknown error')
    console.error(`[QuoteService] send failed | leadId=${leadId} error=${errMsg}`)
    throw new Error(`Telegram send failed: ${errMsg}`)
  }

  // Mark quote sent
  await updateIfStatus(quote.id, quote.status, { status: 'sent', sentAt: now })

  // Update lead
  await prisma.lead.update({
    where: { id: leadId },
    data: {
      quoteStatus:          'sent',
      productQuoteSentAt:   now,
      productOfferSent:     true,
      productOfferSentAt:   lead.productOfferSentAt || now,
      productOfferStatus:   'sent',
      productRecoSent:      true,
      productRecoSentAt:    lead.productRecoSentAt || now,
      productRecoStatus:    'sent',
      conversionPath:       'product_quote',
      conversionStage:      'offer_sent',
      conversationMode:     'product_reco_active',
      lastBotIntent:        'diagnosis_and_quote',
      lastMeaningfulBotAt:  now,
      lastConversionTriggerAt: now,
      // Phase 29: advance flow to quote_sent so guard allows payment questions
      currentFlow:          'product_quote_sent',
      lastFlowGuardReason:  null,
    },
  })

  // Log
  await prisma.messageLog.create({
    data: {
      type:            'lead',
      recordId:        leadId,
      channel:         'telegram',
      status:          'sent',
      auto:            false,
      triggerReason:   'diagnosis_and_quote_manual',
      recipient:       String(lead.telegramChatId),
      deliveryChannel: 'telegram',
      fallbackUsed:    false,
    },
  }).catch(e => console.error('[QuoteService] MessageLog write failed:', e.message))

  // Phase 29: log quote_sent event
  prisma.flowEventLog.create({
    data: {
      leadId,
      eventType: 'quote_sent_admin_approved',
      fromFlow:  'product_quote_pending_review',
      toFlow:    'product_quote_sent',
      reason:    'admin_reviewed_and_sent',
    },
  }).catch(() => {})

  console.log(`[ProductQuote] sent_by_admin leadId=${leadId} quoteId=${quote.id} msgId=${sendResult.data?.result?.message_id}`)

  return {
    quoteId:     quote.id,
    totalAmount: freshQuote.totalAmount,
    paymentLink,
    sentAt:      now,
  }
}

module.exports = {
  generateQuoteForLead,
  updateQuoteItem,
  addQuoteItem,
  removeQuoteItem,
  QuoteEditError,
  approveQuote,
  markQuoteSent,
  getQuotesForLead,
  getLatestActiveQuote,
  recomputeQuoteTotal,
  sendDiagnosisAndQuote,
  createCustomerRevisionQuote,
  restoreOriginalQuote,
  parseRevisionNotes,
  MAX_ITEM_QTY,
}
