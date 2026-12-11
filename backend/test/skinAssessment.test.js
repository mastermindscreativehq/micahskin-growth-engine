'use strict'

// Assessment structure, safety escalation, honest product matching, cautious language.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
const concernSvc = require('../src/services/skinConcernService')
const { screenSafety } = require('../src/services/skinSafetyService')
const assess = require('../src/services/skinAssessmentService')
const { evaluateProduct } = require('../src/services/productMatchService')

const product = (over = {}) => ({
  id: 'p' + Math.random(), productName: 'Barrier Cream', brand: 'Acme', category: 'moisturizer',
  concernsSupported: ['dry_skin'], skinTypesSupported: ['all'], sensitivityFriendly: true,
  description: 'A moisturiser', keyIngredients: ['ceramides', 'glycerin'], contraindications: [],
  price: 5000, currency: 'NGN', purchaseUrl: 'https://shop.example/p', isActive: true, reviewStatus: 'approved',
  availabilityStatus: 'available', stockStatus: 'in_stock', confidenceScore: 1, ...over,
})

async function makeLead(id, { answers = {}, message = '', extra = {}, customer = [] } = {}) {
  env.prisma.lead.rows.push({ id, fullName: 'Test Lead', message, telegramChatId: '42', telegramSkinType: 'dry', imageUploadStatus: 'pending', imageUploadCount: 0, ...extra })
  const c = await env.prisma.deepConsultation.create({ data: { leadId: id, answers, status: 'completed' } })
  if (customer.length) await concernSvc.replaceCustomerConcerns(id, { slugs: customer })
  return c
}

before(async () => { await concernSvc.syncTaxonomy() })

test('assessment is structured, saved as pending_review, and never contacts the customer', async () => {
  env.prisma.skincareProduct.rows.push(product())
  const c = await makeLead('l1', {
    customer: ['dryness', 'skin_sensitivity'],
    answers: { stage_3: 'Dry and tight for 3 months, getting worse', stage_7: 'Soap and water', stage_5: 'none' },
  })
  const a = await assess.createFromConsultation('l1', c.id)
  assert.equal(a.status, 'pending_review')
  assert.equal(a.version, 1)
  for (const k of ['reportedConcerns', 'aiObservedFeatures', 'primaryConcern', 'secondaryConcerns', 'possibleExplanations', 'uncertainty',
    'safetyFlags', 'escalation', 'careGuidance', 'whenToSeekMedicalHelp', 'missingInfo', 'followUpQuestions', 'imageAnalysis']) {
    assert.ok(k in a.report, `report.${k} missing`)
  }
  assert.equal(a.report.primaryConcern.slug, 'dryness')
  assert.deepEqual(a.report.aiObservedFeatures, []) // nothing invented without image analysis
  assert.equal(env.sent.telegram.length + env.sent.email.length + env.sent.whatsapp.length, 0, 'nothing may be sent on creation')
  const again = await assess.createFromConsultation('l1', c.id) // idempotent per consultation
  assert.equal(again.id, a.id)
  assert.equal(env.prisma.skinAssessment.rows.length, 1)
})

test('customer text avoids diagnostic and cure language and carries the disclaimer', async () => {
  const a = env.prisma.skinAssessment.rows[0]
  const t = a.customerText
  for (const bad of [/you have (eczema|psoriasis|melasma|acne|a fungal)/i, /diagnos(ed|is) (with|of)/i, /\bcures?\b/i, /\bheals?\b/i, /stop (taking|using) your (prescri|medic)/i, /i confirm/i]) {
    assert.ok(!bad.test(t), `forbidden phrase ${bad}`)
  }
  assert.match(t, /not a medical diagnosis/i)
  assert.match(t, /cannot be confirmed without an in-person examination/i)
  assert.match(t, /NOT been analysed|not been analysed|No photos/i)
})

test('uncertain AI observations are labelled keyword strength, never certainty', async () => {
  const c = await makeLead('l2', { message: 'I get dark spots', answers: { stage_3: 'for weeks' } })
  await assess.createFromConsultation('l2', c.id)
  const ai = env.prisma.leadSkinConcern.rows.filter((r) => r.leadId === 'l2' && r.source === 'ai_detected')
  assert.ok(ai.length > 0)
  assert.ok(ai.every((r) => ['low', 'medium'].includes(r.confidence)))
})

test('warning signs escalate: no products, no sales copy, status escalated', async () => {
  env.prisma.skincareProduct.rows.push(product({ concernsSupported: ['hyperpigmentation', 'dark_spots'] }))
  const c = await makeLead('l3', { customer: ['hyperpigmentation'], answers: { stage_3: 'A mole on my back has changed shape and is bleeding' } })
  const a = await assess.createFromConsultation('l3', c.id)
  assert.equal(a.status, 'escalated')
  assert.equal(a.escalationRequired, true)
  assert.deepEqual(a.productMatches, [])
  assert.ok(a.safetyFlags.includes('changing_mole_or_lesion'))
  assert.ok(!/CATALOGUE SUGGESTIONS|GENERAL COSMETIC CARE/.test(a.customerText))
  assert.match(a.customerText, /in-person medical evaluation/i)
})

test('each urgent pattern escalates; negated mentions do not', () => {
  const cases = {
    'my sore has not healed for weeks': 'non_healing_sore',
    'I am worried it is skin cancer': 'suspected_skin_cancer',
    'there is pus and fever': 'severe_infection_signs',
    'my lips are swollen': 'significant_swelling',
    'a new lump appeared': 'suspicious_lesion',
    'it is spreading rapidly': 'rapid_spread',
  }
  for (const [text, flag] of Object.entries(cases)) {
    const r = screenSafety(text, [])
    assert.equal(r.escalationRequired, true, text)
    assert.ok(r.urgentFlags.includes(flag), `${text} -> ${flag} got ${r.urgentFlags}`)
  }
  for (const ok of ['no bleeding at all', 'I have no pus and never had a fever', 'just dry skin on my elbows']) {
    assert.equal(screenSafety(ok, []).escalationRequired, false, ok)
  }
  // selecting an urgent taxonomy concern escalates on its own
  assert.equal(screenSafety('', [{ slug: 'possible_skin_cancer', concernType: 'urgent' }]).escalationRequired, true)
})

test('medical concerns advise a clinician and never receive cosmetic product matches', async () => {
  env.prisma.skincareProduct.rows.push(product({ concernsSupported: ['eczema'] }))
  const c = await makeLead('l4', { customer: ['eczema'], answers: { stage_3: 'itchy patches for months' } })
  const a = await assess.createFromConsultation('l4', c.id)
  assert.deepEqual(a.productMatches, [])
  assert.equal(a.report.escalation.clinicianReferralAdvised, true)
  assert.match(a.customerText, /cosmetic products do not treat them/i)
})

test('product matching: only real, verified, suitable catalogue products; otherwise none', async () => {
  const ctx = { productKeys: ['dry_skin'], contextText: '', pregnancy: false, sensitive: false, skinTypes: [] }
  assert.equal(evaluateProduct(product(), ctx).eligible, true)
  const reasons = (p, c = ctx) => evaluateProduct(p, c).reasons
  assert.ok(reasons(product({ keyIngredients: [] })).includes('insufficient_verified_data'))
  assert.ok(reasons(product({ description: null })).includes('insufficient_verified_data'))
  assert.ok(reasons(product({ confidenceScore: 0.2 })).includes('insufficient_verified_data'))
  assert.ok(reasons(product({ reviewStatus: 'pending_review' })).includes('not_approved_or_inactive'))
  assert.ok(reasons(product({ stockStatus: 'out_of_stock' })).includes('unavailable'))
  assert.ok(reasons(product({ concernsSupported: ['acne'] })).includes('no_concern_match'))
  assert.ok(reasons(product({ contraindications: ['fragrance allergy'] }), { ...ctx, contextText: 'I have a fragrance allergy' }).some((r) => r.startsWith('contraindicated')))
  assert.ok(reasons(product({ keyIngredients: ['retinol'] }), { ...ctx, pregnancy: true }).includes('pregnancy_precaution'))
  assert.ok(reasons(product({ sensitivityFriendly: false }), { ...ctx, sensitive: true }).includes('sensitivity_suitability_not_established'))
})

test('the assessment contains no products and never touches the catalogue; it works with none available', async () => {
  env.prisma.skincareProduct.rows.length = 0
  env.prisma.skincareProduct.rows.push(product({ productName: 'Real Cream', price: 7500 })) // a perfect match exists
  let queried = 0
  const orig = env.prisma.skincareProduct.findMany
  env.prisma.skincareProduct.findMany = (...args) => { queried++; return orig(...args) }
  const c = await makeLead('l5', { customer: ['dryness'], answers: { stage_3: 'dry for months', stage_7: 'soap', stage_5: 'none' } })
  const a = await assess.createFromConsultation('l5', c.id)
  env.prisma.skincareProduct.findMany = orig
  assert.equal(queried, 0, 'assessment generation must not query the product catalogue')
  assert.deepEqual(a.productMatches, [])
  for (const banned of ['productMatches', 'productNote', 'excludedProducts', 'cosmeticGuidance']) assert.ok(!(banned in a.report), banned)
  assert.ok(!/CATALOGUE|Real Cream|7500|routine|morning|evening|serum|moisturi[sz]er|cleanser|sunscreen|buy|shop|discount/i.test(a.customerText), 'no product, routine or sales wording')
  assert.match(a.customerText, /WHEN TO SEEK MEDICAL HELP/)
  // approval does not depend on any product being available
  env.prisma.skincareProduct.rows.length = 0
  const ap = await assess.approve(a.id, 'admin:t')
  assert.equal(ap.status, 'approved')
})

test('legacy product text or matches on an assessment block approval and sending until removed', async () => {
  const c = await makeLead('l6', { customer: ['dryness'], answers: { stage_3: 'dry for months' } })
  const a = await assess.createFromConsultation('l6', c.id)
  const r = env.prisma.skinAssessment.rows.find((x) => x.id === a.id)
  r.customerText += '\n\nCATALOGUE SUGGESTIONS (cosmetic)\n- Foo\n\nTO IMPROVE THIS ASSESSMENT'
  await assert.rejects(() => assess.approve(a.id, 'admin:t'), (e) => e.status === 409 && /handled separately/.test(e.message))
  r.customerText = r.customerText.replace(/\n\nCATALOGUE[\s\S]*?(?=TO IMPROVE)/, '\n\n')
  r.productMatches = [{ name: 'Foo' }]
  await assert.rejects(() => assess.approve(a.id, 'admin:t'), (e) => e.status === 409)
  r.productMatches = []
  assert.equal((await assess.approve(a.id, 'admin:t')).status, 'approved')
})
