'use strict'

// Regression (audit B1): POST /assessments/:id/analyze-images must escalate on photo warning signs.
// Drives the real admin router over HTTP; the vision provider is stubbed (no network).
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const express = require('express')
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const vision = require('../src/services/visionAnalysisService')
const { adminRouter } = require('../src/routes/skinConcerns')

let answer
vision._setForTests({
  call: async () => answer,
  loader: async () => ({ buffer: Buffer.from('fake'), contentType: 'image/jpeg' }),
})
const FLAGGED = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [{ area: 'arm', description: 'A raised dark mark with an irregular edge' }], riskFlags: ['changing_or_irregular_mole'] })
const CLEAR = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [{ area: 'cheeks', description: 'Dry, slightly flaky patches' }], riskFlags: [] })

let server
let base
const row = (id) => env.prisma.skinAssessment.rows.find((r) => r.id === id)
const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-auth': '1' }, body: JSON.stringify(body) })

// A pending_review assessment (no photos yet) that carries a product suggestion, then a photo is uploaded.
async function seed(leadId, { legacyProducts = false } = {}) {
  env.prisma.lead.rows.push({ id: leadId, fullName: 'Lead ' + leadId, message: 'dry skin', telegramChatId: '9', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0 })
  const a = (await assess.createFromLeadIntake(leadId)).assessment
  if (legacyProducts) { // a pre-separation row that still carries product text: escalation must strip it
    const r = row(a.id)
    r.productMatches = [{ productName: 'Foo cream', brand: 'B' }]
    r.customerText += '\n\nCATALOGUE SUGGESTIONS (cosmetic)\n- Foo cream\n\nTO IMPROVE THIS ASSESSMENT, PLEASE TELL US\n- x'
  }
  await env.prisma.leadSkinImage.create({ data: { leadId, telegramFileId: 'f' + leadId, telegramFileUniqueId: 'u' + leadId, status: 'uploaded' } })
  return a.id
}

before(async () => {
  await concernSvc.syncTaxonomy()
  process.env.SKIN_VISION_ENABLED = 'true'
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.session = req.headers['x-test-auth'] ? { authenticated: true } : {}; req.sessionID = 'sess-1'; next() })
  app.use('/api/admin/skin', adminRouter)
  await new Promise((r) => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server.close(); delete process.env.SKIN_VISION_ENABLED })

test('route: photo risk flags escalate a pending assessment and strip products', async () => {
  const id = await seed('b1a', { legacyProducts: true })
  answer = FLAGGED
  const res = await post(`/api/admin/skin/assessments/${id}/analyze-images`)
  assert.equal(res.status, 200)
  const a = row(id)
  assert.equal(a.status, 'escalated')
  assert.equal(a.escalationRequired, true)
  assert.deepEqual(a.productMatches, [])
  assert.ok(!/CATALOGUE SUGGESTIONS|Foo cream/.test(a.customerText))
  assert.ok(a.safetyFlags.includes('image:changing_or_irregular_mole'))
  // approval needs the Super Admin's explicit acknowledgement of the escalation
  assert.equal((await post(`/api/admin/skin/assessments/${id}/approve`)).status, 400)
  assert.equal(row(id).status, 'escalated')
})

test('route: flagged analysis on an approved assessment withdraws approval and blocks send', async () => {
  const id = await seed('b1b')
  await assess.approve(id, 'admin:t')
  assert.equal(row(id).status, 'approved')
  answer = FLAGGED
  assert.equal((await post(`/api/admin/skin/assessments/${id}/analyze-images`)).status, 200)
  const a = row(id)
  assert.equal(a.status, 'escalated')
  assert.equal(a.approvedVersion, null)
  assert.equal(a.approvedBy, null)
  assert.deepEqual(a.productMatches, [])
  assert.equal((await post(`/api/admin/skin/assessments/${id}/send`)).status, 409)
  assert.equal(env.sent.telegram.length, 0)
  // clearing needs a documented reason (legacy session is super_admin, which holds skin:clear_escalation)
  assert.equal((await post(`/api/admin/skin/assessments/${id}/return-to-review`, {})).status, 400)
  assert.equal((await post(`/api/admin/skin/assessments/${id}/return-to-review`, { note: 'reviewed in person' })).status, 200)
  assert.equal(row(id).escalationRequired, true, 'clinical gate stays on after clearing')
})

test('route: no risk flags keeps normal review behaviour', async () => {
  const id = await seed('b1c')
  answer = CLEAR
  assert.equal((await post(`/api/admin/skin/assessments/${id}/analyze-images`)).status, 200)
  const a = row(id)
  assert.equal(a.status, 'pending_review')
  assert.equal(a.escalationRequired, false)
  assert.deepEqual(a.productMatches, [])
  assert.ok(!/CATALOGUE SUGGESTIONS/.test(a.customerText))
  assert.equal(a.report.aiObservedFeatures.length, 1)
})
