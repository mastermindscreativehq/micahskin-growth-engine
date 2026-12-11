'use strict'

const { Router } = require('express')
const requireAuth = require('../middleware/requireAuth')
const concernSvc = require('../services/skinConcernService')
const assessSvc = require('../services/skinAssessmentService')
const analytics = require('../services/skinConcernAnalyticsService')
const adminAuth = require('../services/adminAuthService')
const vision = require('../services/visionAnalysisService')
const reconcileSvc = require('../services/skinCensusReconcileService')

// Public: the active taxonomy for intake forms. Nothing else is public.
const publicRouter = Router()
publicRouter.get('/', async (req, res) => {
  try {
    res.json({ success: true, data: await concernSvc.listTaxonomy() })
  } catch (err) {
    console.error('[SkinConcerns] taxonomy failed:', err.message)
    res.status(500).json({ success: false, message: 'Could not load skin concerns' })
  }
})

// Admin: everything else. A signed-in admin is required and every route states the permission it needs
// (see adminAuthService.PERMISSIONS). The acting admin is recorded as admin:<id>:<role>.
const adminRouter = Router()
adminRouter.use(requireAuth.anyRole) // baseline: nothing here is reachable without a signed-in admin
const needs = (perm) => requireAuth.permission(perm)
const actorOf = adminAuth.actorOf

const wrap = (fn) => async (req, res) => {
  try {
    const data = await fn(req, res)
    if (data !== undefined) res.json({ success: true, data })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message })
    console.error('[SkinConcerns] unexpected error:', err.message) // message only: no consultation data
    res.status(500).json({ success: false, message: 'Unexpected error' })
  }
}

// ── Analytics (distinct leads) ───────────────────────────────────────────────
adminRouter.get('/analytics', needs('skin:analytics'), wrap((req) => analytics.getAnalytics(req.query)))
adminRouter.get('/leads', needs('skin:analytics'), wrap((req) => analytics.listLeads(req.query, { page: req.query.page, pageSize: req.query.pageSize })))
adminRouter.get('/trends', needs('skin:analytics'), wrap((req) => analytics.getTrends(req.query, req.query.granularity || 'month')))
adminRouter.get('/leads/:leadId/census', needs('skin:analytics'), wrap((req) => analytics.getLeadCensus(req.params.leadId)))
// Historical reconciliation. Preview (no writes) unless the body says apply:true. Super Admin only; applying is audited.
adminRouter.post('/census/reconcile', needs('skin:reconcile'), wrap(async (req) => {
  const apply = req.body?.apply === true
  const result = await reconcileSvc.reconcile({ dryRun: !apply, actor: actorOf(req) })
  if (apply) await adminAuth.audit(req, 'skin_census_reconcile_applied', { meta: { assignmentsCreated: result.assignmentsCreated, leadsScanned: result.leadsScanned } })
  return result
}))
adminRouter.get('/export.csv', needs('skin:analytics'), async (req, res) => {
  try {
    const csv = await analytics.exportCsv(req.query)
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="skin-concern-leads.csv"' })
    res.send(csv)
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Export failed' })
  }
})

// ── Lead concerns (admin_confirmed source) ───────────────────────────────────
adminRouter.get('/leads/:leadId/concerns', needs('skin:view'), wrap(async (req) =>
  (await concernSvc.getLeadConcerns(req.params.leadId, { includeRemoved: true })).map((r) => ({
    id: r.id, slug: r.concern.slug, name: r.concern.name, source: r.source, isPrimary: r.isPrimary,
    confidence: r.confidence, note: r.note, removedAt: r.removedAt,
  }))))
adminRouter.post('/leads/:leadId/concerns', needs('skin:edit'), wrap(async (req) => {
  const { slug, primary } = req.body || {}
  await concernSvc.addConcern(req.params.leadId, String(slug || ''), { source: 'admin_confirmed', primary: !!primary })
  await adminAuth.audit(req, 'skin_concern_added', { targetType: 'lead', targetId: req.params.leadId, meta: { slug: String(slug || ''), primary: !!primary } })
  return concernSvc.summarizeConcerns(await concernSvc.getLeadConcerns(req.params.leadId))
}))
adminRouter.put('/leads/:leadId/concerns/primary', needs('skin:edit'), wrap(async (req) => {
  await concernSvc.setPrimary(req.params.leadId, String(req.body?.slug || ''), { source: 'admin_confirmed' })
  await adminAuth.audit(req, 'skin_primary_set', { targetType: 'lead', targetId: req.params.leadId, meta: { slug: String(req.body?.slug || '') } })
  return concernSvc.summarizeConcerns(await concernSvc.getLeadConcerns(req.params.leadId))
}))
adminRouter.delete('/leads/:leadId/concerns/:slug', needs('skin:edit'), wrap(async (req) => {
  await concernSvc.removeConcern(req.params.leadId, req.params.slug, { actor: actorOf(req) })
  await adminAuth.audit(req, 'skin_concern_removed', { targetType: 'lead', targetId: req.params.leadId, meta: { slug: req.params.slug } })
  return concernSvc.summarizeConcerns(await concernSvc.getLeadConcerns(req.params.leadId))
}))

// ── Assessment review queue ──────────────────────────────────────────────────
// Approving a case that carries an escalation is a clinical decision: only roles that may clear escalations.
const assertCanApprove = async (req) => {
  const a = await assessSvc.getAssessment(req.params.id)
  if (a.escalationRequired && !adminAuth.can(req.admin.role, 'skin:clear_escalation')) {
    const e = new Error('Only a Clinical Reviewer or Super Admin can approve a case with medical escalation flags')
    e.status = 403
    throw e
  }
}
adminRouter.get('/assessments', needs('skin:view'), wrap((req) => assessSvc.listAssessments({ status: req.query.status, leadId: req.query.leadId, take: req.query.take, skip: req.query.skip })))
adminRouter.get('/assessments/:id', needs('skin:view'), wrap((req) => assessSvc.getReviewDetail(req.params.id)))
adminRouter.patch('/assessments/:id', needs('skin:edit_assessment'), wrap((req) => assessSvc.editAssessment(req.params.id, actorOf(req), req.body || {})))
adminRouter.post('/assessments/:id/approve', needs('skin:approve'), wrap(async (req) => { await assertCanApprove(req); return assessSvc.approve(req.params.id, actorOf(req)) }))
adminRouter.post('/assessments/:id/reject', needs('skin:reject'), wrap((req) => assessSvc.reject(req.params.id, actorOf(req), req.body?.reason)))
adminRouter.post('/assessments/:id/escalate', needs('skin:escalate'), wrap((req) => assessSvc.escalate(req.params.id, actorOf(req), req.body?.reason)))
adminRouter.post('/assessments/:id/return-to-review', needs('skin:edit'), wrap(async (req) => {
  const a = await assessSvc.getAssessment(req.params.id)
  if (a.status === 'escalated' && !adminAuth.can(req.admin.role, 'skin:clear_escalation')) {
    const e = new Error('Only a Clinical Reviewer or Super Admin can clear an escalation')
    e.status = 403
    throw e
  }
  return assessSvc.returnToReview(req.params.id, actorOf(req), req.body?.note)
}))
// Retry the admin Telegram review alert (never approves anything).
adminRouter.post('/assessments/:id/clinical-note', needs('skin:clinical_notes'), wrap((req) => assessSvc.addClinicalNote(req.params.id, actorOf(req), req.body?.note)))
adminRouter.post('/assessments/:id/notify-review', needs('skin:clinical_notes'), wrap((req) => assessSvc.retryReviewNotification(req.params.id)))
adminRouter.post('/assessments/:id/request-info', needs('skin:request_info'), wrap((req) => assessSvc.requestInformation(req.params.id, actorOf(req), req.body?.message, { channel: req.body?.channel })))
adminRouter.post('/assessments/:id/send', needs('skin:send'), wrap((req) => assessSvc.sendAssessment(req.params.id, actorOf(req), { channel: req.body?.channel })))
adminRouter.post('/assessments/:id/analyze-images', needs('skin:analyze_images'), wrap(async (req) => {
  const a = await assessSvc.getAssessment(req.params.id)
  const result = await vision.analyzeLeadImages(a.leadId, { force: !!req.body?.force })
  await adminAuth.audit(req, 'image_analysis_run', { targetType: 'assessment', targetId: a.id, meta: { analysed: result.analysed, failed: result.failed, riskFlags: result.riskFlags } })
  const updated = await assessSvc.incorporateInformation(a.id, actorOf(req), {
    source: 'image_analysis', refId: 'images:' + result.imageIds.join(','),
    observations: result.observations, newFlags: result.riskFlags.map((f) => 'image:' + f), imageQuality: result.imageQuality,
    escalate: result.riskFlags.length > 0, // photo warning signs must escalate, never sit in ordinary review
  })
  return { assessment: updated, analysis: { analysed: result.analysed, failed: result.failed, skipped: result.skipped, enabled: result.enabled } }
}))

module.exports = { publicRouter, adminRouter }
