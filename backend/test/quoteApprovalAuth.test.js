'use strict'

// Real auth stack (sessions, legacy shared password, roles) against the real quote routes:
// the legacy shared password must not be a way around Super Admin-only quote approval.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.ADMIN_PASSWORD = 'legacy-shared-password'
const quotes = [{ id: 'qt1', leadId: 'l1', status: 'pending_review', totalAmount: 5000, reviewedAt: null }]
const items = [{ id: 'i1', quoteId: 'qt1', productId: 'p1', quantity: 1, unitPrice: 5000, editedPrice: null }]
env.prisma.productQuote = {
  findUnique: async ({ where }) => { const q = quotes.find(x => x.id === where.id); return q && { ...q, items: items.map(i => ({ ...i })) } },
  update: async ({ where, data }) => { const q = quotes.find(x => x.id === where.id); Object.assign(q, data); return { ...q, items: items.map(i => ({ ...i })) } },
}
env.prisma.lead.update = async ({ data }) => data
for (const f of ['services/productMatchService.js', 'services/productIngestionService.js', 'services/adapters/manualProductAdapter.js', 'services/productImageService.js']) {
  const id = require.resolve(env.src(f))
  require.cache[id] = { id, filename: id, loaded: true, exports: {} }
}
const express = require('express')
const adminAuth = require('../src/services/adminAuthService')
const authRouter = require('../src/routes/auth')
const productsRouter = require('../src/routes/products')

let server, base
const sessions = new Map()
const PW = 'correct-horse-battery'
async function call(method, path, { sid, body } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-sid': sid }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}
const approve = (sid) => call('POST', '/api/products/quotes/qt1/review', { sid, body: { action: 'approve' } })
const reset = () => { quotes[0].status = 'pending_review'; quotes[0].reviewedAt = null }

before(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const sid = req.headers['x-sid'] || 's0'
    if (!sessions.has(sid)) sessions.set(sid, { destroy: (cb) => { sessions.delete(sid); cb() } })
    req.session = sessions.get(sid)
    req.sessionID = sid
    next()
  })
  app.use('/api/auth', authRouter)
  app.use('/api/products', productsRouter)
  await new Promise((r) => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('bootstrap (no accounts yet): the shared password session is Super Admin and can approve', async () => {
  assert.equal((await call('POST', '/api/auth/login', { sid: 'boot', body: { password: 'legacy-shared-password' } })).status, 200)
  assert.equal((await approve('boot')).status, 200)
  reset()
})

test('once accounts exist the shared password cannot approve: login refused, old bootstrap session dead', async () => {
  await adminAuth.createUser({ email: 'root@x.com', name: 'Root', role: 'super_admin', password: PW })
  await adminAuth.createUser({ email: 'skin@x.com', name: 'Skin', role: 'skincare_admin', password: PW })

  assert.equal((await approve('boot')).status, 401, 'pre-existing shared-password session no longer works')
  assert.equal((await call('POST', '/api/auth/login', { sid: 'fresh', body: { password: 'legacy-shared-password' } })).status, 401)
  assert.equal((await approve('fresh')).status, 401)
  assert.equal(quotes[0].status, 'pending_review')
})

test('a signed-in Skincare Admin cannot escalate with the shared password, and still cannot approve', async () => {
  assert.equal((await call('POST', '/api/auth/login', { sid: 'skin', body: { email: 'skin@x.com', password: PW } })).status, 200)
  // attempt to swap the session to the legacy identity
  assert.equal((await call('POST', '/api/auth/login', { sid: 'skin', body: { password: 'legacy-shared-password' } })).status, 401)
  const me = (await call('GET', '/api/auth/me', { sid: 'skin' })).json
  assert.equal(me.role, 'skincare_admin')
  assert.equal(me.legacy, false)
  assert.equal((await approve('skin')).status, 403)
  assert.equal(quotes[0].status, 'pending_review')
})

test('Super Admin (individual account) can still approve', async () => {
  assert.equal((await call('POST', '/api/auth/login', { sid: 'root', body: { email: 'root@x.com', password: PW } })).status, 200)
  assert.equal((await approve('root')).status, 200)
  assert.equal(quotes[0].status, 'approved')
})
