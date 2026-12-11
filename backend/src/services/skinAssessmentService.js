'use strict'

/**
 * Cosmetic skin assessment: build -> mandatory admin review -> explicit send.
 *
 * Invariants (see .claude/skills/micahskin-dermatology-intelligence):
 *  - Nothing here sends to a customer except sendAssessment() / requestInformation().
 *  - New assessments are saved as pending_review (or escalated when urgent signs found).
 *  - The assessment never contains product recommendations (Product Intelligence is a separate pipeline).
 *  - Escalated cases go to the Clinical Reviewer queue; the reviewer documents findings, but Super Admin has final authority
 *    and may approve an escalated case after acknowledging the escalation and any clinical findings.
 *  - Approval is an ADMIN review of a cosmetic report, never a clinician diagnosis.
 *  - Every state change writes a skin_assessment_events row.
 */

const crypto = require('crypto')
const prisma = require('../lib/prisma')
const vision = require('./visionAnalysisService')
const concernSvc = require('./skinConcernService')
const { CONCERNS } = require('../config/skinConcernTaxonomy')
const { screenSafety } = require('./skinSafetyService')
const { sendTelegramToUser, sendTelegramMessage } = require('./telegramService')
const { sendEmail } = require('./emailService')
const { sendWhatsAppText } = require('./whatsappService')

class AssessmentError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const STATUSES = ['draft', 'pending_review', 'needs_information', 'escalated', 'approved', 'rejected', 'sent']
const TRANSITIONS = {
  draft: ['pending_review', 'rejected'],
  pending_review: ['approved', 'rejected', 'needs_information', 'escalated'],
  needs_information: ['pending_review', 'rejected', 'escalated'],
  escalated: ['pending_review', 'rejected', 'approved'], // approved only by Super Admin after acknowledging the escalation
  approved: ['sent', 'pending_review', 'rejected', 'escalated'],
  rejected: [],
  sent: [],
}
const EDITABLE = ['draft', 'pending_review', 'needs_information', 'escalated', 'approved']

const DISCLAIMER =
  'This is a cosmetic skincare assessment reviewed by the MICAHSKIN team. It is not a medical diagnosis and does not replace an examination by a licensed doctor or dermatologist. If you are under treatment, keep following your clinician\'s advice.'

// Behavioural guidance only: no products, product types or routines.
const GUIDANCE_BASE = [
  'Handle the affected areas gently and avoid picking, scratching or scrubbing them.',
  'Protect your skin from strong sun exposure.',
  'Patch test anything new before using it on affected skin, and change one thing at a time.',
  'If you are using prescribed treatment, keep following your doctor\'s advice and ask them before changing anything.',
]

const SEEK_MEDICAL_HELP = [
  'The area bleeds, becomes painful, swollen, or has pus or discharge.',
  'A mole, spot or patch changes in size, colour or shape, or a sore stays open or does not improve over a few weeks.',
  'The change spreads quickly, or you develop a fever or feel unwell.',
  'Swelling of the face, lips or tongue, or any difficulty breathing needs urgent care.',
]

const FOLLOW_UP = {
  skin_type: 'What is your skin type (oily, dry, combination, normal)?',
  duration: 'How long have you had these concerns, and are they getting better, worse or staying the same?',
  routine: 'What products do you currently use morning and night?',
  sensitivities: 'Do you have any known allergies, sensitivities or products that have irritated your skin?',
  photos: 'Could you share clear, well-lit photos of the affected areas?',
}

// ── Build ─────────────────────────────────────────────────────────────────────

function answerText(answers) {
  return Object.values(answers && typeof answers === 'object' ? answers : {}).join(' \n ')
}

function findMissingInfo(lead, answers) {
  const a = answers || {}
  const missing = []
  if (!lead.telegramSkinType && !/oily|dry|combination|normal|sensitive/i.test(a.stage_1 || '')) missing.push('skin_type')
  if (!/day|week|month|year/i.test(a.stage_3 || '')) missing.push('duration')
  if (!(a.stage_7 || '').trim()) missing.push('routine')
  if (!lead.telegramSensitivity && !(a.stage_5 || '').trim()) missing.push('sensitivities')
  if (lead.imageUploadStatus !== 'uploaded') missing.push('photos')
  return missing
}

/** Pure: builds the structured report and the customer-facing text. */
function buildReport({ concerns, safety, missing, imageCount, vision: v = {} }) {
  const observations = Array.isArray(v.observations) ? v.observations : []
  const visionDone = (v.analysed || 0) > 0
  const primary = concerns.find((c) => c.isPrimary) || null
  const secondary = concerns.filter((c) => !c.isPrimary)
  const reported = concerns.filter((c) => c.sources.includes('customer_reported'))
  const aiOnly = concerns.filter((c) => !c.sources.includes('customer_reported') && c.sources.includes('ai_detected'))
  const description = (slug) => CONCERNS.find((c) => c.slug === slug)?.description || ''

  const possibleExplanations = concerns
    .filter((c) => c.slug !== 'other')
    .map((c) => `${c.name}: ${description(c.slug).replace(/\.$/, '')}.`)

  const guidance = [...GUIDANCE_BASE]
  if (safety.precautionFlags.includes('pregnancy_or_breastfeeding')) {
    guidance.push('You mentioned pregnancy or breastfeeding: please check the safety of any active ingredient with your doctor first.')
  }
  if (safety.precautionFlags.includes('steroid_or_bleaching_misuse')) {
    guidance.push('Please discuss any steroid or skin-lightening product use with a doctor or pharmacist.')
  }

  const uncertainty = [
    'This assessment is based on the information and photos you provided. A definitive diagnosis cannot be confirmed without an in-person examination.',
    visionDone ? `${v.analysed} photo(s) were analysed with AI assistance; these are visual observations and are reviewed by our team.`
      : imageCount ? `${imageCount} photo(s) are on file but have NOT been analysed by AI; they require human review.` : 'No photos were analysed.',
  ]

  const report = {
    reportedConcerns: reported.map((c) => ({ slug: c.slug, name: c.name, note: c.note })),
    aiDetectedConcerns: aiOnly.map((c) => ({ slug: c.slug, name: c.name })),
    aiObservedFeatures: observations, // only from the vision service, already sanitised; never invented
    imageAnalysis: visionDone ? 'analysed_ai_requires_review' : imageCount ? 'photos_on_file_not_analysed' : 'no_photos',
    primaryConcern: primary ? { slug: primary.slug, name: primary.name } : null,
    secondaryConcerns: secondary.map((c) => ({ slug: c.slug, name: c.name })),
    possibleExplanations,
    uncertainty,
    safetyFlags: [...safety.urgentFlags, ...safety.precautionFlags],
    escalation: { required: safety.escalationRequired, clinicianReferralAdvised: safety.clinicianReferralAdvised, messages: safety.messages },
    careGuidance: safety.escalationRequired ? [] : guidance,
    whenToSeekMedicalHelp: safety.escalationRequired ? [] : SEEK_MEDICAL_HELP,
    missingInfo: missing,
    followUpQuestions: missing.map((m) => FOLLOW_UP[m]).filter(Boolean),
  }

  const L = []
  const names = (arr) => arr.map((c) => c.name).join(', ')
  L.push('MICAHSKIN Skin Assessment')
  L.push('')
  L.push('YOUR SKIN CONCERNS')
  L.push(reported.length ? names(reported) + (primary ? ` (main concern: ${primary.name})` : '') : 'You were not sure which concerns to select, so this assessment is based on your answers and photos.')
  if (reported.some((c) => c.note)) L.push('Other: ' + reported.find((c) => c.note).note)
  if (aiOnly.length) { L.push(''); L.push('ALSO IDENTIFIED IN YOUR ANSWERS'); L.push(names(aiOnly)) }
  L.push('')
  L.push('ASSESSMENT FINDINGS')
  if (!safety.escalationRequired) possibleExplanations.forEach((p) => L.push('- ' + p))
  if (visionDone && observations.length) {
    L.push('')
    L.push('Observations from your photos (AI-assisted, not a diagnosis):')
    observations.forEach((o) => L.push(`- ${o.area}: ${o.description}`))
  } else if (imageCount) {
    L.push('- Your photos are on file and are part of our review.')
  }
  L.push('')
  L.push('LIMITATIONS')
  uncertainty.forEach((u) => L.push('- ' + u))
  if (safety.escalationRequired || safety.clinicianReferralAdvised) {
    L.push('')
    L.push('MEDICAL ADVICE')
    if (safety.escalationRequired) {
      safety.messages.forEach((m) => L.push('- ' + m))
      L.push('- Please arrange an in-person medical evaluation before changing your skin care.')
    } else {
      L.push('- Some concerns you mentioned are medical conditions. A doctor or dermatologist can evaluate and diagnose them; cosmetic products do not treat them.')
    }
  }
  if (!safety.escalationRequired) {
    L.push('')
    L.push('GENERAL SKIN CARE GUIDANCE')
    guidance.forEach((g) => L.push('- ' + g))
    L.push('')
    L.push('WHEN TO SEEK MEDICAL HELP')
    SEEK_MEDICAL_HELP.forEach((g) => L.push('- ' + g))
  }
  if (report.followUpQuestions.length) {
    L.push('')
    L.push('TO IMPROVE THIS ASSESSMENT, PLEASE TELL US')
    report.followUpQuestions.forEach((q) => L.push('- ' + q))
  }
  L.push('')
  L.push(DISCLAIMER)
  return { report, customerText: L.join('\n') }
}

async function logEvent(assessmentId, action, { actor = 'system', fromStatus = null, toStatus = null, version, meta = null }) {
  return prisma.skinAssessmentEvent.create({ data: { assessmentId, action, actor, fromStatus, toStatus, version, meta } })
}

// An assessment that is still part of an open review workflow. Rejected and sent ones are history.
const ACTIVE = ['draft', 'pending_review', 'needs_information', 'escalated', 'approved']
const newestFirst = (x, y) => new Date(y.createdAt) - new Date(x.createdAt)

/** Classify -> safety screen -> report. No product catalogue access. Pure of assessment writes. */
async function compose(lead, answers) {
  const leadId = lead.id
  const text = [answerText(answers), lead.message || '', lead.telegramConcern || ''].join(' \n ')

  await concernSvc.recordAiDetected(leadId, concernSvc.detectConcernsFromText(text))
  let rows = await concernSvc.getLeadConcerns(leadId)
  if (rows.length && !rows.some((r) => r.isPrimary)) {
    // Prefer a customer-reported concern, otherwise the earliest AI-detected one. Admin can change it.
    const pick = rows.find((r) => r.source === 'customer_reported') || rows[0]
    await concernSvc.setPrimary(leadId, pick.concern.slug, { source: pick.source })
    rows = await concernSvc.getLeadConcerns(leadId)
  }
  const concerns = concernSvc.summarizeConcerns(rows)

  let safety = screenSafety(text, concerns)
  // Photo analysis is best-effort and must never block assessment creation. A failed/disabled run is NOT "all clear".
  let vis = { analysed: 0, observations: [], riskFlags: [] }
  try { vis = await vision.analyzeLeadImages(leadId) } catch (err) { console.warn('[SkinAssessment] vision analysis skipped:', String(err.message).slice(0, 120)) }
  if (vis.riskFlags.length) {
    safety = {
      ...safety,
      escalationRequired: true, clinicianReferralAdvised: true,
      urgentFlags: [...safety.urgentFlags, ...vis.riskFlags.map((f) => 'image:' + f)],
      messages: [...safety.messages, 'Your photos show features that should be checked in person by a doctor or dermatologist.'],
    }
  }
  const missing = findMissingInfo(lead, answers)
  const { report, customerText } = buildReport({ concerns, safety, missing, imageCount: lead.imageUploadCount || 0, vision: vis })
  return {
    escalate: safety.escalationRequired,
    fields: {
      report, customerText, safetyFlags: report.safetyFlags, escalationRequired: safety.escalationRequired,
      productMatches: [], missingInfo: missing,
    },
  }
}

/**
 * THE single creation path for website/Telegram intake and deep consultations.
 * One active assessment per lead workflow, decided under a per-lead advisory lock:
 *  - this consultation already has one            -> reuse it
 *  - an active assessment exists                  -> reuse it; an intake-origin one is linked to the
 *                                                    consultation and (if never edited) refreshed with the
 *                                                    richer answers; new red flags escalate it
 *  - only history (rejected / sent) exists        -> consultation: create a new one (history is kept);
 *                                                    intake: reuse a sent one, create after rejection only
 * Never contacts the customer. Returns { assessment, created }.
 */
async function ensureAssessment(lead, answers, consultationId) {
  const composed = await compose(lead, answers)
  let out
  try {
  out = await prisma.$transaction(async (tx) => {
    // Advisory lock (not the lead row lock) so concern writes, which lock the lead row, cannot deadlock with this.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'skin_assessment:' + lead.id}))::text AS locked`
    const rows = (await tx.skinAssessment.findMany({ where: { leadId: lead.id } })).sort(newestFirst)
    const mine = consultationId && rows.find((r) => r.consultationId === consultationId)
    if (mine) return { assessment: mine, created: false, action: null }
    const active = rows.find((r) => ACTIVE.includes(r.status))
    if (active) {
      if (consultationId && !active.consultationId) {
        const untouched = active.version === 1 && !active.adminNotes && ['draft', 'pending_review', 'needs_information'].includes(active.status)
        const data = { consultationId }
        if (untouched) Object.assign(data, composed.fields, { version: active.version + 1 }, composed.escalate && active.status !== 'escalated' ? { status: 'escalated' } : {})
        await tx.skinAssessment.updateMany({ where: { id: active.id, status: active.status, version: active.version }, data })
        return { assessment: { ...active, ...data }, created: false, action: untouched ? 'refreshed' : 'linked', before: active }
      }
      return { assessment: active, created: false, action: consultationId ? 'incorporate' : null }
    }
    if (!consultationId && rows.some((r) => r.status === 'sent')) return { assessment: rows.find((r) => r.status === 'sent'), created: false, action: null }
    const status = composed.escalate ? 'escalated' : 'pending_review'
    const created = await tx.skinAssessment.create({
      data: { leadId: lead.id, consultationId: consultationId || null, status, version: 1, channel: lead.telegramChatId ? 'telegram' : 'website', ...composed.fields },
    })
    return { assessment: created, created: true, action: 'created' }
  })
  } catch (err) {
    // The partial unique index (one active assessment per lead) or the consultation key fired: another
    // writer got there first. Whatever it created is the lead's assessment.
    if (err?.code !== 'P2002') throw err
    const rows = (await prisma.skinAssessment.findMany({ where: { leadId: lead.id } })).sort(newestFirst)
    const winner = (consultationId && rows.find((r) => r.consultationId === consultationId)) || rows.find((r) => ACTIVE.includes(r.status))
    if (!winner) throw err
    return { assessment: winner, created: false }
  }

  // Audit events are written after commit (they reference the assessment row by FK).
  const a = out.assessment
  if (out.action === 'created') {
    await logEvent(a.id, 'created', { toStatus: a.status, version: 1, meta: { escalated: composed.escalate, origin: consultationId ? 'consultation' : 'intake' } })
    await notifyReview(a.id, 'new')
  } else if (out.action === 'refreshed' || out.action === 'linked') {
    await logEvent(a.id, 'consultation_' + out.action, { fromStatus: out.before.status, toStatus: a.status, version: a.version, meta: { consultationId } })
    if (out.action === 'refreshed') await notifyReview(a.id, 'refreshed')
    // A link-only case keeps the admin's text, so what the new consultation adds is incorporated separately.
    if (out.action === 'linked') return consultationInfo(a, composed, consultationId)
  } else if (out.action === 'incorporate') {
    return consultationInfo(a, composed, consultationId)
  }
  return { assessment: a, created: out.created }
}

const slugsOf = (report) => new Set([
  ...(report?.reportedConcerns || []), ...(report?.aiDetectedConcerns || []), ...(report?.secondaryConcerns || []),
  ...(report?.primaryConcern ? [report.primaryConcern] : []),
].map((c) => c.slug))

/** Feeds a later consultation's answers into the lead's existing active assessment (never overwrites text). */
async function consultationInfo(a, composed, consultationId) {
  const known = slugsOf(a.report)
  const now = slugsOf(composed.fields.report)
  const still = (a.missingInfo || []).filter((m) => (composed.fields.missingInfo || []).includes(m)) // answered items drop out
  const updated = await incorporateInformation(a.id, 'system:consultation', {
    source: 'consultation', refId: 'consultation:' + consultationId,
    newConcerns: [...now].filter((x) => !known.has(x)), newFlags: composed.fields.safetyFlags,
    escalate: composed.escalate, missingInfo: still,
  })
  return { assessment: updated, created: false }
}

/**
 * Incorporates NEW information (a later consultation, photo analysis) into an open assessment
 * without touching the admin-editable customer text or losing history:
 *  - the finding is appended to report.supplements (idempotent per refId) and safety flags are unioned;
 *  - warning signs escalate the case (an approval is cleared; escalating also strips product suggestions);
 *  - any other relevant new information on an APPROVED report withdraws the approval, because the
 *    reviewer approved a report that did not include it; it returns to pending_review;
 *  - everything is audit-logged. Closed (sent / rejected) assessments are never altered.
 */
async function incorporateInformation(id, actor, info, attempt = 0) {
  const a = await load(id)
  const supplements = Array.isArray(a.report?.supplements) ? a.report.supplements : []
  if (info.refId && supplements.some((x) => x.refId === info.refId)) return a
  if (!EDITABLE.includes(a.status)) {
    await logEvent(id, 'information_received_after_close', { actor, version: a.version, meta: { source: info.source, refId: info.refId } })
    return a
  }
  const flags = [...new Set([...(a.safetyFlags || []), ...(info.newFlags || [])])]
  const addedFlags = flags.filter((f) => !(a.safetyFlags || []).includes(f))
  const observations = (info.observations || []).slice(0, 12)
  const newConcerns = info.newConcerns || []
  const entry = { source: info.source, refId: info.refId || null, at: new Date().toISOString(), newConcerns, addedFlags, observations, imageQuality: info.imageQuality || null }
  const report = { ...a.report, supplements: [...supplements, entry] }
  if (info.source === 'image_analysis' && observations.length) {
    report.aiObservedFeatures = observations
    report.imageAnalysis = 'analysed_ai_requires_review'
  }
  const data = { report, safetyFlags: flags, missingInfo: info.missingInfo ?? a.missingInfo }
  const res = await prisma.skinAssessment.updateMany({ where: { id, status: a.status, version: a.version }, data })
  if (res.count !== 1) {
    if (attempt < 3) return incorporateInformation(id, actor, info, attempt + 1)
    throw new AssessmentError('Assessment was changed by another request; retry', 409)
  }
  await logEvent(id, 'information_incorporated', {
    actor, fromStatus: a.status, toStatus: a.status, version: a.version,
    meta: { source: info.source, refId: info.refId || null, addedFlags, newConcerns, observationCount: observations.length },
  })
  let cur = await load(id)
  if (info.escalate && !cur.escalationRequired && ['pending_review', 'needs_information', 'approved'].includes(cur.status)) {
    return escalate(id, actor, 'Warning signs found in newly received information')
  }
  if ((addedFlags.length || newConcerns.length || observations.length) && cur.status === 'approved') {
    cur = await moveStatus(cur, 'pending_review', actor, 'returned_to_review',
      { approvedVersion: null, approvedBy: null, approvedAt: null }, { reason: 'new information received after approval' })
    await notifyReview(id, 'info:' + (info.refId || info.source))
  }
  return cur
}

/** Entry point from the consultation engine. Idempotent per consultation; reuses the lead's active assessment. */
async function createFromConsultation(leadId, consultationId) {
  if (consultationId) {
    const existing = await prisma.skinAssessment.findUnique({ where: { consultationId } })
    if (existing) return existing
  }
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead) throw new AssessmentError('Lead not found', 404)
  const consultation = consultationId ? await prisma.deepConsultation.findUnique({ where: { id: consultationId } }) : null
  return (await ensureAssessment(lead, consultation?.answers || {}, consultationId)).assessment
}

/** Entry point for the Action Engine / website / Telegram intake (no deep consultation). Returns { assessment, created }. */
async function createFromLeadIntake(leadId) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead) throw new AssessmentError('Lead not found', 404)
  const prior = (await prisma.skinAssessment.findMany({ where: { leadId } })).sort(newestFirst)
  const reusable = prior.find((r) => ACTIVE.includes(r.status)) || prior.find((r) => r.status === 'sent')
  if (reusable) return { assessment: reusable, created: false }  // cheap pre-check; re-verified under lock below
  // Map the intake answers onto the consultation stage keys the pipeline understands.
  const answers = {
    stage_1: lead.telegramSkinType || '',
    stage_3: [lead.telegramRoutineGoal, lead.message].filter(Boolean).join(' . '),
    stage_5: lead.telegramSensitivity || '',
    stage_7: lead.telegramProductsUsed || '',
  }
  return ensureAssessment(lead, answers, null)
}

/**
 * After an APPROVED report really reached the customer, move the lead into the
 * post-diagnosis funnel the legacy engine keys off (diagnosisSent), and restart its
 * follow-up clocks so a late approval does not trigger an immediate check-in.
 * Non-fatal: the send already succeeded.
 */
async function markLeadAssessmentDelivered(lead, now = new Date()) {
  const day = 24 * 60 * 60 * 1000
  const data = {
    diagnosisSent: true, diagnosisSentAt: now, diagnosisStatus: 'sent',
    telegramStage: 'diagnosis_sent', lastActionType: 'assessment_sent', lastActionAt: now,
  }
  if (!lead.checkInSent) data.checkInSendAfter = new Date(now.getTime() + day)
  // No automatic product follow-up is scheduled: product offers are admin-approved quotes (Product Intelligence).
  // Do not hijack a lead that is already in a later flow (quote, payment, consult, ...).
  if (!lead.currentFlow || ['intake', 'awaiting_images', 'diagnosis_pending'].includes(lead.currentFlow)) {
    Object.assign(data, { currentFlow: 'diagnosis_sent', conversationMode: 'diagnosis_sent' })
  }
  try {
    await prisma.lead.update({ where: { id: lead.id }, data })
  } catch (err) {
    console.error('[SkinAssessment] lead state update after send failed:', err.message)
  }
}

// ── Review actions ────────────────────────────────────────────────────────────

async function load(id) {
  const a = await prisma.skinAssessment.findUnique({ where: { id } })
  if (!a) throw new AssessmentError('Assessment not found', 404)
  return a
}

/** Atomic status move: fails with 409 if another request changed the status first. */
async function moveStatus(a, to, actor, action, extra = {}, meta = null) {
  if (!(TRANSITIONS[a.status] || []).includes(to)) {
    throw new AssessmentError(`Cannot move assessment from ${a.status} to ${to}`, 409)
  }
  const res = await prisma.skinAssessment.updateMany({ where: { id: a.id, status: a.status }, data: { status: to, ...extra } })
  if (res.count !== 1) throw new AssessmentError('Assessment was changed by another request; reload and retry', 409)
  await logEvent(a.id, action, { actor, fromStatus: a.status, toStatus: to, version: a.version, meta })
  return load(a.id)
}

async function approve(id, actor, { acknowledgeEscalation } = {}) {
  const a = await load(id)
  if (a.escalationRequired && acknowledgeEscalation !== true) {
    throw new AssessmentError('Acknowledge the escalation flags and clinical findings before approving this case')
  }
  assertNoProducts(a)
  // Audit: who reviewed clinically (notes / findings), and that Super Admin acknowledged them. The escalation flag and safety text stay.
  const events = await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: id } })
  const clinicalReviewers = [...new Set(events.filter((e) => ['clinical_note', 'returned_to_review'].includes(e.action) && /:clinical_reviewer$/.test(e.actor || '')).map((e) => e.actor))]
  return moveStatus(a, 'approved', actor, 'approved', { approvedVersion: a.version, approvedBy: actor, approvedAt: new Date() },
    { note: 'admin review of cosmetic report; not a clinician diagnosis', ...(a.escalationRequired ? { escalationAcknowledged: true, clinicalReviewers } : {}) })
}

async function reject(id, actor, reason) {
  return moveStatus(await load(id), 'rejected', actor, 'rejected', {}, { reason: String(reason || '').slice(0, 500) })
}

const PRODUCT_BLOCK = /\nCATALOGUE SUGGESTIONS[\s\S]*?(?=\n\n(?:TO IMPROVE|This is a cosmetic))/
const hasProductText = (t) => /CATALOGUE SUGGESTIONS/.test(t || '')
// Product recommendations belong to Product Intelligence, never to the dermatology assessment (also catches legacy rows).
function assertNoProducts(a) {
  if ((a.productMatches || []).length || hasProductText(a.customerText)) {
    throw new AssessmentError('Product recommendations are handled separately and must not be part of the assessment; remove them from the text first', 409)
  }
}

const countEvents = async (id, actions) => (await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: id } })).filter((e) => actions.includes(e.action)).length

async function escalate(id, actor, reason) {
  const a = await load(id)
  const why = String(reason || '').slice(0, 500)
  if (a.status === 'escalated') {
    // Further escalation by the reviewer (e.g. urgent referral): recorded and re-alerted; status stays escalated.
    if (!why.trim()) throw new AssessmentError('A reason is required to escalate further')
    await logEvent(id, 'escalated_further', { actor, fromStatus: 'escalated', toStatus: 'escalated', version: a.version, meta: { reason: why } })
    await notifyReview(id, 'esc' + await countEvents(id, ['escalated', 'escalated_further']), { reason: why })
    return a
  }
  const extra = { escalationRequired: true, productMatches: [], approvedVersion: null, approvedBy: null, approvedAt: null }
  // An escalated case must not carry product suggestions in the text the customer would eventually get.
  if (hasProductText(a.customerText)) Object.assign(extra, { customerText: a.customerText.replace(PRODUCT_BLOCK, ''), version: a.version + 1 })
  const out = await moveStatus(a, 'escalated', actor, 'escalated', extra, { reason: why })
  await notifyReview(id, 'esc' + await countEvents(id, ['escalated', 'escalated_further']), { reason: why })
  return out
}

/** needs_information / escalated -> pending_review. Escalated returns require a documented reason. */
async function returnToReview(id, actor, note) {
  const a = await load(id)
  if (a.status === 'escalated' && !String(note || '').trim()) throw new AssessmentError('A reason is required to return an escalated case to review')
  const out = await moveStatus(a, 'pending_review', actor, 'returned_to_review', {}, { note: String(note || '').slice(0, 500) })
  return out // returning findings only hands the case to Super Admin: it neither approves nor sends anything
}

/** Internal clinical review note: attributed, append-only (audit event), never customer-facing, never changes status/version. */
async function addClinicalNote(id, actor, note) {
  const text = String(note || '').trim()
  if (!text) throw new AssessmentError('A note is required')
  const a = await load(id)
  if (!ACTIVE.includes(a.status)) throw new AssessmentError(`A ${a.status} assessment cannot take new notes`, 409)
  await logEvent(id, 'clinical_note', { actor, fromStatus: a.status, toStatus: a.status, version: a.version, meta: { note: text.slice(0, 2000) } })
  return load(id)
}

/**
 * Edit text / internal notes. Concern changes go through skinConcernService (routes).
 * Editing an approved assessment re-opens it: the approval no longer applies.
 */
async function editAssessment(id, actor, { customerText, adminNotes }) {
  const a = await load(id)
  if (!EDITABLE.includes(a.status)) throw new AssessmentError(`A ${a.status} assessment cannot be edited`, 409)
  const data = {}
  if (typeof adminNotes === 'string') data.adminNotes = adminNotes.slice(0, 4000)
  const textChanged = typeof customerText === 'string' && customerText.trim() && customerText !== a.customerText
  if (typeof customerText === 'string' && !customerText.trim()) throw new AssessmentError('customerText cannot be empty')
  if (textChanged) {
    data.customerText = customerText.slice(0, 12000)
    data.version = a.version + 1
  }
  if (!Object.keys(data).length) return a
  if (a.status === 'approved') Object.assign(data, { status: 'pending_review', approvedVersion: null, approvedBy: null, approvedAt: null })
  const res = await prisma.skinAssessment.updateMany({ where: { id, status: a.status, version: a.version }, data })
  if (res.count !== 1) throw new AssessmentError('Assessment was changed by another request; reload and retry', 409)
  await logEvent(id, 'edited', {
    actor, fromStatus: a.status, toStatus: data.status || a.status, version: data.version || a.version,
    meta: { textChanged: !!textChanged, notesChanged: 'adminNotes' in data }, // contents deliberately not logged
  })
  return load(id)
}

// ── Delivery ──────────────────────────────────────────────────────────────────

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function chunk(text, size = 3800) {
  const parts = []
  let rest = text
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size / 2) cut = size
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest) parts.push(rest)
  return parts
}

function pickChannel(lead, requested) {
  const ok = { telegram: !!lead.telegramChatId, email: !!lead.email, whatsapp: !!lead.phone }
  if (requested) {
    if (!ok[requested]) throw new AssessmentError(`Lead has no ${requested} contact on file`)
    return requested
  }
  const c = ['telegram', 'email', 'whatsapp'].find((k) => ok[k])
  if (!c) throw new AssessmentError('Lead has no deliverable contact (Telegram, email or phone)')
  return c
}

/** Returns { ok, error } — never throws. */
async function deliver(lead, channel, text, subject, markup) {
  try {
    if (channel === 'telegram') {
      const parts = chunk(text)
      for (const [i, part] of parts.entries()) {
        const r = await sendTelegramToUser(lead.telegramChatId, escapeHtml(part), undefined, i === parts.length - 1 && markup ? { reply_markup: markup } : undefined)
        if (!r || r.skipped || r.success === false) return { ok: false, error: r?.skipped ? 'telegram_not_configured' : 'telegram_send_failed' }
      }
      return { ok: true }
    }
    if (channel === 'email') {
      const r = await sendEmail({ to: lead.email, subject, text })
      return r?.success ? { ok: true } : { ok: false, error: r?.skipped ? 'email_not_configured' : 'email_send_failed' }
    }
    const r = await sendWhatsAppText({ to: lead.phone, body: text })
    return r?.success ? { ok: true } : { ok: false, error: 'whatsapp_send_failed' }
  } catch (err) {
    return { ok: false, error: 'delivery_exception' }
  }
}

/** Creates the delivery claim. The unique idempotencyKey makes concurrent/duplicate sends impossible. */
async function claimDelivery(data) {
  try {
    return await prisma.skinAssessmentDelivery.create({ data: { ...data, status: 'pending' } })
  } catch (err) {
    if (err?.code !== 'P2002') throw err
    // A previous attempt exists: only a FAILED one may be retried, atomically.
    const prev = await prisma.skinAssessmentDelivery.findUnique({ where: { idempotencyKey: data.idempotencyKey } })
    const res = await prisma.skinAssessmentDelivery.updateMany({ where: { id: prev.id, status: 'failed' }, data: { status: 'pending', error: null } })
    if (res.count !== 1) throw new AssessmentError('This message has already been sent (or is being sent)', 409)
    return { ...prev, status: 'pending' }
  }
}

async function finishDelivery(delivery, result) {
  return prisma.skinAssessmentDelivery.update({
    where: { id: delivery.id },
    data: result.ok ? { status: 'sent', sentAt: new Date(), error: null } : { status: 'failed', error: result.error },
  })
}

// Post-diagnosis actions; handled in telegramController.handleDiagnosisCallback (callback_data = dx:<p|c|a>:<leadId>, <=64 bytes).
const DX_KEYBOARD = (leadId) => ({ inline_keyboard: [
  [{ text: '🧴 Request Products', callback_data: `dx:p:${leadId}` }],
  [{ text: '👩‍⚕️ Consultation Offer', callback_data: `dx:c:${leadId}` }],
  [{ text: '🎓 Academy Offer', callback_data: `dx:a:${leadId}` }],
] })

/** The ONLY path that sends an assessment: explicit, approved, at the approved version, once. */
async function sendAssessment(id, actor, { channel } = {}) {
  const a = await load(id)
  if (a.status !== 'approved') throw new AssessmentError(`Only an approved assessment can be sent (status: ${a.status})`, 409)
  if (a.approvedVersion !== a.version) throw new AssessmentError('The approved version is out of date; re-approve before sending', 409)
  assertNoProducts(a)
  const lead = await prisma.lead.findUnique({ where: { id: a.leadId } })
  const ch = pickChannel(lead, channel)

  const delivery = await claimDelivery({
    assessmentId: id, kind: 'report', version: a.version, channel: ch, sentBy: actor,
    idempotencyKey: `report:${id}:v${a.version}`,
  })
  // "Dermatologist-reviewed" is stated only when a clinical reviewer actually worked this case (added at send time; approved text untouched).
  const reviewed = (await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: id } }))
    .some((e) => ['clinical_note', 'returned_to_review'].includes(e.action) && /:clinical_reviewer$/.test(e.actor || ''))
  const text = reviewed ? `Dermatologist-reviewed assessment (reviewed by MICAHSKIN's consulting dermatologist)\n\n${a.customerText}` : a.customerText
  const result = await deliver(lead, ch, text, 'Your MICAHSKIN skin assessment', ch === 'telegram' ? DX_KEYBOARD(lead.id) : undefined)
  await finishDelivery(delivery, result)
  if (!result.ok) {
    await logEvent(id, 'send_failed', { actor, fromStatus: a.status, toStatus: a.status, version: a.version, meta: { channel: ch, error: result.error } })
    throw new AssessmentError(`Delivery failed (${result.error}). The assessment remains approved and can be retried.`, 502)
  }
  const updated = await moveStatus(a, 'sent', actor, 'sent', { sentAt: new Date() }, { channel: ch })
  await markLeadAssessmentDelivered(lead)
  return { assessment: updated, delivery: { channel: ch, version: a.version } }
}

/** Sends ONLY the admin-written information request; the assessment itself is never sent. */
async function requestInformation(id, actor, message, { channel } = {}) {
  const text = String(message || '').trim()
  if (!text) throw new AssessmentError('An information-request message is required')
  if (text.length > 2000) throw new AssessmentError('Message too long (max 2000 characters)')
  const a = await load(id)
  if (!['pending_review', 'needs_information', 'escalated'].includes(a.status)) {
    throw new AssessmentError(`Cannot request information while status is ${a.status}`, 409)
  }
  const lead = await prisma.lead.findUnique({ where: { id: a.leadId } })
  const ch = pickChannel(lead, channel)
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
  const delivery = await claimDelivery({
    assessmentId: id, kind: 'info_request', version: a.version, channel: ch, sentBy: actor, message: text,
    idempotencyKey: `info:${id}:v${a.version}:${hash}`,
  })
  const result = await deliver(lead, ch, text, 'A question about your MICAHSKIN assessment')
  await finishDelivery(delivery, result)
  if (!result.ok) {
    await logEvent(id, 'info_request_failed', { actor, version: a.version, meta: { channel: ch, error: result.error } })
    throw new AssessmentError(`Delivery failed (${result.error}).`, 502)
  }
  if (a.status === 'needs_information' || a.status === 'escalated') { // an escalated case stays escalated (and in the reviewer queue)
    await logEvent(id, 'info_requested', { actor, fromStatus: a.status, toStatus: a.status, version: a.version, meta: { channel: ch } })
    return load(id)
  }
  return moveStatus(a, 'needs_information', actor, 'info_requested', {}, { channel: ch })
}

// ── Super Admin review alert + approval-gated scheduled delivery ─────────────

// Admin alert channels. Only Telegram exists today; a WhatsApp admin channel can be added here later
// without touching the review workflow. A failed alert never changes assessment status (it is NOT approval).
const ADMIN_CHANNELS = { telegram: (text) => sendTelegramMessage(text) }
const NOTIFY_KIND = 'review_notification'
const NOTIFY_MAX_FAILURES = 5
const AWAITING_REVIEW = ['pending_review', 'escalated']

const reviewLink = (param, id) => {
  const base = (process.env.FRONTEND_URL || '').replace(/\/+$/, '')
  return base ? `${base}/admin?${param}=${encodeURIComponent(id)}` : null
}

/**
 * Short alert: identifiers, concern summary and (for escalations) the reason. The assessment text never goes to Telegram.
 * Escalations link straight to the assessment in Skin Reviews; other alerts link to the lead in the CRM.
 */
function buildReviewAlert(a, lead, { tag = 'new', reason = null } = {}) {
  const r = a.report || {}
  const names = [r.primaryConcern?.name, ...(r.secondaryConcerns || []).map((c) => c.name)].filter(Boolean)
  const flags = (a.safetyFlags || []).map((f) => String(f).replace(/_/g, ' ')).join(', ')
  const escalated = a.status === 'escalated'
  const link = escalated ? reviewLink('assessment', a.id) : reviewLink('lead', a.leadId)
  const lines = [
    escalated ? '🚨 <b>Escalated — review required</b>'
      : '📝 <b>Diagnosis awaiting Super Admin approval</b>',
    '',
    `<b>Lead:</b> ${escapeHtml(lead?.fullName || '—')}`,
    `<b>Lead ID:</b> <code>${escapeHtml(a.leadId)}</code>`,
    `<b>Concerns:</b> ${escapeHtml(names.length ? names.join(', ') : 'not specified')}`,
    `<b>Version:</b> ${a.version}`,
  ]
  if (escalated) {
    lines.push(`<b>Escalation reason:</b> ${escapeHtml((reason || flags || 'warning signs found').slice(0, 200))}`)
    if (flags && reason) lines.push(`<b>Flags:</b> ${escapeHtml(flags.slice(0, 200))}`)
  }
  lines.push('Nothing has been sent to the customer.')
  lines.push(link ? `<b>Review:</b> ${escapeHtml(link)}` : 'Open the case in the MICAHSKIN CRM to review.')
  return lines.join('\n')
}

/** Alerts the reviewer once per (assessment, version, tag). Never throws and never approves or clears anything. */
async function notifyReview(id, tag = 'new', { reason = null } = {}) {
  try {
    const a = await load(id)
    if (!AWAITING_REVIEW.includes(a.status)) return { status: 'not_applicable' }
    const lead = await prisma.lead.findUnique({ where: { id: a.leadId }, select: { id: true, fullName: true } })
    let delivery
    try {
      delivery = await claimDelivery({ assessmentId: id, kind: NOTIFY_KIND, version: a.version, channel: 'telegram', sentBy: 'system', idempotencyKey: `review_notify:${id}:v${a.version}:${tag}` })
    } catch (err) {
      if (err instanceof AssessmentError) return { status: 'duplicate' }
      throw err
    }
    let result
    try {
      const why = reason || (await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: id } })).filter((e) => ['escalated', 'escalated_further'].includes(e.action) && e.meta?.reason).sort(newestFirst)[0]?.meta?.reason || null
      const r = await ADMIN_CHANNELS.telegram(buildReviewAlert(a, lead, { tag, reason: why }))
      result = r?.success ? { ok: true } : { ok: false, error: r?.skipped ? 'telegram_not_configured' : 'telegram_send_failed' }
    } catch {
      result = { ok: false, error: 'notification_exception' }
    }
    await finishDelivery(delivery, result)
    await logEvent(id, result.ok ? 'review_notified' : 'review_notification_failed', { version: a.version, meta: { tag, ...(result.ok ? {} : { error: result.error }) } })
    return { status: result.ok ? 'sent' : 'failed', ...(result.ok ? {} : { error: result.error }) }
  } catch (err) {
    console.error('[SkinAssessment] review notification error:', String(err.message).slice(0, 120))
    return { status: 'error' }
  }
}

/** Retries a FAILED (or never attempted) alert for the current version. A sent alert is never repeated. */
async function retryReviewNotification(id) {
  const a = await load(id)
  if (!AWAITING_REVIEW.includes(a.status)) throw new AssessmentError(`Nothing awaiting review (status: ${a.status})`, 409)
  const rows = (await prisma.skinAssessmentDelivery.findMany({ where: { assessmentId: id, kind: NOTIFY_KIND, version: a.version } })).sort(newestFirst)
  const latest = rows[0]
  if (latest && latest.status !== 'failed') return { status: latest.status === 'sent' ? 'already_sent' : 'in_progress' }
  return notifyReview(id, latest ? latest.idempotencyKey.split(':').slice(3).join(':') : 'new')
}

/** Scheduler step: alert any awaiting assessment that has no alert yet, and retry failed ones (capped). */
async function sweepReviewNotifications() {
  const open = await prisma.skinAssessment.findMany({ where: { status: { in: AWAITING_REVIEW } } })
  let attempted = 0
  for (const a of open) {
    try {
      const failures = await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: a.id, action: 'review_notification_failed', version: a.version } })
      if (failures.length >= NOTIFY_MAX_FAILURES) continue
      const r = await retryReviewNotification(a.id)
      if (r.status === 'sent' || r.status === 'failed') attempted++
    } catch (err) {
      console.warn('[SkinAssessment] review notification sweep:', String(err.message).slice(0, 120))
    }
  }
  return attempted
}

/**
 * Scheduler step: delivers APPROVED assessments once the lead's existing schedule (diagnosisSendAfter) allows.
 * Only status=approved at the approved version qualifies; escalation-flagged cases are never auto-delivered
 * (they need an explicit send). One attempt per version: a failure waits for a manual retry, and the unique
 * idempotency key in sendAssessment makes overlapping scheduler runs harmless.
 */
async function processApprovedDeliveries(now = new Date()) {
  const approved = await prisma.skinAssessment.findMany({ where: { status: 'approved', escalationRequired: false } })
  let sent = 0
  for (const a of approved) {
    if (a.approvedVersion !== a.version) continue
    try {
      const lead = await prisma.lead.findUnique({ where: { id: a.leadId } })
      if (!lead || lead.status === 'closed' || !lead.telegramChatId) continue // other channels: explicit send only
      if (lead.diagnosisSendAfter && new Date(lead.diagnosisSendAfter) > now) continue
      const prior = await prisma.skinAssessmentDelivery.findMany({ where: { assessmentId: a.id, kind: 'report', version: a.version } })
      if (prior.length) continue
      await sendAssessment(a.id, 'system:scheduler', { channel: 'telegram' })
      sent++
    } catch (err) {
      console.warn('[SkinAssessment] scheduled delivery skipped:', String(err.message).slice(0, 120))
    }
  }
  return sent
}

// ── Reads (admin only) ────────────────────────────────────────────────────────

async function listAssessments({ status, leadId, take = 50, skip = 0 } = {}) {
  return prisma.skinAssessment.findMany({
    where: { ...(status ? { status } : {}), ...(leadId ? { leadId: String(leadId) } : {}) },
    orderBy: { createdAt: 'desc' }, take: Math.min(Number(take) || 50, 200), skip: Number(skip) || 0,
    include: { lead: { select: { id: true, fullName: true, telegramChatId: true } } },
  })
}

/** Full reviewer view. Skin image rows exclude fileUrl/telegramFileId (served via the auth proxy only). */
async function getReviewDetail(id) {
  const a = await prisma.skinAssessment.findUnique({
    where: { id },
    include: { events: { orderBy: { createdAt: 'asc' } }, deliveries: { orderBy: { createdAt: 'asc' } } },
  })
  if (!a) throw new AssessmentError('Assessment not found', 404)
  const [lead, consultation, concernRows, images] = await Promise.all([
    prisma.lead.findUnique({ where: { id: a.leadId }, select: { id: true, fullName: true, message: true, skinConcern: true, telegramSkinType: true, telegramSensitivity: true, telegramChatId: true, email: true, phone: true, imageUploadStatus: true, imageUploadCount: true } }),
    a.consultationId ? prisma.deepConsultation.findUnique({ where: { id: a.consultationId } }) : null,
    concernSvc.getLeadConcerns(a.leadId, { includeRemoved: true }),
    prisma.leadSkinImage.findMany({ where: { leadId: a.leadId }, select: { id: true, mimeType: true, uploadedAt: true, status: true, analysisStatus: true, analysis: true, analyzedAt: true, analysisModel: true } }),
  ])
  return {
    assessment: a,
    lead,
    consultation: consultation && { id: consultation.id, status: consultation.status, answers: consultation.answers, completedAt: consultation.completedAt },
    concerns: concernRows.map((r) => ({
      id: r.id, slug: r.concern.slug, name: r.concern.name, category: r.concern.category?.name, concernType: r.concern.concernType,
      source: r.source, isPrimary: r.isPrimary, confidence: r.confidence, note: r.note, removedAt: r.removedAt,
    })),
    images,
    notices: { approvalMeaning: 'Admin approval confirms the cosmetic report is ready to send. It is NOT a clinician diagnosis.' },
  }
}

module.exports = {
  AssessmentError, STATUSES, TRANSITIONS, DISCLAIMER,
  buildReport, findMissingInfo, createFromConsultation, createFromLeadIntake, ensureAssessment, incorporateInformation, getAssessment: load, markLeadAssessmentDelivered,
  approve, reject, escalate, returnToReview, editAssessment, sendAssessment, requestInformation,
  listAssessments, getReviewDetail, chunk,
  addClinicalNote, notifyReview, retryReviewNotification, sweepReviewNotifications, processApprovedDeliveries,
}
