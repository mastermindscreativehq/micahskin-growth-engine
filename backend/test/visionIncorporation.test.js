'use strict'

// Vision analysis (provider stubbed: no network) and safe incorporation of new information.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const vision = require('../src/services/visionAnalysisService')

let modelCalls = 0
let nextAnswer = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [{ area: 'cheeks', description: 'Dry, slightly flaky patches' }], riskFlags: [] })
vision._setForTests({
  call: async () => { modelCalls++; if (nextAnswer instanceof Error) throw nextAnswer; return nextAnswer },
  loader: async () => ({ buffer: Buffer.from('fake'), contentType: 'image/jpeg' }),
})

const addLead = (id, extra = {}) => env.prisma.lead.rows.push({ id, fullName: 'Lead ' + id, message: 'dry skin', telegramChatId: '9', telegramSkinType: 'dry', imageUploadStatus: 'uploaded', imageUploadCount: 1, ...extra })
const addImage = (leadId) => env.prisma.leadSkinImage.create({ data: { leadId, telegramFileId: 'f' + leadId, telegramFileUniqueId: 'u' + leadId, status: 'uploaded' } })
const consult = (leadId, text) => env.prisma.deepConsultation.create({ data: { leadId, status: 'completed', answers: { stage_3: text } } })
const row = (id) => env.prisma.skinAssessment.rows.find((a) => a.id === id)

before(async () => { await concernSvc.syncTaxonomy(); process.env.SKIN_VISION_ENABLED = 'true' })

test('sanitizer: strips markup, drops diagnostic language, flags cancer mentions and unknown warnings', () => {
  const r = vision.sanitize('prefix ' + JSON.stringify({
    imageQuality: { usable: true, issues: ['blurry', 'bogus'] },
    observations: [
      { area: '<b>nose</b>', description: 'Shiny <script>x</script> surface' },
      { area: 'cheek', description: 'This looks like eczema' },
      { area: 'back', description: 'Possible melanoma on the shoulder' },
    ],
    riskFlags: ['non_healing_sore', 'something_new'],
  }) + ' suffix')
  assert.equal(r.observations.length, 1)
  assert.ok(!/[<>]/.test(JSON.stringify(r.observations)))
  assert.equal(r.filteredDiagnosticStatements, 2)
  assert.deepEqual(r.imageQuality.issues, ['blurry'])
  assert.ok(r.riskFlags.includes('non_healing_sore') && r.riskFlags.includes('other_warning_sign'))
  assert.equal(vision.sanitize('not json at all'), null)
  assert.deepEqual(vision.sanitize('{"imageQuality":{"usable":false},"observations":[{"area":"a","description":"b"}]}').observations, [])
})

test('disabled by default: no photo ever leaves the system', async () => {
  process.env.SKIN_VISION_ENABLED = 'false'
  addLead('v0'); await addImage('v0')
  const before = modelCalls
  const r = await vision.analyzeLeadImages('v0')
  assert.equal(r.enabled, false)
  assert.equal(r.skipped, 1)
  assert.equal(modelCalls, before)
  process.env.SKIN_VISION_ENABLED = 'true'
})

test('analysis is stored per photo, cached, and a failed photo is never treated as clear', async () => {
  addLead('v1'); await addImage('v1'); await addImage('v1')
  const first = await vision.analyzeLeadImages('v1')
  assert.equal(first.analysed, 2)
  assert.equal(first.observations.length, 2)
  const stored = env.prisma.leadSkinImage.rows.filter((i) => i.leadId === 'v1')
  assert.ok(stored.every((i) => i.analysisStatus === 'done' && i.analysis.model))
  const calls = modelCalls
  await vision.analyzeLeadImages('v1')
  assert.equal(modelCalls, calls, 'cached results are reused')
  await vision.analyzeLeadImages('v1', { force: true })
  assert.equal(modelCalls, calls + 2)

  addLead('v1b'); await addImage('v1b')
  nextAnswer = new Error('provider down')
  const failed = await vision.analyzeLeadImages('v1b')
  assert.equal(failed.failed, 1)
  assert.equal(failed.analysed, 0)
  assert.equal(env.prisma.leadSkinImage.rows.find((i) => i.leadId === 'v1b').analysisStatus, 'failed')
  nextAnswer = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [{ area: 'cheeks', description: 'Dry, slightly flaky patches' }], riskFlags: [] })
})

test('benign photo findings enter the assessment as non-diagnostic observations, still pending review', async () => {
  addLead('v2'); await addImage('v2')
  const a = (await assess.createFromLeadIntake('v2')).assessment
  assert.equal(a.status, 'pending_review')
  assert.equal(a.report.imageAnalysis, 'analysed_ai_requires_review')
  assert.equal(a.report.aiObservedFeatures.length, 1)
  assert.match(a.customerText, /AI-assisted, not a diagnosis/)
  assert.equal(env.sent.telegram.length, 0)
})

test('a photo risk flag escalates the assessment for human review and removes product suggestions', async () => {
  nextAnswer = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [{ area: 'arm', description: 'A raised dark mark with an irregular edge' }], riskFlags: ['changing_or_irregular_mole'] })
  addLead('v3'); await addImage('v3')
  const a = (await assess.createFromLeadIntake('v3')).assessment
  assert.equal(a.status, 'escalated')
  assert.equal(a.escalationRequired, true)
  assert.deepEqual(a.productMatches, [])
  assert.ok(a.safetyFlags.includes('image:changing_or_irregular_mole'))
  assert.ok(!/CATALOGUE SUGGESTIONS/.test(a.customerText))
  await assert.rejects(() => assess.approve(a.id, 'admin:t'), (e) => e.status === 400) // needs acknowledgement
})

test('image analysis on an existing approved assessment: warning signs escalate and withdraw the approval', async () => {
  nextAnswer = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [], riskFlags: ['non_healing_sore'] })
  addLead('v4', { imageUploadCount: 0, imageUploadStatus: 'skipped' })
  const a = (await assess.createFromLeadIntake('v4')).assessment
  await assess.approve(a.id, 'admin:t')
  await addImage('v4')
  const r = await vision.analyzeLeadImages('v4')
  const out = await assess.incorporateInformation(a.id, 'admin:t', {
    source: 'image_analysis', refId: 'images:' + r.imageIds.join(','), observations: r.observations,
    newFlags: r.riskFlags.map((f) => 'image:' + f), escalate: r.riskFlags.length > 0,
  })
  assert.equal(out.status, 'escalated')
  assert.equal(out.approvedVersion, null)
  assert.deepEqual(out.productMatches, [])
  await assert.rejects(() => assess.sendAssessment(a.id, 'admin:t'), (e) => e.status === 409)
  // idempotent per refId
  const again = await assess.incorporateInformation(a.id, 'admin:t', { source: 'image_analysis', refId: 'images:' + r.imageIds.join(','), newFlags: ['image:x'] })
  assert.equal(row(a.id).report.supplements.length, 1)
  assert.equal(again.id, a.id)
})

test('escalating strips the product block from the text so it can never ship as a product recommendation', async () => {
  addLead('v5', { imageUploadCount: 0, imageUploadStatus: 'skipped' })
  const a = (await assess.createFromLeadIntake('v5')).assessment
  env.prisma.skinAssessment.rows.find((r) => r.id === a.id).customerText += '\n\nCATALOGUE SUGGESTIONS (cosmetic)\n- Foo cream\n\nTO IMPROVE THIS ASSESSMENT, PLEASE TELL US\n- x'
  const e = await assess.escalate(a.id, 'admin:t', 'precaution')
  assert.ok(!/CATALOGUE SUGGESTIONS|Foo cream/.test(e.customerText))
  assert.match(e.customerText, /TO IMPROVE THIS ASSESSMENT/)
  assert.equal(e.version, a.version + 1)
})

test('second consultation: new information is incorporated, admin edits and history are preserved', async () => {
  nextAnswer = JSON.stringify({ imageQuality: { usable: true, issues: [] }, observations: [], riskFlags: [] })
  addLead('c1', { imageUploadCount: 0, imageUploadStatus: 'skipped' })
  const c1 = await consult('c1', 'dry skin for months')
  const a = await assess.createFromConsultation('c1', c1.id)
  await assess.editAssessment(a.id, 'admin:t', { customerText: 'ADMIN WROTE THIS', adminNotes: 'internal' })
  await assess.approve(a.id, 'admin:t')

  const c2 = await consult('c1', 'now I also get acne breakouts on my chin for weeks')
  const got = await assess.createFromConsultation('c1', c2.id)
  assert.equal(got.id, a.id)
  assert.equal(env.prisma.skinAssessment.rows.filter((r) => r.leadId === 'c1').length, 1)
  const cur = row(a.id)
  assert.equal(cur.customerText, 'ADMIN WROTE THIS')
  assert.equal(cur.adminNotes, 'internal')
  assert.equal(cur.status, 'pending_review', 'approval no longer covers the new information')
  assert.equal(cur.approvedVersion, null)
  assert.equal(cur.consultationId, c1.id, 'original link kept')
  const sup = cur.report.supplements
  assert.equal(sup.length, 1)
  assert.equal(sup[0].refId, 'consultation:' + c2.id)
  assert.ok(sup[0].newConcerns.includes('acne'))
  const log = env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === a.id).map((e) => e.action)
  assert.ok(['created', 'edited', 'approved', 'information_incorporated', 'returned_to_review'].every((x) => log.includes(x)))
  // retrying the same consultation changes nothing
  await assess.createFromConsultation('c1', c2.id)
  assert.equal(row(a.id).report.supplements.length, 1)
})

test('second consultation with red flags escalates the open assessment', async () => {
  addLead('c2', { imageUploadCount: 0, imageUploadStatus: 'skipped' })
  const c1 = await consult('c2', 'dry skin for months')
  const a = await assess.createFromConsultation('c2', c1.id)
  const c2 = await consult('c2', 'a sore that will not heal for months and a mole that changed')
  await assess.createFromConsultation('c2', c2.id)
  assert.equal(row(a.id).status, 'escalated')
  assert.deepEqual(row(a.id).productMatches, [])
})
