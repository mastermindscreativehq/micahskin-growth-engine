'use strict'

const prisma = require('../lib/prisma')
const { upsertProduct, runIngestion } = require('../services/productIngestionService')
const { createManualAdapter } = require('../services/adapters/manualProductAdapter')
const { matchProductsForLeadId } = require('../services/productMatchService')
const { sendTelegramMessage }    = require('../services/telegramService')
const { uploadProductImage }    = require('../services/productImageService')
const {
  generateQuoteForLead,
  updateQuoteItem,
  addQuoteItem,
  removeQuoteItem,
  approveQuote,
  markQuoteSent,
  getQuotesForLead,
  getLatestActiveQuote,
  sendDiagnosisAndQuote,
  restoreOriginalQuote,
} = require('../services/productQuoteService')
const adminAuth = require('../services/adminAuthService')

const VALID_REVIEW_STATUSES = ['pending_review', 'approved', 'rejected']

// ── Catalog ────────────────────────────────────────────────────────────────────

async function listProducts(req, res) {
  try {
    const { category, concern, priceBand, market, search, page = 1, limit = 50, status, reviewStatus } = req.query

    // Default behavior UNCHANGED — active-only — unless the caller explicitly
    // asks for drafts/inactive/all (used by the new admin Drafts/Inactive tabs).
    const where = {}
    if (status === 'inactive') where.isActive = false
    else if (status === 'all') { /* no isActive filter */ }
    else where.isActive = true

    if (reviewStatus && VALID_REVIEW_STATUSES.includes(reviewStatus)) where.reviewStatus = reviewStatus
    if (category) where.category = category
    if (priceBand) where.priceBand = priceBand
    if (market)   where.market = market
    if (concern)  where.concernsSupported = { has: concern }
    if (search)   where.productName = { contains: search, mode: 'insensitive' }

    const [total, products] = await Promise.all([
      prisma.skincareProduct.count({ where }),
      prisma.skincareProduct.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip:    (Number(page) - 1) * Number(limit),
        take:    Number(limit),
      }),
    ])

    res.json({ success: true, data: products, total, page: Number(page), limit: Number(limit) })
  } catch (err) {
    console.error('[Products] listProducts:', err.message)
    res.status(500).json({ success: false, message: 'Failed to fetch products' })
  }
}

async function getProduct(req, res) {
  try {
    const product = await prisma.skincareProduct.findUnique({ where: { id: req.params.id } })
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' })
    res.json({ success: true, data: product })
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch product' })
  }
}

async function createProduct(req, res) {
  try {
    const { status, product } = await upsertProduct(req.body)
    res.status(201).json({ success: true, data: product, result: status })
  } catch (err) {
    console.error('[Products] createProduct:', err.message)
    res.status(400).json({ success: false, message: err.message })
  }
}

async function updateProduct(req, res) {
  try {
    const product = await prisma.skincareProduct.update({
      where: { id: req.params.id },
      data:  req.body,
    })
    res.json({ success: true, data: product })
  } catch (err) {
    res.status(400).json({ success: false, message: err.message })
  }
}

async function deactivateProduct(req, res) {
  try {
    await prisma.skincareProduct.update({
      where: { id: req.params.id },
      data:  { isActive: false },
    })
    res.json({ success: true, message: 'Product deactivated' })
  } catch (err) {
    res.status(400).json({ success: false, message: err.message })
  }
}

// ── Draft review (n8n-ingested products) ──────────────────────────────────────

async function reviewProduct(req, res) {
  try {
    const { action } = req.body || {}
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: "action must be 'approve' or 'reject'" })
    }

    const product = await prisma.skincareProduct.findUnique({ where: { id: req.params.id } })
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' })

    const updated = await prisma.skincareProduct.update({
      where: { id: req.params.id },
      data: action === 'approve'
        ? { reviewStatus: 'approved', isActive: true }
        : { reviewStatus: 'rejected', isActive: false },
    })

    console.log(`[Products] review | id=${updated.id} action=${action} reviewStatus=${updated.reviewStatus}`)
    res.json({ success: true, data: updated })
  } catch (err) {
    console.error('[Products] reviewProduct:', err.message)
    res.status(400).json({ success: false, message: err.message })
  }
}

// ── Image upload ───────────────────────────────────────────────────────────────

async function uploadImage(req, res) {
  try {
    const { filename, contentType, dataBase64 } = req.body || {}
    const updated = await uploadProductImage(req.params.id, { filename, contentType, dataBase64 })
    res.json({ success: true, data: updated })
  } catch (err) {
    const status = err.status || 500
    if (status >= 500) console.error('[Products] uploadImage:', err.message)
    res.status(status).json({ success: false, message: err.message })
  }
}

// ── Ingestion ─────────────────────────────────────────────────────────────────

async function ingestManual(req, res) {
  try {
    const { products } = req.body
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ success: false, message: 'products array is required' })
    }
    const adapter = createManualAdapter(products)
    const result  = await runIngestion(adapter)
    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[Products] ingestManual:', err.message)
    res.status(500).json({ success: false, message: err.message })
  }
}

async function listIngestionLogs(req, res) {
  try {
    const logs = await prisma.productIngestionLog.findMany({
      orderBy: { startedAt: 'desc' },
      take:    50,
    })
    res.json({ success: true, data: logs })
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch ingestion logs' })
  }
}

// ── Matching ──────────────────────────────────────────────────────────────────

async function matchForLead(req, res) {
  try {
    const result = await matchProductsForLeadId(req.params.leadId)
    if (!result) return res.status(404).json({ success: false, message: 'Lead not found' })
    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[Products] matchForLead:', err.message)
    res.status(500).json({ success: false, message: err.message })
  }
}

// ── Quotes ────────────────────────────────────────────────────────────────────

async function generateQuote(req, res) {
  try {
    const { leadId } = req.body
    if (!leadId) return res.status(400).json({ success: false, message: 'leadId is required' })
    const quote = await generateQuoteForLead(leadId)

    // Admin notification (best-effort) — same alert as the Telegram delivery path
    prisma.lead.findUnique({ where: { id: leadId }, select: { fullName: true, primaryConcern: true } })
      .then(lead => sendTelegramMessage(
        `📋 <b>Product quote ready for review</b>\n\n` +
        `<b>Name:</b> ${lead?.fullName || '—'}\n` +
        `<b>Concern:</b> ${(lead?.primaryConcern || '—').replace(/_/g, ' ')}\n` +
        `<b>Quote ID:</b> ...${quote.id.slice(-8)}\n` +
        `<b>Draft Total:</b> ₦${(quote.totalAmount || 0).toLocaleString('en-NG')}\n\n` +
        `⚠️ Review prices in CRM before sending.`
      ))
      .catch(() => {})

    res.status(201).json({ success: true, data: quote })
  } catch (err) {
    console.error('[Products] generateQuote:', err.message)
    res.status(500).json({ success: false, message: err.message })
  }
}

async function getQuotes(req, res) {
  try {
    const quotes = await getQuotesForLead(req.params.leadId)
    res.json({ success: true, data: quotes })
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch quotes' })
  }
}

// GET /api/products/leads/:leadId/quote — latest active quote shorthand
async function getLeadQuote(req, res) {
  try {
    const quote = await getLatestActiveQuote(req.params.leadId)
    if (!quote) return res.json({ success: true, data: null })
    res.json({ success: true, data: quote })
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch quote' })
  }
}

async function patchQuoteItem(req, res) {
  try {
    const { quoteId, itemId } = req.params
    const item = await updateQuoteItem(quoteId, itemId, req.body)
    // Return fresh quote with updated total
    const quote = await prisma.productQuote.findUnique({
      where:   { id: quoteId },
      include: { items: true },
    })
    res.json({ success: true, data: { item, quote } })
  } catch (err) {
    res.status(err.status || 400).json({ success: false, message: err.message })
  }
}

async function postQuoteItem(req, res) {
  try {
    const { quoteId } = req.params
    const { productId, quantity } = req.body || {}
    const item = await addQuoteItem(quoteId, productId, quantity == null ? 1 : quantity)
    const quote = await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
    res.status(201).json({ success: true, data: { item, quote } })
  } catch (err) {
    res.status(err.status || 400).json({ success: false, message: err.message })
  }
}

async function deleteQuoteItem(req, res) {
  try {
    const { quoteId, itemId } = req.params
    await removeQuoteItem(quoteId, itemId)
    const quote = await prisma.productQuote.findUnique({ where: { id: quoteId }, include: { items: true } })
    res.json({ success: true, data: { quote } })
  } catch (err) {
    res.status(err.status || 400).json({ success: false, message: err.message })
  }
}

// POST /api/products/quotes/:quoteId/restore-original  (Super Admin only; :quoteId is the customer revision)
async function restoreOriginal(req, res) {
  try {
    const result = await restoreOriginalQuote(req.params.quoteId, adminAuth.actorOf ? adminAuth.actorOf(req) : 'admin')
    await adminAuth.audit(req, 'quote.restore_original', { targetType: 'ProductQuote', targetId: req.params.quoteId, meta: result })
    res.json({ success: true, data: result })
  } catch (err) {
    res.status(err.status || 400).json({ success: false, message: err.message })
  }
}

async function reviewQuote(req, res) {
  try {
    const { action } = req.body
    let quote
    if (action === 'send') {
      quote = await markQuoteSent(req.params.quoteId)
    } else {
      quote = await approveQuote(req.params.quoteId, 'admin')
    }
    res.json({ success: true, data: quote })
  } catch (err) {
    res.status(err.status || 400).json({ success: false, message: err.message })
  }
}

// POST /api/products/leads/:leadId/send-quote
async function sendQuote(req, res) {
  try {
    const { leadId } = req.params
    const { quoteId } = req.body   // optional — defaults to latest active quote

    // Enforce admin-approval gate before sending
    const targetQuoteId = quoteId || null
    if (targetQuoteId) {
      const q = await prisma.productQuote.findUnique({ where: { id: targetQuoteId } })
      if (q && q.status === 'pending_review') {
        console.log(`[ProductQuote] blocked_auto_send_requires_admin_review | leadId=${leadId} quoteId=${targetQuoteId}`)
        return res.status(403).json({
          success: false,
          message: 'Quote must be approved by admin before sending — please review prices in CRM first',
        })
      }
    }

    const result = await sendDiagnosisAndQuote(leadId, targetQuoteId)

    res.json({ success: true, data: result })
  } catch (err) {
    console.error('[Products] sendQuote:', err.message)
    const is4xx = err.message.includes('already sent') ||
                  err.message.includes('No active quote') ||
                  err.message.includes('must be approved') ||
                  err.message.includes('Quote is empty') ||
                  err.message.includes('superseded') ||
                  err.message.includes('total must be')
    res.status(is4xx ? 400 : 500).json({ success: false, message: err.message })
  }
}

module.exports = {
  listProducts,
  getProduct,
  createProduct,
  updateProduct,
  deactivateProduct,
  reviewProduct,
  uploadImage,
  ingestManual,
  listIngestionLogs,
  matchForLead,
  generateQuote,
  getQuotes,
  getLeadQuote,
  patchQuoteItem,
  postQuoteItem,
  deleteQuoteItem,
  reviewQuote,
  restoreOriginal,
  sendQuote,
}
