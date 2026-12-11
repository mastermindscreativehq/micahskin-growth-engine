'use strict'

/**
 * Historical reconciliation: maps skin information that already exists on CRM leads into the unified
 * multi-concern structure (lead_skin_concerns), WITHOUT touching or copying away the original lead data.
 *
 * Sources (all read-only):
 *   lead.skinConcern      -> customer_reported  (the intake form's required "main concern")
 *   lead.telegramConcern  -> customer_reported  (Telegram intake answer)
 *   lead.primaryConcern / secondaryConcern -> ai_detected (rule-engine diagnosis output, never a confirmed diagnosis)
 *   lead.message          -> ai_detected (keyword match on the customer's own text)
 *   deep_consultations.answers -> ai_detected (keyword match on the customer's own answers)
 *
 * Guarantees:
 *   - Idempotent: a (lead, concern) pair that already has ANY row (any source, active or soft-removed)
 *     is never re-created, so reruns add nothing and an admin removal is never resurrected.
 *   - Never modifies or revives existing rows; admin_confirmed rows are never touched.
 *   - Never sets a primary on a lead that already has one.
 *   - dryRun (default) performs no writes at all.
 *   - Text that cannot be classified is reported for manual review, never guessed.
 */

const prisma = require('../lib/prisma')
const concernSvc = require('./skinConcernService')

// Intake-form vocabulary (leadsService.VALID_CONCERNS plus its synonyms) -> taxonomy slug.
const FORM_TO_SLUG = { acne: 'acne', dark_spots: 'dark_spots', stretch_marks: 'stretch_marks', dry_skin: 'dryness', hyperpigmentation: 'hyperpigmentation', sensitive_skin: 'skin_sensitivity', oily_skin: 'oily_skin', eczema: 'eczema' }
// "Body care" is a body area / product interest, not a skin concern: kept as the generic "Other" with the original wording, flagged for manual classification.
const FORM_AS_OTHER = { body_care: 'Body care', other: null }
// System fallbacks that mean "no specific concern was expressed": nothing is assigned and the lead stays flagged.
const FORM_NON_SPECIFIC = new Set(['general', 'unknown', 'routine_building'])
// Leads created by ingestion (comments, DMs, scraping): their skinConcern was DERIVED from the post text by the system
// (leadsService.detectSkinConcern) or defaulted to "other", so it is never customer_reported.
const INGESTED_TYPES = new Set(['comment', 'dm', 'story_reply', 'scraped', 'hashtag_post'])
// Diagnosis-engine vocabulary -> taxonomy. Labels that are areas/goals rather than concerns are ignored (not flagged).
const DIAGNOSIS_TO_SLUG = { acne: 'acne', hyperpigmentation: 'hyperpigmentation', stretch_marks: 'stretch_marks', dry_skin: 'dryness', oily_skin: 'oily_skin', eczema: 'eczema', sensitivity: 'skin_sensitivity', sensitive_skin: 'skin_sensitivity', dark_spots: 'dark_spots' }
const DIAGNOSIS_NON_CONCERN = new Set(['general', 'body_care', 'routine_building', 'unknown'])
const NON_ANSWERS = /^\s*(general|unknown|none|n\/a|na|not sure|-)\s*$/i
// The customer explicitly said they have no concern: record nothing (and never infer one).
const NEGATIVE_ANSWER = /^\s*(no|nope|nothing|none)\b|\b(no|don.?t have (any)?|do not have (any)?) (skin )?(issue|problem|concern)s?\b/i

const text = (v) => (typeof v === 'string' ? v.trim() : '')
const answerText = (answers) => (answers && typeof answers === 'object' ? Object.values(answers).filter((v) => typeof v === 'string').join(' \n ') : '')

/**
 * Pure planner for one lead. `existing` = every lead_skin_concerns row for the lead (any state) as { slug, source, removedAt, isPrimary }.
 * Returns { create: [{slug, source, confidence, originField, recordedAt, note}], primary, review: [{field, reason}] }.
 */
function planLead(lead, consultations, existing) {
  const out = []
  const review = []
  const seen = new Set()
  const push = (c) => { const k = c.slug + '|' + c.source; if (!seen.has(k)) { seen.add(k); out.push(c) } }
  const created = lead.createdAt

  // 1. Main concern stored on the lead. Customer-selected on forms; system-derived on ingested leads.
  const form = text(lead.skinConcern)
  const ingested = INGESTED_TYPES.has(lead.sourceType)
  const formSource = ingested ? 'ai_detected' : 'customer_reported'
  const formConf = ingested ? 'low' : null
  if (form) {
    if (FORM_NON_SPECIFIC.has(form)) review.push({ field: 'lead.skinConcern', reason: 'non_specific' })
    else if (form in FORM_AS_OTHER) {
      if (!ingested) push({ slug: 'other', source: 'customer_reported', confidence: null, originField: 'lead.skinConcern', recordedAt: created, note: FORM_AS_OTHER[form] || text(lead.message).slice(0, 200) || null })
      // ingested + "other" is a system default, not something anyone said: nothing is assigned.
    } else if (FORM_TO_SLUG[form]) push({ slug: FORM_TO_SLUG[form], source: formSource, confidence: formConf, originField: 'lead.skinConcern', recordedAt: created, note: null })
    else review.push({ field: 'lead.skinConcern', reason: 'unmapped_value' })
  }

  // 2. Telegram intake answer (free text).
  const tg = text(lead.telegramConcern)
  if (tg && !NON_ANSWERS.test(tg) && !NEGATIVE_ANSWER.test(tg)) {
    const { slugs, otherText } = concernSvc.parseCustomerConcernText(tg)
    if (!slugs.length) review.push({ field: 'lead.telegramConcern', reason: 'no_match' })
    for (const slug of slugs) push({ slug, source: 'customer_reported', confidence: null, originField: 'lead.telegramConcern', recordedAt: created, note: slug === 'other' ? otherText : null })
  }

  // 3. Diagnosis-engine output.
  for (const [field, value] of [['lead.primaryConcern', lead.primaryConcern], ['lead.secondaryConcern', lead.secondaryConcern]]) {
    for (const part of text(value).split(/[,;|]/).map((s) => s.trim()).filter((s) => s && !NON_ANSWERS.test(s))) {
      if (DIAGNOSIS_NON_CONCERN.has(part)) continue
      const slug = DIAGNOSIS_TO_SLUG[part]
      if (!slug) review.push({ field, reason: 'unmapped_value' })
      else push({ slug, source: 'ai_detected', confidence: 'low', originField: field, recordedAt: lead.diagnosedAt || created, note: null })
    }
  }

  // 4. Keyword match on the customer's own free text.
  const msg = text(lead.message)
  if (msg) for (const d of concernSvc.detectConcernsFromText(msg)) push({ slug: d.slug, source: 'ai_detected', confidence: d.confidence, originField: 'lead.message', recordedAt: created, note: null })
  for (const c of consultations) {
    for (const d of concernSvc.detectConcernsFromText(answerText(c.answers))) {
      push({ slug: d.slug, source: 'ai_detected', confidence: d.confidence, originField: 'consultation.answers', recordedAt: c.completedAt || c.createdAt, note: null })
    }
  }

  // Never re-create a pair that has any row already; never add an AI row for a concern someone else already holds.
  const everSeen = new Set(existing.map((r) => r.slug))
  const create = out.filter((c) => !everSeen.has(c.slug) && !(c.source === 'ai_detected' && out.some((o) => o.slug === c.slug && o.source === 'customer_reported')))

  // Primary only if the lead has none: prefer customer-reported (form first), else earliest AI-detected (same rule as the live path).
  let primary = null
  const hasPrimary = existing.some((r) => r.isPrimary && !r.removedAt)
  if (!hasPrimary && create.length) {
    // The generic "Other" never outranks a specific concern.
    const specific = create.filter((c) => c.slug !== 'other')
    const pool = specific.length ? specific : create
    primary = pool.find((c) => c.source === 'customer_reported') || pool[0]
    // Another active row for the same concern would already be primary-eligible; keep the first created one.
  }

  // Skin text exists but nothing usable came out of it and nothing exists already: flag for manual classification.
  const hasText = !!(form || msg || (tg && !NON_ANSWERS.test(tg) && !NEGATIVE_ANSWER.test(tg)) || consultations.some((c) => answerText(c.answers).trim()))
  const stillNothing = !existing.some((r) => !r.removedAt) && !create.length
  if (hasText && stillNothing && !review.length) review.push({ field: 'lead.message', reason: 'no_match' })
  const onlyOther = create.length && create.every((c) => c.slug === 'other') && !existing.some((r) => !r.removedAt && r.slug !== 'other')
  if (onlyOther) review.push({ field: 'lead.skinConcern', reason: 'other_only' })

  return { create, primary, review }
}

const SELECT = {
  id: true, createdAt: true, skinConcern: true, message: true, telegramConcern: true,
  primaryConcern: true, secondaryConcern: true, diagnosedAt: true, sourceType: true,
}

/**
 * Reconciles every lead (or just `leadIds`). dryRun (default true) writes nothing.
 * Returns aggregate counts and a bounded review list (lead ids + field only: no names, contact details or text).
 */
async function reconcile({ dryRun = true, leadIds = null, batchSize = 200, reviewLimit = 200, actor = 'system' } = {}) {
  const runAt = new Date()
  const summary = {
    dryRun, runAt, leadsScanned: 0, leadsWithNewAssignments: 0, assignmentsCreated: 0, primariesSet: 0,
    leadsAlreadyUpToDate: 0, leadsNeedingReview: 0, bySource: {}, byField: {}, reviewReasons: {}, review: [], errors: 0,
  }
  let concernIds = null
  if (!dryRun) {
    await concernSvc.syncTaxonomy()
    concernIds = Object.fromEntries((await prisma.skinConcern.findMany({ where: { isActive: true }, select: { id: true, slug: true } })).map((c) => [c.slug, c.id]))
  }

  let cursor = null
  for (;;) {
    const leads = await prisma.lead.findMany({
      where: leadIds ? { id: { in: leadIds } } : {}, select: SELECT, orderBy: { id: 'asc' }, take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (!leads.length) break
    cursor = leads[leads.length - 1].id
    const ids = leads.map((l) => l.id)
    const [rows, consults] = await Promise.all([
      prisma.leadSkinConcern.findMany({ where: { leadId: { in: ids } }, select: { leadId: true, source: true, removedAt: true, isPrimary: true, concern: { select: { slug: true } } } }),
      prisma.deepConsultation.findMany({ where: { leadId: { in: ids } }, select: { leadId: true, answers: true, createdAt: true, completedAt: true } }),
    ])
    const rowsBy = new Map(); const consBy = new Map()
    for (const r of rows) (rowsBy.get(r.leadId) || rowsBy.set(r.leadId, []).get(r.leadId)).push({ slug: r.concern.slug, source: r.source, removedAt: r.removedAt, isPrimary: r.isPrimary })
    for (const c of consults) (consBy.get(c.leadId) || consBy.set(c.leadId, []).get(c.leadId)).push(c)

    for (const lead of leads) {
      summary.leadsScanned++
      const plan = planLead(lead, consBy.get(lead.id) || [], rowsBy.get(lead.id) || [])
      if (plan.review.length) {
        summary.leadsNeedingReview++
        for (const r of plan.review) {
          summary.reviewReasons[r.reason] = (summary.reviewReasons[r.reason] || 0) + 1
          if (summary.review.length < reviewLimit) summary.review.push({ leadId: lead.id, ...r })
        }
      }
      if (!plan.create.length) { summary.leadsAlreadyUpToDate++; continue }
      try {
        const creatable = dryRun ? plan.create : plan.create.filter((c) => concernIds[c.slug])
        if (!dryRun) await apply(lead.id, creatable, plan.primary, runAt)
        summary.leadsWithNewAssignments++
        summary.assignmentsCreated += creatable.length
        if (plan.primary) summary.primariesSet++
        for (const c of creatable) {
          summary.bySource[c.source] = (summary.bySource[c.source] || 0) + 1
          summary.byField[c.originField] = (summary.byField[c.originField] || 0) + 1
        }
      } catch (err) {
        summary.errors++
        console.warn(`[SkinCensus] lead ${lead.id} skipped: ${String(err.message).slice(0, 120)}`) // id + message only: no lead text
      }
    }
    if (leadIds || leads.length < batchSize) break
  }

  if (!dryRun) {
    // Local require: adminAuthService needs no DB at import time, but keep this module loadable from the CLI without it.
    await require('./adminAuthService').audit(null, 'skin_census_reconciled', { meta: { actor, leadsScanned: summary.leadsScanned, assignmentsCreated: summary.assignmentsCreated, primariesSet: summary.primariesSet } })
  }
  return summary
}

/** One lead, one transaction under the lead row lock (same lock the live primary logic uses). */
async function apply(leadId, create, primary, runAt) {
  const { primaryFields } = concernSvc
  const concerns = await prisma.skinConcern.findMany({ where: { slug: { in: create.map((c) => c.slug) } }, select: { id: true, slug: true } })
  const idOf = Object.fromEntries(concerns.map((c) => [c.slug, c.id]))
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM leads WHERE id = ${leadId} FOR NO KEY UPDATE`
    await tx.leadSkinConcern.createMany({
      skipDuplicates: true,
      data: create.map((c) => ({
        leadId, concernId: idOf[c.slug], source: c.source, confidence: c.confidence, note: c.note,
        origin: 'reconciled', originField: c.originField, recordedAt: c.recordedAt, reconciledAt: runAt,
      })),
    })
    if (primary) {
      const active = await tx.leadSkinConcern.findMany({ where: { leadId, removedAt: null }, select: { isPrimary: true } })
      if (!active.some((r) => r.isPrimary)) {
        await tx.leadSkinConcern.updateMany({ where: { leadId, concernId: idOf[primary.slug], source: primary.source, removedAt: null }, data: primaryFields(leadId, true) })
      }
    }
  })
}

module.exports = { reconcile, planLead }
