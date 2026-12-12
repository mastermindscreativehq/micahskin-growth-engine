'use strict'

// Customer "Adjust My Products": real telegramController + productAdjustmentService + productQuoteService.
// Only Prisma (in-memory) and Telegram delivery are fake.
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.TELEGRAM_LEAD_BOT_TOKEN = ''
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = { id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} } }

let seq = 0
const nid = (p) => `${p}${++seq}`
const match = (row, where = {}) => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'not' in v) ? row[k] !== v.not : row[k] === v)
const mini = (extra = {}) => {
  const rows = []
  return {
    rows,
    findMany: async ({ where } = {}) => rows.filter(r => match(r, where)).map(r => ({ ...r })),
    findFirst: async ({ where } = {}) => { const r = rows.find(x => match(x, where)); return r ? { ...r } : null },
    findUnique: async ({ where }) => { const r = rows.find(x => match(x, where)); return r ? { ...r } : null },
    create: async ({ data }) => { const r = { id: nid('r'), createdAt: new Date(), ...data }; rows.push(r); return { ...r } },
    update: async ({ where, data }) => { const r = rows.find(x => match(x, where)); Object.assign(r, data); return { ...r } },
    updateMany: async ({ where, data }) => { const h = rows.filter(x => match(x, where)); h.forEach(r => Object.assign(r, data)); return { count: h.length } },
    deleteMany: async ({ where }) => { const h = rows.filter(x => match(x, where)); h.forEach(r => rows.splice(rows.indexOf(r), 1)); return { count: h.length } },
    upsert: async ({ where, create, update }) => { const r = rows.find(x => match(x, where)); if (r) { Object.assign(r, update); return { ...r } } const n = { id: nid('r'), ...create }; rows.push(n); return { ...n } },
    ...extra,
  }
}
const P = env.prisma
P.telegramSession = mini()
const { productTable } = require('./helpers/catalogueFake')
P.skincareProduct = productTable([])
P.leadSkinConcern = mini()
P.productQuoteItem = mini()
const withItems = (q) => q && { ...q, items: P.productQuoteItem.rows.filter(i => i.quoteId === q.id).map(i => ({ ...i })) }
P.productQuote = mini()
const baseQ = P.productQuote
P.productQuote.findUnique = async ({ where }) => withItems(baseQ.rows.find(x => match(x, where)))
P.productQuote.create = async ({ data }) => {
  const { items, ...rest } = data
  const q = { id: nid('q'), createdAt: new Date(), paymentStatus: 'pending', paidAt: null, checkoutUrl: null, paymentReference: null, reviewedAt: null, ...rest }
  baseQ.rows.push(q)
  ;(items?.create || []).forEach(i => P.productQuoteItem.rows.push({ id: nid('i'), quoteId: q.id, ...i }))
  return withItems(q)
}
P.productQuote.update = async ({ where, data }) => { const q = baseQ.rows.find(x => match(x, where)); Object.assign(q, data); return withItems(q) }
P.productQuoteItem.findMany = async ({ where }) => P.productQuoteItem.rows.filter(i => i.quoteId === where.quoteId).map(i => ({ ...i }))

const { handleLeadWebhook } = require('../src/controllers/telegramController')
const quoteSvc = require('../src/services/productQuoteService')

const tick = () => new Promise(r => setTimeout(r, 20))
const res = { sendStatus() {} }
let lead, chat, snapshot
const tap = async (data) => { await handleLeadWebhook({ body: { callback_query: { id: 'q' + Math.random(), data, message: { chat: { id: chat } } } } }, res); await tick() }
const type = async (text) => { await handleLeadWebhook({ body: { message: { chat: { id: chat }, text } } }, res); await tick() }
const lastPanel = () => [...env.sent.telegram].reverse().find(m => m.chatId === chat && m.extra?.reply_markup)
const buttons = () => lastPanel().extra.reply_markup.inline_keyboard.flat()
const cbOf = (re) => buttons().find(b => re.test(b.text))?.callback_data
const revisions = () => baseQ.rows.filter(q => !['Q1', 'Q2', 'QO'].includes(q.id))
const cl = (o) => JSON.parse(JSON.stringify(o))

beforeEach(() => {
  env.sent.telegram.length = 0; env.sent.admin.length = 0
  for (const t of [P.leadSkinConcern, P.lead, P.telegramSession, P.skincareProduct, P.productQuoteItem, P.productQuote, P.flowEventLog]) t.rows.length = 0
  chat = 'c1'
  lead = { id: 'L1', fullName: 'Ada <B>', telegramChatId: chat, status: 'new', telegramStage: 'diagnosis_sent', conversationMode: 'product_reco_active', currentFlow: 'product_quote_sent', quoteStatus: 'sent', diagnosisSent: true, createdAt: new Date() }
  P.lead.rows.push(lead)
  const verified = { concernsSupported: ['acne'], keyIngredients: ['niacinamide'], description: 'Catalogue description', confidenceScore: 1, skinTypesSupported: [], contraindications: [], availabilityStatus: 'available', stockStatus: 'in_stock', sensitivityFriendly: false }
  P.leadSkinConcern.rows.push({ id: 'lc1', leadId: 'L1', removedAt: null, source: 'customer_reported', isPrimary: true, createdAt: new Date(), concern: { slug: 'acne', name: 'Acne', concernType: 'cosmetic', clinicianEscalation: false, category: { slug: 'acne_congestion' } } })
  P.skincareProduct.rows.push(
    { ...verified, id: 'p1', productName: 'Vitamin C Serum', category: 'serum', price: 5000, isActive: true, reviewStatus: 'approved' },
    { ...verified, id: 'p2', productName: 'Gentle Cleanser', category: 'cleanser', price: 3000, isActive: true, reviewStatus: 'approved' },
    { ...verified, id: 'p3', productName: 'Retired Cream', category: 'moisturizer', price: 1000, isActive: false, reviewStatus: 'approved' },
    { ...verified, id: 'p4', productName: 'Draft Toner', category: 'toner', price: 1000, isActive: true, reviewStatus: 'pending_review' },
  )
  baseQ.rows.push({ id: 'Q1', leadId: 'L1', status: 'sent', totalAmount: 11000, currency: 'NGN', reviewedAt: new Date(), reviewedBy: 'admin', sentAt: new Date(), paymentStatus: 'pending', paidAt: null, checkoutUrl: 'https://pay/x', paymentReference: 'ref1', createdAt: new Date() })
  P.productQuoteItem.rows.push(
    { id: 'I1', quoteId: 'Q1', productId: 'p1', productName: 'Vitamin C Serum', routineStep: 'serum', quantity: 1, unitPrice: 5000, editedPrice: 4500, subtotal: 4500 },
    { id: 'I2', quoteId: 'Q1', productId: 'pX', productName: 'Custom Mask', routineStep: 'mask', quantity: 2, unitPrice: 3250, editedPrice: null, subtotal: 6500 },
  )
  snapshot = cl({ q: baseQ.rows.find(q => q.id === 'Q1'), items: P.productQuoteItem.rows.filter(i => i.quoteId === 'Q1'), products: P.skincareProduct.rows })
})

test('sent quote carries the 🛍️ Adjust My Products button bound to that quote', async () => {
  P.productQuote.rows[0].status = 'approved'
  const lead2 = P.lead.rows[0]; lead2.telegramChatId = chat
  await quoteSvc.sendDiagnosisAndQuote('L1', 'Q1')
  const sent = env.sent.telegram.find(m => /product quote/i.test(m.text))
  const btn = sent.extra.reply_markup.inline_keyboard[0][0]
  assert.equal(btn.text, '🛍️ Adjust My Products')
  assert.equal(btn.callback_data, 'aj:o:Q1')
})

test('all callback data stays within Telegram\'s 64-byte limit', async () => {
  P.skincareProduct.rows.push({ ...P.skincareProduct.rows[0], id: 'ckxyzabcdefghijklmnopqrst', productName: 'Long', category: 'x', price: 100 })
  await tap('aj:o:Q1'); await tap('aj:p:0')
  for (const m of env.sent.telegram.filter(m => m.extra?.reply_markup))
    for (const b of m.extra.reply_markup.inline_keyboard.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data)
})

test('customer can remove, add catalogue products, change quantity and set a budget, then submit', async () => {
  await tap('aj:o:Q1')
  assert.match(lastPanel().text, /Vitamin C Serum × 1/)
  assert.match(lastPanel().text, /<b>Estimated total: ₦11,000<\/b>/)
  await tap(cbOf(/➕ 2/))                       // custom mask qty 2 -> 3
  await tap(cbOf(/🗑 1/))                        // remove serum
  await tap('aj:p:0')
  const addable = buttons().filter(b => b.callback_data.startsWith('aj:a:')).map(b => b.callback_data)
  assert.deepEqual(addable.sort(), ['aj:a:p1', 'aj:a:p2'])   // inactive / unapproved never offered
  await tap('aj:a:p2')
  await tap('aj:b'); await type('abc'); assert.match(env.sent.telegram.at(-1).text, /number/)
  await type('₦20k')
  assert.match(lastPanel().text, /Preferred budget: ₦20,000/)
  await tap(cbOf(/Submit Changes to Admin/))

  const [rev] = revisions()
  assert.equal(rev.status, 'pending_review')
  assert.equal(rev.leadId, 'L1')
  assert.deepEqual(quoteSvc.parseRevisionNotes(rev.notes), { baseQuoteId: 'Q1', budget: 20000 })
  const items = P.productQuoteItem.rows.filter(i => i.quoteId === rev.id)
  assert.deepEqual(items.map(i => [i.productName, i.quantity, i.unitPrice]).sort(), [['Custom Mask', 3, 3250], ['Gentle Cleanser', 1, 3000]])
  assert.equal(rev.totalAmount, 3250 * 3 + 3000)
  assert.equal(env.sent.admin.length, 1)
  assert.match(env.sent.admin[0].text, /Ada &lt;B&gt;/)
  assert.match(env.sent.telegram.at(-1).text, /sent to our team for review/)
  assert.ok(P.flowEventLog.rows.some(e => e.eventType === 'customer_quote_revision_submitted' && e.metadata.revisionQuoteId === rev.id))
})

test('original quote, approval history, payment fields and lead state are untouched; catalogue prices unchanged', async () => {
  await tap('aj:o:Q1'); await tap(cbOf(/🗑 1/)); await tap('aj:p:0'); await tap('aj:a:p2'); await tap(cbOf(/Submit/))
  assert.equal(revisions().length, 1)
  // The ONLY change to the original is status sent -> superseded (it is no longer payable); everything else is intact.
  const orig = cl(baseQ.rows.find(q => q.id === 'Q1'))
  assert.equal(orig.status, 'superseded')
  assert.deepEqual({ ...orig, status: 'sent' }, snapshot.q)
  assert.deepEqual(cl(P.productQuoteItem.rows.filter(i => i.quoteId === 'Q1')), snapshot.items)
  assert.deepEqual(cl(P.skincareProduct.rows), snapshot.products)
  assert.equal(P.lead.rows[0].quoteStatus, 'sent')
  assert.equal(P.lead.rows[0].currentFlow, 'product_quote_sent')
  const rev = revisions()[0]
  assert.equal(rev.checkoutUrl, null); assert.equal(rev.paymentReference, null); assert.equal(rev.sentAt, undefined)
})

test('customer cannot influence prices: names/prices come from the original quote or the catalogue', async () => {
  await tap('aj:o:Q1')
  const s = P.telegramSession.rows[0]
  s.data.items[0].price = 1; s.data.items[0].name = 'Hacked'   // tampered draft values
  await tap('aj:p:0'); await tap('aj:a:p1').catch(() => {})
  await tap(cbOf(/Submit/))
  const items = P.productQuoteItem.rows.filter(i => i.quoteId === revisions()[0]?.id)
  const serum = items.find(i => i.productId === 'p1')
  assert.equal(serum.productName, 'Vitamin C Serum'); assert.equal(serum.unitPrice, 5000); assert.equal(serum.editedPrice, 4500)
})

test('double tap / replayed submit creates exactly one revision', async () => {
  await tap('aj:o:Q1')
  const submit = cbOf(/Submit/)
  await Promise.all([tap(submit), tap(submit), tap(submit)])
  await tap(submit)
  assert.equal(revisions().length, 1)
  assert.equal(env.sent.admin.length, 1)
})

test('cannot start another request while one is awaiting admin review', async () => {
  await tap('aj:o:Q1'); await tap(cbOf(/Submit/))
  env.sent.telegram.length = 0
  await tap('aj:o:Q1')
  assert.equal(P.telegramSession.rows.length, 0)
  assert.equal(revisions().length, 1)
  // and the service refuses a second revision even if called directly
  await assert.rejects(quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q1', selections: [{ baseItemId: 'I1', quantity: 1 }] }), /can be adjusted/)
  // even for a different sent quote, a second pending revision for the lead is refused
  baseQ.rows.push({ id: 'Q2', leadId: 'L1', status: 'sent', totalAmount: 1, paymentStatus: 'pending', paidAt: null, createdAt: new Date() })
  P.productQuoteItem.rows.push({ id: 'I9', quoteId: 'Q2', productId: 'p2', productName: 'x', quantity: 1, unitPrice: 1, editedPrice: null })
  await assert.rejects(quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q2', selections: [{ baseItemId: 'I9', quantity: 1 }] }), /already awaiting/)
  assert.equal(baseQ.rows.find(q => q.id === 'Q2').status, 'sent')
})

test('stale panel taps do not apply; stale list is re-rendered', async () => {
  await tap('aj:o:Q1')
  const plus = cbOf(/➕ 2/)
  await tap(plus); await tap(plus)           // second tap carries an old version
  assert.equal(P.telegramSession.rows[0].data.items[1].qty, 3)
})

test('quantity bounds, last item protection, and empty submit', async () => {
  await tap('aj:o:Q1')
  for (let i = 0; i < 15; i++) await tap(cbOf(/➕ 1/))
  assert.equal(P.telegramSession.rows[0].data.items[0].qty, quoteSvc.MAX_ITEM_QTY)
  await tap(cbOf(/🗑 1/)); await tap(cbOf(/🗑 1/))
  assert.equal(P.telegramSession.rows[0].data.items.length, 1)
  await assert.rejects(quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q1', selections: [] }), /at least one/)
  await assert.rejects(quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q1', selections: [{ productId: 'p3', quantity: 1 }] }), /no longer available/)
  await assert.rejects(quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q1', selections: [{ productId: 'p4', quantity: 1 }] }), /no longer available/)
  await assert.rejects(quoteSvc.createCustomerRevisionQuote({ leadId: 'L1', baseQuoteId: 'Q1', selections: [{ productId: 'p2', quantity: 0 }] }), /Quantity/)
})

test('ownership and state gates: other chats, closed leads, paid and unsent quotes, delivery collection', async () => {
  chat = 'someone-else'; await tap('aj:o:Q1'); assert.equal(P.telegramSession.rows.length, 0)
  chat = 'c1'
  P.lead.rows[0].status = 'closed'; await tap('aj:o:Q1'); assert.equal(P.telegramSession.rows.length, 0)
  P.lead.rows[0].status = 'new'
  P.lead.rows[0].telegramStage = 'collecting_delivery_city'; await tap('aj:o:Q1'); assert.equal(P.telegramSession.rows.length, 0)
  P.lead.rows[0].telegramStage = 'diagnosis_sent'
  baseQ.rows[0].paymentStatus = 'paid'; await tap('aj:o:Q1'); assert.equal(P.telegramSession.rows.length, 0)
  baseQ.rows[0].paymentStatus = 'pending'; baseQ.rows[0].status = 'approved'; await tap('aj:o:Q1'); assert.equal(P.telegramSession.rows.length, 0)
  baseQ.rows.push({ id: 'QO', leadId: 'OTHER', status: 'sent', totalAmount: 1, createdAt: new Date() })
  baseQ.rows[0].status = 'sent'; await tap('aj:o:QO'); assert.equal(P.telegramSession.rows.length, 0)
})

test('a revision is not sendable or approvable by the customer path; admin flow still requires approval', async () => {
  await tap('aj:o:Q1'); await tap(cbOf(/Submit/))
  const rev = revisions()[0]
  await assert.rejects(quoteSvc.sendDiagnosisAndQuote('L1', rev.id), /must be approved by admin/)
  await assert.rejects(quoteSvc.markQuoteSent(rev.id), /approved by admin/)
  // existing admin editor works on the revision: edit, approve, then send path is unlocked
  const item = P.productQuoteItem.rows.find(i => i.quoteId === rev.id)
  await quoteSvc.updateQuoteItem(rev.id, item.id, { quantity: 2 })
  const approved = await quoteSvc.approveQuote(rev.id, 'admin')
  assert.equal(approved.status, 'approved')
  // the original is still sent and uneditable
  await assert.rejects(quoteSvc.addQuoteItem('Q1', 'p2', 1), /can no longer be edited/)
  assert.equal(baseQ.rows.find(q => q.id === 'Q1').status, 'superseded')
})

test('budget capture only runs while the budget prompt is open and never swallows normal messages', async () => {
  await type('25000'); assert.equal(P.telegramSession.rows.length, 0)
  await tap('aj:o:Q1'); await type('25000')   // no prompt open -> not consumed as a budget
  assert.equal(P.telegramSession.rows[0].data.budget, null)
  await tap('aj:b'); await type('SKIP'); assert.equal(P.telegramSession.rows[0].data.awaitingBudget, null)
  const { parseBudget } = require('../src/services/productAdjustmentService')
  assert.deepEqual(['25000', '₦25,000', '25k', '1.5m', 'abc', '5', '999999999999'].map(parseBudget), [25000, 25000, 25000, 1500000, null, null, null])
})

test('cancel discards the draft and leaves the quote unchanged', async () => {
  await tap('aj:o:Q1'); await tap('aj:x')
  assert.equal(P.telegramSession.rows.length, 0); assert.equal(revisions().length, 0)
  await tap('aj:s:1'); assert.equal(revisions().length, 0)  // submit after cancel does nothing
})
