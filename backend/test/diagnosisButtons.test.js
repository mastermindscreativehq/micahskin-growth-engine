'use strict'

// Post-diagnosis inline buttons run the SAME handlers as the typed keywords (real controller, brain,
// conversion engine and assessment service; only Prisma and Telegram delivery are fake).
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.TELEGRAM_LEAD_BOT_TOKEN = ''
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = { id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} } }
const { handleLeadWebhook } = require('../src/controllers/telegramController')
const conversion = require('../src/services/conversionEngineService')
const assess = require('../src/services/skinAssessmentService')

const tick = () => new Promise((r) => setTimeout(r, 30))
const res = { sendStatus() {} }
const key = (n, extra = {}) => ({ id: 'L' + n, fullName: 'Ada B', telegramChatId: 'c' + n, diagnosisSent: true, status: 'new', telegramStage: 'diagnosis_sent', conversationMode: 'diagnosis_sent', currentFlow: 'diagnosis_sent', primaryConcern: 'acne', ...extra })
let n = 0
const mk = (extra) => { const l = key(++n, extra); env.prisma.lead.rows.push(l); return l }
const row = (l) => env.prisma.lead.rows.find((x) => x.id === l.id)
const click = async (l, kind, chat = l.telegramChatId) => { await handleLeadWebhook({ body: { callback_query: { id: 'q' + Math.random(), data: `dx:${kind}:${l.id}`, message: { chat: { id: chat } } } } }, res); await tick() }
const type = async (l, text) => { await handleLeadWebhook({ body: { message: { chat: { id: l.telegramChatId }, text } } }, res); await tick() }
const msgs = (l) => env.sent.telegram.filter((m) => m.chatId === l.telegramChatId).map((m) => m.text)
const strip = (o) => ({ mode: o.conversationMode, stage: o.telegramStage, bot: o.lastBotIntent, user: o.lastUserIntent, acad: o.academyPitchCount || 0, cons: o.consultOfferCount || 0 })

for (const [kind, word] of [['p', 'PRODUCT'], ['c', 'HUMAN CONSULT'], ['a', 'ACADEMY']]) {
  test(`button ${kind} produces the same messages and lead state as typing ${word}`, async () => {
    const a = mk(), b = mk()
    await click(a, kind); await type(b, word)
    assert.ok(msgs(a).length >= 1)
    assert.deepEqual(msgs(a).map((m) => m.replace(a.id, 'ID')), msgs(b).map((m) => m.replace(b.id, 'ID')))
    assert.deepEqual(strip(row(a)), strip(row(b)))
  })
}

test('products button does not redirect urgent leads: same as the PRODUCT keyword', async () => {
  const a = mk({ urgencyLevel: 'high' }), b = mk({ urgencyLevel: 'high' })
  await click(a, 'p'); await type(b, 'PRODUCT')
  assert.deepEqual(strip(row(a)), strip(row(b)))
  assert.equal(row(a).telegramStage, 'collecting_delivery_name')
})

test('double tap sends once; no product is sent automatically', async () => {
  const l = mk()
  await click(l, 'a'); await click(l, 'a')
  assert.equal(msgs(l).length, 1)
  const p = mk(); await click(p, 'p')
  assert.ok(msgs(p).every((m) => !/₦|paystack/i.test(m)))
})

test('another customer\'s chat, undiagnosed, closed and locked-academy leads are ignored', async () => {
  const l = mk(); await click(l, 'p', 'someone-else'); assert.equal(msgs(l).length, 0)
  const u = mk({ diagnosisSent: false, telegramStage: 'intake' }); await click(u, 'c'); assert.equal(msgs(u).length, 0)
  const c = mk({ status: 'closed' }); await click(c, 'a'); assert.equal(msgs(c).length, 0)
  const k = mk({ currentFlow: 'academy_locked' }); await click(k, 'a'); assert.equal(msgs(k).length, 0)
})

test('mid delivery-collection and deep-consult states are respected', async () => {
  const d = mk({ telegramStage: 'collecting_delivery_city' }); await click(d, 'c'); assert.equal(msgs(d).length, 0)
  const x = mk({ conversationMode: 'deep_consult_active' }); await click(x, 'a'); assert.equal(msgs(x).length, 0)
  const y = mk({ conversationMode: 'deep_consult_active' }); await click(y, 'p')
  assert.equal(row(y).telegramStage, 'collecting_delivery_name')
})

test('/start and keywords are unchanged', async () => {
  const l = mk(); await type(l, '/start'); assert.match(msgs(l)[0], /Welcome back/)
})

test('Super Admin manual actions still work on the same lead', async () => {
  for (const actionType of ['product_offer', 'consult_offer', 'academy_offer', 'resend_payment']) {
    const l = mk()
    const r = await conversion.sendManualConversionAction({ leadId: l.id, actionType, adminName: 'admin' })
    assert.equal(r.success, true, actionType)
    assert.ok(msgs(l).length >= 1)
  }
  const l = mk(); assert.equal((await conversion.sendManualConversionAction({ leadId: l.id, actionType: 'custom_message', customMessage: 'hi' })).success, true)
})

test('delivered assessment carries the three buttons on the last message only; dermatologist label only when reviewed', async () => {
  const L = mk({ diagnosisSent: false, email: null, phone: null })
  const ids = { p: `dx:p:${L.id}`, c: `dx:c:${L.id}`, a: `dx:a:${L.id}` }
  for (const reviewed of [false, true]) {
    const a = await env.prisma.skinAssessment.create({ data: { leadId: L.id, status: 'approved', version: 1, approvedVersion: 1, customerText: 'Report ' + reviewed, productMatches: [] } })
    if (reviewed) await env.prisma.skinAssessmentEvent.create({ data: { assessmentId: a.id, action: 'clinical_note', actor: 'admin:derm:clinical_reviewer', version: 1 } })
    const before = env.sent.telegram.length
    await assess.sendAssessment(a.id, 'admin:t')
    const m = env.sent.telegram.slice(before)
    assert.equal(m.length, 1)
    assert.deepEqual(m[0].extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), Object.values(ids))
    assert.equal(/Dermatologist-reviewed/.test(m[0].text), reviewed)
  }
})
