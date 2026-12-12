'use strict'

/**
 * Concern-aware product eligibility for customer-facing quote adjustment.
 *
 * Source of truth: the existing SkincareProduct catalogue + the lead's recorded LeadSkinConcern rows.
 * Nothing is inferred from product names and nothing is invented: a product is eligible only when
 *   1. it is active, admin-approved (reviewStatus = approved), priced, available and in stock;
 *   2. its catalogue concernsSupported tags overlap the productKeys of the lead's recorded COSMETIC concerns;
 *   3. it carries verified information (keyIngredients, description, confidence >= 0.5) — otherwise it is
 *      excluded and surfaced to admins as "requires catalogue review";
 *   4. the existing evaluateProduct() safety rules pass (contraindications, skin type, sensitivity, pregnancy).
 * Medical-only or urgent concerns never open product selection (same policy as the assessment matcher).
 *
 * The same predicate (BASE_WHERE + concern keys) runs in the database for listing AND for validating
 * submitted product IDs, so the frontend cannot bypass it.
 */

const prisma = require('../lib/prisma')
const { evaluateProduct, PRODUCT_KEYS, detectSkinTypes } = require('./productMatchService')
const { getLeadConcerns, summarizeConcerns } = require('./skinConcernService')
const { screenSafety } = require('./skinSafetyService')

const MIN_CONFIDENCE = 0.5
const SCAN_BATCH = 100
const MAX_SCAN_BATCHES = 20
const MAX_PAGE = 50

const BASE_WHERE = {
  isActive: true,
  reviewStatus: 'approved',
  availabilityStatus: { not: 'unavailable' },
  stockStatus: { not: 'out_of_stock' },
  price: { gt: 0 },
  description: { not: null },
  NOT: { keyIngredients: { isEmpty: true } },
  OR: [{ confidenceScore: null }, { confidenceScore: { gte: MIN_CONFIDENCE } }],
}
const ORDER = [{ productName: 'asc' }, { id: 'asc' }]

/** Recorded concerns -> the product tags that are allowed to match. Pure DB read, no inference from free text. */
async function resolveEligibilityContext(leadId) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead) return null
  const concerns = summarizeConcerns(await getLeadConcerns(leadId))
  const text = [lead.skinConcern, lead.telegramConcern, lead.telegramSensitivity, lead.telegramSkinType, lead.message,
    ...concerns.map((c) => c.note)].filter(Boolean).join(' ')
  const safety = screenSafety(text, concerns)
  const cosmetic = concerns.filter((c) => c.concernType === 'cosmetic' && (PRODUCT_KEYS[c.slug] || []).length)

  let reason = null
  if (!concerns.length) reason = 'no_recorded_concern'
  else if (safety.escalationRequired) reason = 'clinician_evaluation_advised'
  else if (!cosmetic.length) reason = 'no_cosmetic_concern_with_catalogue_mapping'

  const keys = reason ? [] : [...new Set(cosmetic.flatMap((c) => PRODUCT_KEYS[c.slug]))]
  return {
    lead, reason, keys, cosmetic,
    concernNames: cosmetic.map((c) => c.name),
    evalCtx: {
      productKeys: keys,
      contextText: text,
      pregnancy: safety.precautionFlags.includes('pregnancy_or_breastfeeding'),
      sensitive: cosmetic.some((c) => c.slug === 'skin_sensitivity') || /sensitiv|react/i.test(`${lead.telegramSensitivity || ''} ${lead.telegramSkinType || ''}`),
      skinTypes: detectSkinTypes(lead.telegramSkinType),
    },
  }
}

const toCustomerView = (p, ctx, matchedKeys) => ({
  id: p.id,
  name: p.productName,
  brand: p.brand,
  category: p.category,
  price: p.price,
  currency: p.currency || 'NGN',
  imageUrl: p.imageUrl || null,
  description: p.description ? String(p.description).slice(0, 200) : null,
  keyIngredients: p.keyIngredients || [],
  matchedConcerns: ctx.cosmetic.filter((c) => PRODUCT_KEYS[c.slug].some((k) => matchedKeys.includes(k))).map((c) => c.name),
})

/**
 * Concern-aware, keyset-paginated listing. The concern filter is a database predicate; only the
 * per-product safety rules (contraindications etc.) are applied while filling a page, and the scan is bounded.
 * @returns {{ products: object[], nextCursor: string|null, reason: string|null, concerns: string[] }}
 */
async function listEligibleProducts(leadId, { cursor = null, limit = 12, search = '', category = '', excludeIds = [] } = {}) {
  const ctx = await resolveEligibilityContext(leadId)
  if (!ctx) return { products: [], nextCursor: null, reason: 'lead_not_found', concerns: [] }
  if (ctx.reason) return { products: [], nextCursor: null, reason: ctx.reason, concerns: ctx.concernNames }

  const take = Math.min(Math.max(1, Number(limit) || 12), MAX_PAGE)
  const where = { ...BASE_WHERE, concernsSupported: { hasSome: ctx.keys } }
  if (excludeIds.length) where.id = { notIn: excludeIds }
  if (category) where.category = String(category).slice(0, 60)
  const q = String(search || '').trim().slice(0, 60)
  if (q) where.productName = { contains: q, mode: 'insensitive' }

  const out = []
  let cur = cursor || null
  let exhausted = false
  for (let i = 0; i < MAX_SCAN_BATCHES && out.length < take && !exhausted; i++) {
    const batch = await prisma.skincareProduct.findMany({
      where, orderBy: ORDER, take: SCAN_BATCH, ...(cur ? { cursor: { id: cur }, skip: 1 } : {}),
    })
    if (batch.length < SCAN_BATCH) exhausted = true
    for (const p of batch) {
      cur = p.id
      const ev = evaluateProduct(p, ctx.evalCtx)
      if (ev.eligible) out.push(toCustomerView(p, ctx, ev.matchedKeys))
      if (out.length >= take) { exhausted = false; break }
    }
  }
  return { products: out, nextCursor: exhausted ? null : cur, reason: null, concerns: ctx.concernNames }
}

/**
 * Authoritative server-side check for submitted product IDs. Returns Map(id -> product row) for the
 * eligible ones; any id missing from the map is NOT allowed for this customer.
 */
async function getEligibleProductsByIds(leadId, ids) {
  const unique = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))]
  const result = new Map()
  if (!unique.length) return result
  const ctx = await resolveEligibilityContext(leadId)
  if (!ctx || ctx.reason) return result
  const rows = await prisma.skincareProduct.findMany({
    where: { ...BASE_WHERE, concernsSupported: { hasSome: ctx.keys }, id: { in: unique } },
  })
  for (const p of rows) if (evaluateProduct(p, ctx.evalCtx).eligible) result.set(p.id, p)
  return result
}

/**
 * Admin: active, approved products that carry concern tags but lack verifiable information, so they are
 * withheld from customers until the catalogue entry is corrected.
 */
async function listProductsNeedingCatalogueReview({ page = 1, limit = 50 } = {}) {
  const take = Math.min(Math.max(1, Number(limit) || 50), 100)
  const where = {
    isActive: true, reviewStatus: 'approved', NOT: { concernsSupported: { isEmpty: true } },
    OR: [{ keyIngredients: { isEmpty: true } }, { description: null }, { confidenceScore: { lt: MIN_CONFIDENCE } }, { price: null }],
  }
  const [total, rows] = await Promise.all([
    prisma.skincareProduct.count({ where }),
    prisma.skincareProduct.findMany({ where, orderBy: ORDER, skip: (Math.max(1, Number(page) || 1) - 1) * take, take }),
  ])
  const data = rows.map((p) => ({
    id: p.id, productName: p.productName, brand: p.brand, concernsSupported: p.concernsSupported,
    missing: [
      !p.keyIngredients?.length && 'keyIngredients',
      !p.description && 'description',
      (p.confidenceScore ?? 1) < MIN_CONFIDENCE && 'confidenceScore',
      !(p.price > 0) && 'price',
    ].filter(Boolean),
  }))
  return { total, data }
}

module.exports = { resolveEligibilityContext, listEligibleProducts, getEligibleProductsByIds, listProductsNeedingCatalogueReview, BASE_WHERE, MIN_CONFIDENCE }
