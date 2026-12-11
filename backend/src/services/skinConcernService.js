'use strict'

/**
 * Multi-concern model for leads (many-to-many lead <-> canonical taxonomy).
 *
 * - Concerns come from the taxonomy config; every incoming slug is validated against
 *   the DB-synced taxonomy (active rows only).
 * - Three separate sources: customer_reported | ai_detected | admin_confirmed.
 * - At most one ACTIVE primary per lead (DB-enforced via LeadSkinConcern.primaryKey unique).
 * - Removal is soft (removedAt) so history is preserved.
 */

const prisma = require('../lib/prisma')
const { CATEGORIES, CONCERNS } = require('../config/skinConcernTaxonomy')

const SOURCES = ['customer_reported', 'ai_detected', 'admin_confirmed']
const SOURCE_RANK = { admin_confirmed: 0, customer_reported: 1, ai_detected: 2 }

class ConcernError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

let synced = false

/** Idempotently upserts the canonical taxonomy. Safe to call repeatedly. */
async function syncTaxonomy({ force = false } = {}) {
  if (synced && !force) return
  const catIds = {}
  for (const [i, cat] of CATEGORIES.entries()) {
    const row = await prisma.skinConcernCategory.upsert({
      where: { slug: cat.slug },
      create: { slug: cat.slug, name: cat.name, sortOrder: i },
      update: { name: cat.name, sortOrder: i },
    })
    catIds[cat.slug] = row.id
  }
  for (const [i, c] of CONCERNS.entries()) {
    const data = {
      name: c.name,
      categoryId: catIds[c.category],
      description: c.description,
      concernType: c.type,
      clinicianEscalation: c.escalate,
      safetyGuidance: c.guidance,
      sortOrder: i,
    }
    // isActive is deliberately not in `update`, so an admin deactivation survives re-sync.
    await prisma.skinConcern.upsert({ where: { slug: c.slug }, create: { slug: c.slug, ...data }, update: data })
  }
  synced = true
}

/** Active taxonomy grouped by category — the public intake payload (no internal guidance). */
async function listTaxonomy({ includeInactive = false } = {}) {
  await syncTaxonomy()
  const cats = await prisma.skinConcernCategory.findMany({
    orderBy: { sortOrder: 'asc' },
    include: { concerns: { where: includeInactive ? {} : { isActive: true }, orderBy: { sortOrder: 'asc' } } },
  })
  return cats
    .filter((cat) => cat.concerns.length)
    .map((cat) => ({
      slug: cat.slug,
      name: cat.name,
      concerns: cat.concerns.map((c) => ({
        slug: c.slug, name: c.name, description: c.description, concernType: c.concernType,
      })),
    }))
}

/** Validates slugs against the taxonomy; returns concern rows keyed by slug. */
async function resolveConcerns(slugs) {
  const unique = [...new Set((slugs || []).map((s) => String(s).trim()).filter(Boolean))]
  await syncTaxonomy()
  const rows = unique.length ? await prisma.skinConcern.findMany({ where: { slug: { in: unique }, isActive: true } }) : []
  const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]))
  const unknown = unique.filter((s) => !bySlug[s])
  if (unknown.length) throw new ConcernError(`Unknown or inactive skin concern: ${unknown.join(', ')}`)
  return bySlug
}

function activeWhere(leadId) {
  return { leadId, removedAt: null }
}

async function getLeadConcerns(leadId, { includeRemoved = false } = {}) {
  return prisma.leadSkinConcern.findMany({
    where: includeRemoved ? { leadId } : activeWhere(leadId),
    include: { concern: { include: { category: true } } },
    orderBy: { createdAt: 'asc' },
  })
}

function isUniqueViolation(err) {
  return err && err.code === 'P2002'
}

// isPrimary and primaryKey are ALWAYS written together through this helper so they cannot
// drift apart (the DB CHECK in scripts/migrate_dermatology_primary_constraints.sql backs it up).
const primaryFields = (leadId, on) => ({ isPrimary: on, primaryKey: on ? leadId : null })

/**
 * Runs fn(tx) in one transaction holding a row lock on the lead. Every primary-affecting
 * mutation (set / remove / promote) goes through here, so concurrent requests for the same
 * lead are serialised: the second waits, then sees the first's committed state.
 * FOR NO KEY UPDATE blocks other writers of the lead row but not foreign-key checks.
 */
function withLeadLock(leadId, fn) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM leads WHERE id = ${leadId} FOR NO KEY UPDATE`
    return fn(tx)
  })
}

/** Clears every primary marker for the lead, including any desynchronised leftovers. */
async function clearPrimary(tx, leadId) {
  await tx.leadSkinConcern.updateMany({ where: { leadId, isPrimary: true }, data: primaryFields(leadId, false) })
  await tx.leadSkinConcern.updateMany({ where: { primaryKey: leadId }, data: primaryFields(leadId, false) })
}

const byRankThenAge = (a, b) =>
  SOURCE_RANK[a.source] - SOURCE_RANK[b.source] || new Date(a.createdAt) - new Date(b.createdAt)

/**
 * Adds (or revives a soft-removed) assignment. Duplicate active assignment of the
 * same concern from the same source is rejected with 409.
 */
async function addConcern(leadId, slug, { source = 'admin_confirmed', confidence = null, note = null, primary = false } = {}) {
  if (!SOURCES.includes(source)) throw new ConcernError(`Invalid source: ${source}`)
  const concern = (await resolveConcerns([slug]))[slug]
  const key = { leadId, concernId: concern.id, source }
  const existing = await prisma.leadSkinConcern.findFirst({ where: key })
  let row
  try {
    if (existing && !existing.removedAt) throw new ConcernError('This concern is already assigned to the lead', 409)
    row = existing
      ? await prisma.leadSkinConcern.update({ where: { id: existing.id }, data: { removedAt: null, removedBy: null, confidence, note, ...primaryFields(leadId, false) } })
      : await prisma.leadSkinConcern.create({ data: { ...key, confidence, note } })
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConcernError('This concern is already assigned to the lead', 409)
    throw err
  }
  if (primary) await setPrimary(leadId, slug, { source })
  return row
}

/**
 * Picks the new primary after the primary row(s) of `removedConcernId` were removed:
 *  1. the same concern still active under another source (the concern is still the lead's);
 *  2. else the best customer-reported / admin-confirmed concern (oldest first);
 *  3. else none. AI-only concerns are never auto-promoted: a guess should not silently become primary.
 */
async function promoteAfterRemoval(tx, leadId, removedConcernId) {
  const active = await tx.leadSkinConcern.findMany({ where: activeWhere(leadId) })
  const same = active.filter((r) => r.concernId === removedConcernId).sort(byRankThenAge)[0]
  const next = same || active.filter((r) => r.source !== 'ai_detected').sort(byRankThenAge)[0]
  if (!next) return null
  await clearPrimary(tx, leadId)
  await tx.leadSkinConcern.updateMany({ where: { id: next.id, removedAt: null }, data: primaryFields(leadId, true) })
  return next.id
}

/** Soft-removes every active assignment of the concern (or only one source). */
async function removeConcern(leadId, slug, { source = null, actor = 'system' } = {}) {
  const concern = await prisma.skinConcern.findUnique({ where: { slug } })
  if (!concern) throw new ConcernError(`Unknown skin concern: ${slug}`, 404)
  return withLeadLock(leadId, async (tx) => {
    const rows = await tx.leadSkinConcern.findMany({
      where: { ...activeWhere(leadId), concernId: concern.id, ...(source ? { source } : {}) },
    })
    if (!rows.length) throw new ConcernError('Concern is not assigned to this lead', 404)
    const removedAt = new Date()
    for (const r of rows) {
      await tx.leadSkinConcern.update({
        where: { id: r.id },
        data: { removedAt, removedBy: actor, ...primaryFields(leadId, false) },
      })
    }
    if (rows.some((r) => r.isPrimary)) await promoteAfterRemoval(tx, leadId, concern.id)
    return rows.length
  })
}

/**
 * Makes `slug` the lead's single primary concern (atomic, serialised per lead). Re-uses an
 * existing active row for the concern (best source first) or creates one with `source`.
 * A concurrent removal of the target aborts the whole change (409) and leaves the previous
 * primary untouched, so a removed row can never hold the primary marker.
 */
async function setPrimary(leadId, slug, { source = 'admin_confirmed' } = {}) {
  const concern = (await resolveConcerns([slug]))[slug]
  try {
    return await withLeadLock(leadId, async (tx) => {
      const active = await tx.leadSkinConcern.findMany({ where: activeWhere(leadId) })
      const mine = active.filter((r) => r.concernId === concern.id)
      // An admin choice must live on an admin_confirmed row so customer re-intake can recognise and protect it.
      const target = source === 'admin_confirmed' ? mine.find((r) => r.source === 'admin_confirmed') : mine.sort(byRankThenAge)[0]
      await clearPrimary(tx, leadId)
      if (!target) {
        const old = await tx.leadSkinConcern.findFirst({ where: { leadId, concernId: concern.id, source } }) // soft-removed row: revive, don't duplicate
        return old
          ? tx.leadSkinConcern.update({ where: { id: old.id }, data: { removedAt: null, removedBy: null, ...primaryFields(leadId, true) } })
          : tx.leadSkinConcern.create({ data: { leadId, concernId: concern.id, source, ...primaryFields(leadId, true) } })
      }
      const res = await tx.leadSkinConcern.updateMany({ where: { id: target.id, removedAt: null }, data: primaryFields(leadId, true) })
      if (res.count !== 1) throw new ConcernError('The concern was removed while changing the primary; retry', 409)
      return tx.leadSkinConcern.findUnique({ where: { id: target.id } })
    })
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConcernError('The primary concern was changed concurrently; retry', 409)
    throw err
  }
}

/**
 * Customer intake / change of mind. Replaces the customer_reported set; other sources
 * (AI, admin) are untouched. Empty `slugs` is allowed ("not sure").
 * Primary rules: a primary chosen by an admin (admin_confirmed) is never overridden by the
 * customer. Otherwise an explicit primarySlug wins; without one, the first slug becomes
 * primary only if the lead currently has none.
 */
async function replaceCustomerConcerns(leadId, { slugs = [], primarySlug = null, otherText = null } = {}) {
  const wanted = [...new Set(slugs)]
  if (primarySlug && !wanted.includes(primarySlug)) wanted.unshift(primarySlug)
  const bySlug = await resolveConcerns(wanted)
  const current = (await getLeadConcerns(leadId)).filter((r) => r.source === 'customer_reported')
  const keep = new Set(wanted)
  for (const r of current) {
    if (!keep.has(r.concern.slug)) await removeConcern(leadId, r.concern.slug, { source: 'customer_reported', actor: 'customer' })
  }
  const have = new Set(current.map((r) => r.concern.slug))
  for (const slug of wanted) {
    const note = slug === 'other' && otherText ? String(otherText).slice(0, 200) : null
    if (!have.has(slug)) await addConcern(leadId, slug, { source: 'customer_reported', note })
  }
  const currentPrimary = (await getLeadConcerns(leadId)).find((r) => r.isPrimary)
  const adminOwned = currentPrimary?.source === 'admin_confirmed'
  const target = adminOwned ? null : primarySlug || (currentPrimary ? null : wanted[0])
  if (target && bySlug[target]) await setPrimary(leadId, target, { source: 'customer_reported' })
  return getLeadConcerns(leadId)
}

// ── Text classification (deterministic keyword rules from the taxonomy) ───────

const COMPILED = CONCERNS.filter((c) => c.keywords.length).map((c) => ({
  slug: c.slug,
  res: c.keywords.map((k) => new RegExp(k, 'i')),
}))

/**
 * Returns [{ slug, confidence, index }] ordered by first mention. confidence is keyword
 * match strength only (low = one pattern matched, medium = two or more) — never a
 * probability of disease.
 */
function detectConcernsFromText(text) {
  const t = String(text || '')
  const out = []
  for (const { slug, res } of COMPILED) {
    const hits = res.map((re) => re.exec(t)).filter(Boolean)
    if (hits.length) out.push({ slug, confidence: hits.length > 1 ? 'medium' : 'low', index: Math.min(...hits.map((h) => h.index)) })
  }
  return out.sort((a, b) => a.index - b.index)
}

const UNSURE_RE = /^\s*(not sure|unsure|i don'?t know|idk|skip|none|n\/a|-)\s*[.!]?\s*$/i

/** Telegram intake: free text -> validated slugs. Unmatched text becomes "other" with a note. */
function parseCustomerConcernText(text) {
  const t = String(text || '').trim()
  if (!t || UNSURE_RE.test(t)) return { slugs: [], otherText: null }
  const found = detectConcernsFromText(t).map((d) => d.slug)
  if (found.length) return { slugs: found, otherText: null }
  return { slugs: ['other'], otherText: t.slice(0, 200) }
}

/** Stores AI-detected concerns; skips ones already actively assigned from that source. */
async function recordAiDetected(leadId, detections) {
  const have = new Set((await getLeadConcerns(leadId)).filter((r) => r.source === 'ai_detected').map((r) => r.concern.slug))
  const added = []
  for (const d of detections) {
    if (have.has(d.slug)) continue
    try {
      added.push(await addConcern(leadId, d.slug, { source: 'ai_detected', confidence: d.confidence }))
    } catch (err) {
      // A concurrent caller recorded the same detection first: the goal (it is assigned) is met.
      if (!(err instanceof ConcernError && err.status === 409)) throw err
    }
  }
  return added
}

/** Collapses assignments into one entry per concern with all sources, primary first. */
function summarizeConcerns(rows) {
  const by = new Map()
  for (const r of rows) {
    const e = by.get(r.concern.slug) || { slug: r.concern.slug, name: r.concern.name, concernType: r.concern.concernType, category: r.concern.category?.slug, escalate: r.concern.clinicianEscalation, sources: [], isPrimary: false, note: null }
    e.sources.push(r.source)
    e.isPrimary = e.isPrimary || r.isPrimary
    e.note = e.note || r.note
    by.set(r.concern.slug, e)
  }
  return [...by.values()].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
}

module.exports = {
  ConcernError, SOURCES, primaryFields, syncTaxonomy, listTaxonomy, resolveConcerns, getLeadConcerns,
  addConcern, removeConcern, setPrimary, replaceCustomerConcerns,
  detectConcernsFromText, parseCustomerConcernText, recordAiDetected, summarizeConcerns,
  _resetSyncedForTests: () => { synced = false },
}
