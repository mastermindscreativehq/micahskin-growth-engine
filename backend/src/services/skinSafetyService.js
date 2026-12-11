'use strict'

/**
 * Safety screening for skin consultations.
 *
 * - URGENT patterns / urgent taxonomy concerns => escalationRequired (no product sales copy).
 * - PRECAUTION flags (pregnancy, steroid/bleaching history, ...) reuse the existing
 *   consult red-flag detector and only influence guidance + product exclusion.
 * - Simple negation guard: "no bleeding", "without pus" do not trigger.
 */

// Pre-existing consult red-flag detector (moved here from deepConsultService, unchanged).
const RED_FLAG_PATTERNS = [
  { re: /bleed(ing)?|blood|haemorrhag|hemorrhag/i,                                        flag: 'bleeding' },
  { re: /spreading (rapidly|fast|quickly|everywhere)|spread(ing)? all over/i,             flag: 'spreading_rapidly' },
  { re: /severe pain|extreme(ly)? pain(ful)?|unbearable|excruciating/i,                   flag: 'severe_pain' },
  { re: /pus|infected|infection|swollen|swelling|fever|discharge/i,                        flag: 'infection_signs' },
  { re: /pregnant|breastfeed(ing)?|nursing|postpartum/i,                                   flag: 'pregnancy_or_breastfeeding' },
  { re: /steroid|clobetasol|betamethasone|bleach(ing)?|toning soap|hydroquinone|mercury/i, flag: 'steroid_or_bleaching_misuse' },
  { re: /PCOS|polycystic|thyroid|insulin resistance|hormonal imbalance/i,                  flag: 'hormonal_systemic_issue' },
  { re: /autoimmune|lupus|psoriasis.{0,20}spreading|eczema.{0,20}(all over|full body)/i,  flag: 'systemic_autoimmune' },
]

function detectRedFlags(allAnswersText) {
  const flags = []
  for (const { re, flag } of RED_FLAG_PATTERNS) {
    if (re.test(allAnswersText) && !flags.includes(flag)) flags.push(flag)
  }
  return flags
}

const URGENT_PATTERNS = [
  { flag: 'changing_mole_or_lesion', re: /(mole|freckle|lesion|spot|growth|lump).{0,40}(chang|grow|bigger|darker|irregular|asymmetr|bleed|itch)|(chang|grow)\w*.{0,20}(mole|lesion)/i },
  { flag: 'non_healing_sore', re: /non.?healing|(sore|wound|ulcer|cut|scab).{0,40}(not heal|won.?t heal|never heal|haven.?t healed|for (weeks|months))/i },
  { flag: 'suspected_skin_cancer', re: /skin cancer|melanoma|carcinoma|cancerous/i },
  { flag: 'suspicious_lesion', re: /(suspicious|strange|unusual|odd).{0,15}(lesion|growth|lump|spot|mole|patch)|new (lump|growth)/i },
  { flag: 'bleeding_lesion', re: /bleed(ing|s)?|blood/i },
  { flag: 'severe_infection_signs', re: /\bpus\b|cellulitis|red streak|spreading redness|fever|infected|abscess|discharge/i },
  { flag: 'significant_swelling', re: /(face|lips?|tongue|throat|eyes?|eyelids?|leg|arm).{0,20}(swell|swollen)|(swell\w*|swollen).{0,20}(face|lips?|tongue|throat|eyes?)|significant swelling|severe swelling/i },
  { flag: 'rapid_spread', re: /spreading (rapidly|fast|quickly|everywhere)|spread(ing)? all over/i },
  { flag: 'breathing_difficulty', re: /(difficulty|trouble|hard to) breath/i },
]

const NEGATION_RE = /\b(no|not|never|without|denies|don.?t have|do not have|haven.?t had|nothing like)\b[^.;\n]{0,25}$/i

function matchesAffirmatively(re, text) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  let m
  while ((m = g.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 30), m.index)
    if (!NEGATION_RE.test(before)) return true
    if (m.index === g.lastIndex) g.lastIndex++
  }
  return false
}

const MESSAGES = {
  changing_mole_or_lesion: 'A new or changing mole/lesion should be examined in person by a doctor or dermatologist.',
  non_healing_sore: 'A sore that is not healing should be examined in person by a doctor.',
  suspected_skin_cancer: 'Possible skin cancer concerns need prompt in-person medical evaluation.',
  suspicious_lesion: 'A lesion or growth that looks unusual should be examined in person by a doctor.',
  bleeding_lesion: 'Bleeding skin changes should be checked by a doctor.',
  severe_infection_signs: 'Signs such as pus, fever, spreading redness or discharge may indicate infection and need medical attention.',
  significant_swelling: 'Significant swelling should be assessed by a doctor promptly; seek urgent care if breathing or swallowing is affected.',
  rapid_spread: 'Rapidly spreading skin changes should be checked by a doctor.',
  breathing_difficulty: 'Seek urgent medical care now.',
  urgent_concern_selected: 'A serious warning-sign concern was selected; in-person medical evaluation is recommended.',
}

/**
 * @param {string} text   all free text from the customer (answers, message)
 * @param {Array}  concerns summarized lead concerns ({slug, concernType, escalate})
 * @returns {{ escalationRequired, urgentFlags, precautionFlags, clinicianReferralAdvised, messages }}
 */
function screenSafety(text, concerns = []) {
  const t = String(text || '')
  const urgentFlags = URGENT_PATTERNS.filter((p) => matchesAffirmatively(p.re, t)).map((p) => p.flag)
  if (concerns.some((c) => c.concernType === 'urgent') && !urgentFlags.includes('urgent_concern_selected')) {
    urgentFlags.push('urgent_concern_selected')
  }
  const precautionFlags = detectRedFlags(t).filter((f) => !['bleeding', 'infection_signs', 'spreading_rapidly'].includes(f))
  const clinicianReferralAdvised = urgentFlags.length > 0 || concerns.some((c) => c.concernType === 'medical' && c.escalate)
  return {
    escalationRequired: urgentFlags.length > 0,
    urgentFlags,
    precautionFlags,
    clinicianReferralAdvised,
    messages: urgentFlags.map((f) => MESSAGES[f]).filter(Boolean),
  }
}

module.exports = { screenSafety, detectRedFlags, URGENT_PATTERNS }
