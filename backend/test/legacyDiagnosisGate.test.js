'use strict'

// The legacy Action Engine must never send a diagnosis/routine/protocol; it only queues the
// lead for admin review via skin_assessments. Delivery happens after approval.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { setup } = require('./helpers/setup')

const env = setup()
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const engine = require('../src/services/actionEngineService')

const past = new Date(Date.now() - 3600_000)
const pendingOrNull = (r) => r.diagnosisStatus == null || r.diagnosisStatus === 'pending'

// The generic fake cannot evaluate OR/NOT/date operators, so give the lead table just enough.
env.prisma.lead.findMany = async ({ where } = {}) => env.prisma.lead.rows.filter((r) => {
  if ('diagnosisSent' in where && r.diagnosisSent !== where.diagnosisSent) return false
  if (where.diagnosedAt && !r.diagnosedAt) return false
  if (where.OR && !pendingOrNull(r)) return false
  if (where.NOT && r.imageUploadStatus === 'pending') return false
  if (where.productRecoSent === false && r.productRecoSent) return false
  if (where.productRecoSendAfter && !(r.productRecoSendAfter && new Date(r.productRecoSendAfter) <= where.productRecoSendAfter.lte)) return false // null = not scheduled
  return true
}).map((r) => ({ ...r }))
const origUpdateMany = env.prisma.lead.updateMany
env.prisma.lead.updateMany = async ({ where, data }) => {
  const hit = env.prisma.lead.rows.filter((r) => r.id === where.id &&
    (!('diagnosisSent' in where) || r.diagnosisSent === where.diagnosisSent) &&
    (!where.OR || pendingOrNull(r)) &&
    (!where.diagnosisStatus || r.diagnosisStatus === where.diagnosisStatus) &&
    (!('productRecoSent' in where) || r.productRecoSent === where.productRecoSent))
  hit.forEach((r) => Object.assign(r, data))
  return { count: hit.length }
}
void origUpdateMany

const lead = (id, extra = {}) => {
  const row = {
    id, fullName: 'Ada Obi', message: 'dry skin', telegramChatId: '55', telegramSkinType: 'dry',
    telegramSensitivity: 'no', imageUploadStatus: 'skipped', imageUploadCount: 0, status: 'new',
    diagnosedAt: past, diagnosisSendAfter: past, diagnosisSent: false, diagnosisStatus: 'pending',
    productRecoSent: false, checkInSent: false,
    diagnosis: { text: 'LEGACY-DIAGNOSIS-TEXT', notes: ['LEGACY-NOTE'] },
    routine: { morning: ['LEGACY-MORNING-STEP'], night: ['LEGACY-NIGHT-STEP'] },
    recommendedProductsText: 'LEGACY-PRODUCT-TEXT', ...extra,
  }
  env.prisma.lead.rows.push(row)
  return row
}
const assessments = (id) => env.prisma.skinAssessment.rows.filter((a) => a.leadId === id)
const leadRow = (id) => env.prisma.lead.rows.find((r) => r.id === id)
const sentText = () => env.sent.telegram.map((m) => m.text).join('\n')

before(async () => { await concernSvc.syncTaxonomy() })

test('a due lead is queued for review; no customer message, diagnosisSent stays false', async () => {
  lead('g1')
  await engine._processDiagnosisSends()
  assert.equal(env.sent.telegram.length, 0)
  assert.equal(assessments('g1').length, 1)
  assert.equal(assessments('g1')[0].status, 'pending_review')
  assert.equal(leadRow('g1').diagnosisSent, false)
  assert.equal(leadRow('g1').diagnosisStatus, 'pending_review')
  assert.equal(leadRow('g1').lastActionType, 'assessment_queued_for_review')
})

test('a second tick creates no duplicate assessment and no message', async () => {
  await engine._processDiagnosisSends()
  await engine._processDiagnosisSends()
  assert.equal(assessments('g1').length, 1)
  assert.equal(env.sent.telegram.length, 0)
})

test('an existing assessment for the lead is reused, never duplicated', async () => {
  lead('g2')
  const { assessment } = await assess.createFromLeadIntake('g2')
  leadRow('g2').diagnosisStatus = 'pending'
  await engine._processDiagnosisSends()
  assert.equal(assessments('g2').length, 1)
  assert.equal(assessments('g2')[0].id, assessment.id)
})

test('safety-flagged intake enters escalated with no product matches', async () => {
  lead('g3', { message: 'a sore that will not heal for months and a mole that changed' })
  await engine._processDiagnosisSends()
  const [a] = assessments('g3')
  assert.equal(a.status, 'escalated')
  assert.equal(a.escalationRequired, true)
  assert.deepEqual(a.productMatches, [])
  assert.equal(env.sent.telegram.length, 0)
})

test('leads still awaiting images are not processed', async () => {
  lead('g4', { imageUploadStatus: 'pending' })
  await engine._processDiagnosisSends()
  assert.equal(assessments('g4').length, 0)
})

test('approved send flips lead state and restarts follow-up clocks (no instant check-in)', async () => {
  const [a] = assessments('g1')
  await assess.approve(a.id, 'admin:t')
  await assess.sendAssessment(a.id, 'admin:t')
  const l = leadRow('g1')
  assert.equal(l.diagnosisSent, true)
  assert.equal(l.diagnosisStatus, 'sent')
  assert.ok(l.checkInSendAfter > new Date(), 'check-in must be in the future')
  assert.ok(!(l.productRecoSendAfter > new Date()), 'delivery no longer schedules an automatic product follow-up')
  assert.equal(env.sent.telegram.length, 1)
  assert.ok(!/LEGACY-/.test(sentText()), 'sent report must not contain legacy diagnosis text')
})

test('product reco uses only approved assessment matches, never legacy product text', async () => {
  const msg = engine.buildProductRecommendationMessage(leadRow('g1'), [
    { name: 'Gentle <Cleanser>', brand: 'Acme', price: 5000, keyIngredients: ['glycerin'] },
  ])
  assert.match(msg, /Gentle &lt;Cleanser&gt;/)
  assert.match(msg, /not medical advice/)
  assert.ok(!/LEGACY-/.test(msg))
  assert.equal(engine.buildProductRecommendationMessage(leadRow('g1'), []), null)
  assert.equal(engine.buildProductRecommendationMessage(leadRow('g1'), undefined), null)
})

test('product reco worker skips leads with no sent, non-escalated assessment', async () => {
  const before = env.sent.telegram.length
  const l = lead('g5', { diagnosisSent: true, diagnosisStatus: 'sent', productRecoSendAfter: past })
  await engine._processProductRecos()
  assert.equal(env.sent.telegram.length, before, 'legacy diagnosisSent flag alone must not release products')
  assert.equal(leadRow(l.id).productRecoStatus, 'skipped')
  // retired cleanly: not marked as sent, no longer scheduled, never re-evaluated
  assert.equal(leadRow(l.id).productRecoSent, false)
  assert.equal(leadRow(l.id).productRecoSendAfter, null)
  const at = leadRow(l.id).lastActionAt
  await engine._processProductRecos()
  assert.equal(leadRow(l.id).lastActionAt, at)
})

test('legacy diagnosis builders are gone and no sender embeds unreviewed diagnosis text', () => {
  assert.equal(engine.buildDiagnosisMessage, undefined)
  const dir = path.join(__dirname, '..', 'src', 'services')
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const code = fs.readFileSync(path.join(dir, f), 'utf8')
    if (!/sendTelegramToUser|sendEmail|sendWhatsAppText/.test(code)) continue
    assert.ok(!/diag(nosis)?\.text|routine\.morning|routine\.night/.test(code), `${f} sends messages and reads legacy diagnosis/routine text`)
    assert.ok(!/\$\{lead\.recommendedProductsText\}/.test(code), `${f} echoes legacy recommendedProductsText`)
  }
  assert.ok(!fs.existsSync(path.join(dir, 'followUpService.js')))
})
