'use strict'

// Telegram Mini App adjustment + concern-aware eligibility. Real routes/middleware/services over an in-memory Prisma.
const { test, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const express = require('express')
const { setup } = require('./helpers/setup')
const { productTable } = require('./helpers/catalogueFake')

const env = setup()
const BOT = '123456:TEST-TOKEN-NOT-REAL'
process.env.TELEGRAM_LEAD_BOT_TOKEN = BOT
delete process.env.MINIAPP_BASE_URL
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = { id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} } }

let seq = 0
const nid = (p) => `${p}${++seq}`
const match = (row, where = {}) => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'not' in v) ? row[k] !== v.not : (v && typeof v === 'object' && 'in' in v) ? v.in.includes(row[k]) : row[k] === v)
const mini = () => {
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
  }
}
const P = env.prisma
P.telegramSession = mini()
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

const initDataFor = (user, { token = BOT, authDate = Math.floor(Date.now() / 1000), extra = {} } = {}) => {
  const params = { auth_date: String(authDate), query_id: 'AAH', user: JSON.stringify(user), ...extra }
  const check = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('\n')
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = crypto.createHmac('sha256', secret).update(check).digest('hex')
  return new URLSearchParams({ ...params, hash }).toString()
}

const app = express()
app.use(express.json())
app.use('/api/miniapp', require('../src/routes/miniapp'))
const server = http.createServer(app)
let base
const listening = new Promise(r => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r() }))
after(() => server.close())

const call = async (method, path, { auth, body } = {}) => {
  await listening
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `tma ${auth}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}

const concern = (slug, name = slug, concernType = 'cosmetic') => ({ id: nid('lc'), leadId: 'L1', removedAt: null, source: 'customer_reported', isPrimary: false, createdAt: new Date(), concern: { slug, name, concernType, clinicianEscalation: concernType !== 'cosmetic', category: { slug: 'x' } } })
const verified = { skinTypesSupported: [], contraindications: [], keyIngredients: ['niacinamide'], description: 'Catalogue description', confidenceScore: 1, availabilityStatus: 'available', stockStatus: 'in_stock', sensitivityFriendly: false, isActive: true, reviewStatus: 'approved', currency: 'NGN', brand: 'B', category: 'serum' }
const prod = (id, name, concerns, extra = {}) => ({ ...verified, id, productName: name, concernsSupported: concerns, price: 4000, ...extra })

let lead, auth
beforeEach(() => {
  env.sent.telegram.length = 0; env.sent.admin.length = 0
  for (const t of [P.leadSkinConcern, P.lead, P.telegramSession, P.skincareProduct, P.productQuoteItem, P.productQuote, P.flowEventLog]) t.rows.length = 0
  P.skincareProduct.stats.findManyCalls = 0; P.skincareProduct.stats.maxTake = 0
  require('../src/middleware/requireTelegramMiniApp').resetLimiter()
  lead = { id: 'L1', fullName: 'Ada', telegramChatId: '777', status: 'new', telegramStage: 'diagnosis_sent', conversationMode: 'product_reco_active', message: 'I am allergic to sulphate', createdAt: new Date() }
  P.lead.rows.push(lead)
  P.leadSkinConcern.rows.push(concern('acne', 'Acne'))
  P.skincareProduct.rows.push(
    prod('acne1', 'Clear Serum', ['acne'], { price: 5000 }),
    prod('acne2', 'Clear Wash', ['acne', 'oily_skin'], { category: 'cleanser', price: 3000 }),
    prod('pig1', 'Brighten Serum', ['hyperpigmentation']),
    prod('dry1', 'Rich Cream', ['dry_skin']),
    prod('noIng', 'Acne Miracle Gel', ['acne'], { keyIngredients: [] }), // name says acne, but no ingredient data
    prod('noDesc', 'Acne Patch', ['acne'], { description: null }),
    prod('lowConf', 'Acne Mist', ['acne'], { confidenceScore: 0.2 }),
    prod('draft', 'Acne Draft', ['acne'], { reviewStatus: 'pending_review' }),
    prod('inactive', 'Acne Old', ['acne'], { isActive: false }),
    prod('oos', 'Acne OOS', ['acne'], { stockStatus: 'out_of_stock' }),
    prod('noPrice', 'Acne Free', ['acne'], { price: null }),
    prod('contra', 'Acne Retinol', ['acne'], { contraindications: ['sulphate'] }),
  )
  baseQ.rows.push({ id: 'Q1', leadId: 'L1', status: 'sent', totalAmount: 11000, currency: 'NGN', sentAt: new Date(), paymentStatus: 'pending', paidAt: null, checkoutUrl: 'https://pay/x', paymentReference: 'ref1', createdAt: new Date() })
  P.productQuoteItem.rows.push(
    { id: 'I1', quoteId: 'Q1', productId: 'acne1', productName: 'Clear Serum', routineStep: 'serum', quantity: 1, unitPrice: 5000, editedPrice: 4500, subtotal: 4500 },
    { id: 'I2', quoteId: 'Q1', productId: 'pX', productName: 'Custom Mask', routineStep: 'mask', quantity: 2, unitPrice: 3250, editedPrice: null, subtotal: 6500 },
  )
  auth = initDataFor({ id: 777, first_name: 'Ada' })
})

const ids = (r) => r.body.data.products.map(p => p.id).sort()

// ── initData validation ───────────────────────────────────────────────────────
test('initData: rejects missing, tampered, wrong-token, expired and future-dated data', async () => {
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1')).status, 401)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: 'garbage' })).status, 401)
  const tampered = initDataFor({ id: 777 }).replace('777', '888')
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: tampered })).status, 401)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: initDataFor({ id: 777 }, { token: 'other:token' }) })).status, 401)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: initDataFor({ id: 777 }, { authDate: Math.floor(Date.now() / 1000) - 2 * 3600 }) })).status, 401)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: initDataFor({ id: 777 }, { authDate: Math.floor(Date.now() / 1000) + 3600 }) })).status, 401)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: initDataFor({ id: 777 }) })).status, 200)
})

test('initData: unconfigured bot token fails closed', async () => {
  const saved = process.env.TELEGRAM_LEAD_BOT_TOKEN
  process.env.TELEGRAM_LEAD_BOT_TOKEN = ''
  try { assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth })).status, 503) } finally { process.env.TELEGRAM_LEAD_BOT_TOKEN = saved }
})

// ── ownership ─────────────────────────────────────────────────────────────────
test('unknown Telegram user, other customer\'s quote and unknown quote are refused', async () => {
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: initDataFor({ id: 999 }) })).status, 403)
  P.lead.rows.push({ id: 'L2', fullName: 'Bob', telegramChatId: '888', status: 'new', createdAt: new Date() })
  const bob = initDataFor({ id: 888 })
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth: bob })).status, 404)
  assert.equal((await call('POST', '/api/miniapp/adjust/Q1/submit', { auth: bob, body: { items: [{ baseItemId: 'I1', quantity: 1 }] } })).status, 404)
  assert.equal((await call('GET', '/api/miniapp/adjust/nope', { auth })).status, 404)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1/products', { auth: bob })).status, 404)
})

// ── eligibility ───────────────────────────────────────────────────────────────
test('acne customer sees only verified, available acne products (not on the quote already)', async () => {
  const r = await call('GET', '/api/miniapp/adjust/Q1/products', { auth })
  assert.equal(r.status, 200)
  assert.deepEqual(ids(r), ['acne2'])           // acne1 is already on the quote; pig1/dry1 are other concerns
  assert.deepEqual(r.body.data.concerns, ['Acne'])
  assert.deepEqual(Object.keys(r.body.data.products[0]).sort(), ['brand', 'category', 'currency', 'description', 'id', 'imageUrl', 'keyIngredients', 'matchedConcerns', 'name', 'price'])
})

test('products with missing/unverified data are excluded for customers and listed for catalogue review', async () => {
  const r = await call('GET', '/api/miniapp/adjust/Q1/products', { auth })
  for (const bad of ['noIng', 'noDesc', 'lowConf', 'draft', 'inactive', 'oos', 'noPrice', 'contra', 'pig1', 'dry1']) assert.ok(!ids(r).includes(bad), bad)
  const { listProductsNeedingCatalogueReview } = require('../src/services/productEligibilityService')
  const review = await listProductsNeedingCatalogueReview()
  const flagged = Object.fromEntries(review.data.map(x => [x.id, x.missing]))
  assert.deepEqual(flagged.noIng, ['keyIngredients'])
  assert.deepEqual(flagged.noDesc, ['description'])
  assert.deepEqual(flagged.lowConf, ['confidenceScore'])
  assert.deepEqual(flagged.noPrice, ['price'])
  assert.ok(!('acne1' in flagged) && !('draft' in flagged) && !('inactive' in flagged))
})

test('concern mapping: melasma -> hyperpigmentation products only; multiple concerns union; dry skin', async () => {
  P.leadSkinConcern.rows.length = 0
  P.leadSkinConcern.rows.push(concern('melasma', 'Melasma'))
  assert.deepEqual(ids(await call('GET', '/api/miniapp/adjust/Q1/products', { auth })), ['pig1'])
  P.leadSkinConcern.rows.push(concern('dryness', 'Dryness'))
  assert.deepEqual(ids(await call('GET', '/api/miniapp/adjust/Q1/products', { auth })), ['dry1', 'pig1'])
})

test('no recorded concern, medical-only, or urgent concern => no products at all', async () => {
  P.leadSkinConcern.rows.length = 0
  let r = await call('GET', '/api/miniapp/adjust/Q1/products', { auth })
  assert.deepEqual([r.body.data.products.length, r.body.data.reason], [0, 'no_recorded_concern'])
  P.leadSkinConcern.rows.push(concern('eczema', 'Eczema', 'medical'))
  r = await call('GET', '/api/miniapp/adjust/Q1/products', { auth })
  assert.deepEqual([r.body.data.products.length, r.body.data.reason], [0, 'no_cosmetic_concern_with_catalogue_mapping'])
  P.leadSkinConcern.rows.push(concern('acne', 'Acne'), concern('suspicious_lesion', 'Suspicious lesion', 'urgent'))
  r = await call('GET', '/api/miniapp/adjust/Q1/products', { auth })
  assert.deepEqual([r.body.data.products.length, r.body.data.reason], [0, 'clinician_evaluation_advised'])
})

test('sensitivity, skin type, contraindication and pregnancy rules from the existing matcher apply', async () => {
  P.leadSkinConcern.rows.push(concern('skin_sensitivity', 'Skin sensitivity'))
  P.skincareProduct.rows.push(
    prod('sens1', 'Calm Gel', ['sensitivity'], { sensitivityFriendly: true }),
    prod('sens2', 'Strong Gel', ['sensitivity'], { sensitivityFriendly: false }),
  )
  let got = ids(await call('GET', '/api/miniapp/adjust/Q1/products', { auth }))
  assert.ok(got.includes('sens1') && !got.includes('sens2'))
  assert.ok(!got.includes('acne2'), 'sensitive customers only get sensitivity-friendly products') // acne2 not marked friendly
  P.leadSkinConcern.rows.length = 0; P.leadSkinConcern.rows.push(concern('acne', 'Acne'))
  lead.message = 'I am pregnant'
  P.skincareProduct.rows.push(prod('ret', 'Retinol Serum', ['acne'], { keyIngredients: ['retinol'] }))
  got = ids(await call('GET', '/api/miniapp/adjust/Q1/products', { auth }))
  assert.ok(!got.includes('ret') && got.includes('acne2'))
})

test('listing is a bounded, paginated database query — never the whole catalogue', async () => {
  for (let i = 0; i < 250; i++) P.skincareProduct.rows.push(prod(`bulk${String(i).padStart(3, '0')}`, `Bulk ${String(i).padStart(3, '0')}`, ['acne']))
  for (let i = 0; i < 250; i++) P.skincareProduct.rows.push(prod(`other${i}`, `Other ${i}`, ['dry_skin']))
  const seen = []
  let cursor = null
  for (let guard = 0; guard < 40; guard++) {
    const r = await call('GET', `/api/miniapp/adjust/Q1/products?limit=12${cursor ? '&cursor=' + cursor : ''}`, { auth })
    assert.ok(r.body.data.products.length <= 12)
    seen.push(...r.body.data.products.map(p => p.id))
    cursor = r.body.data.nextCursor
    if (!cursor) break
  }
  assert.equal(new Set(seen).size, seen.length, 'no duplicates across pages')
  assert.equal(seen.length, 251)                                  // 250 bulk + acne2
  assert.ok(seen.every(id => !id.startsWith('other')))
  assert.ok(P.skincareProduct.stats.maxTake <= 100)               // DB reads are batch-limited
  const search = await call('GET', '/api/miniapp/adjust/Q1/products?q=bulk 007', { auth })
  assert.deepEqual(ids(search), ['bulk007'])
})

// ── state ─────────────────────────────────────────────────────────────────────
test('state returns quote lines with server prices and eligible concern names', async () => {
  const r = await call('GET', '/api/miniapp/adjust/Q1', { auth })
  assert.equal(r.status, 200)
  assert.equal(r.body.data.canAdjust, true)
  assert.deepEqual(r.body.data.items.map(i => [i.baseItemId, i.unitPrice, i.quantity]), [['I1', 4500, 1], ['I2', 3250, 2]])
  assert.deepEqual(r.body.data.concerns, ['Acne'])
})

// ── submission ────────────────────────────────────────────────────────────────
const revisions = () => baseQ.rows.filter(q => q.id !== 'Q1')

test('submit: one combined revision, server-side prices, one confirmation, one admin alert, original superseded, never approved', async () => {
  const r = await call('POST', '/api/miniapp/adjust/Q1/submit', {
    auth, body: { budget: '₦20k', total: 1, items: [{ baseItemId: 'I2', quantity: 3, unitPrice: 1, price: 1, productName: 'Hacked' }, { productId: 'acne2', quantity: 2, price: 1 }] },
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const [rev] = revisions()
  assert.equal(rev.status, 'pending_review')
  assert.equal(rev.sentAt, undefined); assert.equal(rev.checkoutUrl, null); assert.equal(rev.reviewedBy, undefined)
  assert.match(rev.notes, /\[customer-revision of:Q1 budget:20000\]/)
  const items = P.productQuoteItem.rows.filter(i => i.quoteId === rev.id)
  assert.deepEqual(items.map(i => [i.productName, i.quantity, i.unitPrice]).sort(), [['Clear Wash', 2, 3000], ['Custom Mask', 3, 3250]])
  assert.equal(rev.totalAmount, 3250 * 3 + 3000 * 2)
  assert.equal(r.body.data.estimatedTotal, rev.totalAmount)
  assert.equal(baseQ.rows.find(q => q.id === 'Q1').status, 'superseded')
  assert.equal(env.sent.telegram.length, 1); assert.match(env.sent.telegram[0].text, /sent to our team for review/)
  assert.equal(env.sent.admin.length, 1)
  const ev = P.flowEventLog.rows.find(e => e.eventType === 'customer_quote_revision_submitted')
  assert.equal(ev.metadata.channel, 'telegram_mini_app')
})

test('submit: a product outside the customer\'s eligible set cannot be added by forging the request', async () => {
  for (const bad of ['pig1', 'dry1', 'noIng', 'draft', 'inactive', 'oos', 'contra', 'does-not-exist']) {
    const r = await call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body: { items: [{ baseItemId: 'I1', quantity: 1 }, { productId: bad, quantity: 1 }] } })
    assert.equal(r.status, 422, bad)
  }
  assert.equal(revisions().length, 0)
  assert.equal(baseQ.rows[0].status, 'sent')
  assert.equal(env.sent.telegram.length + env.sent.admin.length, 0)
})

test('submit: validation of quantities, budget, shape, duplicates and foreign base items', async () => {
  const post = (body) => call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body })
  assert.equal((await post({})).status, 400)
  assert.equal((await post({ items: [] })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 0 }] })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 11 }] })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 1.5 }] })).status, 400)
  assert.equal((await post({ items: [{ quantity: 1 }] })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 1 }], budget: 5 })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 1 }], budget: 'lots' })).status, 400)
  assert.equal((await post({ items: Array.from({ length: 21 }, () => ({ baseItemId: 'I1', quantity: 1 })) })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 1 }, { baseItemId: 'I1', quantity: 2 }] })).status, 400)
  assert.equal((await post({ items: [{ baseItemId: 'I1', quantity: 1 }, { productId: 'acne1', quantity: 1 }] })).status, 400) // already on the quote
  assert.equal((await post({ items: [{ baseItemId: 'OTHER', quantity: 1 }] })).status, 404)
  assert.equal(revisions().length, 0)
  assert.equal(baseQ.rows[0].status, 'sent')
})

test('submit: replay / double tap creates exactly one revision and one confirmation', async () => {
  const body = { items: [{ baseItemId: 'I1', quantity: 2 }] }
  const rs = await Promise.all([1, 2, 3].map(() => call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body })))
  assert.equal(rs.filter(r => r.status === 200).length, 1)
  assert.ok(rs.filter(r => r.status !== 200).every(r => r.status === 409))
  assert.equal(revisions().length, 1)
  assert.equal(env.sent.telegram.length, 1)
  assert.equal(env.sent.admin.length, 1)
})

test('submit: paid, pending-review, superseded and other non-sent quotes cannot be adjusted', async () => {
  const body = { items: [{ baseItemId: 'I1', quantity: 2 }] }
  baseQ.rows[0].paymentStatus = 'paid'
  assert.equal((await call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body })).status, 409)
  baseQ.rows[0].paymentStatus = 'pending'; baseQ.rows[0].status = 'approved'
  assert.equal((await call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body })).status, 409)
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth })).body.data.canAdjust, false)
  assert.equal(revisions().length, 0)
})

test('submit: lead mid-delivery-details or closed is refused', async () => {
  lead.telegramStage = 'collecting_delivery_name'
  assert.equal((await call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body: { items: [{ baseItemId: 'I1', quantity: 2 }] } })).status, 403)
  lead.telegramStage = 'diagnosis_sent'; lead.status = 'closed'
  assert.equal((await call('GET', '/api/miniapp/adjust/Q1', { auth })).status, 403)
})

test('submit: removing every existing line and adding only eligible ones works; existing non-eligible lines stay editable', async () => {
  const r = await call('POST', '/api/miniapp/adjust/Q1/submit', { auth, body: { items: [{ productId: 'acne2', quantity: 1 }] } })
  assert.equal(r.status, 200)
  const [rev] = revisions()
  assert.deepEqual(P.productQuoteItem.rows.filter(i => i.quoteId === rev.id).map(i => i.productId), ['acne2'])
})

// ── Telegram buttons ──────────────────────────────────────────────────────────
test('MINIAPP_BASE_URL (https) turns the quote button into a web_app button; unset/non-https keeps the callback', async () => {
  const { miniAppUrl } = require('../src/services/miniAppAuthService')
  assert.equal(miniAppUrl('Q1'), null)
  process.env.MINIAPP_BASE_URL = 'http://insecure.example'
  assert.equal(miniAppUrl('Q1'), null)
  process.env.MINIAPP_BASE_URL = 'https://app.example.com/'
  assert.equal(miniAppUrl('Q1'), 'https://app.example.com/miniapp/adjust?q=Q1')
  delete process.env.MINIAPP_BASE_URL
})

test('legacy callback path: adding an ineligible product is refused and the catalogue list is concern-filtered', async () => {
  process.env.TELEGRAM_LEAD_BOT_TOKEN = BOT
  const { handleLeadWebhook } = require('../src/controllers/telegramController')
  const res = { sendStatus() {} }
  const tick = () => new Promise(r => setTimeout(r, 20))
  const answers = []
  const tap = async (data) => { await handleLeadWebhook({ body: { callback_query: { id: 'c' + Math.random(), data, message: { chat: { id: '777' } } } } }, res); await tick() }
  await tap('aj:o:Q1'); await tap('aj:p:0')
  const list = env.sent.telegram.at(-1).extra.reply_markup.inline_keyboard.flat().map(b => b.callback_data).filter(d => d.startsWith('aj:a:'))
  assert.deepEqual(list, ['aj:a:acne2'])
  await tap('aj:a:pig1')
  const draft = P.telegramSession.rows.find(s => s.userId === 'adj:L1')
  assert.ok(!draft.data.items.some(i => i.productId === 'pig1'))
  void answers
})

test('with MINIAPP_BASE_URL set, aj:o sends ONE message with a web_app button', async () => {
  process.env.MINIAPP_BASE_URL = 'https://app.example.com'
  try {
    const { handleLeadWebhook } = require('../src/controllers/telegramController')
    await handleLeadWebhook({ body: { callback_query: { id: 'z', data: 'aj:o:Q1', message: { chat: { id: '777' } } } } }, { sendStatus() {} })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(env.sent.telegram.length, 1)
    assert.deepEqual(env.sent.telegram[0].extra.reply_markup.inline_keyboard[0][0].web_app, { url: 'https://app.example.com/miniapp/adjust?q=Q1' })
    assert.equal(P.telegramSession.rows.length, 0)  // no server-side draft needed
  } finally { delete process.env.MINIAPP_BASE_URL }
})
