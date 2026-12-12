'use strict'

const prisma = require('../lib/prisma')
const { CONCERNS } = require('../config/skinConcernTaxonomy')

// Maps primaryConcern → ordered category steps for morning + night routines
const CONCERN_STEP_MAP = {
  acne: {
    morning: ['cleanser', 'serum', 'moisturizer', 'sunscreen'],
    night:   ['cleanser', 'serum', 'moisturizer', 'spot_treatment'],
  },
  hyperpigmentation: {
    morning: ['cleanser', 'serum', 'moisturizer', 'sunscreen'],
    night:   ['cleanser', 'serum', 'moisturizer'],
  },
  dry_skin: {
    morning: ['cleanser', 'toner', 'serum', 'moisturizer', 'sunscreen'],
    night:   ['cleanser', 'oil', 'moisturizer'],
  },
  oily_skin: {
    morning: ['cleanser', 'toner', 'serum', 'moisturizer', 'sunscreen'],
    night:   ['cleanser', 'serum', 'moisturizer'],
  },
  sensitivity: {
    morning: ['cleanser', 'serum', 'moisturizer', 'sunscreen'],
    night:   ['cleanser', 'serum', 'moisturizer'],
  },
  eczema: {
    morning: ['cleanser', 'moisturizer'],
    night:   ['cleanser', 'moisturizer'],
  },
  stretch_marks: {
    morning: ['body', 'oil'],
    night:   ['body', 'oil'],
  },
  body_care: {
    morning: ['body', 'sunscreen'],
    night:   ['body', 'oil'],
  },
  routine_building: {
    morning: ['cleanser', 'serum', 'moisturizer', 'sunscreen'],
    night:   ['cleanser', 'serum', 'moisturizer'],
  },
}

function scoreProduct(product, { primaryConcern, secondaryConcern, skinTypes, sensitive, priceBand }) {
  let score = 0

  if (product.concernsSupported.includes(primaryConcern)) score += 40
  if (secondaryConcern && product.concernsSupported.includes(secondaryConcern)) score += 15

  const productSkinTypes = product.skinTypesSupported || []
  if (productSkinTypes.includes('all') || productSkinTypes.length === 0) {
    score += 10
  } else {
    if (skinTypes.some(st => productSkinTypes.includes(st))) score += 15
  }

  if (sensitive && product.sensitivityFriendly) score += 15
  if (sensitive && !product.sensitivityFriendly) score -= 10

  if (priceBand && product.priceBand === priceBand) score += 10
  if (priceBand === 'budget' && product.priceBand === 'mid-range') score -= 5
  if (priceBand === 'budget' && product.priceBand === 'premium') score -= 15

  score += (product.confidenceScore || 1.0) * 5

  if (product.stockStatus === 'in_stock') score += 5
  if (product.stockStatus === 'out_of_stock') score -= 20

  return Math.max(0, score)
}

/**
 * Match products to a lead's diagnosis profile.
 * Returns { morning, night, addons, totalMatched, concern, priceBand, skinTypes }
 */
async function matchProductsForLead(params) {
  const {
    primaryConcern = 'routine_building',
    secondaryConcern,
    skinType,
    budget,
    sensitive,
  } = params

  const skinTypes = []
  if (skinType) {
    const t = skinType.toLowerCase()
    if (/oily/.test(t)) skinTypes.push('oily')
    if (/dry/.test(t)) skinTypes.push('dry')
    if (/combination|combo/.test(t)) skinTypes.push('combination')
    if (/normal/.test(t)) skinTypes.push('normal')
    if (/sensitiv/.test(t)) skinTypes.push('sensitive')
  }
  if (skinTypes.length === 0) skinTypes.push('all')

  let priceBand = null
  if (budget) {
    const b = budget.toLowerCase()
    if (/budget|cheap|affordable|low/.test(b)) priceBand = 'budget'
    else if (/mid|moderate|medium/.test(b)) priceBand = 'mid-range'
    else if (/premium|high|luxury/.test(b)) priceBand = 'premium'
  }

  const concern = primaryConcern || 'routine_building'
  const stepMap = CONCERN_STEP_MAP[concern] || CONCERN_STEP_MAP.routine_building

  const concernFilter = [concern]
  if (secondaryConcern) concernFilter.push(secondaryConcern)

  const candidates = await prisma.skincareProduct.findMany({
    where: {
      isActive: true,
      availabilityStatus: { not: 'unavailable' },
      OR: [
        { concernsSupported: { hasSome: concernFilter } },
        { skinTypesSupported: { has: 'all' } },
      ],
    },
    orderBy: { confidenceScore: 'desc' },
    take: 100,
  })

  const scored = candidates.map(p => ({
    ...p,
    _score: scoreProduct(p, { primaryConcern: concern, secondaryConcern, skinTypes, sensitive: !!sensitive, priceBand }),
  }))

  function buildRoutine(steps) {
    const routine = []
    const used = new Set()
    for (const step of steps) {
      const best = scored
        .filter(p => p.category === step && !used.has(p.id))
        .sort((a, b) => b._score - a._score)[0]
      if (best) {
        routine.push(best)
        used.add(best.id)
      }
    }
    return routine
  }

  const morning = buildRoutine(stepMap.morning)
  const night   = buildRoutine(stepMap.night)

  const usedIds = new Set([...morning, ...night].map(p => p.id))
  const addons = scored
    .filter(p => !usedIds.has(p.id) && p._score >= 30)
    .sort((a, b) => b._score - a._score)
    .slice(0, 3)

  return { morning, night, addons, totalMatched: candidates.length, concern, priceBand, skinTypes }
}

async function matchProductsForLeadId(leadId) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead) return null

  return matchProductsForLead({
    primaryConcern:   lead.primaryConcern,
    secondaryConcern: lead.secondaryConcern,
    routineType:      lead.routineType,
    skinType:         lead.telegramSkinType,
    budget:           lead.telegramBudget,
    sensitive:        /sensitiv|react/.test((lead.telegramSensitivity || '') + (lead.telegramSkinType || '')),
  })
}

// ── Assessment matching (Dermatology Intelligence) ───────────────────────────
// Conservative by design: only verified catalogue rows, only cosmetic concerns,
// and "no recommendation" is a valid result. Nothing here is invented — every
// field returned comes straight from the SkincareProduct row.

const PREGNANCY_RESTRICTED = ['retinol', 'retinoid', 'retinal', 'tretinoin', 'salicylic', 'hydroquinone', 'benzoyl']
const PRODUCT_KEYS = Object.fromEntries(CONCERNS.map((c) => [c.slug, c.productKeys]))

function detectSkinTypes(text) {
  const t = String(text || '').toLowerCase()
  return ['oily', 'dry', 'combination', 'normal', 'sensitive'].filter((k) => t.includes(k))
}

/** Pure eligibility check for one product. Returns { eligible, reasons, matchedKeys }. */
function evaluateProduct(product, ctx) {
  const reasons = []
  if (!product.isActive || product.reviewStatus !== 'approved') reasons.push('not_approved_or_inactive')
  if (product.availabilityStatus === 'unavailable' || product.stockStatus === 'out_of_stock') reasons.push('unavailable')
  if (!product.keyIngredients?.length || !product.description || (product.confidenceScore ?? 1) < 0.5) {
    reasons.push('insufficient_verified_data')
  }
  const matchedKeys = (product.concernsSupported || []).filter((k) => ctx.productKeys.includes(k))
  if (!matchedKeys.length) reasons.push('no_concern_match')

  const text = ctx.contextText.toLowerCase()
  for (const c of product.contraindications || []) {
    if (c && text.includes(c.toLowerCase())) reasons.push('contraindicated: ' + c)
  }
  const ingredients = (product.keyIngredients || []).join(' ').toLowerCase()
  if (ctx.pregnancy && PREGNANCY_RESTRICTED.some((i) => ingredients.includes(i))) reasons.push('pregnancy_precaution')
  if (ctx.sensitive && !product.sensitivityFriendly) reasons.push('sensitivity_suitability_not_established')
  const types = product.skinTypesSupported || []
  if (ctx.skinTypes.length && types.length && !types.includes('all') && !ctx.skinTypes.some((t) => types.includes(t))) {
    reasons.push('skin_type_mismatch')
  }
  return { eligible: reasons.length === 0, reasons, matchedKeys }
}

/**
 * @param {{ concerns: Array<{slug,name,concernType}>, contextText: string, precautionFlags: string[], skinType?: string, sensitive?: boolean }} p
 * @returns {{ matches: object[], excluded: object[], reason: string|null }}
 */
async function matchCatalogueForAssessment({ concerns, contextText = '', precautionFlags = [], skinType = '', sensitive = false }) {
  const cosmetic = concerns.filter((c) => c.concernType === 'cosmetic' && (PRODUCT_KEYS[c.slug] || []).length)
  if (!cosmetic.length) return { matches: [], excluded: [], reason: 'no_cosmetic_concern_with_catalogue_mapping' }

  const keys = [...new Set(cosmetic.flatMap((c) => PRODUCT_KEYS[c.slug]))]
  const candidates = await prisma.skincareProduct.findMany({
    where: { isActive: true, reviewStatus: 'approved', concernsSupported: { hasSome: keys } },
    orderBy: { confidenceScore: 'desc' },
    take: 100,
  })
  const ctx = {
    productKeys: keys,
    contextText: contextText + ' ' + skinType,
    pregnancy: precautionFlags.includes('pregnancy_or_breastfeeding'),
    sensitive: sensitive || cosmetic.some((c) => c.slug === 'skin_sensitivity'),
    skinTypes: detectSkinTypes(skinType),
  }
  const matches = []
  const excluded = []
  for (const p of candidates) {
    const ev = evaluateProduct(p, ctx)
    if (!ev.eligible) { excluded.push({ productId: p.id, productName: p.productName, reasons: ev.reasons }); continue }
    const matchedConcerns = cosmetic.filter((c) => PRODUCT_KEYS[c.slug].some((k) => ev.matchedKeys.includes(k))).map((c) => c.name)
    matches.push({
      productId: p.id, productName: p.productName, brand: p.brand, category: p.category,
      price: p.price, currency: p.currency, purchaseUrl: p.purchaseUrl,
      keyIngredients: p.keyIngredients, matchedConcerns,
      precautions: [...(p.contraindications || []), 'Patch test before first use and stop if irritation occurs.'],
      limitations: 'Cosmetic product. Matched on catalogue concern tags and listed ingredients; individual results vary and it does not treat medical conditions.',
      _rank: matchedConcerns.length,
    })
  }
  matches.sort((a, b) => b._rank - a._rank)
  const top = matches.slice(0, 5).map(({ _rank, ...m }) => m)
  return { matches: top, excluded, reason: top.length ? null : 'no_verified_suitable_product' }
}

module.exports = { matchProductsForLead, matchProductsForLeadId, scoreProduct, evaluateProduct, matchCatalogueForAssessment, PRODUCT_KEYS, detectSkinTypes }
