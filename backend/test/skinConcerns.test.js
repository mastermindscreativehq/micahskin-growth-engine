'use strict'

// Multi-concern data model: many-to-many, single primary, duplicates, history, persistence.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
const svc = require('../src/services/skinConcernService')
const { CONCERNS, CATEGORIES } = require('../src/config/skinConcernTaxonomy')

const LEAD = 'lead_1'
const active = async (leadId = LEAD) => svc.summarizeConcerns(await svc.getLeadConcerns(leadId))

before(async () => { await svc.syncTaxonomy() })

test('taxonomy covers every required concern, grouped in categories, with stable unique slugs', () => {
  const required = ['hyperpigmentation', 'melasma', 'dark_spots', 'sun_damage', 'vitiligo', 'hypopigmentation', 'acne', 'cystic_acne',
    'blackheads', 'whiteheads', 'eczema', 'psoriasis', 'dermatitis', 'rosacea', 'skin_sensitivity', 'dryness', 'dehydration',
    'damaged_barrier', 'skin_tags', 'milia', 'keratosis_pilaris', 'other_bumps', 'suspected_skin_infection', 'suspected_fungal',
    'scarring', 'stretch_marks', 'uneven_texture', 'ageing', 'wrinkles', 'scalp_conditions', 'hair_conditions', 'nail_conditions',
    'hormonal', 'other_medical', 'suspicious_lesion', 'possible_skin_cancer', 'other']
  const slugs = CONCERNS.map((c) => c.slug)
  for (const r of required) assert.ok(slugs.includes(r), `missing ${r}`)
  assert.equal(new Set(slugs).size, slugs.length)
  const cats = new Set(CATEGORIES.map((c) => c.slug))
  for (const c of CONCERNS) assert.ok(cats.has(c.category), `${c.slug} has unknown category`)
  assert.ok(CONCERNS.filter((c) => c.type === 'urgent').every((c) => c.escalate))
})

test('syncTaxonomy is idempotent and the public listing is served from the DB', async () => {
  await svc.syncTaxonomy({ force: true })
  await svc.syncTaxonomy({ force: true })
  assert.equal(env.prisma.skinConcern.rows.length, CONCERNS.length)
  const list = await svc.listTaxonomy()
  assert.equal(list.flatMap((c) => c.concerns).length, CONCERNS.length)
  assert.ok(!JSON.stringify(list).includes('safetyGuidance')) // internal guidance is not public
})

test('a lead can hold multiple concerns and exactly one is primary', async () => {
  await svc.addConcern(LEAD, 'acne', { source: 'customer_reported' })
  await svc.addConcern(LEAD, 'hyperpigmentation', { source: 'customer_reported' })
  await svc.addConcern(LEAD, 'skin_sensitivity', { source: 'customer_reported' })
  await svc.setPrimary(LEAD, 'acne')
  const rows = await active()
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.filter((r) => r.isPrimary).map((r) => r.slug), ['acne'])
})

test('duplicate assignment (same lead, concern, source) is rejected with 409', async () => {
  await assert.rejects(() => svc.addConcern(LEAD, 'acne', { source: 'customer_reported' }), (e) => e.status === 409)
  // a different source is a separate classification, not a duplicate
  await svc.addConcern(LEAD, 'acne', { source: 'ai_detected', confidence: 'low' })
  assert.equal((await active()).filter((r) => r.slug === 'acne').length, 1) // still one concern for the lead
})

test('changing the primary moves the flag; the DB-level primaryKey never allows two', async () => {
  await svc.setPrimary(LEAD, 'hyperpigmentation')
  const rows = await active()
  assert.deepEqual(rows.filter((r) => r.isPrimary).map((r) => r.slug), ['hyperpigmentation'])
  const primaries = env.prisma.leadSkinConcern.rows.filter((r) => r.leadId === LEAD && r.primaryKey)
  assert.equal(primaries.length, 1)
  // the unique constraint itself rejects a second holder
  await assert.rejects(() => env.prisma.leadSkinConcern.create({ data: { leadId: LEAD, concernId: 'x', source: 'admin_confirmed', primaryKey: LEAD } }), (e) => e.code === 'P2002')
})

test('removing a concern is soft (history kept) and never leaves the primary on a removed row', async () => {
  await svc.removeConcern(LEAD, 'hyperpigmentation', { actor: 'admin:test' })
  const rows = await active()
  assert.ok(!rows.some((r) => r.slug === 'hyperpigmentation'))
  const history = (await svc.getLeadConcerns(LEAD, { includeRemoved: true })).filter((r) => r.concern.slug === 'hyperpigmentation')
  assert.ok(history.length && history.every((r) => r.removedAt && !r.isPrimary && r.primaryKey === null))
  // removal of the primary promotes another customer/admin concern (see primary-integrity tests)
  assert.equal(rows.filter((r) => r.isPrimary).length, 1)
  await assert.rejects(() => svc.removeConcern(LEAD, 'hyperpigmentation'), (e) => e.status === 404)
  // a removed concern can be re-added (revived) without violating uniqueness
  await svc.addConcern(LEAD, 'hyperpigmentation', { source: 'customer_reported' })
  assert.ok((await active()).some((r) => r.slug === 'hyperpigmentation'))
})

test('unknown or inactive slugs are rejected against the taxonomy', async () => {
  await assert.rejects(() => svc.addConcern(LEAD, 'not_a_concern'), (e) => e.status === 400)
  await assert.rejects(() => svc.setPrimary(LEAD, '../etc'), (e) => e.status === 400)
  const row = env.prisma.skinConcern.rows.find((c) => c.slug === 'milia')
  row.isActive = false
  await assert.rejects(() => svc.addConcern(LEAD, 'milia'), (e) => e.status === 400)
  row.isActive = true
})

test('customer intake: multiple selections, primary honoured, changes replace only customer rows', async () => {
  const L = 'lead_intake'
  await svc.replaceCustomerConcerns(L, { slugs: ['melasma', 'dryness', 'damaged_barrier'], primarySlug: 'dryness' })
  let rows = await active(L)
  assert.deepEqual(rows.map((r) => r.slug).sort(), ['damaged_barrier', 'dryness', 'melasma'])
  assert.equal(rows.find((r) => r.isPrimary).slug, 'dryness')
  await svc.addConcern(L, 'rosacea', { source: 'admin_confirmed' })
  // customer changes their mind: drops melasma, adds acne — admin's rosacea is untouched, nothing silently lost
  await svc.replaceCustomerConcerns(L, { slugs: ['dryness', 'damaged_barrier', 'acne'] })
  rows = await active(L)
  assert.deepEqual(rows.map((r) => r.slug).sort(), ['acne', 'damaged_barrier', 'dryness', 'rosacea'])
  assert.equal(rows.filter((r) => r.isPrimary).length, 1)
  // "not sure" is allowed: clears the customer's own selections without error
  await svc.replaceCustomerConcerns(L, { slugs: [] })
  assert.deepEqual((await active(L)).map((r) => r.slug), ['rosacea'])
  await assert.rejects(() => svc.replaceCustomerConcerns(L, { slugs: ['bogus'] }), (e) => e.status === 400)
})

test('concerns persist across consultation updates (AI detection adds, never removes customer concerns)', async () => {
  const L = 'lead_persist'
  await svc.replaceCustomerConcerns(L, { slugs: ['acne', 'dryness'] })
  await svc.recordAiDetected(L, svc.detectConcernsFromText('I also have dark spots and my skin is sensitive'))
  await svc.recordAiDetected(L, svc.detectConcernsFromText('I also have dark spots and my skin is sensitive')) // re-run is a no-op
  const rows = await active(L)
  for (const s of ['acne', 'dryness', 'dark_spots', 'skin_sensitivity']) assert.ok(rows.some((r) => r.slug === s), s)
  const ai = rows.filter((r) => r.sources.includes('ai_detected') && !r.sources.includes('customer_reported'))
  assert.ok(ai.length >= 2)
  assert.equal(env.prisma.leadSkinConcern.rows.filter((r) => r.leadId === L && r.source === 'ai_detected' && r.confidence).length, ai.length)
})

test('free-text parsing: multiple concerns in order, unmatched becomes Other, unsure is allowed', () => {
  assert.deepEqual(svc.parseCustomerConcernText('my acne and then dark spots').slugs.slice(0, 2), ['acne', 'dark_spots'])
  const other = svc.parseCustomerConcernText('weird tingling feeling')
  assert.deepEqual(other, { slugs: ['other'], otherText: 'weird tingling feeling' })
  assert.deepEqual(svc.parseCustomerConcernText('not sure'), { slugs: [], otherText: null })
})
