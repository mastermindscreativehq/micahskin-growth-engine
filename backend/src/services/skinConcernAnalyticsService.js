'use strict'

/**
 * Skin Intelligence Census. The population is EVERY CRM lead (optionally narrowed by filters), not only
 * leads that have a dermatology assessment. All counts are computed in SQL and are DISTINCT LEADS:
 *   - "total leads"            = matching rows of `leads` (a lead is one row however many concerns it has)
 *   - "leads with concerns"    = leads with >= 1 ACTIVE lead_skin_concerns row (any source)
 *   - "concern assignments"    = distinct (lead, concern) pairs; customer + AI rows for the same concern are ONE
 *   - per-concern "leads"      = distinct leads holding that concern (a multi-concern lead counts once per concern)
 *   - assessments are counted separately (COUNT of skin_assessments rows): they are not concerns.
 * A lead WITHOUT a recorded concern is "not recorded", never "no skin problem".
 * One shared filter fragment feeds metrics, trends, the lead table and the CSV export so they cannot disagree.
 */

const { Prisma } = require('@prisma/client')
const prisma = require('../lib/prisma')
const { STATUSES } = require('./skinAssessmentService')

class FilterError extends Error {
  constructor(message) { super(message); this.status = 400 }
}

const SLUG_RE = /^[a-z0-9_]{1,60}$/
const SKIN_TYPES = ['oily', 'dry', 'combination', 'normal', 'sensitive', 'other', 'not_recorded']
const INFO_SOURCES = ['customer_reported', 'ai_detected', 'admin_confirmed']
const VERIFICATIONS = ['admin_confirmed', 'customer_reported', 'ai_suggested', 'none']

function parseFilters(q = {}) {
  const f = {}
  for (const k of ['category', 'concern', 'primary', 'secondary']) {
    if (q[k]) {
      if (!SLUG_RE.test(String(q[k]))) throw new FilterError(`Invalid ${k} filter`)
      f[k] = String(q[k])
    }
  }
  for (const k of ['from', 'to']) {
    if (q[k]) {
      const d = new Date(q[k])
      if (Number.isNaN(d.getTime())) throw new FilterError(`Invalid ${k} date`)
      f[k] = d
    }
  }
  if (f.to && /^\d{4}-\d{2}-\d{2}$/.test(String(q.to))) f.to = new Date(f.to.getTime() + 86400000 - 1) // inclusive day
  if (q.status) {
    if (!STATUSES.includes(q.status)) throw new FilterError('Invalid review status filter')
    f.status = q.status
  }
  if (q.channel) {
    if (!/^[a-z_]{1,20}$/.test(q.channel)) throw new FilterError('Invalid channel filter')
    f.channel = q.channel
  }
  if (q.leadSource) {
    if (!/^[A-Za-z0-9 _.-]{1,40}$/.test(q.leadSource)) throw new FilterError('Invalid lead source filter')
    f.leadSource = String(q.leadSource)
  }
  if (q.skinType) {
    if (!SKIN_TYPES.includes(q.skinType)) throw new FilterError('Invalid skin type filter')
    f.skinType = q.skinType
  }
  if (q.infoSource) {
    if (!INFO_SOURCES.includes(q.infoSource)) throw new FilterError('Invalid information source filter')
    f.infoSource = q.infoSource
  }
  if (q.verification) {
    if (!VERIFICATIONS.includes(q.verification)) throw new FilterError('Invalid verification filter')
    f.verification = q.verification
  }
  if (q.hasConcern) {
    if (!['yes', 'no'].includes(q.hasConcern)) throw new FilterError('Invalid hasConcern filter')
    f.hasConcern = q.hasConcern
  }
  if (q.needsReview === '1' || q.needsReview === 'true' || q.needsReview === true) f.needsReview = true
  return f
}

// Skin type is only recorded as free text (telegramSkinType); normalised here once, in SQL, for filters AND display.
const SKIN_TYPE_SQL = Prisma.sql`(CASE
  WHEN l."telegramSkinType" IS NULL OR TRIM(l."telegramSkinType") = '' THEN 'not_recorded'
  WHEN LOWER(l."telegramSkinType") LIKE '%combin%' THEN 'combination'
  WHEN LOWER(l."telegramSkinType") LIKE '%sensitiv%' THEN 'sensitive'
  WHEN LOWER(l."telegramSkinType") LIKE '%oily%' OR LOWER(l."telegramSkinType") LIKE '%oil%' THEN 'oily'
  WHEN LOWER(l."telegramSkinType") LIKE '%dry%' THEN 'dry'
  WHEN LOWER(l."telegramSkinType") LIKE '%normal%' THEN 'normal'
  ELSE 'other' END)`

const ACTIVE = Prisma.sql`x."leadId" = l.id AND x."removedAt" IS NULL`
const HAS_ACTIVE = Prisma.sql`EXISTS (SELECT 1 FROM lead_skin_concerns x WHERE ${ACTIVE})`
const HAS_REAL_CONCERN = Prisma.sql`EXISTS (SELECT 1 FROM lead_skin_concerns x JOIN skin_concerns sc ON sc.id = x."concernId" WHERE ${ACTIVE} AND sc.slug <> 'other')`
const hasSource = (s) => Prisma.sql`EXISTS (SELECT 1 FROM lead_skin_concerns x WHERE ${ACTIVE} AND x.source = ${s})`

/** `FROM leads l WHERE ...` — every lead matching every filter. */
function matchedFrom(f) {
  const conds = [Prisma.sql`1 = 1`]
  if (f.from) conds.push(Prisma.sql`l."createdAt" >= ${f.from}`)
  if (f.to) conds.push(Prisma.sql`l."createdAt" <= ${f.to}`)
  if (f.leadSource) conds.push(Prisma.sql`LOWER(l."sourcePlatform") = ${f.leadSource.toLowerCase()}`)
  if (f.skinType) conds.push(Prisma.sql`${SKIN_TYPE_SQL} = ${f.skinType}`)

  // Row-level filters share the information-source condition so "acne reported by the customer" means one row.
  const src = f.infoSource ? Prisma.sql`AND x.source = ${f.infoSource}` : Prisma.empty
  const withConcern = (extra) => Prisma.sql`EXISTS (SELECT 1 FROM lead_skin_concerns x
    JOIN skin_concerns sc ON sc.id = x."concernId"
    JOIN skin_concern_categories cat ON cat.id = sc."categoryId"
    WHERE ${ACTIVE} ${src} AND ${extra})`
  if (f.category) conds.push(withConcern(Prisma.sql`cat.slug = ${f.category}`))
  if (f.concern) conds.push(withConcern(Prisma.sql`sc.slug = ${f.concern}`))
  if (f.primary) conds.push(withConcern(Prisma.sql`sc.slug = ${f.primary} AND x."isPrimary" = true`))
  if (f.secondary) conds.push(withConcern(Prisma.sql`sc.slug = ${f.secondary} AND x."isPrimary" = false`))
  if (f.infoSource && !(f.category || f.concern || f.primary || f.secondary)) conds.push(hasSource(f.infoSource))

  if (f.verification === 'none') conds.push(Prisma.sql`NOT ${HAS_ACTIVE}`)
  if (f.verification === 'admin_confirmed') conds.push(hasSource('admin_confirmed'))
  if (f.verification === 'customer_reported') conds.push(hasSource('customer_reported'), Prisma.sql`NOT ${hasSource('admin_confirmed')}`)
  if (f.verification === 'ai_suggested') conds.push(hasSource('ai_detected'), Prisma.sql`NOT ${hasSource('customer_reported')}`, Prisma.sql`NOT ${hasSource('admin_confirmed')}`)
  if (f.hasConcern === 'yes') conds.push(HAS_ACTIVE)
  if (f.hasConcern === 'no') conds.push(Prisma.sql`NOT ${HAS_ACTIVE}`)
  // Needs manual classification: nothing recorded yet, or the only recorded concern is the generic "Other".
  if (f.needsReview) conds.push(Prisma.sql`(NOT ${HAS_ACTIVE} OR NOT ${HAS_REAL_CONCERN})`)

  if (f.status || f.channel) {
    const a = []
    if (f.status) a.push(Prisma.sql`a.status = ${f.status}`)
    if (f.channel) a.push(Prisma.sql`a.channel = ${f.channel}`)
    conds.push(Prisma.sql`EXISTS (SELECT 1 FROM skin_assessments a WHERE a."leadId" = l.id AND ${Prisma.join(a, ' AND ')})`)
  }
  return Prisma.sql`FROM leads l WHERE ${Prisma.join(conds, ' AND ')}`
}

const num = (v) => Number(v || 0)
const pct = (n, total) => (total ? Math.round((n / total) * 1000) / 10 : 0)

async function getAnalytics(query) {
  const f = parseFilters(query)
  const ids = Prisma.sql`SELECT l.id ${matchedFrom(f)}`

  const [pop, concernRows, categoryRows, statusRows, consultRows, sourceRows, skinTypeRows, comboRows] = await Promise.all([
    // One row per matched lead carrying its concern facts; every population metric derives from it (no double counting).
    prisma.$queryRaw`SELECT COUNT(*) AS total_leads,
        SUM(CASE WHEN c.n > 0 THEN 1 ELSE 0 END) AS with_concerns,
        SUM(CASE WHEN c.n > 0 AND c.real_n = 0 THEN 1 ELSE 0 END) AS only_other,
        SUM(CASE WHEN c.n > 0 AND c.prim = 0 THEN 1 ELSE 0 END) AS no_primary,
        SUM(CASE WHEN c.n > 0 AND c.human = 0 THEN 1 ELSE 0 END) AS ai_only,
        SUM(CASE WHEN c.adm > 0 THEN 1 ELSE 0 END) AS admin_confirmed,
        SUM(COALESCE(c.n, 0)) AS assignments,
        SUM(COALESCE(c.evidence, 0)) AS evidence_rows,
        SUM(CASE WHEN ${SKIN_TYPE_SQL} = 'not_recorded' THEN 1 ELSE 0 END) AS no_skin_type
      FROM (${ids}) m
      JOIN leads l ON l.id = m.id
      LEFT JOIN (
        SELECT x."leadId" AS lead_id,
          COUNT(DISTINCT x."concernId") AS n,
          COUNT(DISTINCT CASE WHEN sc.slug <> 'other' THEN x."concernId" END) AS real_n,
          SUM(CASE WHEN x."isPrimary" THEN 1 ELSE 0 END) AS prim,
          SUM(CASE WHEN x.source <> 'ai_detected' THEN 1 ELSE 0 END) AS human,
          SUM(CASE WHEN x.source = 'admin_confirmed' THEN 1 ELSE 0 END) AS adm,
          COUNT(*) AS evidence
        FROM lead_skin_concerns x JOIN skin_concerns sc ON sc.id = x."concernId"
        WHERE x."removedAt" IS NULL GROUP BY x."leadId"
      ) c ON c.lead_id = m.id`,
    prisma.$queryRaw`SELECT sc.slug, sc.name, cat.slug AS category,
        COUNT(DISTINCT x."leadId") AS leads,
        COUNT(DISTINCT x."leadId") FILTER (WHERE x."isPrimary") AS primary_leads
      FROM lead_skin_concerns x
      JOIN skin_concerns sc ON sc.id = x."concernId"
      JOIN skin_concern_categories cat ON cat.id = sc."categoryId"
      WHERE x."removedAt" IS NULL AND x."leadId" IN (${ids})
      GROUP BY sc.slug, sc.name, cat.slug ORDER BY leads DESC, sc.name`,
    prisma.$queryRaw`SELECT cat.slug, cat.name, COUNT(DISTINCT x."leadId") AS leads
      FROM lead_skin_concerns x
      JOIN skin_concerns sc ON sc.id = x."concernId"
      JOIN skin_concern_categories cat ON cat.id = sc."categoryId"
      WHERE x."removedAt" IS NULL AND x."leadId" IN (${ids})
      GROUP BY cat.slug, cat.name ORDER BY leads DESC`,
    prisma.$queryRaw`SELECT status, COUNT(*) AS n FROM skin_assessments WHERE "leadId" IN (${ids}) GROUP BY status`,
    prisma.$queryRaw`SELECT COUNT(*) AS n FROM deep_consultations WHERE "leadId" IN (${ids})`,
    prisma.$queryRaw`SELECT l."sourcePlatform" AS grp, sc.slug, COUNT(DISTINCT x."leadId") AS leads
      FROM lead_skin_concerns x JOIN leads l ON l.id = x."leadId" JOIN skin_concerns sc ON sc.id = x."concernId"
      WHERE x."removedAt" IS NULL AND x."leadId" IN (${ids}) GROUP BY l."sourcePlatform", sc.slug`,
    prisma.$queryRaw`SELECT ${SKIN_TYPE_SQL} AS grp, sc.slug, COUNT(DISTINCT x."leadId") AS leads
      FROM lead_skin_concerns x JOIN leads l ON l.id = x."leadId" JOIN skin_concerns sc ON sc.id = x."concernId"
      WHERE x."removedAt" IS NULL AND x."leadId" IN (${ids}) GROUP BY ${SKIN_TYPE_SQL}, sc.slug`,
    prisma.$queryRaw`SELECT sa.slug AS a_slug, sa.name AS a_name, sb.slug AS b_slug, sb.name AS b_name, COUNT(DISTINCT a."leadId") AS leads
      FROM lead_skin_concerns a
      JOIN lead_skin_concerns b ON b."leadId" = a."leadId" AND a."concernId" < b."concernId" AND b."removedAt" IS NULL
      JOIN skin_concerns sa ON sa.id = a."concernId" AND sa.slug <> 'other'
      JOIN skin_concerns sb ON sb.id = b."concernId" AND sb.slug <> 'other'
      WHERE a."removedAt" IS NULL AND a."leadId" IN (${ids})
      GROUP BY sa.slug, sa.name, sb.slug, sb.name ORDER BY leads DESC, sa.slug, sb.slug LIMIT 15`,
  ])

  const p = pop[0] || {}
  const totalLeads = num(p.total_leads)
  const withConcerns = num(p.with_concerns)
  const concerns = concernRows.map((r) => {
    const leads = num(r.leads)
    const primary = num(r.primary_leads)
    return {
      slug: r.slug, name: r.name, category: r.category, leads, pct: pct(leads, withConcerns), pctOfAllLeads: pct(leads, totalLeads),
      primaryLeads: primary, secondaryLeads: leads - primary,
    }
  })
  const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, num(r.n)]))
  const names = Object.fromEntries(concerns.map((c) => [c.slug, c.name]))
  const matrix = (rows) => {
    const g = new Map()
    for (const r of rows) {
      const k = r.grp == null || r.grp === '' ? 'unknown' : String(r.grp)
      const e = g.get(k) || { group: k, concerns: [] }
      e.concerns.push({ slug: r.slug, name: names[r.slug] || r.slug, leads: num(r.leads) })
      g.set(k, e)
    }
    return [...g.values()].map((e) => ({ ...e, concerns: e.concerns.sort((a, b) => b.leads - a.leads).slice(0, 8) }))
  }

  return {
    filters: f,
    totalLeads,
    totalLeadsWithConcerns: withConcerns,
    leadsWithoutConcerns: totalLeads - withConcerns,
    totalAssignments: num(p.assignments),
    evidenceRows: num(p.evidence_rows),
    uniquePrimaryConcerns: concerns.filter((c) => c.primaryLeads).length,
    uniqueSecondaryConcerns: concerns.filter((c) => c.secondaryLeads).length,
    totalConsultations: num(consultRows[0]?.n),
    concerns,
    primaryBreakdown: concerns.filter((c) => c.primaryLeads).map((c) => ({ slug: c.slug, name: c.name, leads: c.primaryLeads, pct: pct(c.primaryLeads, withConcerns) })),
    secondaryBreakdown: concerns.filter((c) => c.secondaryLeads).map((c) => ({ slug: c.slug, name: c.name, leads: c.secondaryLeads, pct: pct(c.secondaryLeads, withConcerns) })),
    categories: categoryRows.map((r) => ({ slug: r.slug, name: r.name, leads: num(r.leads), pct: pct(num(r.leads), withConcerns) })),
    bySource: matrix(sourceRows),
    bySkinType: matrix(skinTypeRows),
    combinations: comboRows.map((r) => ({ concerns: [{ slug: r.a_slug, name: r.a_name }, { slug: r.b_slug, name: r.b_name }], leads: num(r.leads) })),
    // "Not recorded" is missing information, never a confirmed absence of a skin problem.
    incomplete: {
      noRecordedConcern: totalLeads - withConcerns,
      onlyGenericOther: num(p.only_other),
      noPrimaryConcern: num(p.no_primary),
      aiSuggestedOnly: num(p.ai_only),
      adminConfirmed: num(p.admin_confirmed),
      noSkinType: num(p.no_skin_type),
      needsManualClassification: totalLeads - withConcerns + num(p.only_other),
    },
    review: {
      pending_review: byStatus.pending_review || 0,
      needs_information: byStatus.needs_information || 0,
      escalated: byStatus.escalated || 0,
      approved: byStatus.approved || 0,
      sent: byStatus.sent || 0,
      rejected: byStatus.rejected || 0,
    },
  }
}

/**
 * Distinct leads per period and concern, bucketed by when the concern was recorded
 * (recordedAt, falling back to createdAt). PostgreSQL only (date_trunc). Top 8 concerns by volume, or just the filtered one.
 */
async function getTrends(query, granularity = 'month') {
  if (!['week', 'month'].includes(granularity)) throw new FilterError('granularity must be week or month')
  const f = parseFilters(query)
  const ids = Prisma.sql`SELECT l.id ${matchedFrom(f)}`
  const unit = Prisma.raw(`'${granularity}'`) // validated constant above
  const rows = await prisma.$queryRaw`SELECT to_char(date_trunc(${unit}, COALESCE(x."recordedAt", x."createdAt")), 'YYYY-MM-DD') AS period,
      sc.slug, sc.name, COUNT(DISTINCT x."leadId") AS leads
    FROM lead_skin_concerns x JOIN skin_concerns sc ON sc.id = x."concernId"
    WHERE x."removedAt" IS NULL AND x."leadId" IN (${ids})
    GROUP BY 1, sc.slug, sc.name ORDER BY 1`
  const totals = new Map()
  for (const r of rows) totals.set(r.slug, (totals.get(r.slug) || 0) + num(r.leads))
  const top = f.concern ? [f.concern] : [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([s]) => s)
  const periods = [...new Set(rows.map((r) => r.period))].sort()
  const series = top.map((slug) => {
    const mine = rows.filter((r) => r.slug === slug)
    return { slug, name: mine[0]?.name || slug, counts: periods.map((p) => num(mine.find((r) => r.period === p)?.leads)) }
  })
  return { granularity, periods, series }
}

async function countLeads(f) {
  const r = await prisma.$queryRaw`SELECT COUNT(*) AS n ${matchedFrom(f)}`
  return num(r[0]?.n)
}

const rank = { admin_confirmed: 0, customer_reported: 1, ai_detected: 2 }
const VERIFIED_LABEL = { admin_confirmed: 'admin_confirmed', customer_reported: 'customer_reported', ai_detected: 'ai_suggested' }

async function queryLeads(f, { take, skip }) {
  const rows = await prisma.$queryRaw`SELECT l.id ${matchedFrom(f)} ORDER BY l."createdAt" DESC, l.id LIMIT ${take} OFFSET ${skip}`
  const order = rows.map((r) => r.id)
  if (!order.length) return []
  const [leads, types] = await Promise.all([
    prisma.lead.findMany({
      where: { id: { in: order } },
      select: {
        id: true, fullName: true, email: true, phone: true, status: true, createdAt: true, updatedAt: true, lastInteractionAt: true,
        sourcePlatform: true, message: true, skinConcern: true,
        skinConcerns: { where: { removedAt: null }, include: { concern: { include: { category: true } } } },
        skinAssessments: { select: { id: true, status: true, channel: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        deepConsultations: { select: { status: true }, orderBy: { createdAt: 'desc' }, take: 1 },
      },
    }),
    prisma.$queryRaw`SELECT l.id, ${SKIN_TYPE_SQL} AS st FROM leads l WHERE l.id IN (${Prisma.join(order)})`,
  ])
  const typeOf = new Map(types.map((t) => [t.id, t.st]))
  const pos = new Map(order.map((id, i) => [id, i]))
  return leads.map((l) => ({ ...l, skinType: typeOf.get(l.id) || 'not_recorded' })).sort((a, b) => pos.get(a.id) - pos.get(b.id))
}

const shape = (l) => {
  const by = new Map()
  for (const r of l.skinConcerns || []) {
    const e = by.get(r.concern.slug) || { slug: r.concern.slug, name: r.concern.name, category: r.concern.category.name, isPrimary: false, sources: [] }
    e.isPrimary = e.isPrimary || r.isPrimary
    e.sources.push(r.source)
    by.set(r.concern.slug, e)
  }
  const concerns = [...by.values()].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
  const sources = [...new Set(concerns.flatMap((c) => c.sources))].sort((a, b) => rank[a] - rank[b])
  return {
    id: l.id, fullName: l.fullName, email: l.email || null, phone: l.phone || null, status: l.status,
    createdAt: l.createdAt, lastActivityAt: l.lastInteractionAt || l.updatedAt || l.createdAt, sourcePlatform: l.sourcePlatform,
    skinType: l.skinType, description: String(l.message || '').slice(0, 200), reportedMainConcern: l.skinConcern || null,
    concerns, primary: concerns.find((c) => c.isPrimary) || null, secondary: concerns.filter((c) => !c.isPrimary),
    informationSources: sources, verification: sources.length ? VERIFIED_LABEL[sources[0]] : 'none',
    assessment: l.skinAssessments?.[0] || null, consultationStatus: l.deepConsultations?.[0]?.status || 'none',
  }
}

async function listLeads(query, { page = 1, pageSize = 25 } = {}) {
  const f = parseFilters(query)
  const take = Math.min(Math.max(Number(pageSize) || 25, 1), 100)
  const pg = Math.max(Number(page) || 1, 1)
  const [total, rows] = await Promise.all([countLeads(f), queryLeads(f, { take, skip: (pg - 1) * take })])
  return { total, page: pg, pageSize: take, rows: rows.map(shape) }
}

// CSV: no name, email or phone and no free text (descriptions can contain personal details).
// Cells starting with = + - @ are neutralised against formula injection.
const cell = (v) => {
  let s = v == null ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

const EXPORT_CAP = 20000

async function exportCsv(query) {
  const f = parseFilters(query)
  const header = ['leadId', 'leadSource', 'createdAt', 'skinType', 'primaryConcern', 'secondaryConcerns', 'categories', 'verification', 'informationSources', 'assessmentStatus', 'assessmentChannel', 'consultationStatus']
  const lines = []
  for (let skip = 0; skip < EXPORT_CAP; skip += 1000) {
    const batch = (await queryLeads(f, { take: 1000, skip })).map(shape)
    for (const l of batch) {
      lines.push([
        l.id, l.sourcePlatform, new Date(l.createdAt).toISOString(), l.skinType,
        l.primary?.name || '', l.secondary.map((c) => c.name).join('; '),
        [...new Set(l.concerns.map((c) => c.category))].join('; '), l.verification, l.informationSources.join('; '),
        l.assessment?.status || '', l.assessment?.channel || '', l.consultationStatus,
      ].map(cell).join(','))
    }
    if (batch.length < 1000) break
  }
  return [header.join(','), ...lines].join('\r\n') + '\r\n'
}

/** Consolidated skin history for one lead. Contact details are included: caller must hold skin:analytics. */
async function getLeadCensus(leadId) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      id: true, fullName: true, email: true, phone: true, sourcePlatform: true, sourceType: true, campaign: true, status: true,
      createdAt: true, lastInteractionAt: true, skinConcern: true, message: true, telegramConcern: true, telegramSkinType: true,
      telegramArea: true, telegramDuration: true, telegramSeverity: true, telegramProductsTried: true,
      primaryConcern: true, secondaryConcern: true, diagnosisSummary: true, diagnosisSource: true, diagnosedAt: true, currentFlow: true,
    },
  })
  if (!lead) { const e = new Error('Lead not found'); e.status = 404; throw e }
  const [concernRows, consultations, assessments, images, typeRow] = await Promise.all([
    prisma.leadSkinConcern.findMany({ where: { leadId }, include: { concern: { include: { category: true } } }, orderBy: { createdAt: 'asc' } }),
    prisma.deepConsultation.findMany({
      where: { leadId }, orderBy: { createdAt: 'desc' }, take: 10,
      select: { id: true, status: true, currentStage: true, createdAt: true, completedAt: true, needsHumanReview: true, redFlags: true, answers: true },
    }),
    prisma.skinAssessment.findMany({
      where: { leadId }, orderBy: { createdAt: 'desc' }, take: 20,
      select: {
        id: true, status: true, version: true, channel: true, escalationRequired: true, safetyFlags: true, createdAt: true, approvedAt: true, approvedBy: true, sentAt: true, productMatches: true,
        events: { select: { action: true, actor: true, fromStatus: true, toStatus: true, version: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      },
    }),
    // Never select telegramFileId / fileUrl: photos are served only through the authenticated proxy.
    prisma.leadSkinImage.findMany({ where: { leadId }, select: { id: true, uploadedAt: true, analysisStatus: true, analysis: true } }),
    prisma.$queryRaw`SELECT ${SKIN_TYPE_SQL} AS st FROM leads l WHERE l.id = ${leadId}`,
  ])

  const concerns = concernRows.map((r) => ({
    id: r.id, slug: r.concern.slug, name: r.concern.name, category: r.concern.category.name, concernType: r.concern.concernType,
    source: r.source, isPrimary: r.isPrimary, confidence: r.confidence, note: r.note,
    origin: r.origin || 'live', originField: r.originField, recordedAt: r.recordedAt || r.createdAt, reconciledAt: r.reconciledAt, removedAt: r.removedAt,
    verification: VERIFIED_LABEL[r.source],
  }))
  const approved = assessments.filter((a) => ['approved', 'sent'].includes(a.status))
  const timeline = [
    { at: lead.createdAt, type: 'lead', text: 'Lead entered the CRM' },
    ...concerns.map((c) => ({ at: c.recordedAt, type: 'concern', text: `${c.name} recorded (${c.verification.replace(/_/g, ' ')}${c.origin === 'reconciled' ? ', reconciled from ' + c.originField : ''})` })),
    ...concerns.filter((c) => c.removedAt).map((c) => ({ at: c.removedAt, type: 'concern', text: `${c.name} removed` })),
    ...consultations.map((c) => ({ at: c.createdAt, type: 'consultation', text: `Consultation ${c.status.replace(/_/g, ' ')}` })),
    ...assessments.flatMap((a) => a.events.map((e) => ({ at: e.createdAt, type: 'assessment', text: `Assessment v${e.version}: ${e.action.replace(/_/g, ' ')}${e.toStatus ? ' → ' + e.toStatus.replace(/_/g, ' ') : ''}`, actor: e.actor }))),
  ].sort((a, b) => new Date(b.at) - new Date(a.at))

  return {
    lead: { ...lead, skinType: typeRow[0]?.st || 'not_recorded' },
    concerns,
    // System-inferred, kept apart from what the customer said.
    aiObservations: images.filter((i) => i.analysisStatus === 'done' && i.analysis).map((i) => ({
      imageId: i.id, at: i.uploadedAt, observations: i.analysis.observations || [], uncertainty: i.analysis.uncertainty || null, riskFlags: i.analysis.riskFlags || [],
    })),
    consultations,
    assessments: assessments.map(({ productMatches, ...a }) => a),
    // Only products from assessments an admin approved (or that were sent).
    approvedProducts: approved.flatMap((a) => (Array.isArray(a.productMatches) ? a.productMatches : []).map((p) => ({ assessmentId: a.id, name: p.name || p.productName || null, brand: p.brand || null }))),
    clinicalReview: assessments.flatMap((a) => a.events.filter((e) => e.action === 'approved' && /:clinical_reviewer$/.test(e.actor || '')).map((e) => ({ assessmentId: a.id, at: e.createdAt, version: e.version }))),
    timeline,
  }
}

module.exports = { parseFilters, matchedFrom, getAnalytics, getTrends, listLeads, exportCsv, getLeadCensus, FilterError, SKIN_TYPES }
