'use strict'

// Regression: Super Admin flow controls (PATCH /api/leads/:id/flow) keep working and interact correctly with the inline buttons.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.TELEGRAM_LEAD_BOT_TOKEN = ''
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = { id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} } }
const express = require('express')
const leadsRouter = require('../src/routes/leads')
const { handleLeadWebhook } = require('../src/controllers/telegramController')

let server, base
before(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.session = req.headers['x-test-auth'] ? { authenticated: true } : {}; req.sessionID = 's'; next() })
  app.use('/api/leads', leadsRouter)
  server = http.createServer(app)
  await new Promise((r) => server.listen(0, r))
  base = `http://127.0.0.1:${server.address().port}/api/leads`
})
after(() => server.close())

let n = 0
const mk = () => { const l = { id: 'A' + ++n, fullName: 'Ada', telegramChatId: 'a' + n, diagnosisSent: true, diagnosisStatus: 'sent', primaryConcern: 'acne', status: 'new', telegramStage: 'diagnosis_sent', conversationMode: 'diagnosis_sent', currentFlow: 'diagnosis_sent' }; env.prisma.lead.rows.push(l); return l }
const patch = (l, flow, auth = true) => fetch(`${base}/${l.id}/flow`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...(auth ? { 'x-test-auth': '1' } : {}) }, body: JSON.stringify({ flow, reason: 'CRM: test' }) })
const tap = async (l, kind) => { await handleLeadWebhook({ body: { callback_query: { id: 'q', data: `dx:${kind}:${l.id}`, message: { chat: { id: l.telegramChatId } } } } }, { sendStatus() {} }); await new Promise((r) => setTimeout(r, 30)) }
const sentTo = (l) => env.sent.telegram.filter((m) => m.chatId === l.telegramChatId).length

for (const flow of ['diagnosis_sent', 'product_quote_pending_review', 'deep_consult_active', 'human_consult_pending', 'academy_locked', 'closed']) {
  test(`admin forces ${flow}: flow set, event logged, diagnosis context retained`, async () => {
    const l = mk()
    const r = await patch(l, flow)
    assert.equal(r.status, 200)
    assert.equal(l.currentFlow, flow)
    assert.equal(l.primaryConcern, 'acne'); assert.equal(l.diagnosisSent, true); assert.equal(l.diagnosisStatus, 'sent')
    assert.ok(env.prisma.flowEventLog.rows.some((e) => e.leadId === l.id && e.eventType === 'flow_forced_by_admin' && e.toFlow === flow))
    if (flow === 'academy_locked') assert.equal(l.leadStage, 'academy_locked')
    if (flow === 'closed') assert.equal(l.status, 'closed')
  })
}

test('flow control requires admin login and rejects unknown flows', async () => {
  const l = mk()
  assert.notEqual((await patch(l, 'closed', false)).status, 200)
  assert.equal((await patch(l, 'bogus')).status, 400)
  assert.equal(l.currentFlow, 'diagnosis_sent')
})

test('Lock Academy / Close Lead stop the matching buttons; other buttons still work', async () => {
  const locked = mk(); await patch(locked, 'academy_locked')
  await tap(locked, 'a'); assert.equal(sentTo(locked), 0)
  await tap(locked, 'c'); assert.equal(sentTo(locked), 1)
  const closed = mk(); await patch(closed, 'closed')
  for (const k of ['p', 'c', 'a']) await tap(closed, k)
  assert.equal(sentTo(closed), 0)
})

test('Force Product Flow / Human Consult keep the lead\'s buttons usable; no product or payment is sent', async () => {
  const l = mk(); await patch(l, 'product_quote_pending_review'); await tap(l, 'p')
  const m = env.sent.telegram.filter((x) => x.chatId === l.telegramChatId).map((x) => x.text)
  assert.equal(m.length, 1)
  assert.ok(m.every((t) => !/paystack|₦|checkout/i.test(t)))
  assert.equal(env.prisma.lead.rows.find((x) => x.id === l.id).telegramStage, 'collecting_delivery_name')
})

test('duplicate taps recorded by another instance (FlowEventLog) are not repeated', async () => {
  const l = mk()
  env.prisma.flowEventLog.rows.push({ id: 'x', leadId: l.id, eventType: 'dx_button_a', createdAt: new Date() })
  await tap(l, 'a'); assert.equal(sentTo(l), 0)
})
