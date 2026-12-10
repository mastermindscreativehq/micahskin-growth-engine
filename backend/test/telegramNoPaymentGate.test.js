'use strict'

/**
 * Regression: Telegram intake completion must run diagnoseLead() directly,
 * with NO Paystack/assessment payment gate. Run with: npm test
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const src = (f) => path.join(__dirname, '..', 'src', f)
const stub = (f, exports) => {
  const id = require.resolve(src(f))
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

const lead = { id: 'lead_1', imageUploadStatus: 'pending', imageUploadCount: 0, telegramChatId: '42' }
const updates = []
const diagnosed = []
let httpsCalled = false
require('https').request = () => { httpsCalled = true; throw new Error('https must not be used') }

const session = { userId: '42', stage: 'ASK_IMAGE', completed: false, answers: {} }
stub('lib/prisma.js', {
  lead: {
    findFirst: async () => lead,
    findUnique: async () => lead,
    update: async (a) => { updates.push(a.data); return { ...lead, ...a.data } },
  },
  leadSkinImage: { create: async () => ({}) },
  telegramSession: {
    findUnique: async () => session,
    upsert: async () => session,
    update: async () => session,
    updateMany: async () => ({}),
  },
})
stub('services/diagnosisEngineService.js', { diagnoseLead: async (id) => { diagnosed.push(id) } })
stub('services/telegramService.js', { sendTelegramToUser: async () => ({}), sendTelegramMessage: async () => ({}) })

const tick = () => new Promise((r) => setImmediate(r))

test('requireAssessmentPayment no longer exists', () => {
  const svc = require(src('services/assessmentPaymentService.js'))
  assert.equal(svc.requireAssessmentPayment, undefined)
  assert.equal(typeof svc.handleAssessmentPaymentWebhook, 'function')
})

test('5th photo completes intake and diagnoses directly, no payment stage', async () => {
  const { handleIncomingPhoto } = require(src('services/skinImageService.js'))
  const l = { ...lead, imageUploadCount: 4 }
  await handleIncomingPhoto({ photo: [{ file_id: 'f', file_unique_id: 'u' }], message_id: 1 }, l, '42')
  await tick(); await tick()
  assert.deepEqual(diagnosed, ['lead_1'])
  assert.ok(!updates.some((u) => u.telegramStage === 'awaiting_assessment_payment'))
  assert.equal(httpsCalled, false)
})

test('SKIP completes intake and diagnoses directly, no payment stage', async () => {
  diagnosed.length = 0; updates.length = 0
  const { handleTelegramMessage } = require(src('services/telegramSessionService.js'))
  const reply = await handleTelegramMessage('42', 'SKIP')
  await tick(); await tick()
  assert.deepEqual(diagnosed, ['lead_1'])
  assert.ok(!updates.some((u) => u.telegramStage === 'awaiting_assessment_payment'))
  assert.ok(!/unlock|payment/i.test(String(reply)))
  assert.equal(httpsCalled, false)
})
