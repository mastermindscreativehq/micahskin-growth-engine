'use strict'

// Super Admin review alert + approval-gated scheduled delivery. Fake DB; Telegram/email stubbed (nothing leaves the process).
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
process.env.FRONTEND_URL = 'https://crm.example.test'
const express = require('express')
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const adminAuth = require('../src/services/adminAuthService')
const { adminRouter } = require('../src/routes/skinConcerns')

let server
let base
const row = (id) => env.prisma.skinAssessment.rows.find((r) => r.id === id)
const lead = (id) => env.prisma.lead.rows.find((l) => l.id === id)
const call = (path, { method = 'POST', body = {} } = {}) =>
  fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'x-test-auth': '1' }, body: method === 'GET' ? undefined : JSON.stringify(body) })
const api = (id, action, body) => call(`/api/admin/skin/assessments/${id}/${action}`, { body })
const alerts = () => env.sent.admin.length
const customerMsgs = () => env.sent.telegram.length
const deliveries = (id, kind) => env.prisma.skinAssessmentDelivery.rows.filter((d) => d.assessmentId === id && d.kind === kind)

const PAST = () => new Date(Date.now() - 60 * 60 * 1000)
const FUTURE = () => new Date(Date.now() + 3 * 60 * 60 * 1000)
async function seed(id, { sendAfter = PAST(), message = 'dry skin' } = {}) {
  env.prisma.lead.rows.push({ id, fullName: 'Ada <b>' + id, message, telegramChatId: '55', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0, status: 'new', diagnosisSendAfter: sendAfter, diagnosisSent: false })
  return (await assess.createFromLeadIntake(id)).assessment
}

before(async () => {
  await concernSvc.syncTaxonomy()
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.session = req.headers['x-test-auth'] ? { authenticated: true } : {}; req.sessionID = 's1'; next() })
  app.use('/api/admin/skin', adminRouter)
  await new Promise((r) => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('diagnosis generated -> pending review, ONE Telegram alert to the admin, nothing to the customer', async () => {
  const a = await seed('w1')
  assert.equal(a.status, 'pending_review')
  assert.equal(alerts(), 1)
  const text = env.sent.admin[0].text
  assert.match(text, /awaiting Super Admin approval/)
  assert.match(text, /w1/)                                   // lead id
  assert.match(text, /Ada &lt;b&gt;w1/)                      // lead name, HTML-escaped
  assert.match(text, /https:\/\/crm\.example\.test\/admin\?lead=w1/) // CRM link
  assert.ok(!text.includes(a.customerText.slice(0, 80)), 'the assessment text is not put in Telegram')
  assert.equal(customerMsgs(), 0)
  // repeated scheduler sweeps and a manual retry do not duplicate the alert
  await assess.sweepReviewNotifications(); await assess.sweepReviewNotifications()
  assert.deepEqual(await (await api(a.id, 'notify-review')).json().then((j) => j.data.status), 'already_sent')
  assert.equal(alerts(), 1)
})

test('a pending diagnosis is never delivered automatically, even when its schedule is due', async () => {
  const a = env.prisma.skinAssessment.rows.find((r) => r.leadId === 'w1')
  assert.equal(await assess.processApprovedDeliveries(), 0)
  assert.equal(customerMsgs(), 0)
  assert.equal(row(a.id).status, 'pending_review')
})

test('only the Super Admin role holds edit and approve; clinical reviewer and skincare admin do not', () => {
  for (const perm of ['skin:edit_assessment', 'skin:approve']) {
    assert.equal(adminAuth.can('super_admin', perm), true)
    assert.equal(adminAuth.can('clinical_reviewer', perm), false)
    assert.equal(adminAuth.can('skincare_admin', perm), false)
  }
  assert.equal(adminAuth.can('clinical_reviewer', 'skin:clear_escalation'), true) // escalation rules unchanged
  assert.equal(adminAuth.can('skincare_admin', 'skin:clear_escalation'), false)
})

test('Super Admin edits then approves the exact saved version; an edit afterwards withdraws the approval', async () => {
  const a = env.prisma.skinAssessment.rows.find((r) => r.leadId === 'w1')
  const edited = await call(`/api/admin/skin/assessments/${a.id}`, { method: 'PATCH', body: { customerText: a.customerText + '\n\nCorrected by Super Admin.' } })
  assert.equal(edited.status, 200)
  assert.equal(row(a.id).version, 2)
  assert.equal((await api(a.id, 'approve')).status, 200)
  assert.equal(row(a.id).approvedVersion, 2)
  assert.equal(row(a.id).status, 'approved')
  // edit after approval: approval invalidated, back to review, nothing delivered
  await call(`/api/admin/skin/assessments/${a.id}`, { method: 'PATCH', body: { customerText: row(a.id).customerText + ' (again)' } })
  assert.equal(row(a.id).status, 'pending_review')
  assert.equal(row(a.id).approvedVersion, null)
  assert.equal(await assess.processApprovedDeliveries(), 0)
  assert.equal(customerMsgs(), 0)
})

test('approved + due: delivered once by the scheduler; duplicate/overlapping runs never resend', async () => {
  const a = env.prisma.skinAssessment.rows.find((r) => r.leadId === 'w1')
  assert.equal((await api(a.id, 'approve')).status, 200)
  const runs = await Promise.all([assess.processApprovedDeliveries(), assess.processApprovedDeliveries(), assess.processApprovedDeliveries()])
  assert.equal(customerMsgs(), 1)
  assert.equal(runs.reduce((x, y) => x + y, 0), 1)
  assert.equal(row(a.id).status, 'sent')
  assert.equal(await assess.processApprovedDeliveries(), 0)
  assert.equal(customerMsgs(), 1)
  const d = deliveries(a.id, 'report')
  assert.equal(d.length, 1)
  assert.equal(d[0].sentBy, 'system:scheduler')
  assert.equal(lead('w1').diagnosisSent, true) // lead moves into the post-diagnosis funnel only after the real send
  const acts = env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === a.id).map((e) => e.action)
  assert.ok(['edited', 'approved', 'sent'].every((x) => acts.includes(x)))
})

test('approved but not yet due follows the existing schedule: held until diagnosisSendAfter passes', async () => {
  const a = await seed('w2', { sendAfter: FUTURE() })
  await api(a.id, 'approve')
  const before = customerMsgs()
  assert.equal(await assess.processApprovedDeliveries(), 0)
  assert.equal(customerMsgs(), before)
  lead('w2').diagnosisSendAfter = PAST()
  assert.equal(await assess.processApprovedDeliveries(), 1)
  assert.equal(customerMsgs(), before + 1)
})

test('new customer information withdraws an approval, re-alerts the admin and blocks delivery', async () => {
  const a = await seed('w3')
  await api(a.id, 'approve')
  const alertsBefore = alerts()
  await assess.incorporateInformation(a.id, 'system:consultation', { source: 'consultation', refId: 'consultation:c9', newConcerns: ['acne'], newFlags: [] })
  assert.equal(row(a.id).status, 'pending_review')
  assert.equal(row(a.id).approvedVersion, null)
  assert.equal(alerts(), alertsBefore + 1)
  const before = customerMsgs()
  await assess.processApprovedDeliveries()
  assert.equal(customerMsgs(), before)
})

test('escalated and rejected diagnoses are never delivered; escalation alert says review is needed', async () => {
  const esc = await seed('w4', { message: 'a mole that changed and a sore that will not heal for months' })
  assert.equal(esc.status, 'escalated')
  assert.match(env.sent.admin.at(-1).text, /Escalated — review required/)
  const rej = await seed('w5')
  await api(rej.id, 'reject', { reason: 'wrong' })
  const before = customerMsgs()
  assert.equal(await assess.processApprovedDeliveries(), 0)
  await assert.rejects(() => assess.sendAssessment(esc.id, 'system:scheduler'), (e) => e.status === 409)
  await assert.rejects(() => assess.sendAssessment(rej.id, 'system:scheduler'), (e) => e.status === 409)
  assert.equal((await api(esc.id, 'approve')).status, 400) // Super Admin must acknowledge the escalation first
  assert.equal(customerMsgs(), before)
})

test('an escalation-flagged case that was cleared is not auto-delivered (explicit send only)', async () => {
  const a = await seed('w6', { message: 'a mole that changed' })
  await api(a.id, 'return-to-review', { note: 'clinician reviewed' })
  assert.equal((await api(a.id, 'approve', { acknowledgeEscalation: true })).status, 200)
  assert.equal(row(a.id).escalationRequired, true)
  const before = customerMsgs()
  assert.equal(await assess.processApprovedDeliveries(), 0)
  assert.equal(customerMsgs(), before)
})

test('a failed Telegram alert keeps the review in the CRM, is not approval, and can be retried once', async () => {
  env.behaviour.admin = { success: false }
  const a = await seed('w7')
  assert.equal(a.status, 'pending_review') // review exists despite the failed alert
  assert.equal(row(a.id).approvedVersion, null)
  assert.equal(deliveries(a.id, 'review_notification')[0].status, 'failed')
  assert.ok(env.prisma.skinAssessmentEvent.rows.some((e) => e.assessmentId === a.id && e.action === 'review_notification_failed'))
  assert.equal(await assess.processApprovedDeliveries(), 0)
  env.behaviour.admin = { success: true }
  const n = alerts()
  assert.equal((await (await api(a.id, 'notify-review')).json()).data.status, 'sent')
  assert.equal(alerts(), n + 1)
  assert.equal((await (await api(a.id, 'notify-review')).json()).data.status, 'already_sent')
  assert.equal(alerts(), n + 1)
  assert.equal(deliveries(a.id, 'review_notification').length, 1) // same idempotent row
})

test('the scheduler sweep retries failed alerts, capped so a dead channel is not hammered', async () => {
  env.behaviour.admin = { success: false }
  const a = await seed('w8')
  for (let i = 0; i < 8; i++) await assess.sweepReviewNotifications()
  const fails = env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === a.id && e.action === 'review_notification_failed').length
  assert.ok(fails <= 5, `expected at most 5 failures, got ${fails}`)
  env.behaviour.admin = { success: true }
})
