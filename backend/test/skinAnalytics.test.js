'use strict'

// Analytics: the REAL generated SQL is executed against an in-memory SQLite database
// (node:sqlite) seeded with fixtures, so distinct-lead counting and every filter are
// proven by execution rather than by inspection. SQLite != PostgreSQL: the queries use
// only portable constructs (EXISTS, IN, COUNT(DISTINCT), FILTER), but a final run against
// a real Postgres is still listed as a deployment check.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

let DatabaseSync
try { ({ DatabaseSync } = require('node:sqlite')) } catch { /* handled by skip */ }

const env = setup()
const { Prisma } = require('@prisma/client')
const analytics = require('../src/services/skinConcernAnalyticsService')

const db = DatabaseSync ? new DatabaseSync(':memory:') : null
const norm = (v) => (v instanceof Date ? v.toISOString() : typeof v === 'boolean' ? Number(v) : v)

before(() => {
  if (!db) return
  db.exec(`
    CREATE TABLE leads (id TEXT PRIMARY KEY, "fullName" TEXT, status TEXT, "createdAt" TEXT, "sourcePlatform" TEXT, "telegramSkinType" TEXT);
    CREATE TABLE skin_concern_categories (id TEXT PRIMARY KEY, slug TEXT, name TEXT);
    CREATE TABLE skin_concerns (id TEXT PRIMARY KEY, slug TEXT, name TEXT, "categoryId" TEXT);
    CREATE TABLE lead_skin_concerns (id TEXT PRIMARY KEY, "leadId" TEXT, "concernId" TEXT, source TEXT, "isPrimary" INTEGER, "removedAt" TEXT, "createdAt" TEXT);
    CREATE TABLE skin_assessments (id TEXT PRIMARY KEY, "leadId" TEXT, status TEXT, channel TEXT);
    CREATE TABLE deep_consultations (id TEXT PRIMARY KEY, "leadId" TEXT);
  `)
  const ins = (t, row) => db.prepare(`INSERT INTO ${t} (${Object.keys(row).map((k) => `"${k}"`).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row))
  ;[['pig', 'pigmentation'], ['acn', 'acne_congestion'], ['bar', 'barrier_hydration']].forEach(([id, slug]) => ins('skin_concern_categories', { id, slug, name: slug }))
  ;[['hyp', 'hyperpigmentation', 'pig'], ['acne', 'acne', 'acn'], ['dry', 'dryness', 'bar'], ['mel', 'melasma', 'pig']]
    .forEach(([id, slug, categoryId]) => ins('skin_concerns', { id, slug, name: slug, categoryId }))
  const lead = (id, name, d, skin = null) => ins('leads', { id, fullName: name, status: 'new', createdAt: d, sourcePlatform: 'Telegram', telegramSkinType: skin })
  lead('A', 'Lead A', '2024-01-10T00:00:00.000Z', 'Combination'); lead('B', '=HYPERLINK("x")', '2024-02-10T00:00:00.000Z', 'oily')
  lead('C', 'Lead C', '2024-03-10T00:00:00.000Z'); lead('D', 'Lead D', '2024-01-15T00:00:00.000Z')
  let n = 0
  const lsc = (leadId, concernId, source, isPrimary, d, removedAt = null) =>
    ins('lead_skin_concerns', { id: 'r' + ++n, leadId, concernId, source, isPrimary: isPrimary ? 1 : 0, removedAt, createdAt: d })
  // A: hyperpigmentation (primary) + acne (customer AND ai rows) + dryness  => 3 concerns, 4 rows
  lsc('A', 'hyp', 'customer_reported', 1, '2024-01-10T00:00:00.000Z'); lsc('A', 'acne', 'customer_reported', 0, '2024-01-10T00:00:00.000Z')
  lsc('A', 'acne', 'ai_detected', 0, '2024-01-10T00:00:00.000Z'); lsc('A', 'dry', 'customer_reported', 0, '2024-01-10T00:00:00.000Z')
  // B: acne (primary) + dryness
  lsc('B', 'acne', 'customer_reported', 1, '2024-02-10T00:00:00.000Z'); lsc('B', 'dry', 'customer_reported', 0, '2024-02-10T00:00:00.000Z')
  // C: hyperpigmentation only (primary)
  lsc('C', 'hyp', 'customer_reported', 1, '2024-03-10T00:00:00.000Z')
  // D: only a REMOVED concern => not counted
  lsc('D', 'acne', 'customer_reported', 0, '2024-01-15T00:00:00.000Z', '2024-01-16T00:00:00.000Z')
  ins('skin_assessments', { id: 's1', leadId: 'A', status: 'pending_review', channel: 'telegram' })
  ins('skin_assessments', { id: 's2', leadId: 'B', status: 'sent', channel: 'telegram' })
  ins('skin_assessments', { id: 's3', leadId: 'C', status: 'escalated', channel: 'website' })
  ;['A', 'A', 'B'].forEach((leadId, i) => ins('deep_consultations', { id: 'c' + i, leadId }))

  const run = (strings, ...values) => {
    const q = Prisma.sql(strings, ...values)
    return db.prepare(q.sql).all(...q.values.map(norm))
  }
  env.prisma.$queryRaw = async (strings, ...values) => run(strings, ...values)
  env.prisma.lead.findMany = async ({ where }) => where.id.in.map((id) => {
    const l = db.prepare('SELECT * FROM leads WHERE id = ?').get(id)
    const rows = db.prepare(`SELECT x.*, sc.slug, sc.name AS cname, cat.name AS catname FROM lead_skin_concerns x
      JOIN skin_concerns sc ON sc.id = x."concernId" JOIN skin_concern_categories cat ON cat.id = sc."categoryId"
      WHERE x."leadId" = ? AND x."removedAt" IS NULL`).all(id)
    const a = db.prepare('SELECT * FROM skin_assessments WHERE "leadId" = ?').all(id)
    return {
      ...l, createdAt: new Date(l.createdAt),
      skinConcerns: rows.map((r) => ({ source: r.source, isPrimary: !!r.isPrimary, concern: { slug: r.slug, name: r.cname, category: { name: r.catname } } })),
      skinAssessments: a.slice(0, 1), deepConsultations: [],
    }
  })
})

const skip = !DatabaseSync && 'node:sqlite unavailable'
const by = (arr, slug) => arr.find((x) => x.slug === slug)

test('multi-concern lead counts ONCE in unique totals and once per concern', { skip }, async () => {
  const r = await analytics.getAnalytics({})
  assert.equal(r.totalLeadsWithConcerns, 3) // A, B, C — not 7 rows; D has only a removed concern
  assert.equal(by(r.concerns, 'acne').leads, 2) // A (two source rows!) + B
  assert.equal(by(r.concerns, 'hyperpigmentation').leads, 2)
  assert.equal(by(r.concerns, 'dryness').leads, 2)
  assert.equal(r.concerns.find((c) => c.slug === 'melasma'), undefined)
  assert.equal(by(r.concerns, 'acne').pct, 66.7)
  assert.equal(r.totalConsultations, 3)
})

test('primary / secondary / category breakdowns', { skip }, async () => {
  const r = await analytics.getAnalytics({})
  assert.equal(by(r.primaryBreakdown, 'hyperpigmentation').leads, 2) // A, C
  assert.equal(by(r.primaryBreakdown, 'acne').leads, 1) // B
  assert.equal(by(r.secondaryBreakdown, 'acne').leads, 1) // A only
  assert.equal(by(r.secondaryBreakdown, 'dryness').leads, 2)
  assert.equal(by(r.categories, 'acne_congestion').leads, 2)
  assert.equal(by(r.categories, 'barrier_hydration').leads, 2)
  assert.equal(by(r.categories, 'pigmentation').leads, 2)
  assert.deepEqual(r.review, { pending_review: 1, needs_information: 0, escalated: 1, approved: 0, sent: 1, rejected: 0 })
})

test('date filters (inclusive day) work', { skip }, async () => {
  assert.equal((await analytics.getAnalytics({ from: '2024-02-01' })).totalLeadsWithConcerns, 2) // B, C
  assert.equal((await analytics.getAnalytics({ to: '2024-02-10' })).totalLeadsWithConcerns, 2) // A, B (to-day inclusive)
  assert.equal((await analytics.getAnalytics({ from: '2024-02-01', to: '2024-02-28' })).totalLeadsWithConcerns, 1)
  assert.equal((await analytics.getAnalytics({ from: '2030-01-01' })).totalLeadsWithConcerns, 0)
})

test('category, concern, primary, secondary, status and channel filters work', { skip }, async () => {
  const total = async (q) => (await analytics.getAnalytics(q)).totalLeadsWithConcerns
  assert.equal(await total({ category: 'barrier_hydration' }), 2)
  assert.equal(await total({ category: 'pigmentation' }), 2)
  assert.equal(await total({ concern: 'acne' }), 2)
  assert.equal(await total({ primary: 'hyperpigmentation' }), 2)
  assert.equal(await total({ secondary: 'acne' }), 1)
  assert.equal(await total({ status: 'sent' }), 1)
  assert.equal(await total({ channel: 'website' }), 1)
  assert.equal(await total({ concern: 'melasma' }), 0)
  // a filtered cohort's breakdown shows ALL of those leads' concerns, each lead still counted once
  const r = await analytics.getAnalytics({ concern: 'dryness' })
  assert.equal(by(r.concerns, 'acne').leads, 2)
})

test('combined filters intersect', { skip }, async () => {
  const total = async (q) => (await analytics.getAnalytics(q)).totalLeadsWithConcerns
  assert.equal(await total({ category: 'pigmentation', status: 'pending_review' }), 1) // A
  assert.equal(await total({ category: 'pigmentation', status: 'sent' }), 0)
  assert.equal(await total({ concern: 'acne', from: '2024-02-01' }), 1) // B
  assert.equal(await total({ primary: 'acne', secondary: 'dryness', channel: 'telegram', status: 'sent' }), 1)
  assert.equal(await total({ primary: 'hyperpigmentation', channel: 'website', from: '2024-03-01', to: '2024-03-31' }), 1)
  const r = await analytics.getAnalytics({ status: 'sent' })
  assert.equal(r.totalConsultations, 1)
  assert.deepEqual(r.review, { pending_review: 0, needs_information: 0, escalated: 0, approved: 0, sent: 1, rejected: 0 })
})

test('lead list: each lead appears once with all concerns, filtered the same way', { skip }, async () => {
  const page = await analytics.listLeads({ hasConcern: 'yes' }, {})
  const all = page.rows
  assert.equal(page.total, 3)
  assert.deepEqual(all.map((l) => l.id), ['C', 'B', 'A']) // newest first; D (only a removed concern) has none recorded
  const a = all.find((l) => l.id === 'A')
  assert.equal(a.concerns.length, 3) // acne's two source rows collapse
  assert.equal(a.concerns[0].slug, 'hyperpigmentation') // primary first
  assert.deepEqual((await analytics.listLeads({ category: 'barrier_hydration' }, {})).rows.map((l) => l.id), ['B', 'A'])
  assert.equal(a.skinType, 'combination')
  assert.equal(all.find((l) => l.id === 'C').skinType, 'not_recorded')
  assert.equal(a.verification, 'customer_reported')
  assert.deepEqual(a.informationSources, ['customer_reported', 'ai_detected'])
})

test('export respects the active filters, lists each lead once, has no PII, and neutralises formula injection', { skip }, async () => {
  const csv = await analytics.exportCsv({ category: 'barrier_hydration' })
  const lines = csv.trim().split('\r\n')
  assert.equal(lines[0], 'leadId,leadSource,createdAt,skinType,primaryConcern,secondaryConcerns,categories,verification,informationSources,assessmentStatus,assessmentChannel,consultationStatus')
  assert.equal(lines.length, 3) // header + A + B (C filtered out)
  assert.ok(!/^C,/m.test(csv))
  const a = lines.find((l) => l.startsWith('A,'))
  assert.match(a, /^A,Telegram,2024-01-10T00:00:00.000Z,combination,hyperpigmentation,acne; dryness,/)
  assert.ok(!/Lead A|HYPERLINK|@|\+234/.test(csv)) // no names, email or phone
  assert.equal((await analytics.exportCsv({})).trim().split('\r\n').length, 5) // header + all 4 leads
})

test('census population is EVERY lead; a lead with nothing recorded is "not recorded", not "no problem"', { skip }, async () => {
  const r = await analytics.getAnalytics({})
  assert.equal(r.totalLeads, 4)
  assert.equal(r.totalLeadsWithConcerns, 3)
  assert.equal(r.leadsWithoutConcerns, 1) // D: only a removed concern
  assert.equal(r.totalAssignments, 6) // distinct lead+concern pairs: A3 + B2 + C1 (A's acne customer+AI rows = ONE)
  assert.equal(r.evidenceRows, 7)
  assert.equal(r.uniquePrimaryConcerns, 2)
  assert.equal(r.incomplete.noRecordedConcern, 1)
  assert.equal(r.incomplete.aiSuggestedOnly, 0)
  assert.equal(r.incomplete.noSkinType, 2) // C, D
  assert.equal(by(r.concerns, 'acne').pct, 66.7) // of leads WITH concerns
  assert.equal(by(r.concerns, 'acne').pctOfAllLeads, 50)
  const t = async (q) => (await analytics.getAnalytics(q)).totalLeads
  assert.equal(await t({ hasConcern: 'no' }), 1)
  assert.equal(await t({ verification: 'none' }), 1)
  assert.equal(await t({ skinType: 'oily' }), 1)
  assert.equal(await t({ skinType: 'not_recorded' }), 2)
  assert.equal(await t({ leadSource: 'telegram' }), 4)
  assert.equal(await t({ infoSource: 'ai_detected' }), 1) // A
  assert.equal(await t({ concern: 'acne', infoSource: 'ai_detected' }), 1)
  assert.equal(await t({ concern: 'dryness', infoSource: 'ai_detected' }), 0) // dryness is customer-reported only
  assert.equal(await t({ needsReview: true }), 1) // D has nothing recorded
  assert.deepEqual(r.combinations[0].concerns.map((c) => c.slug).sort(), ['acne', 'dryness']) // A and B both hold acne + dryness
  assert.equal(r.combinations[0].leads, 2)
  assert.ok(r.combinations.every((c) => c.leads >= 1))
})

test('filter validation rejects malformed or injected input', () => {
  for (const q of [{ concern: "acne' OR '1'='1" }, { category: 'a b' }, { from: 'not-a-date' }, { status: 'hacked' }, { channel: 'x;drop' }, { skinType: 'x' }, { infoSource: 'x' }, { verification: 'x' }, { leadSource: "a'; --" }, { hasConcern: 'maybe' }]) {
    assert.throws(() => analytics.parseFilters(q), (e) => e.status === 400, JSON.stringify(q))
  }
  assert.deepEqual(Object.keys(analytics.parseFilters({ concern: 'acne', status: 'sent' })).sort(), ['concern', 'status'])
})
