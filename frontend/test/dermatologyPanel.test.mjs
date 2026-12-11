// Dermatology Intelligence frontend checks. Same harness as skinImagesPanel.test.mjs:
// real modules via Vite's SSR loader; effects do not run, so this covers markup and the
// API client (URLs, methods, credentials, filter forwarding), not interactive behaviour.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(frontendDir, 'package.json'))

let vite, api, panel, render, React

before(async () => {
  const { createServer } = await import('vite')
  vite = await createServer({
    root: frontendDir, configFile: path.join(frontendDir, 'vite.config.js'),
    server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  api = await vite.ssrLoadModule('/src/api/index.js')
  panel = await vite.ssrLoadModule('/src/components/DermatologyPanel.jsx')
  render = require('react-dom/server').renderToStaticMarkup
  React = require('react')
})
after(async () => { if (vite) await vite.close() })

function stubFetch(body = { success: true, data: [] }, status = 200) {
  const calls = []
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    return { ok: status < 400, status, json: async () => body, blob: async () => new Blob(['x']) }
  }
  return calls
}

test('analytics section renders every required filter and the export control', () => {
  const html = render(React.createElement(panel.SkinConcernAnalyticsSection))
  for (const label of ['From date', 'To date', 'Category', 'Concern', 'Primary concern', 'Secondary concern', 'Review status', 'Channel', 'Skin type', 'Lead source', 'Information source', 'Verification status']) {
    assert.ok(html.includes(`aria-label="${label}"`), label)
  }
  assert.ok(html.includes('Export CSV'))
  assert.ok(html.includes('Clear filters'))
})

test('review queue renders every workflow status tab', () => {
  const html = render(React.createElement(panel.SkinReviewQueue))
  for (const s of ['pending review', 'needs information', 'escalated', 'approved', 'sent', 'rejected']) assert.ok(html.includes(s), s)
})

test('admin calls use the session cookie, forward all filters, and hit the admin-only API', async () => {
  const calls = stubFetch()
  await api.fetchSkinAnalytics({ category: 'pigmentation', concern: 'acne', status: 'sent', from: '2024-01-01', empty: '' })
  const u = new URL(calls[0].url, 'http://x')
  assert.equal(u.pathname, '/api/admin/skin/analytics')
  assert.equal(u.searchParams.get('category'), 'pigmentation')
  assert.equal(u.searchParams.get('status'), 'sent')
  assert.equal(u.searchParams.has('empty'), false)
  assert.equal(calls[0].opts.credentials, 'include')
})

test('review actions are explicit POSTs; send/approve are separate endpoints', async () => {
  const calls = stubFetch()
  await api.skinAssessmentAction('a1', 'approve')
  await api.skinAssessmentAction('a1', 'send', { channel: 'telegram' })
  assert.ok(calls[0].url.endsWith('/api/admin/skin/assessments/a1/approve') && calls[0].opts.method === 'POST')
  assert.ok(calls[1].url.endsWith('/api/admin/skin/assessments/a1/send') && JSON.parse(calls[1].opts.body).channel === 'telegram')
  assert.notEqual(calls[0].url, calls[1].url)
})

test('lead concern API supports add (with primary), change primary, and remove', async () => {
  const calls = stubFetch()
  await api.addLeadSkinConcern('l1', 'acne', true)
  await api.setLeadPrimaryConcern('l1', 'dryness')
  await api.removeLeadSkinConcern('l1', 'acne')
  assert.deepEqual(calls.map((c) => c.opts.method), ['POST', 'PUT', 'DELETE'])
  assert.deepEqual(JSON.parse(calls[0].opts.body), { slug: 'acne', primary: true })
  assert.ok(calls[1].url.endsWith('/leads/l1/concerns/primary'))
})

test('the public taxonomy call needs no credentials; intake form submits multi-concern fields', async () => {
  const calls = stubFetch({ success: true, data: [] })
  await api.fetchSkinConcernTaxonomy()
  assert.ok(calls[0].url.endsWith('/api/skin-concerns'))
  assert.equal(calls[0].opts.credentials, undefined)
  const { default: SkincareForm } = await vite.ssrLoadModule('/src/components/SkincareForm.jsx')
  const html = render(React.createElement(SkincareForm, { onSuccess() {}, onBack() {} }))
  assert.ok(html.includes('Main Skin Concern'))
  assert.ok(html.includes('Other / not sure'))
})

// ── Review drawer: role gating and the critical interactions ─────────────────

const ALL = ['skin:view', 'skin:edit', 'skin:edit_assessment', 'skin:approve', 'skin:reject', 'skin:escalate', 'skin:request_info', 'skin:clear_escalation', 'skin:clinical_notes', 'skin:send', 'skin:analyze_images']
// Mirrors backend PERMISSIONS: edit_assessment + approve are Super Admin only.
const NOT_SUPER = ['skin:edit_assessment', 'skin:approve']
const SUPER = ALL
const SKINCARE = ALL.filter((p) => p !== 'skin:clear_escalation' && p !== 'skin:clinical_notes' && !NOT_SUPER.includes(p))
const CLINICAL = ALL.filter((p) => p !== 'skin:send' && !NOT_SUPER.includes(p))
const assessment = (o = {}) => ({
  id: 'a1', leadId: 'l1', status: 'pending_review', version: 2, channel: 'telegram', escalationRequired: false, safetyFlags: [],
  customerText: 'report', adminNotes: '', productMatches: [], report: { uncertainty: [], missingInfo: [] },
  events: [{ id: 'e1', createdAt: '2025-01-01T00:00:00Z', action: 'approved', fromStatus: 'pending_review', toStatus: 'approved', version: 2, actor: 'admin:u1:clinical_reviewer' }],
  deliveries: [], ...o,
})
const detail = (a, extra = {}) => ({
  assessment: a, lead: { fullName: 'Ada' }, concerns: [], consultation: null, notices: { approvalMeaning: 'Approval is not a diagnosis.' },
  images: [{ id: 'i1', analysisStatus: 'done', analysis: { riskFlags: ['non_healing_sore'], observations: [], imageQuality: { usable: true, issues: [] } } }],
  actorNames: { u1: 'Dr Ada' }, ...extra,
})
const noop = () => {}
const view = (a, permissions, extra) => render(React.createElement(panel.ReviewDrawerView, {
  d: detail(a, extra), permissions, taxonomy: [], text: a.customerText, setText: noop, notes: '', setNotes: noop, message: '', setMessage: noop,
  reason: '', setReason: noop, channel: '', setChannel: noop, busy: false, err: null, onClose: noop, onAction: noop, onSave: noop, onAnalyze: noop, onConcernsChanged: noop,
}))

test('availableActions: the lifecycle buttons per status and role', () => {
  const A = panel.availableActions
  const pend = assessment()
  assert.deepEqual(Object.entries(A(pend, SUPER)).filter(([, v]) => v).map(([k]) => k).sort(), ['analyzeImages', 'approve', 'clinicalNote', 'edit', 'escalate', 'notify', 'reject', 'requestInfo'])
  assert.deepEqual(Object.entries(A(pend, SKINCARE)).filter(([, v]) => v).map(([k]) => k).sort(), ['analyzeImages', 'escalate', 'reject', 'requestInfo'], 'skincare admin cannot edit or approve')
  assert.equal(A(pend, CLINICAL).approve, false)
  assert.equal(A(pend, CLINICAL).edit, false)
  assert.equal(A(pend, SKINCARE).send, false)
  assert.equal(A(assessment({ status: 'approved' }), SKINCARE).send, true)
  assert.equal(A(assessment({ status: 'approved' }), CLINICAL).send, false)
  assert.equal(A(assessment({ status: 'approved' }), SKINCARE).escalate, true, 'an approved report can still be escalated or rejected')
  assert.equal(A(assessment({ status: 'approved' }), SKINCARE).reject, true)
  const esc = assessment({ status: 'escalated', escalationRequired: true })
  assert.equal(A(esc, SKINCARE).returnToReview, false, 'skincare admin cannot clear an escalation')
  assert.equal(A(esc, CLINICAL).returnToReview, true)
  assert.equal(A(esc, CLINICAL).approve, false, 'escalated cases are never approved directly')
  assert.equal(A(esc, SUPER).approve, false)
  assert.equal(A(assessment({ escalationRequired: true }), SKINCARE).approve, false, 'flagged cases need clinical clearance')
  assert.equal(A(assessment({ escalationRequired: true }), CLINICAL).approve, false, 'clinical reviewer clears, the Super Admin approves')
  assert.equal(A(assessment({ escalationRequired: true }), SUPER).approve, true)
  for (const done of ['sent', 'rejected']) assert.ok(Object.values(A(assessment({ status: done }), ALL)).every((v) => !v), done)
  assert.ok(Object.values(A(pend, [])).every((v) => !v), 'no permissions, no actions')
})

test('drawer renders only the controls the role may use, plus supplements, photo flags and named actors', () => {
  const sup = assessment({ report: { uncertainty: [], missingInfo: [], supplements: [{ source: 'consultation', at: '2025-01-02T00:00:00Z', newConcerns: ['acne'], addedFlags: [], observations: [] }], aiObservedFeatures: [{ area: 'cheek', description: 'Dry patches' }] } })
  const skincare = view(sup, SUPER)
  assert.ok(skincare.includes('Approve Diagnosis') && skincare.includes('Save changes') && skincare.includes('Reject Diagnosis') && skincare.includes('Escalate for clinical review') && skincare.includes('Request More Information') && skincare.includes('Analyse photos with AI'))
  const noApprove = view(sup, SKINCARE)
  assert.ok(!noApprove.includes('Approve Diagnosis') && !noApprove.includes('Save changes') && noApprove.includes('Only the Super Admin can edit and approve'))
  assert.ok(!skincare.includes('Send approved report'))
  assert.ok(skincare.includes('New information since this report was written') && skincare.includes('acne'))
  assert.ok(skincare.includes('Photo risk flags: non healing sore') && skincare.includes('Dry patches'))
  assert.ok(skincare.includes('Dr Ada (clinical reviewer)'), 'history shows who acted and in which role')

  const approved = assessment({ status: 'approved' })
  assert.ok(view(approved, SKINCARE).includes('Send approved report'))
  const noSend = view(approved, CLINICAL)
  assert.ok(!noSend.includes('Send approved report') && noSend.includes('cannot send them to customers'))

  const esc = assessment({ status: 'escalated', escalationRequired: true, safetyFlags: ['non_healing_sore'] })
  const forSkincare = view(esc, SKINCARE)
  assert.ok(forSkincare.includes('Only a Clinical Reviewer or Super Admin can clear this escalation') && !forSkincare.includes('Clear escalation'))
  assert.ok(forSkincare.includes('Reject'))
  const forClinical = view(esc, CLINICAL)
  assert.ok(forClinical.includes('Clear escalation → review') && !forClinical.includes('Approve Diagnosis'))

  const readOnly = view(sup, ['skin:view'])
  assert.ok(readOnly.includes('read only for your role') && !readOnly.includes('Save changes') && !readOnly.includes('Approve Diagnosis'))
})

test('login sends email only when given; admin-user and analyze calls hit the right endpoints', async () => {
  let calls = stubFetch({ success: true })
  await api.loginAdmin('pw')
  await api.loginAdmin('pw', 'a@b.com')
  assert.deepEqual(JSON.parse(calls[0].opts.body), { password: 'pw' })
  assert.deepEqual(JSON.parse(calls[1].opts.body), { email: 'a@b.com', password: 'pw' })
  calls = stubFetch({ success: true, data: [] })
  await api.createAdminUser({ email: 'x@y.com' })
  await api.updateAdminUser('u1', { role: 'clinical_reviewer' })
  await api.analyzeSkinAssessmentImages('a1')
  assert.ok(calls[0].url.endsWith('/api/admin/users') && calls[0].opts.method === 'POST')
  assert.ok(calls[1].url.endsWith('/api/admin/users/u1') && calls[1].opts.method === 'PATCH')
  assert.ok(calls[2].url.endsWith('/api/admin/skin/assessments/a1/analyze-images'))
  assert.equal(calls[2].opts.credentials, 'include')
})

test('admin users panel renders the role choices', async () => {
  const { default: AdminUsersPanel } = await vite.ssrLoadModule('/src/components/AdminUsersPanel.jsx')
  const html = render(React.createElement(AdminUsersPanel))
  for (const r of ['Super Admin', 'Skincare Admin', 'Clinical Reviewer']) assert.ok(html.includes(r), r)
})

test('drawer shows image confidence, uncertainty, risk flags and a clinical-review banner when escalated', () => {
  const images = [{ id: 'i1', analysisStatus: 'done', analysis: {
    riskFlags: ['non_healing_sore'], imageQuality: { usable: true, issues: [] }, uncertainty: 'Low light limits this read.',
    observations: [{ area: 'cheek', description: 'Dark marks visible', confidence: 'medium' }],
  } }]
  const html = view(assessment({ status: 'escalated', escalationRequired: true, safetyFlags: ['non_healing_sore'] }), SKINCARE, { images })
  for (const t of ['Confidence: Medium', 'Uncertainty: Low light limits this read.', 'Risk flags: non healing sore', 'Requires clinical review']) assert.ok(html.includes(t), t)
})

test('census view states the counting rules and never presents a missing concern as absence', () => {
  const data = {
    totalLeads: 10, totalLeadsWithConcerns: 6, leadsWithoutConcerns: 4, totalAssignments: 9, uniquePrimaryConcerns: 2, uniqueSecondaryConcerns: 3,
    review: { pending_review: 1, escalated: 2, approved: 3, sent: 4 }, categories: [], combinations: [{ concerns: [{ name: 'Acne' }, { name: 'Dryness' }], leads: 2 }],
    primaryBreakdown: [], secondaryBreakdown: [], bySource: [{ group: 'TikTok', concerns: [{ slug: 'acne', name: 'Acne', leads: 2 }] }], bySkinType: [],
    incomplete: { noRecordedConcern: 4, onlyGenericOther: 1, noPrimaryConcern: 0, aiSuggestedOnly: 1, noSkinType: 5, needsManualClassification: 5 },
    concerns: [{ slug: 'acne', name: 'Acne', leads: 3, pct: 50, primaryLeads: 2, secondaryLeads: 1 }],
  }
  const html = render(React.createElement(panel.CensusView, { data, trends: { granularity: 'month', series: [{ slug: 'acne', counts: [1, 3] }] }, set: () => {}, filters: {} }))
  for (const t of ['Total CRM leads', 'Leads with a recorded concern', 'Leads with none recorded', 'Concern assignments', 'Pending clinical review', 'Sent reports',
    'counted once in the lead totals', 'missing information', 'Acne + Dryness', 'Needs manual classification', 'TikTok']) assert.ok(html.includes(t), t)
  assert.ok(!/no skin problem\.? Confirmed|healthy/i.test(html))
})

test('lead census view separates customer text, AI, reconciliation provenance and approved products', () => {
  const d = {
    lead: { id: 'l1', sourcePlatform: 'Instagram', skinType: 'oily', telegramSkinType: 'oily', skinConcern: 'acne', message: 'my face breaks out', createdAt: '2024-01-01' },
    concerns: [{ id: 'c1', name: 'Acne', isPrimary: true, verification: 'customer_reported', origin: 'reconciled', originField: 'lead.skinConcern', recordedAt: '2024-01-01' },
      { id: 'c2', name: 'Dryness', isPrimary: false, verification: 'ai_suggested', origin: 'live', confidence: 'low', recordedAt: '2024-02-01' }],
    aiObservations: [{ imageId: 'i', observations: [{ area: 'cheek', description: 'Red bumps', confidence: 'medium' }], riskFlags: [] }],
    consultations: [], assessments: [{ id: 'a', status: 'approved', version: 1, channel: 'telegram', createdAt: '2024-03-01' }], clinicalReview: [],
    approvedProducts: [{ name: 'Gentle Cleanser', brand: 'B' }], timeline: [{ at: '2024-01-01', type: 'lead', text: 'Lead entered the CRM' }],
  }
  const html = render(React.createElement(panel.LeadCensusView, { d, taxonomy: null }))
  for (const t of ['original text, unchanged', 'my face breaks out', 'reconciled from lead.skinConcern', 'AI suggested (unverified)', 'not a diagnosis', 'Timeline']) assert.ok(html.includes(t), t)
  assert.ok(!html.includes('Gentle Cleanser'), 'the dermatology view shows no products')
})

test('census api client forwards filters and uses the right endpoints', async () => {
  const calls = stubFetch({ success: true, data: {} })
  await api.fetchSkinTrends({ concern: 'acne' }, 'week')
  await api.fetchLeadSkinCensus('l 1')
  await api.reconcileSkinCensus(false)
  assert.match(calls[0].url, /\/skin\/trends\?.*concern=acne.*granularity=week/)
  assert.match(calls[1].url, /\/skin\/leads\/l%201\/census$/)
  assert.match(calls[2].url, /\/skin\/census\/reconcile$/)
  assert.equal(calls[2].opts.method, 'POST')
  assert.equal(JSON.parse(calls[2].opts.body).apply, false)
})

test('clinical reviewer sees the clinical controls on an escalated case and no approve/send/edit controls; no product section anywhere', () => {
  const esc = assessment({ status: 'escalated', escalationRequired: true, safetyFlags: ['non_healing_sore'],
    events: [{ id: 'e9', createdAt: '2025-01-01T00:00:00Z', action: 'escalated', fromStatus: 'pending_review', toStatus: 'escalated', version: 2, actor: 'system', meta: { reason: 'Sore not healing for months' } }] })
  const html = view(esc, CLINICAL)
  for (const t of ['Add clinical note', 'Clear escalation → review', 'Escalate further', 'Sore not healing for months', 'does not approve or send anything']) assert.ok(html.includes(t), t)
  for (const t of ['Approve Diagnosis', 'Send approved report', 'Save changes', 'Product matches']) assert.ok(!html.includes(t), t)
  assert.ok(view(assessment(), SUPER).includes('Approve Diagnosis') && !view(assessment(), SUPER).includes('Product matches'))
})
