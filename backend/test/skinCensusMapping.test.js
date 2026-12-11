'use strict'

// Pure mapping rules of the historical reconciliation (planLead): vocabulary, synonyms, provenance source,
// and what must stay flagged for manual classification. Based on the values actually present in the CRM.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')
setup()
const { planLead } = require('../src/services/skinCensusReconcileService')
const { CONCERNS } = require('../src/config/skinConcernTaxonomy')

const plan = (o, existing = []) => planLead({ createdAt: new Date('2024-01-01'), message: '', skinConcern: '', ...o }, [], existing)
const slugs = (p) => p.create.map((c) => `${c.slug}:${c.source}`)
const reasons = (p) => p.review.map((r) => r.reason)

test('known values and synonyms map to the taxonomy; every target slug exists', () => {
  assert.deepEqual(slugs(plan({ skinConcern: 'sensitive_skin' })), ['skin_sensitivity:customer_reported'])
  assert.deepEqual(slugs(plan({ skinConcern: 'dry_skin' })), ['dryness:customer_reported'])
  assert.deepEqual(slugs(plan({ skinConcern: 'acne', primaryConcern: 'oily_skin' })), ['acne:customer_reported', 'oily_skin:ai_detected'])
  const all = new Set(CONCERNS.map((c) => c.slug))
  for (const slug of ['skin_sensitivity', 'dryness', 'oily_skin', 'eczema', 'dark_spots', 'stretch_marks', 'hyperpigmentation', 'acne']) assert.ok(all.has(slug), slug)
  assert.deepEqual(slugs(plan({ message: 'my pigmentation is getting worse' })), ['hyperpigmentation:ai_detected'])
})

test('non-concern labels are not turned into concerns and stay flagged', () => {
  const g = plan({ skinConcern: 'general' })
  assert.deepEqual(g.create, [])
  assert.deepEqual(reasons(g), ['non_specific'])
  const b = plan({ skinConcern: 'body_care' })
  assert.deepEqual(slugs(b), ['other:customer_reported']) // original wording kept as the note, not invented as a condition
  assert.equal(b.create[0].note, 'Body care')
  assert.deepEqual(reasons(b), ['other_only'])
  // engine labels for areas/goals are ignored silently, never flagged and never mapped
  assert.deepEqual(slugs(plan({ skinConcern: 'acne', primaryConcern: 'body_care', secondaryConcern: 'general' })), ['acne:customer_reported'])
  // a genuinely unknown vocabulary value is flagged, not guessed
  assert.deepEqual(reasons(plan({ skinConcern: 'mystery_thing' })), ['unmapped_value'])
})

test('ingested leads: the stored concern is system-derived (ai_detected) and a default "other" assigns nothing', () => {
  const derived = plan({ skinConcern: 'acne', sourceType: 'comment', message: 'I get acne' })
  assert.deepEqual(slugs(derived), ['acne:ai_detected'])
  assert.equal(derived.primary.slug, 'acne')
  const placeholder = plan({ skinConcern: 'other', sourceType: 'comment', message: '❤️❤️' })
  assert.deepEqual(placeholder.create, [])
  assert.deepEqual(reasons(placeholder), ['no_match']) // flagged for manual classification, original comment untouched
  assert.deepEqual(slugs(plan({ skinConcern: 'other', sourceType: null, message: 'x' })), ['other:customer_reported']) // a form user really chose Other
})

test('a customer who says they have no concern gets none inferred', () => {
  for (const t of ['Nothing', 'No issue. I just need a skincare routine', 'I don’t have any skin issue. I just want a routine']) {
    assert.deepEqual(plan({ skinConcern: 'general', telegramConcern: t }).create, [], t)
  }
  assert.deepEqual(slugs(plan({ telegramConcern: 'Dark spots, hyperpigmentation, stretch marks' })), ['dark_spots:customer_reported', 'hyperpigmentation:customer_reported', 'stretch_marks:customer_reported'])
})

test('generic Other never becomes primary over a specific concern; existing primary is never replaced; reruns create nothing', () => {
  const p = plan({ skinConcern: 'body_care', primaryConcern: 'oily_skin' })
  assert.equal(p.primary.slug, 'oily_skin')
  const had = [{ slug: 'acne', source: 'admin_confirmed', removedAt: null, isPrimary: true }]
  assert.equal(plan({ skinConcern: 'dry_skin' }, had).primary, null)
  const firstRun = plan({ skinConcern: 'acne', message: 'also dry skin' })
  const existing = firstRun.create.map((c) => ({ slug: c.slug, source: c.source, removedAt: null, isPrimary: c.slug === firstRun.primary.slug }))
  const again = plan({ skinConcern: 'acne', message: 'also dry skin' }, existing)
  assert.deepEqual(again.create, [])
  assert.equal(again.primary, null)
})
