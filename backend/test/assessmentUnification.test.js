'use strict'

// One active assessment per lead workflow across intake + deep consultation; history preserved.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')

const RED = 'a sore that will not heal for months and a mole that changed'
const addLead = (id, extra = {}) => env.prisma.lead.rows.push({
  id, fullName: 'Lead ' + id, message: 'dry skin', telegramChatId: '77', telegramSkinType: 'dry',
  imageUploadStatus: 'skipped', imageUploadCount: 0, ...extra,
})
const consult = (leadId, text) => env.prisma.deepConsultation.create({ data: { leadId, status: 'completed', answers: { stage_3: text } } })
const forLead = (id) => env.prisma.skinAssessment.rows.filter((a) => a.leadId === id)
const events = (aid) => env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === aid).map((e) => e.action)

before(async () => { await concernSvc.syncTaxonomy() })

test('intake then consultation: one assessment, linked and refreshed with the richer answers', async () => {
  addLead('u1')
  const { assessment, created } = await assess.createFromLeadIntake('u1')
  assert.equal(created, true)
  const c = await consult('u1', 'dry and flaky for months on my cheeks')
  const got = await assess.createFromConsultation('u1', c.id)
  assert.equal(got.id, assessment.id)
  assert.equal(forLead('u1').length, 1)
  assert.equal(forLead('u1')[0].consultationId, c.id)
  assert.equal(forLead('u1')[0].version, 2)
  assert.ok(events(assessment.id).includes('consultation_refreshed'))
  // idempotent per consultation
  assert.equal((await assess.createFromConsultation('u1', c.id)).id, assessment.id)
  assert.equal(forLead('u1').length, 1)
})

test('consultation then intake: intake reuses the consultation assessment', async () => {
  addLead('u2')
  const c = await consult('u2', 'dry skin for months')
  const a = await assess.createFromConsultation('u2', c.id)
  const r = await assess.createFromLeadIntake('u2')
  assert.equal(r.created, false)
  assert.equal(r.assessment.id, a.id)
  assert.equal(forLead('u2').length, 1)
})

test('a second consultation reuses the lead active assessment instead of duplicating', async () => {
  const c2 = await consult('u2', 'still dry')
  const got = await assess.createFromConsultation('u2', c2.id)
  assert.equal(forLead('u2').length, 1)
  assert.equal(got.id, forLead('u2')[0].id)
  assert.ok(events(got.id).includes('information_incorporated'))
})

test('rejected assessments are kept as history and a new workflow creates a fresh one', async () => {
  addLead('u3')
  const first = (await assess.createFromLeadIntake('u3')).assessment
  await assess.reject(first.id, 'admin:t', 'incomplete')
  const c = await consult('u3', 'dry skin for months')
  const second = await assess.createFromConsultation('u3', c.id)
  assert.notEqual(second.id, first.id)
  assert.equal(forLead('u3').length, 2)
  assert.equal(forLead('u3').find((a) => a.id === first.id).status, 'rejected')
  assert.equal((await assess.createFromLeadIntake('u3')).assessment.id, second.id, 'intake reuses the active one')
})

test('a sent assessment is history: intake never duplicates it, a new consultation starts a new one', async () => {
  addLead('u4')
  const a = (await assess.createFromLeadIntake('u4')).assessment
  await assess.approve(a.id, 'admin:t')
  await assess.sendAssessment(a.id, 'admin:t')
  assert.equal((await assess.createFromLeadIntake('u4')).created, false)
  assert.equal(forLead('u4').length, 1)
  const c = await consult('u4', 'new rash after the products')
  const b = await assess.createFromConsultation('u4', c.id)
  assert.notEqual(b.id, a.id)
  assert.equal(forLead('u4').find((x) => x.id === a.id).status, 'sent')
})

test('red flags in a consultation escalate an already-edited active assessment (link only, no overwrite)', async () => {
  addLead('u5')
  const a = (await assess.createFromLeadIntake('u5')).assessment
  await assess.editAssessment(a.id, 'admin:t', { customerText: 'Admin wrote this text' })
  const c = await consult('u5', RED)
  await assess.createFromConsultation('u5', c.id)
  const row = forLead('u5')[0]
  assert.equal(forLead('u5').length, 1)
  assert.equal(row.status, 'escalated')
  assert.equal(row.escalationRequired, true)
  assert.deepEqual(row.productMatches, [])
  assert.equal(row.customerText, 'Admin wrote this text', 'admin edits are never overwritten')
})

test('red flags escalate an APPROVED assessment, clear the approval and block sending', async () => {
  addLead('u6')
  const a = (await assess.createFromLeadIntake('u6')).assessment
  await assess.approve(a.id, 'admin:t')
  const before = env.sent.telegram.length
  const c = await consult('u6', RED)
  await assess.createFromConsultation('u6', c.id)
  const row = forLead('u6')[0]
  assert.equal(row.status, 'escalated')
  assert.equal(row.approvedVersion, null)
  await assert.rejects(() => assess.sendAssessment(a.id, 'admin:t'), (e) => e.status === 409)
  await assert.rejects(() => assess.approve(a.id, 'admin:t'), (e) => e.status === 400) // needs acknowledgement
  assert.equal(env.sent.telegram.length, before)
})

test('admin lifecycle: an approved report can still be escalated or rejected, never sent afterwards', async () => {
  addLead('u7'); addLead('u8')
  const x = (await assess.createFromLeadIntake('u7')).assessment
  await assess.approve(x.id, 'admin:t')
  assert.equal((await assess.escalate(x.id, 'admin:t', 'new symptom')).status, 'escalated')
  await assert.rejects(() => assess.sendAssessment(x.id, 'admin:t'), (e) => e.status === 409)
  const y = (await assess.createFromLeadIntake('u8')).assessment
  await assess.approve(y.id, 'admin:t')
  assert.equal((await assess.reject(y.id, 'admin:t', 'wrong lead')).status, 'rejected')
  await assert.rejects(() => assess.sendAssessment(y.id, 'admin:t'), (e) => e.status === 409)
})

test('an edit after approval invalidates the approved version, so the send is refused', async () => {
  addLead('u9')
  const a = (await assess.createFromLeadIntake('u9')).assessment
  await assess.approve(a.id, 'admin:t')
  await assess.editAssessment(a.id, 'admin:t', { customerText: 'changed after approval' })
  await assert.rejects(() => assess.sendAssessment(a.id, 'admin:t'), (e) => e.status === 409)
})

test('multi-concern data and the primary survive assessment reuse', async () => {
  addLead('u10', { message: 'acne and dark spots' })
  await concernSvc.replaceCustomerConcerns('u10', { slugs: ['acne', 'hyperpigmentation'], primarySlug: 'hyperpigmentation' })
  await assess.createFromLeadIntake('u10')
  const c = await consult('u10', 'acne and dark spots for a year')
  await assess.createFromConsultation('u10', c.id)
  const rows = (await concernSvc.getLeadConcerns('u10')).filter((r) => !r.removedAt)
  assert.ok(rows.length >= 2)
  assert.equal(rows.filter((r) => r.isPrimary).length, 1)
  assert.equal(rows.find((r) => r.isPrimary).concern.slug, 'hyperpigmentation')
})
