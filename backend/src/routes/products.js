'use strict'

const router      = require('express').Router()
const requireAuth = require('../middleware/requireAuth')
const {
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
} = require('../controllers/productsController')

router.use(requireAuth)

// Approving/sending a quote to a customer is Super Admin only; all other product and quote
// editing keeps the existing admin access.
const superAdminQuoteApproval = requireAuth.permission('quote:approve')

// ── Ingestion — specific paths before /:id ────────────────────────────────────
router.post('/ingest/manual',  ingestManual)
router.get('/ingestion/logs',  listIngestionLogs)

// ── Matching ──────────────────────────────────────────────────────────────────
router.get('/match/:leadId', matchForLead)

// ── Lead-scoped quote routes ──────────────────────────────────────────────────
router.get('/leads/:leadId/quote',       getLeadQuote)
router.post('/leads/:leadId/send-quote', superAdminQuoteApproval, sendQuote)

// ── Quote routes ──────────────────────────────────────────────────────────────
router.post('/quotes',                         generateQuote)
router.get('/quotes/lead/:leadId',             getQuotes)
router.patch('/quotes/:quoteId/items/:itemId', patchQuoteItem)
router.post('/quotes/:quoteId/items',            postQuoteItem)
router.delete('/quotes/:quoteId/items/:itemId', deleteQuoteItem)
router.post('/quotes/:quoteId/review',         superAdminQuoteApproval, reviewQuote)
router.post('/quotes/:quoteId/restore-original', superAdminQuoteApproval, restoreOriginal)

// ── Catalog — parameterized last ─────────────────────────────────────────────
router.get('/',       listProducts)
router.post('/',      createProduct)
router.get('/:id',    getProduct)
router.patch('/:id',  updateProduct)
router.delete('/:id', deactivateProduct)
router.patch('/:id/review', reviewProduct)
router.post('/:id/image',   uploadImage)

module.exports = router
