'use strict'

/**
 * Canonical skin-concern taxonomy — single source of truth.
 *
 * These are concern CATEGORIES and reported/suspected conditions, never confirmed
 * diagnoses. Rows are upserted into skin_concerns / skin_concern_categories by
 * skinConcernService.syncTaxonomy(); add or edit entries here, never in the frontend.
 *
 * type:        cosmetic | medical | urgent
 * escalate:    clinician evaluation may be required
 * productKeys: values used in SkincareProduct.concernsSupported (legacy vocabulary).
 *              Only cosmetic concerns are ever matched to products.
 * keywords:    regex sources used for text-based (AI-detected) classification.
 */

const CATEGORIES = [
  { slug: 'pigmentation',        name: 'Pigmentation' },
  { slug: 'acne_congestion',     name: 'Acne and congestion' },
  { slug: 'inflammatory_sensitive', name: 'Inflammatory and sensitive skin' },
  { slug: 'barrier_hydration',   name: 'Barrier and hydration' },
  { slug: 'bumps_growths',       name: 'Bumps and growths' },
  { slug: 'infection_related',   name: 'Infection-related concerns' },
  { slug: 'texture_scarring',    name: 'Texture and scarring' },
  { slug: 'ageing',              name: 'Ageing' },
  { slug: 'hair_scalp_nails',    name: 'Hair, scalp and nails' },
  { slug: 'medical_hormonal',    name: 'Medical and hormonal concerns' },
  { slug: 'warning_signs',       name: 'Serious warning signs' },
  { slug: 'other',               name: 'Other' },
]

const MEDICAL_GUIDE = 'Reported as a concern only. A licensed clinician must evaluate and diagnose; cosmetic products do not treat medical conditions.'
const URGENT_GUIDE = 'Possible warning sign. Recommend prompt in-person medical evaluation. Do not offer product recommendations.'

const c = (slug, name, category, type, description, extra = {}) => ({
  slug, name, category, type, description,
  escalate: type !== 'cosmetic',
  guidance: type === 'medical' ? MEDICAL_GUIDE : type === 'urgent' ? URGENT_GUIDE : null,
  productKeys: [],
  keywords: [],
  ...extra,
})

const CONCERNS = [
  // Pigmentation
  c('hyperpigmentation', 'Hyperpigmentation', 'pigmentation', 'cosmetic', 'Areas of skin that look darker than the surrounding skin.', { productKeys: ['hyperpigmentation', 'dark_spots'], keywords: ['hyper-?pigment', '\\bpigmentation\\b', 'discolou?r', 'uneven (skin )?tone', 'dark patch'] }),
  c('melasma', 'Melasma', 'pigmentation', 'cosmetic', 'Patchy brown or grey-brown discolouration, often on the face.', { escalate: true, productKeys: ['hyperpigmentation'], keywords: ['melasma', 'chloasma'] }),
  c('dark_spots', 'Dark spots', 'pigmentation', 'cosmetic', 'Small, discrete darker marks, for example after breakouts.', { productKeys: ['dark_spots', 'hyperpigmentation'], keywords: ['dark spot', 'dark mark', 'acne mark', 'post.?acne'] }),
  c('sun_damage', 'Sun damage', 'pigmentation', 'cosmetic', 'Changes associated with sun exposure such as uneven tone or sun spots.', { productKeys: ['hyperpigmentation'], keywords: ['sun ?damage', 'sun ?spot', 'sun ?burn', '\\btan(ned|ning)?\\b'] }),
  c('vitiligo', 'Vitiligo', 'pigmentation', 'medical', 'Reported loss of pigment in patches of skin.', { keywords: ['vitiligo'] }),
  c('hypopigmentation', 'Hypopigmentation', 'pigmentation', 'medical', 'Areas of skin that look lighter than the surrounding skin.', { keywords: ['hypo-?pigment', 'white patch', 'light patch', 'lighter patch'] }),

  // Acne and congestion
  c('acne', 'Acne', 'acne_congestion', 'cosmetic', 'Breakouts, pimples and blemishes.', { productKeys: ['acne'], keywords: ['acne', 'pimple', 'breakout', 'break out', 'blemish', 'zits?'] }),
  c('cystic_acne', 'Cystic acne', 'acne_congestion', 'medical', 'Deep, painful, inflamed breakouts.', { productKeys: ['acne'], keywords: ['cystic', 'deep (painful )?(pimple|acne|bump)'] }),
  c('blackheads', 'Blackheads', 'acne_congestion', 'cosmetic', 'Open clogged pores that look dark.', { productKeys: ['acne'], keywords: ['blackhead'] }),
  c('oily_skin', 'Oily skin / excess oil', 'acne_congestion', 'cosmetic', 'Skin that looks shiny or greasy because of excess oil.', { productKeys: ['oily_skin'], keywords: ['oily skin', 'excess (oil|sebum)', 'greasy skin', 'oiliness'] }),
  c('whiteheads', 'Whiteheads', 'acne_congestion', 'cosmetic', 'Closed clogged pores that look white or skin-coloured.', { productKeys: ['acne'], keywords: ['whitehead'] }),

  // Inflammatory and sensitive
  c('eczema', 'Eczema', 'inflammatory_sensitive', 'medical', 'Reported itchy, dry, inflamed skin.', { productKeys: [], keywords: ['eczema', 'atopic'] }),
  c('psoriasis', 'Psoriasis', 'inflammatory_sensitive', 'medical', 'Reported thick, scaly patches.', { keywords: ['psoriasis'] }),
  c('dermatitis', 'Dermatitis', 'inflammatory_sensitive', 'medical', 'Reported skin inflammation or contact reaction.', { keywords: ['dermatitis', 'contact reaction', 'allergic reaction'] }),
  c('rosacea', 'Rosacea', 'inflammatory_sensitive', 'medical', 'Reported persistent facial redness or flushing.', { keywords: ['rosacea', 'flushing', 'persistent redness'] }),
  c('skin_sensitivity', 'Skin sensitivity', 'inflammatory_sensitive', 'cosmetic', 'Skin that stings, burns or reddens easily with products.', { productKeys: ['sensitivity', 'sensitive_skin'], keywords: ['sensitiv', 'irritat', 'stings?', 'reactive'] }),

  // Barrier and hydration
  c('dryness', 'Dryness', 'barrier_hydration', 'cosmetic', 'Skin that lacks oil and feels tight or flaky.', { productKeys: ['dry_skin'], keywords: ['dry skin', 'dryness', 'flak(y|ing)', 'tight skin', '\\bdry\\b'] }),
  c('dehydration', 'Dehydration', 'barrier_hydration', 'cosmetic', 'Skin that lacks water, can occur on any skin type.', { productKeys: ['dry_skin'], keywords: ['dehydrat'] }),
  c('damaged_barrier', 'Damaged skin barrier', 'barrier_hydration', 'cosmetic', 'Skin that is raw, stinging or over-reactive after over-treatment.', { productKeys: ['sensitivity', 'dry_skin'], keywords: ['barrier', 'over.?exfoliat', 'peeling', 'raw skin'] }),

  // Bumps and growths
  c('skin_tags', 'Skin tags', 'bumps_growths', 'medical', 'Small soft growths of skin.', { keywords: ['skin tag'] }),
  c('milia', 'Milia', 'bumps_growths', 'cosmetic', 'Tiny white cysts under the skin surface.', { keywords: ['milia'] }),
  c('keratosis_pilaris', 'Keratosis pilaris', 'bumps_growths', 'cosmetic', 'Rough, small bumps often on arms or thighs.', { productKeys: ['body_care'], keywords: ['keratosis', 'chicken skin', 'rough bumps'] }),
  c('other_bumps', 'Other bumps', 'bumps_growths', 'medical', 'Bumps or lumps not covered by another concern.', { keywords: ['\\bbumps?\\b'] }),

  // Infection-related
  c('suspected_skin_infection', 'Suspected skin infection', 'infection_related', 'medical', 'Reported signs that could suggest infection.', { keywords: ['infect', '\\bpus\\b', 'boil', 'abscess'] }),
  c('suspected_fungal', 'Suspected fungal condition', 'infection_related', 'medical', 'Reported ringworm-like or fungal-looking patches.', { keywords: ['fungal', 'fungus', 'ringworm', 'tinea', 'athlete.?s foot'] }),

  // Texture and scarring
  c('scarring', 'Scarring', 'texture_scarring', 'cosmetic', 'Marks left after skin has healed.', { productKeys: ['hyperpigmentation'], keywords: ['scar', 'keloid'] }),
  c('stretch_marks', 'Stretch marks', 'texture_scarring', 'cosmetic', 'Linear marks from rapid skin stretching.', { productKeys: ['stretch_marks', 'body_care'], keywords: ['stretch ?marks?', 'striae'] }),
  c('uneven_texture', 'Uneven skin texture', 'texture_scarring', 'cosmetic', 'Rough or bumpy skin surface, enlarged pores.', { productKeys: ['acne'], keywords: ['uneven texture', 'rough skin', 'bumpy skin', 'large pores', 'enlarged pores'] }),

  // Ageing
  c('ageing', 'Ageing-related concerns', 'ageing', 'cosmetic', 'General signs of ageing such as loss of firmness.', { keywords: ['ageing', 'aging', 'anti.?aging', 'sagging'] }),
  c('wrinkles', 'Wrinkles', 'ageing', 'cosmetic', 'Fine lines and wrinkles.', { keywords: ['wrinkle', 'fine line'] }),

  // Hair, scalp, nails
  c('scalp_conditions', 'Scalp conditions', 'hair_scalp_nails', 'medical', 'Reported scalp flaking, itching or irritation.', { keywords: ['scalp', 'dandruff'] }),
  c('hair_conditions', 'Hair conditions', 'hair_scalp_nails', 'medical', 'Reported hair loss, thinning or breakage.', { keywords: ['hair loss', 'hair fall', 'thinning hair', 'alopecia', 'hair breakage'] }),
  c('nail_conditions', 'Nail conditions', 'hair_scalp_nails', 'medical', 'Reported nail changes.', { keywords: ['\\bnails?\\b'] }),

  // Medical and hormonal
  c('hormonal', 'Hormonal skin concerns', 'medical_hormonal', 'medical', 'Skin changes the customer links to hormones (e.g. PCOS, cycles).', { keywords: ['hormon', 'pcos', 'polycystic', 'thyroid'] }),
  c('other_medical', 'Other medically associated concerns', 'medical_hormonal', 'medical', 'Skin changes the customer links to a medical condition or medication.', { keywords: ['lupus', 'autoimmune', 'diabet'] }),

  // Serious warning signs
  c('suspicious_lesion', 'Suspicious lesion', 'warning_signs', 'urgent', 'A lesion, sore, lump or mole that is new, changing, bleeding or not healing.', { keywords: ['suspicious', 'changing mole', 'mole.{0,30}chang', 'not heal', 'won.?t heal', 'non.?healing'] }),
  c('possible_skin_cancer', 'Possible skin cancer', 'warning_signs', 'urgent', 'The customer fears or has been told of possible skin cancer.', { keywords: ['skin cancer', 'melanoma', 'carcinoma'] }),

  // Other (customer free text)
  c('other', 'Other', 'other', 'cosmetic', 'A concern not listed; the customer supplies a short description.', {}),
]

// Concerns whose names are generic words ("dry", "bumps", "nails") are matched by
// keyword only; "other" is never auto-detected.
module.exports = { CATEGORIES, CONCERNS }
