'use strict'

// Admin quote editor: add/remove catalogue products, search, totals, validation, approval gate.
const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

let seq = 0
const nid = () => 'q_' + ++seq
const db = { products: [], quotes: [], items: [], leads: [] }

const matchesWhere = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && 'contains' in v) return String(row[k] || '').toLowerCase().includes(v.contains.toLowerCase())
  return row[k] === v
})
const withItems = (q) => q && { ...q, items: db.items.filter(i => i.quoteId === q.id).map(i => ({ ...i })) }

const prisma = {
  skincareProduct: {
    findUnique: async ({ where }) => db.products.find(p => p.id === where.id) || null,
    findMany: async ({ where }) => db.products.filter(p => matchesWhere(p, where)),
    count: async ({ where }) => db.products.filter(p => matchesWhere(p, where)).length,
    update: async ({ where, data }) => { const p = db.products.find(x => x.id === where.id); Object.assign(p, data); return p },
  },
  productQuote: {
    findUnique: async ({ where }) => withItems(db.quotes.find(q => q.id === where.id)),
    findFirst: async () => null,
    update: async ({ where, data }) => { const q = db.quotes.find(x => x.id === where.id); Object.assign(q, data); return withItems(q) },
  },
  productQuoteItem: {
    findMany: async ({ where }) => db.items.filter(i => i.quoteId === where.quoteId).map(i => ({ ...i })),
    findUnique: async ({ where }) => db.items.find(i => i.id === where.id) || null,
    create: async ({ data }) => { const r = { id: nid(), editedPrice: null, ...data }; db.items.push(r); return { ...r } },
    update: async ({ where, data }) => { const r = db.items.find(i => i.id === where.id); Object.assign(r, data); return { ...r } },
    delete: async ({ where }) => { db.items = db.items.filter(i => i.id !== where.id) },
  },
  lead: { update: async ({ data }) => data, findUnique: async () => ({ id: 'l1', fullName: 'Test Lead', telegramChatId: '1', email: null }) },
  messageLog: { create: async () => ({}) },
  flowEventLog: { create: async () => ({}) },
}

const stub = (rel, exports) => {
  const id = require.resolve(path.join(__dirname, '..', 'src', rel))
  require.cache[id] = { id, filename: id, loaded: true, exports }
}
stub('lib/prisma.js', prisma)
// Stand-in for the session check only: role comes from x-role. Permission rules are the REAL adminAuthService.can.
const adminAuth = require('../src/services/adminAuthService')
const fakeAuth = (req, res, next) => (req.headers['x-admin'] ? next() : res.status(401).json({ success: false }))
fakeAuth.permission = (perm) => (req, res, next) => {
  if (!req.headers['x-admin']) return res.status(401).json({ success: false })
  return adminAuth.can(req.headers['x-role'] || 'super_admin', perm) ? next() : res.status(403).json({ success: false, message: 'Your role is not permitted to do this' })
}
stub('middleware/requireAuth.js', fakeAuth)
stub('services/telegramService.js', { sendTelegramToUser: async () => ({ success: true }), sendTelegramMessage: async () => ({}) })
stub('services/productMatchService.js', { matchProductsForLeadId: async () => null })
stub('services/productIngestionService.js', {})
stub('services/adapters/manualProductAdapter.js', {})
stub('services/productImageService.js', {})

const express = require('express')
const quoteSvc = require('../src/services/productQuoteService')
const router = require('../src/routes/products')

let server, base
async function call(method, p, body, admin = true, role) {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(admin ? { 'x-admin': '1' } : {}), ...(role ? { 'x-role': role } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}

before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/products', router)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}/api/products`
})
after(() => server.close())

beforeEach(() => {
  db.products = [
    { id: 'p1', productName: 'Vitamin C Serum', category: 'serum', description: 'Brightens', price: 5000, isActive: true, reviewStatus: 'approved' },
    { id: 'p2', productName: 'Gentle Cleanser', category: 'cleanser', price: 3000, isActive: true, reviewStatus: 'approved' },
    { id: 'p3', productName: 'Old Cream', category: 'moisturizer', price: 1000, isActive: false, reviewStatus: 'approved' },
    { id: 'p4', productName: 'Draft Toner', category: 'toner', price: 1000, isActive: true, reviewStatus: 'pending_review' },
  ]
  db.quotes = [{ id: 'qt1', leadId: 'l1', status: 'pending_review', totalAmount: 5000 }]
  db.items = [{ id: 'i1', quoteId: 'qt1', productId: 'p1', productName: 'Vitamin C Serum', quantity: 1, unitPrice: 5000, editedPrice: null, subtotal: 5000 }]
})

const total = () => db.quotes[0].totalAmount

test('search finds catalogue products by name (active only by default)', async () => {
  const r = await call('GET', '/?search=cleanser&reviewStatus=approved')
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.data.map(p => p.id), ['p2'])
  const none = await call('GET', '/?search=old%20cream')
  assert.equal(none.json.data.length, 0) // inactive hidden
})

test('adding a product copies catalogue details/price and recomputes total', async () => {
  const r = await call('POST', '/quotes/qt1/items', { productId: 'p2', quantity: 2 })
  assert.equal(r.status, 201)
  const it = r.json.data.item
  assert.equal(it.productName, 'Gentle Cleanser')
  assert.equal(it.routineStep, 'cleanser')
  assert.equal(it.unitPrice, 3000)
  assert.equal(it.subtotal, 6000)
  assert.equal(total(), 5000 + 6000)
  assert.equal(r.json.data.quote.items.length, 2)
})

test('adding multiple products accumulates the total', async () => {
  db.products.push({ id: 'p5', productName: 'SPF 50', category: 'sunscreen', price: 4000, isActive: true, reviewStatus: 'approved' })
  await call('POST', '/quotes/qt1/items', { productId: 'p2' })
  await call('POST', '/quotes/qt1/items', { productId: 'p5' })
  assert.equal(db.items.length, 3)
  assert.equal(total(), 5000 + 3000 + 4000)
})

test('duplicate product is rejected', async () => {
  const r = await call('POST', '/quotes/qt1/items', { productId: 'p1' })
  assert.equal(r.status, 409)
  assert.equal(db.items.length, 1)
})

test('inactive, unreviewed, unknown products and bad quantities are rejected', async () => {
  for (const productId of ['p3', 'p4', 'nope']) {
    const r = await call('POST', '/quotes/qt1/items', { productId })
    assert.equal(r.status, 404, productId)
  }
  for (const quantity of [0, -1, 1.5, 'x']) {
    const r = await call('POST', '/quotes/qt1/items', { productId: 'p2', quantity })
    assert.equal(r.status, 400)
  }
  assert.equal(db.items.length, 1)
})

test('removing a product recomputes total; item of another quote is not removable', async () => {
  await call('POST', '/quotes/qt1/items', { productId: 'p2', quantity: 2 })
  const added = db.items.find(i => i.productId === 'p2')
  db.quotes.push({ id: 'qt2', leadId: 'l2', status: 'pending_review', totalAmount: 0 })
  const wrong = await call('DELETE', `/quotes/qt2/items/${added.id}`)
  assert.equal(wrong.status, 404)
  const r = await call('DELETE', `/quotes/qt1/items/${added.id}`)
  assert.equal(r.status, 200)
  assert.equal(total(), 5000)
  assert.equal(db.items.length, 1)
})

test('quantity edits keep subtotal/total calculations', async () => {
  const r = await call('PATCH', '/quotes/qt1/items/i1', { quantity: 3 })
  assert.equal(r.status, 200)
  assert.equal(db.items[0].subtotal, 15000)
  assert.equal(total(), 15000)
  const bad = await call('PATCH', '/quotes/qt1/items/i1', { quantity: 0 })
  assert.equal(bad.status, 400)
  assert.equal(total(), 15000)
})

test('empty quote cannot be approved; valid quote can', async () => {
  await call('DELETE', '/quotes/qt1/items/i1')
  const empty = await call('POST', '/quotes/qt1/review', { action: 'approve' })
  assert.equal(empty.status, 400)
  assert.equal(db.quotes[0].status, 'pending_review')
  await call('POST', '/quotes/qt1/items', { productId: 'p2' })
  const ok = await call('POST', '/quotes/qt1/review', { action: 'approve' })
  assert.equal(ok.status, 200)
  assert.equal(db.quotes[0].status, 'approved')
})

test('approved quotes cannot be edited (must stay behind review) and adding never sends', async () => {
  db.quotes[0].status = 'approved'
  assert.equal((await call('POST', '/quotes/qt1/items', { productId: 'p2' })).status, 409)
  assert.equal((await call('DELETE', '/quotes/qt1/items/i1')).status, 409)
  assert.equal(db.quotes[0].status, 'approved')
  assert.equal(db.quotes[0].sentAt, undefined)
})

test('sending a pending-review quote is still blocked until admin approval', async () => {
  const r = await call('POST', '/leads/l1/send-quote', { quoteId: 'qt1' })
  assert.equal(r.status, 403)
})

test('routes require admin auth', async () => {
  assert.equal((await call('POST', '/quotes/qt1/items', { productId: 'p2' }, false)).status, 401)
  assert.equal((await call('DELETE', '/quotes/qt1/items/i1', null, false)).status, 401)
})

test('regression: review "send" cannot mark a quote sent without approval', async () => {
  const r = await call('POST', '/quotes/qt1/review', { action: 'send' })
  assert.equal(r.status, 403)
  assert.equal(db.quotes[0].status, 'pending_review')
  assert.equal(db.quotes[0].sentAt, undefined)
  // approved status without a recorded review is also not enough
  db.quotes[0].status = 'approved'
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'send' })).status, 403)
  assert.notEqual(db.quotes[0].status, 'sent')
})

test('regression: review "send" works only after genuine approval', async () => {
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'approve' })).status, 200)
  const r = await call('POST', '/quotes/qt1/review', { action: 'send' })
  assert.equal(r.status, 200)
  assert.equal(db.quotes[0].status, 'sent')
})

test('regression: a sent quote cannot be re-approved back to approved', async () => {
  db.quotes[0].status = 'sent'
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'approve' })).status, 409)
  assert.equal(db.quotes[0].status, 'sent')
})

test('regression: editing a quote price never changes the catalogue price', async () => {
  const r = await call('PATCH', '/quotes/qt1/items/i1', { editedPrice: 4200 })
  assert.equal(r.status, 200)
  assert.equal(db.items[0].editedPrice, 4200)
  assert.equal(db.items[0].subtotal, 4200)
  assert.equal(total(), 4200)
  assert.equal(db.products.find(p => p.id === 'p1').price, 5000)
})

test('regression: price/quantity edits are blocked once approved or sent', async () => {
  db.quotes[0].status = 'approved'
  assert.equal((await call('PATCH', '/quotes/qt1/items/i1', { editedPrice: 1 })).status, 409)
  assert.equal(db.items[0].editedPrice, null)
})

test('regression: invalid prices rejected and items of other quotes not editable', async () => {
  assert.equal((await call('PATCH', '/quotes/qt1/items/i1', { editedPrice: -5 })).status, 400)
  db.quotes.push({ id: 'qt2', leadId: 'l2', status: 'pending_review', totalAmount: 0 })
  assert.equal((await call('PATCH', '/quotes/qt2/items/i1', { quantity: 9 })).status, 404)
  assert.equal(db.items[0].quantity, 1)
})

test('end to end: add, remove, qty, price edit, approve, send keep totals consistent', async () => {
  await call('POST', '/quotes/qt1/items', { productId: 'p2', quantity: 2 })      // 5000 + 6000
  assert.equal(total(), 11000)
  const added = db.items.find(i => i.productId === 'p2')
  await call('PATCH', `/quotes/qt1/items/${added.id}`, { quantity: 1, editedPrice: 2500 }) // 5000 + 2500
  assert.equal(total(), 7500)
  await call('PATCH', '/quotes/qt1/items/i1', { quantity: 2 })                   // 10000 + 2500
  assert.equal(total(), 12500)
  await call('DELETE', `/quotes/qt1/items/${added.id}`)
  assert.equal(total(), 10000)
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'approve' })).status, 200)
  assert.equal(total(), 10000)
  assert.equal((await call('POST', '/quotes/qt1/items', { productId: 'p2' })).status, 409)
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'send' })).status, 200)
  assert.equal(db.products.find(p => p.id === 'p1').price, 5000)
  assert.equal(db.products.find(p => p.id === 'p2').price, 3000)
})

test('regression: Super Admin can approve and send; Skincare Admin cannot approve or send', async () => {
  // Skincare Admin: blocked from approve, review-send and send-quote; quote left untouched
  const a = await call('POST', '/quotes/qt1/review', { action: 'approve' }, true, 'skincare_admin')
  assert.equal(a.status, 403)
  assert.equal(db.quotes[0].status, 'pending_review')

  // Super Admin approves
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'approve' }, true, 'super_admin')).status, 200)
  assert.equal(db.quotes[0].status, 'approved')

  // Skincare Admin still cannot send an approved quote
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'send' }, true, 'skincare_admin')).status, 403)
  assert.equal((await call('POST', '/leads/l1/send-quote', { quoteId: 'qt1' }, true, 'skincare_admin')).status, 403)
  assert.equal(db.quotes[0].status, 'approved')

  // Super Admin can send
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'send' }, true, 'super_admin')).status, 200)
  assert.equal(db.quotes[0].status, 'sent')
})

test('regression: clinical reviewer cannot approve; unapproved quote cannot be sent even by Super Admin', async () => {
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'approve' }, true, 'clinical_reviewer')).status, 403)
  assert.equal((await call('POST', '/quotes/qt1/review', { action: 'send' }, true, 'super_admin')).status, 403)
  assert.equal((await call('POST', '/leads/l1/send-quote', { quoteId: 'qt1' }, true, 'super_admin')).status, 403)
  assert.equal(db.quotes[0].status, 'pending_review')
})

test('regression: Skincare Admin keeps product/quote editing and catalogue access', async () => {
  const role = 'skincare_admin'
  assert.equal((await call('GET', '/?search=serum', null, true, role)).status, 200)
  assert.equal((await call('POST', '/quotes/qt1/items', { productId: 'p2' }, true, role)).status, 201)
  const added = db.items.find(i => i.productId === 'p2')
  assert.equal((await call('PATCH', `/quotes/qt1/items/${added.id}`, { quantity: 2 }, true, role)).status, 200)
  assert.equal((await call('DELETE', `/quotes/qt1/items/${added.id}`, null, true, role)).status, 200)
  assert.equal(adminAuth.can('super_admin', 'quote:approve'), true)
  assert.equal(adminAuth.can('skincare_admin', 'quote:approve'), false)
})

test('service: totals use editedPrice when present', async () => {
  db.items[0].editedPrice = 4500
  await quoteSvc.recomputeQuoteTotal('qt1')
  assert.equal(total(), 4500)
})
