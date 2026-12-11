'use strict'

// Mandatory review, escalation rules, explicit/idempotent delivery, audit trail, route security.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { setup } = require('./helpers/setup')

const env = setup()
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const express = require('express')
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const deepConsult = require('../src/services/deepConsultService')
const { publicRouter, adminRouter } = require('../src/routes/skinConcerns')

const ADMIN = 'admin:test1'
let server
let base

async function newAssessment(leadId, { urgent = false, extra = {} } = {}) {
  env.prisma.lead.rows.push({ id: leadId, fullName: 'Lead ' + leadId, message: 'dry skin', telegramChatId: '99', email: 'x@example.com', phone: '+2348000000000', telegramSkinType: 'dry', imageUploadStatus: 'pending', imageUploadCount: 0, ...extra })
  const c = await env.prisma.deepConsultation.create({ data: { leadId, status: 'completed', answers: { stage_3: urgent ? 'a sore that will not heal for months and a mole that changed' : 'dry for months' } } })
  await concernSvc.replaceCustomerConcerns(leadId, { slugs: ['dryness'] })
  return assess.createFromConsultation(leadId, c.id)
}
// Customer-facing deliveries / audit rows only: the Super Admin review alert is separate.
const custDeliveries = (id) => env.prisma.skinAssessmentDelivery.rows.filter((x) => x.assessmentId === id && x.kind !== 'review_notification')
const custEvents = (id) => env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === id && !/^review_notif/.test(e.action))
const sentCount = () => env.sent.telegram.length + env.sent.email.length + env.sent.whatsapp.length

before(async () => {
  await concernSvc.syncTaxonomy()
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.session = req.headers['x-test-auth'] ? { authenticated: true } : {}; req.sessionID = 'sess-1'; next() })
  app.use('/api/skin-concerns', publicRouter)
  app.use('/api/admin/skin', adminRouter)
  await new Promise((r) => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('new assessments enter review; nothing is sent automatically', async () => {
  const a = await newAssessment('r1')
  assert.ok(['pending_review', 'escalated'].includes(a.status))
  assert.equal(a.status, 'pending_review')
  assert.equal(sentCount(), 0)
})

test('an unapproved report cannot be sent', async () => {
  const a = env.prisma.skinAssessment.rows.find((x) => x.leadId === 'r1')
  await assert.rejects(() => assess.sendAssessment(a.id, ADMIN), (e) => e.status === 409)
  assert.equal(sentCount(), 0)
})

test('approve -> explicit send delivers once with full audit; duplicate and concurrent sends are blocked', async () => {
  const a = env.prisma.skinAssessment.rows.find((x) => x.leadId === 'r1')
  await assess.approve(a.id, ADMIN)
  assert.equal(sentCount(), 0, 'approval alone must not send')
  const results = await Promise.allSettled([assess.sendAssessment(a.id, ADMIN), assess.sendAssessment(a.id, ADMIN)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one concurrent send wins')
  assert.equal(env.sent.telegram.length, 1)
  assert.equal(env.sent.telegram[0].chatId, '99')
  await assert.rejects(() => assess.sendAssessment(a.id, ADMIN), (e) => e.status === 409) // already sent
  assert.equal(env.sent.telegram.length, 1)

  const done = env.prisma.skinAssessment.rows.find((x) => x.id === a.id)
  assert.equal(done.status, 'sent')
  assert.ok(done.sentAt)
  const [d] = custDeliveries(a.id)
  assert.deepEqual([d.kind, d.channel, d.status, d.version, d.sentBy], ['report', 'telegram', 'sent', 1, ADMIN])
  assert.ok(d.sentAt)
  const actions = custEvents(a.id).map((e) => e.action)
  assert.deepEqual(actions, ['created', 'approved', 'sent'])
  assert.ok(custEvents(a.id).filter((e) => e.action !== 'created').every((e) => e.actor === ADMIN))
})

test('telegram delivery HTML-escapes the report', async () => {
  const a = await newAssessment('r2')
  await assess.editAssessment(a.id, ADMIN, { customerText: 'Hello <b>x</b> & more' })
  await assess.approve(a.id, ADMIN)
  const before = env.sent.telegram.length
  await assess.sendAssessment(a.id, ADMIN)
  assert.equal(env.sent.telegram[before].text, 'Hello &lt;b&gt;x&lt;/b&gt; &amp; more')
})

test('escalated cases need acknowledgement to approve and never carry product recommendations', async () => {
  const a = await newAssessment('r3', { urgent: true })
  assert.equal(a.status, 'escalated')
  await assert.rejects(() => assess.approve(a.id, ADMIN), (e) => e.status === 400) // acknowledgement required
  await assert.rejects(() => assess.returnToReview(a.id, ADMIN, '  '), (e) => e.status === 400) // documented reason required
  const reviewed = await assess.returnToReview(a.id, ADMIN, 'Reviewed with on-call doctor; sending referral advice only')
  assert.equal(reviewed.status, 'pending_review')
  assert.deepEqual(reviewed.productMatches, [])
  const approved = await assess.approve(a.id, ADMIN, { acknowledgeEscalation: true })
  assert.equal(approved.approvedBy, ADMIN)
  assert.equal(approved.escalationRequired, true) // flag survives; content stays referral-only
  assert.ok(!/CATALOGUE SUGGESTIONS/.test(approved.customerText))
  // forcing product data onto an escalated case blocks approval
  const b = await newAssessment('r3b', { urgent: true })
  await assess.returnToReview(b.id, ADMIN, 'reviewed')
  env.prisma.skinAssessment.rows.find((x) => x.id === b.id).productMatches = [{ productId: 'p' }]
  await assert.rejects(() => assess.approve(b.id, ADMIN, { acknowledgeEscalation: true }), (e) => e.status === 409)
})

test('manual escalation strips product matches and records the reason', async () => {
  const a = await newAssessment('r4')
  env.prisma.skinAssessment.rows.find((x) => x.id === a.id).productMatches = [{ productId: 'p' }]
  const e = await assess.escalate(a.id, ADMIN, 'rash looks unusual')
  assert.equal(e.status, 'escalated')
  assert.deepEqual(e.productMatches, [])
  assert.equal(e.escalationRequired, true)
})

test('editing bumps the version, re-opens approval, and the old approval cannot be sent', async () => {
  const a = await newAssessment('r5')
  await assess.approve(a.id, ADMIN)
  const edited = await assess.editAssessment(a.id, ADMIN, { customerText: 'Revised text' })
  assert.equal(edited.status, 'pending_review')
  assert.equal(edited.version, 2)
  assert.equal(edited.approvedVersion, null)
  await assert.rejects(() => assess.sendAssessment(a.id, ADMIN), (e) => e.status === 409)
  const ev = env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === a.id && e.action === 'edited')
  assert.equal(ev.length, 1)
  assert.ok(!JSON.stringify(ev).includes('Revised text'), 'edit contents are not logged')
  await assert.rejects(() => assess.editAssessment(a.id, ADMIN, { customerText: '   ' }), (e) => e.status === 400)
})

test('rejected and sent assessments are terminal', async () => {
  const a = await newAssessment('r6')
  await assess.reject(a.id, ADMIN, 'duplicate')
  await assert.rejects(() => assess.approve(a.id, ADMIN), (e) => e.status === 409)
  await assert.rejects(() => assess.editAssessment(a.id, ADMIN, { customerText: 'x' }), (e) => e.status === 409)
  await assert.rejects(() => assess.sendAssessment(a.id, ADMIN), (e) => e.status === 409)
})

test('request-info sends ONLY the admin-written message, never the assessment, and is not duplicated', async () => {
  const a = await newAssessment('r7')
  const before = env.sent.telegram.length
  const msg = 'Could you tell us how long this has been happening?'
  const r = await assess.requestInformation(a.id, ADMIN, msg)
  assert.equal(r.status, 'needs_information')
  assert.equal(env.sent.telegram.length, before + 1)
  assert.equal(env.sent.telegram[before].text, msg)
  assert.ok(!env.sent.telegram[before].text.includes('MICAHSKIN Skin Assessment'))
  await assert.rejects(() => assess.requestInformation(a.id, ADMIN, msg), (e) => e.status === 409) // same message again
  await assert.rejects(() => assess.requestInformation(a.id, ADMIN, '  '), (e) => e.status === 400)
  const d = custDeliveries(a.id)[0]
  assert.equal(d.kind, 'info_request')
  const back = await assess.returnToReview(a.id, ADMIN, 'customer replied')
  assert.equal(back.status, 'pending_review')
})

test('a failed delivery keeps the report approved, records the failure, and can be retried once', async () => {
  const a = await newAssessment('r8')
  await assess.approve(a.id, ADMIN)
  env.behaviour.telegram = { success: false }
  await assert.rejects(() => assess.sendAssessment(a.id, ADMIN), (e) => e.status === 502)
  assert.equal(env.prisma.skinAssessment.rows.find((x) => x.id === a.id).status, 'approved')
  assert.equal(custDeliveries(a.id)[0].status, 'failed')
  env.behaviour.telegram = { success: true }
  const ok = await assess.sendAssessment(a.id, ADMIN)
  assert.equal(ok.assessment.status, 'sent')
  assert.equal(custDeliveries(a.id).length, 1) // same idempotent row
})

test('delivery channel: requested channel needs contact on file; email works', async () => {
  const a = await newAssessment('r9', { extra: { telegramChatId: null } })
  await assess.approve(a.id, ADMIN)
  await assert.rejects(() => assess.sendAssessment(a.id, ADMIN, { channel: 'telegram' }), (e) => e.status === 400)
  const r = await assess.sendAssessment(a.id, ADMIN, { channel: 'email' })
  assert.equal(r.delivery.channel, 'email')
  assert.equal(env.sent.email.at(-1).to, 'x@example.com')
})

test('reviewer detail includes everything required and no image tokens', async () => {
  const a = env.prisma.skinAssessment.rows.find((x) => x.leadId === 'r5')
  env.prisma.leadSkinImage.rows.push({ id: 'i1', leadId: 'r5', mimeType: 'image/jpeg', uploadedAt: new Date(), status: 'uploaded', fileUrl: 'https://api.telegram.org/file/botSECRET/x.jpg', telegramFileId: 'FILEID' })
  const d = await assess.getReviewDetail(a.id)
  for (const k of ['assessment', 'lead', 'consultation', 'concerns', 'images', 'notices']) assert.ok(k in d, k)
  assert.ok('events' in d.assessment && 'deliveries' in d.assessment)
  assert.ok(!JSON.stringify(d).includes('SECRET') && !JSON.stringify(d).includes('FILEID'))
  assert.match(d.notices.approvalMeaning, /NOT a clinician diagnosis/)
})

test('deep consult completion tells the customer it is under review and sends no assessment', async () => {
  env.prisma.lead.rows.push({ id: 'dc1', fullName: 'DC Lead', message: 'x', telegramChatId: '7', imageUploadStatus: 'pending', imageUploadCount: 0 })
  const c = await env.prisma.deepConsultation.create({ data: { leadId: 'dc1', status: 'in_progress', currentStage: 8, answers: { stage_3: 'dry for months' } } })
  const before = env.sent.telegram.length
  await deepConsult.handleDeepConsultReply(env.prisma.lead.rows.find((l) => l.id === 'dc1'), 'sleep 7h', '7')
  const msgs = env.sent.telegram.slice(before).map((m) => m.text)
  assert.equal(msgs.length, 1)
  assert.match(msgs[0], /reviewed by our team before it is shared/)
  assert.ok(!/Clinical Assessment|Treatment Protocol/.test(msgs[0]))
  const a = env.prisma.skinAssessment.rows.find((x) => x.consultationId === c.id)
  assert.ok(a && ['pending_review', 'escalated'].includes(a.status))
})

// ── Route security ───────────────────────────────────────────────────────────

const call = (path, { method = 'GET', auth = false, body } = {}) =>
  fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { 'x-test-auth': '1' } : {}) }, body: body && method !== 'GET' ? JSON.stringify(body) : undefined })

test('unauthenticated callers cannot read, approve, send, or change concerns', async () => {
  const a = env.prisma.skinAssessment.rows[0]
  const before = sentCount()
  for (const [method, path] of [
    ['GET', '/api/admin/skin/assessments'], ['GET', `/api/admin/skin/assessments/${a.id}`],
    ['PATCH', `/api/admin/skin/assessments/${a.id}`], ['POST', `/api/admin/skin/assessments/${a.id}/approve`],
    ['POST', `/api/admin/skin/assessments/${a.id}/send`], ['POST', `/api/admin/skin/assessments/${a.id}/request-info`],
    ['GET', '/api/admin/skin/analytics'], ['GET', '/api/admin/skin/export.csv'],
    ['POST', '/api/admin/skin/leads/r1/concerns'], ['DELETE', '/api/admin/skin/leads/r1/concerns/acne'],
  ]) {
    assert.equal((await call(path, { method, body: {} })).status, 401, `${method} ${path}`)
  }
  assert.equal(sentCount(), before)
})

test('customer-facing (public) routes expose only the taxonomy — no drafts, notes, or assessments', async () => {
  const a = env.prisma.skinAssessment.rows[0]
  const tax = await call('/api/skin-concerns')
  assert.equal(tax.status, 200)
  const text = await tax.text()
  assert.ok(!text.includes(a.id) && !text.includes('customerText') && !text.includes('adminNotes'))
  for (const p of [`/api/skin-concerns/assessments`, `/api/skin-concerns/${a.id}`, `/api/skin-concerns/assessments/${a.id}`]) {
    assert.notEqual((await call(p)).status, 200, p)
  }
})

test('authorised admin API: invalid transition -> 409, bad slug -> 400, send flow over HTTP', async () => {
  const a = await newAssessment('h1')
  assert.equal((await call(`/api/admin/skin/assessments/${a.id}/send`, { method: 'POST', auth: true })).status, 409)
  assert.equal((await call(`/api/admin/skin/assessments/${a.id}/approve`, { method: 'POST', auth: true })).status, 200)
  const before = env.sent.telegram.length
  const sent = await call(`/api/admin/skin/assessments/${a.id}/send`, { method: 'POST', auth: true })
  assert.equal(sent.status, 200)
  assert.equal(env.sent.telegram.length, before + 1)
  const row = custDeliveries(a.id)[0]
  assert.match(row.sentBy, /^admin:legacy-[0-9a-f]{8}:super_admin$/)
  assert.equal((await call('/api/admin/skin/leads/h1/concerns', { method: 'POST', auth: true, body: { slug: 'nope' } })).status, 400)
  const dup = await call('/api/admin/skin/leads/h1/concerns', { method: 'POST', auth: true, body: { slug: 'dryness' } })
  assert.ok([200, 409].includes(dup.status))
  const add = await call('/api/admin/skin/leads/h1/concerns', { method: 'POST', auth: true, body: { slug: 'acne', primary: true } })
  assert.equal(add.status, 200)
  const body = await add.json()
  assert.equal(body.data.filter((c) => c.isPrimary).length, 1)
  assert.equal(body.data[0].slug, 'acne')
})
