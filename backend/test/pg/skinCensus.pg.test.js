'use strict'

// REAL PostgreSQL tests for the Skin Intelligence Census: historical reconciliation (idempotency, provenance,
// admin protection) and the census SQL (all-leads population, distinct counting, trends).
//   node scripts/start-test-postgres.mjs ; TEST_DATABASE_URL=<url> npm run test:pg
// Refuses anything but a local *test* database. Without TEST_DATABASE_URL every test is skipped.

const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

const URL_ = process.env.TEST_DATABASE_URL
const skip = !URL_ && 'TEST_DATABASE_URL not set'

let prisma, reconcileSvc, analytics, concernSvc

if (URL_) {
  const u = new URL(URL_)
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
    throw new Error(`Refusing to run: ${u.hostname}${u.pathname} is not a local *test* database`)
  }
  const { PrismaClient } = require('@prisma/client')
  prisma = new PrismaClient({ datasourceUrl: URL_ })
  const id = require.resolve('../../src/lib/prisma.js')
  require.cache[id] = { id, filename: id, loaded: true, exports: prisma }
  concernSvc = require('../../src/services/skinConcernService')
  reconcileSvc = require('../../src/services/skinCensusReconcileService')
  analytics = require('../../src/services/skinConcernAnalyticsService')
}

let n = 0
const mk = (o = {}) => prisma.lead.create({ data: { fullName: 'L' + ++n, sourcePlatform: 'Instagram', skinConcern: 'acne', message: 'm', ...o } })
const rows = (leadId) => prisma.leadSkinConcern.findMany({ where: { leadId }, include: { concern: true } })

before(async () => { if (URL_) await concernSvc.syncTaxonomy() })
beforeEach(async () => {
  if (!URL_) return
  for (const t of ['lead_skin_concerns', 'skin_assessment_events', 'skin_assessments', 'deep_consultations', 'leads']) await prisma.$executeRawUnsafe(`DELETE FROM ${t}`)
})
after(async () => { if (prisma) await prisma.$disconnect() })

test('preview writes nothing; apply maps sources with provenance; rerun adds nothing', { skip }, async () => {
  const a = await mk({ skinConcern: 'hyperpigmentation', message: 'I also get acne and my skin is dry', telegramConcern: 'dark spots', createdAt: new Date('2024-03-05T10:00:00Z') })
  const b = await mk({ skinConcern: 'other', message: 'something strange', createdAt: new Date('2024-04-01T00:00:00Z') })
  const c = await mk({ skinConcern: 'dark_spots', primaryConcern: 'mystery_label', createdAt: new Date('2024-05-01T00:00:00Z') }) // unknown diagnosis vocabulary stays flagged
  const ids = [a.id, b.id, c.id]

  const preview = await reconcileSvc.reconcile({ dryRun: true })
  assert.equal(preview.dryRun, true)
  assert.ok(preview.assignmentsCreated > 0)
  assert.equal(await prisma.leadSkinConcern.count(), 0, 'preview must not write')

  const run1 = await reconcileSvc.reconcile({ dryRun: false })
  assert.equal(run1.assignmentsCreated, preview.assignmentsCreated)
  const ra = await rows(a.id)
  const slugs = ra.map((r) => r.concern.slug).sort()
  assert.ok(slugs.includes('hyperpigmentation') && slugs.includes('dryness') && slugs.includes('acne') && slugs.includes('dark_spots'))
  const prim = ra.filter((r) => r.isPrimary)
  assert.equal(prim.length, 1)
  assert.equal(prim[0].concern.slug, 'hyperpigmentation', 'the form\'s main concern is primary')
  assert.equal(prim[0].source, 'customer_reported')
  assert.equal(prim[0].primaryKey, a.id)
  for (const r of ra) {
    assert.equal(r.origin, 'reconciled')
    assert.ok(r.originField && r.reconciledAt)
    assert.equal(new Date(r.recordedAt).toISOString(), '2024-03-05T10:00:00.000Z', 'recordedAt = when the lead entered, not the run time')
  }
  assert.ok(ra.filter((r) => r.source === 'ai_detected').every((r) => ['acne', 'dryness'].includes(r.concern.slug)), 'free-text matches are ai_detected, never customer_reported')
  // 'other' lead: generic Other only -> flagged for manual classification, original message untouched
  assert.deepEqual((await rows(b.id)).map((r) => r.concern.slug), ['other'])
  assert.ok(run1.review.some((r) => r.leadId === b.id && r.reason === 'other_only'))
  assert.equal((await prisma.lead.findUnique({ where: { id: b.id } })).message, 'something strange')
  assert.ok(run1.review.some((r) => r.leadId === c.id && r.reason === 'unmapped_value'))
  assert.ok(run1.review.every((x) => Object.keys(x).sort().join() === 'field,leadId,reason'), 'review list carries ids + field only')

  const before2 = await prisma.leadSkinConcern.count()
  const run2 = await reconcileSvc.reconcile({ dryRun: false })
  assert.equal(run2.assignmentsCreated, 0, 'rerun creates nothing')
  assert.equal(run2.primariesSet, 0)
  assert.equal(await prisma.leadSkinConcern.count(), before2)
  assert.equal(await prisma.leadSkinConcern.count({ where: { leadId: { in: ids }, isPrimary: true } }), 3, 'exactly one primary per lead')
})

test('existing admin choices, removals and primaries are preserved', { skip }, async () => {
  const l = await mk({ skinConcern: 'acne', message: 'dry skin and dark spots' })
  await concernSvc.addConcern(l.id, 'melasma', { source: 'admin_confirmed', primary: true })
  await concernSvc.addConcern(l.id, 'dryness', { source: 'customer_reported' })
  await concernSvc.removeConcern(l.id, 'dryness', { actor: 'admin:x' }) // admin removed it: must not come back
  const beforeRows = await rows(l.id)

  const r = await reconcileSvc.reconcile({ dryRun: false })
  const after_ = await rows(l.id)
  assert.equal(after_.find((x) => x.concern.slug === 'dryness').removedAt != null, true, 'removed concern is not resurrected')
  assert.equal(after_.filter((x) => x.concern.slug === 'dryness').length, beforeRows.filter((x) => x.concern.slug === 'dryness').length)
  const primaries = after_.filter((x) => x.isPrimary && !x.removedAt)
  assert.equal(primaries.length, 1)
  assert.equal(primaries[0].concern.slug, 'melasma')
  assert.equal(primaries[0].source, 'admin_confirmed', 'admin primary untouched')
  assert.ok(after_.some((x) => x.concern.slug === 'acne' && x.source === 'customer_reported'), 'form concern added as customer_reported')
  assert.ok(r.assignmentsCreated >= 1)
})

test('census counts every CRM lead; multi-concern leads count once; missing concern is "not recorded"', { skip }, async () => {
  await mk({ skinConcern: 'hyperpigmentation', message: 'acne and dryness too', telegramSkinType: 'Combination skin', sourcePlatform: 'TikTok' })
  await mk({ skinConcern: 'acne', sourcePlatform: 'Instagram', telegramSkinType: 'oily' })
  await mk({ skinConcern: 'other', message: 'no idea', sourcePlatform: 'Instagram' })
  await mk({ skinConcern: 'other', message: '', sourcePlatform: 'Other' })
  await reconcileSvc.reconcile({ dryRun: false })

  const r = await analytics.getAnalytics({})
  assert.equal(r.totalLeads, 4, 'population is all leads')
  assert.equal(r.totalLeadsWithConcerns, 4)
  assert.equal(r.incomplete.onlyGenericOther, 2)
  assert.equal(r.incomplete.needsManualClassification, 2)
  assert.equal(r.incomplete.noSkinType, 2)
  const acne = r.concerns.find((c) => c.slug === 'acne')
  assert.equal(acne.leads, 2) // lead 1 (message) + lead 2 (form)
  assert.equal(acne.primaryLeads, 1)
  assert.equal(acne.secondaryLeads, 1)
  assert.ok(r.totalAssignments <= r.evidenceRows)
  const distinct = Number((await prisma.$queryRaw`SELECT COUNT(*) AS n FROM (SELECT DISTINCT "leadId","concernId" FROM lead_skin_concerns WHERE "removedAt" IS NULL) t`)[0].n)
  assert.equal(r.totalAssignments, distinct, 'assignments are distinct lead+concern pairs')
  assert.ok(r.bySkinType.find((g) => g.group === 'combination'))
  assert.ok(r.bySource.find((g) => g.group === 'TikTok'))
  assert.ok(r.combinations.some((c) => c.concerns.map((x) => x.slug).sort().join() === 'acne,hyperpigmentation'))

  // filters
  const total = async (q) => (await analytics.getAnalytics(q)).totalLeads
  assert.equal(await total({ leadSource: 'tiktok' }), 1)
  assert.equal(await total({ skinType: 'oily' }), 1)
  assert.equal(await total({ skinType: 'not_recorded' }), 2)
  assert.equal(await total({ concern: 'acne' }), 2)
  assert.equal(await total({ concern: 'acne', infoSource: 'ai_detected' }), 1)
  assert.equal(await total({ primary: 'acne' }), 1)
  assert.equal(await total({ secondary: 'acne' }), 1)
  assert.equal(await total({ needsReview: 'true' }), 2)
  assert.equal(await total({ verification: 'customer_reported' }), 4)
  assert.equal(await total({ verification: 'admin_confirmed' }), 0)
  assert.equal(await total({ from: '2999-01-01' }), 0)

  const list = await analytics.listLeads({ concern: 'acne' }, {})
  assert.equal(list.total, 2)
  assert.equal(list.rows.length, 2)
  const csv = await analytics.exportCsv({})
  assert.equal(csv.trim().split('\r\n').length, 5)
  assert.ok(!/@|L\d/.test(csv.split('\r\n').slice(1).join('\n')), 'no names or contact details in the export')
})

test('trends bucket by recordedAt (not reconcile time) and count distinct leads', { skip }, async () => {
  await mk({ skinConcern: 'acne', createdAt: new Date('2024-01-10T00:00:00Z') })
  await mk({ skinConcern: 'acne', createdAt: new Date('2024-01-20T00:00:00Z') })
  await mk({ skinConcern: 'acne', createdAt: new Date('2024-03-02T00:00:00Z') })
  await reconcileSvc.reconcile({ dryRun: false })
  const t = await analytics.getTrends({}, 'month')
  assert.deepEqual(t.periods, ['2024-01-01', '2024-03-01'])
  assert.deepEqual(t.series.find((s) => s.slug === 'acne').counts, [2, 1])
  const w = await analytics.getTrends({}, 'week')
  assert.ok(w.periods.length >= 3)
})

test('lead census detail consolidates concerns with provenance and never exposes photo identifiers', { skip }, async () => {
  const l = await mk({ skinConcern: 'acne', message: 'breakouts' })
  await reconcileSvc.reconcile({ dryRun: false })
  const d = await analytics.getLeadCensus(l.id)
  assert.equal(d.concerns[0].origin, 'reconciled')
  assert.equal(d.concerns[0].originField, 'lead.skinConcern')
  assert.ok(d.timeline.length >= 2)
  assert.ok(!JSON.stringify(d).includes('telegramFileId'))
  await assert.rejects(() => analytics.getLeadCensus('nope'), (e) => e.status === 404)
})
