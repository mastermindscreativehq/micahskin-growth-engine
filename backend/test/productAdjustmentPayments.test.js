'use strict'

// Payment protection + Super Admin permissions for customer quote revisions.
// Real paystack webhook handler, quote service, products routes and role rules; fake Prisma/Telegram/Paystack verify.
const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

process.env.TELEGRAM_ADMIN_CHAT_ID = 'admin-chat'
process.env.TELEGRAM_LEAD_BOT_TOKEN = 'test-token'
const env = setup()
const P = env.prisma
for (const f of ['services/productMatchService.js', 'services/productIngestionService.js', 'services/adapters/manualProductAdapter.js', 'services/productImageService.js', 'services/academyOnboardingService.js', 'services/assessmentPaymentService.js']) {
  const id = require.resolve(env.src(f)); require.cache[id] = { id, filename: id, loaded: true, exports: {} }
}

let seq = 0
const nid = (p) => `${p}${++seq}`
const match = (row, where = {}) => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'not' in v) ? row[k] !== v.not : (row[k] === v || (v === null && row[k] === undefined)))
const mini = () => {
  const rows = []
  return {
    rows,
    findMany: async ({ where } = {}) => rows.filter(r => match(r, where)).map(r => ({ ...r })),
    findFirst: async ({ where } = {}) => { const r = rows.find(x => match(x, where)); return r ? { ...r } : null },
    findUnique: async ({ where }) => { const r = rows.find(x => match(x, where)); return r ? { ...r } : null },
    create: async ({ data }) => { const r = { id: nid('r'), createdAt: new Date(), ...data }; rows.push(r); return { ...r } },
    update: async ({ where, data }) => { const r = rows.find(x => match(x, where)); if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' }); Object.assign(r, data); return { ...r } },
    updateMany: async ({ where, data }) => { const h = rows.filter(x => match(x, where)); h.forEach(r => Object.assign(r, data)); return { count: h.length } },
  }
}
P.skincareProduct = mini(); P.adminAuditEvent = mini(); P.productQuoteItem = mini(); P.paymentTransaction = mini(); P.fulfillmentOrder = mini(); P.productQuote = mini()
const Q = P.productQuote
const withItems = (q) => q && { ...q, items: P.productQuoteItem.rows.filter(i => i.quoteId === q.id).map(i => ({ ...i })) }
Q.findUnique = async ({ where }) => withItems(Q.rows.find(x => match(x, where)))
Q.update = async ({ where, data }) => { const q = Q.rows.find(x => match(x, where)); if (!q) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' }); Object.assign(q, data); return withItems(q) }
Q.create = async ({ data }) => {
  const { items, ...rest } = data
  const q = { id: nid('q'), createdAt: new Date(), paymentStatus: 'pending', paidAt: null, reviewedAt: null, checkoutUrl: null, paymentReference: null, ...rest }
  Q.rows.push(q); (items?.create || []).forEach(i => P.productQuoteItem.rows.push({ id: nid('i'), quoteId: q.id, ...i })); return withItems(q)
}
Q.findFirst = async ({ where }) => withItems([...Q.rows].reverse().find(q => q.leadId === where.leadId && !(where.status?.notIn || []).includes(q.status)))
P.productQuoteItem.update = async ({ where, data }) => { const r = P.productQuoteItem.rows.find(x => x.id === where.id); Object.assign(r, data); return { ...r } }
P.productQuoteItem.findMany = async ({ where }) => P.productQuoteItem.rows.filter(i => i.quoteId === where.quoteId).map(i => ({ ...i }))
P.paymentTransaction.findUnique = async ({ where }) => P.paymentTransaction.rows.find(r => r.paystackReference === where.paystackReference) || null

const paystack = require('../src/controllers/paystackController')
const quoteSvc = require('../src/services/productQuoteService')
let verifyCalls = 0
paystack._deps.paystackGet = async () => { verifyCalls++; return { status: true, data: { status: 'success' } } }

const express = require('express')
const adminAuth = require('../src/services/adminAuthService')
const fakeAuth = (req, res, next) => next()
fakeAuth.permission = (perm) => (req, res, next) => adminAuth.can(req.headers['x-role'] || 'super_admin', perm) ? next() : res.status(403).json({ success: false, message: 'Your role is not permitted to do this' })
{ const id = require.resolve(env.src('middleware/requireAuth.js')); require.cache[id] = { id, filename: id, loaded: true, exports: fakeAuth } }
const router = require('../src/routes/products')

let server, base
const call = async (method, p, body, role) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(role ? { 'x-role': role } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, json: await r.json().catch(() => ({})) }
}
before(async () => { const app = express(); app.use(express.json()); app.use('/api/products', router); await new Promise(r => { server = app.listen(0, r) }); base = `http://127.0.0.1:${server.address().port}/api/products` })
after(() => server.close())

const cl = (o) => JSON.parse(JSON.stringify(o))
const charge = (quoteId, reference, amount = 11000) => ({ data: { reference, amount: amount * 100, channel: 'card', customer: {}, metadata: { leadId: 'L1', quoteId, type: 'product_quote' }, paid_at: new Date().toISOString() } })
let leadRow

beforeEach(() => {
  for (const t of [P.adminAuditEvent, P.lead, P.skincareProduct, P.productQuoteItem, P.paymentTransaction, P.fulfillmentOrder, Q, P.flowEventLog, P.messageLog]) t.rows.length = 0
  env.sent.telegram.length = 0; env.sent.admin.length = 0; verifyCalls = 0
  leadRow = { id: 'L1', fullName: 'Ada B', telegramChatId: 'c1', email: 'a@example.test', quoteStatus: 'sent', paymentStatus: 'pending', currentFlow: 'product_quote_sent', deliveryAddress: '1 Test St', deliveryCity: 'Lagos' }
  P.lead.rows.push(leadRow)
  P.skincareProduct.rows.push({ id: 'p2', productName: 'Gentle Cleanser', category: 'cleanser', price: 3000, isActive: true, reviewStatus: 'approved' })
  Q.rows.push({ id: 'Q1', leadId: 'L1', status: 'sent', totalAmount: 11000, currency: 'NGN', reviewedAt: new Date(), sentAt: new Date(), paymentStatus: 'pending', paidAt: null, checkoutUrl: 'https://paystack.test/old', paymentReference: 'ref_old', createdAt: new Date() })
  P.productQuoteItem.rows.push({ id: 'I1', quoteId: 'Q1', productId: 'p1', productName: 'Serum', routineStep: 'serum', quantity: 1, unitPrice: 5000, editedPrice: null, subtotal: 5000 })
})

const makeRevision = () => quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q1', budget: 9000, selections: [{ baseItemId: 'I1', quantity: 1 }, { productId: 'p2', quantity: 1 }] })

test('submitting a revision supersedes the unpaid original but keeps its payment link/reference as records', async () => {
  const rev = await makeRevision()
  const orig = Q.rows.find(q => q.id === 'Q1')
  assert.equal(orig.status, 'superseded')
  assert.equal(orig.checkoutUrl, 'https://paystack.test/old'); assert.equal(orig.paymentReference, 'ref_old'); assert.equal(orig.paymentStatus, 'pending')
  assert.equal(rev.status, 'pending_review'); assert.equal(rev.checkoutUrl, null)
  assert.equal(leadRow.quoteStatus, 'sent') // lead state untouched
})

test('a completed payment is never superseded or altered', async () => {
  Object.assign(Q.rows[0], { paymentStatus: 'paid', paidAt: new Date(), status: 'sent' })
  const before = cl(Q.rows[0])
  await assert.rejects(makeRevision(), /already been paid/)
  assert.deepEqual(cl(Q.rows[0]), before)
  // paid between the checks and the claim (race): the atomic claim refuses and nothing is created
  Q.rows[0].paymentStatus = 'pending'; Q.rows[0].paidAt = null
  const realFind = Q.findUnique
  Q.findUnique = async (a) => { const r = await realFind(a); Object.assign(Q.rows[0], { paymentStatus: 'paid', paidAt: new Date() }); return r }
  await assert.rejects(makeRevision(), /can no longer be adjusted/)
  Q.findUnique = realFind
  assert.equal(Q.rows.length, 1); assert.equal(Q.rows[0].status, 'sent')
})

test('payment on the OLD link after supersede is recorded, held, and triggers no fulfilment or paid state', async () => {
  const rev = await makeRevision()
  const snap = cl({ q: Q.rows.filter(q => q.id !== rev.id), lead: leadRow, rev: Q.rows.find(q => q.id === rev.id) })
  await paystack.handleProductQuotePayment(charge('Q1', 'ref_old'))
  assert.equal(P.paymentTransaction.rows.length, 1)
  assert.equal(P.paymentTransaction.rows[0].status, 'held_superseded')          // excluded from revenue ('success' only)
  assert.equal(P.paymentTransaction.rows[0].paystackReference, 'ref_old')       // record preserved
  assert.equal(P.fulfillmentOrder.rows.length, 0)
  assert.deepEqual(cl(Q.rows.filter(q => q.id !== rev.id)), snap.q)             // original unchanged (still superseded, unpaid)
  assert.deepEqual(cl(Q.rows.find(q => q.id === rev.id)), snap.rev)             // revision NOT marked paid
  assert.deepEqual(cl(leadRow), snap.lead)                                       // lead not converted
  assert.ok(P.flowEventLog.rows.some(e => e.eventType === 'payment_on_superseded_quote'))
  assert.ok(env.sent.telegram.some(m => m.chatId === 'admin-chat' && /SUPERSEDED/.test(m.text)))
  assert.ok(env.sent.telegram.some(m => m.chatId === 'c1' && /confirming it/.test(m.text)))
  // replayed webhook is idempotent
  await paystack.handleProductQuotePayment(charge('Q1', 'ref_old'))
  assert.equal(P.paymentTransaction.rows.length, 1)
})

test('revised quote: approve+send gives it its own link; paying it marks ONLY the revision paid and fulfils once', async () => {
  const rev = await makeRevision()
  await quoteSvc.approveQuote(rev.id, 'admin')
  await quoteSvc.sendDiagnosisAndQuote('L1', rev.id)
  const sent = env.sent.telegram.find(m => m.chatId === 'c1' && /product quote/i.test(m.text))
  assert.equal(sent.extra.reply_markup.inline_keyboard[0][0].callback_data, `aj:o:${rev.id}`)
  await paystack.handleProductQuotePayment(charge(rev.id, 'ref_new', 8000))
  assert.equal(Q.rows.find(q => q.id === rev.id).paymentStatus, 'paid')
  assert.equal(Q.rows.find(q => q.id === 'Q1').paymentStatus, 'pending')
  assert.equal(Q.rows.find(q => q.id === 'Q1').status, 'superseded')
  assert.equal(P.fulfillmentOrder.rows.length, 1); assert.equal(P.fulfillmentOrder.rows[0].quoteId, rev.id)
  assert.equal(P.paymentTransaction.rows[0].status, 'success')
  // the old link can still be paid by mistake afterwards: held, never a second fulfilment
  await paystack.handleProductQuotePayment(charge('Q1', 'ref_old'))
  assert.equal(P.fulfillmentOrder.rows.length, 1)
  assert.equal(P.paymentTransaction.rows.find(t => t.paystackReference === 'ref_old').status, 'held_superseded')
})

test('regression: a normal (non-superseded) sent quote payment still completes and fulfils', async () => {
  await paystack.handleProductQuotePayment(charge('Q1', 'ref_ok'))
  assert.equal(Q.rows[0].paymentStatus, 'paid'); assert.equal(P.fulfillmentOrder.rows.length, 1); assert.equal(leadRow.quoteStatus, 'paid')
})

test('a superseded quote can no longer be edited, approved, marked sent or re-sent', async () => {
  await makeRevision()
  await assert.rejects(quoteSvc.sendDiagnosisAndQuote('L1', 'Q1'), /superseded/)
  await assert.rejects(quoteSvc.approveQuote('Q1', 'admin'), /only quotes pending review/)
  await assert.rejects(quoteSvc.markQuoteSent('Q1'), /approved by admin/)
  await assert.rejects(quoteSvc.addQuoteItem('Q1', 'p2', 1), /can no longer be edited/)
  const r = await call('POST', '/leads/L1/send-quote', { quoteId: 'Q1' }, 'super_admin')
  assert.equal(r.status, 400); assert.match(r.json.message, /superseded/)
})

test('Super Admin reviews, edits, approves and sends the revision; other roles cannot approve or send', async () => {
  const rev = await makeRevision()
  const item = P.productQuoteItem.rows.find(i => i.quoteId === rev.id && i.productId === 'p2')
  // everyone with editor access can still edit (unchanged behaviour)…
  const edit = await call('PATCH', `/quotes/${rev.id}/items/${item.id}`, { quantity: 2 }, 'skincare_admin')
  assert.equal(edit.status, 200)
  // …but only Super Admin can approve or send
  for (const role of ['skincare_admin', 'clinical_reviewer']) {
    assert.equal((await call('POST', `/quotes/${rev.id}/review`, { action: 'approve' }, role)).status, 403, role)
    assert.equal((await call('POST', `/quotes/${rev.id}/review`, { action: 'send' }, role)).status, 403, role)
    assert.equal((await call('POST', '/leads/L1/send-quote', { quoteId: rev.id }, role)).status, 403, role)
  }
  assert.equal(Q.rows.find(q => q.id === rev.id).status, 'pending_review')
  assert.equal((await call('POST', '/leads/L1/send-quote', { quoteId: rev.id }, 'super_admin')).status, 403) // not approved yet: blocked
  assert.equal((await call('POST', `/quotes/${rev.id}/review`, { action: 'approve' }, 'super_admin')).status, 200)
  const send = await call('POST', '/leads/L1/send-quote', { quoteId: rev.id }, 'super_admin')
  assert.equal(send.status, 200)
  assert.equal(Q.rows.find(q => q.id === rev.id).status, 'sent')
  assert.equal(send.json.data.totalAmount, 5000 + 3000 * 2)
  assert.equal(Q.rows.find(q => q.id === 'Q1').status, 'superseded')
})

// ── Restore Original Quote ────────────────────────────────────────────────────

const restore = (id, role = 'super_admin') => call('POST', `/quotes/${id}/restore-original`, undefined, role)

test('restore: cancels the unsent revision and returns the original to payable, untouched, with audit records', async () => {
  const origSnap = cl({ q: { ...Q.rows[0], status: 'sent' }, items: P.productQuoteItem.rows.filter(i => i.quoteId === 'Q1') })
  const rev = await makeRevision()
  const revItems = cl(P.productQuoteItem.rows.filter(i => i.quoteId === rev.id))
  const r = await restore(rev.id)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(Q.rows.find(q => q.id === rev.id).status, 'cancelled')
  assert.deepEqual(cl(Q.rows.find(q => q.id === 'Q1')), origSnap.q)                                   // incl. link, reference, amounts, payment fields
  assert.deepEqual(cl(P.productQuoteItem.rows.filter(i => i.quoteId === 'Q1')), origSnap.items)
  assert.deepEqual(cl(P.productQuoteItem.rows.filter(i => i.quoteId === rev.id)), revItems)           // revision kept for history
  assert.equal(leadRow.quoteStatus, 'sent')
  const ev = P.flowEventLog.rows.find(e => e.eventType === 'quote_original_restored')
  assert.equal(ev.metadata.originalQuoteId, 'Q1'); assert.equal(ev.metadata.cancelledRevisionId, rev.id); assert.match(ev.reason, /restored the original/)
  assert.ok(P.adminAuditEvent.rows.some(e => e.action === 'quote.restore_original' && e.targetId === rev.id))
  assert.equal(env.sent.telegram.length, 0)                                                            // nothing sent to the customer
  // the original link works again: a payment on it now completes normally
  await paystack.handleProductQuotePayment(charge('Q1', 'ref_old'))
  assert.equal(Q.rows.find(q => q.id === 'Q1').paymentStatus, 'paid'); assert.equal(P.fulfillmentOrder.rows.length, 1)
  assert.equal(P.paymentTransaction.rows[0].status, 'success')
})

test('restore also works for an approved-but-unsent revision, and the customer can then adjust again', async () => {
  const rev = await makeRevision(); await quoteSvc.approveQuote(rev.id, 'admin')
  assert.equal((await restore(rev.id)).status, 200)
  assert.equal(Q.rows.find(q => q.id === 'Q1').status, 'sent')
  const again = await makeRevision()
  assert.equal(again.status, 'pending_review')
})

test('restore is Super Admin only', async () => {
  const rev = await makeRevision()
  for (const role of ['skincare_admin', 'clinical_reviewer']) assert.equal((await restore(rev.id, role)).status, 403, role)
  assert.equal(Q.rows.find(q => q.id === rev.id).status, 'pending_review'); assert.equal(Q.rows.find(q => q.id === 'Q1').status, 'superseded')
  assert.equal(P.flowEventLog.rows.filter(e => e.eventType === 'quote_original_restored').length, 0)
})

test('restore is refused when the original is paid, a payment is held on it, the revision was sent or paid, or it is not a revision', async () => {
  const rev = await makeRevision()
  const snap = cl(Q.rows)
  // original already paid
  Object.assign(Q.rows[0], { paymentStatus: 'paid', paidAt: new Date() })
  let r = await restore(rev.id); assert.equal(r.status, 409); assert.match(r.json.message, /already been paid/)
  Object.assign(Q.rows[0], { paymentStatus: 'pending', paidAt: null })
  // a payment was held on the original while superseded
  await paystack.handleProductQuotePayment(charge('Q1', 'ref_held'))
  r = await restore(rev.id); assert.equal(r.status, 409); assert.match(r.json.message, /reconcile/)
  P.paymentTransaction.rows.length = 0
  // revision sent / paid
  const revRow = Q.rows.find(q => q.id === rev.id)
  Object.assign(revRow, { status: 'sent', sentAt: new Date() })
  r = await restore(rev.id); assert.equal(r.status, 409); assert.match(r.json.message, /already been sent/)
  Object.assign(revRow, { status: 'sent', paymentStatus: 'paid', paidAt: new Date() })
  r = await restore(rev.id); assert.equal(r.status, 409)
  Object.assign(revRow, { status: 'pending_review', sentAt: null, paymentStatus: 'pending', paidAt: null })
  // not a customer revision at all
  Q.rows.push({ id: 'QX', leadId: 'L1', status: 'pending_review', notes: 'manual', paymentStatus: 'pending', paidAt: null, createdAt: new Date() })
  r = await restore('QX'); assert.equal(r.status, 409); assert.match(r.json.message, /not a customer-requested revision/)
  assert.equal(Q.rows.find(q => q.id === 'Q1').status, 'superseded')  // never restored through any refused path
  assert.equal(Q.rows.find(q => q.id === rev.id).status, 'pending_review')
  assert.equal(P.flowEventLog.rows.filter(e => e.eventType === 'quote_original_restored').length, 0)
})

test('repeated and concurrent restore requests succeed exactly once', async () => {
  const rev = await makeRevision()
  const results = await Promise.all([restore(rev.id), restore(rev.id), restore(rev.id)])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409])
  assert.equal((await restore(rev.id)).status, 409)
  assert.equal(P.flowEventLog.rows.filter(e => e.eventType === 'quote_original_restored').length, 1)
  assert.equal(Q.rows.find(q => q.id === 'Q1').status, 'sent')
})

test('restore vs approve race: a cancelled revision cannot be approved afterwards', async () => {
  const rev = await makeRevision()
  const realFind = Q.findUnique
  let armed = true
  Q.findUnique = async (a) => { const r = await realFind(a); if (armed && a.where.id === rev.id) { armed = false; await restoreAfterRead() } return r }
  const restoreAfterRead = async () => { Q.findUnique = realFind; await quoteSvc.restoreOriginalQuote(rev.id, 'admin') }
  await assert.rejects(quoteSvc.approveQuote(rev.id, 'admin'), /status changed|cancelled|only quotes pending review/)
  assert.equal(Q.rows.find(q => q.id === rev.id).status, 'cancelled')
})
