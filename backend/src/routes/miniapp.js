'use strict'

const router = require('express').Router()
const requireTelegramMiniApp = require('../middleware/requireTelegramMiniApp')
const { getAdjustState, getEligibleCatalogue, submitAdjustment } = require('../services/miniAppAdjustService')
const { QuoteEditError } = require('../services/productQuoteService')

router.use(requireTelegramMiniApp)
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })

const fail = (res, err, what) => {
  if (err instanceof QuoteEditError) return res.status(err.status).json({ success: false, message: err.message })
  console.error(`[MiniApp] ${what} failed:`, err.message)
  return res.status(500).json({ success: false, message: 'Something went wrong — please try again' })
}

router.get('/adjust/:quoteId', async (req, res) => {
  try { res.json({ success: true, data: await getAdjustState(req.lead, req.params.quoteId) }) } catch (err) { fail(res, err, 'state') }
})

router.get('/adjust/:quoteId/products', async (req, res) => {
  try { res.json({ success: true, data: await getEligibleCatalogue(req.lead, req.params.quoteId, req.query) }) } catch (err) { fail(res, err, 'products') }
})

router.post('/adjust/:quoteId/submit', async (req, res) => {
  try { res.json({ success: true, data: await submitAdjustment(req.lead, req.params.quoteId, req.body) }) } catch (err) { fail(res, err, 'submit') }
})

module.exports = router
