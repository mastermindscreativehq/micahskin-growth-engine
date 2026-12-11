'use strict'

// Clinical Reviewer workflow with REAL role accounts over HTTP: queue visibility, notes, findings returned to Super Admin,
// Super Admin final approval of escalated cases. Fake DB; Telegram stubbed (nothing leaves the process).
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.FRONTEND_URL = 'https://crm.example.test'
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const express = require('express')
const adminAuth = require('../src/services/adminAuthService')
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const requireAuth = require('../src/middleware/requireAuth')
const authRouter = require('../src/routes/auth')
const { adminRouter } = require('../src/routes/skinConcerns')

let server
let base
const sessions = new Map()
const PW = 'correct-horse-battery'
const call = async (method, path, { sid, body } = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-sid': sid }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}
const A = (id, action) => `/api/admin/skin/assessments/${id}/${action}`
const row = (id) => env.prisma.skinAssessment.rows.find((r) => r.id === id)
const events = (id) => env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === id)
const customerMsgs = () => env.sent.telegram.length

before(async () => {
  await concernSvc.syncTaxonomy()
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const sid = req.headers['x-sid']
    if (!sessions.has(sid)) sessions.set(sid, { destroy: (cb) => { sessions.delete(sid); cb() } })
    req.session = sessions.get(sid); req.sessionID = sid; next()
  })
  app.use('/api/auth', authRouter)
  app.use('/api/admin/skin', adminRouter)
  app.get('/api/crm-only', requireAuth, (req, res) => res.json({ ok: true }))
  await new Promise((r) => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  for (const [email, role] of [['root@x.com', 'super_admin'], ['skin@x.com', 'skincare_admin'], ['doc@x.com', 'clinical_reviewer']]) {
    await adminAuth.createUser({ email, name: role, role, password: PW })
  }
  for (const [sid, email] of [['root', 'root@x.com'], ['skin', 'skin@x.com'], ['doc', 'doc@x.com']]) {
    assert.equal((await call('POST', '/api/auth/login', { sid, body: { email, password: PW } })).status, 200)
  }
})
after(() => server.close())

let esc // the escalated assessment under test
test('an escalated assessment alerts the Super Admin chat only (no clinical chat), once, without assessment text', async () => {
  env.prisma.lead.rows.push({ id: 'c1', fullName: 'Ada Lovelace', message: 'a mole that changed and a sore that will not heal for months', telegramChatId: '9', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0, status: 'new' })
  esc = (await assess.createFromLeadIntake('c1')).assessment
  assert.equal(esc.status, 'escalated')
  assert.equal(env.sent.admin.length, 1)
  assert.equal(env.sent.admin[0].chatId, undefined, 'default admin chat')
  assert.ok(!env.sent.admin[0].text.includes(esc.customerText.slice(0, 80)))
  await assess.sweepReviewNotifications()
  assert.equal(env.sent.admin.length, 1, 'no duplicate')
  assert.equal(customerMsgs(), 0)
})

test('the Clinical Reviewer can list, open and read the escalated case (no 403)', async () => {
  const list = await call('GET', '/api/admin/skin/assessments?status=escalated', { sid: 'doc' })
  assert.equal(list.status, 200)
  assert.ok(list.json.data.some((x) => x.id === esc.id), 'escalated case is in the clinical queue')
  assert.equal((await call('GET', '/api/admin/skin/assessments?status=pending_review', { sid: 'doc' })).status, 200)
  const d = await call('GET', `/api/admin/skin/assessments/${esc.id}`, { sid: 'doc' })
  assert.equal(d.status, 200)
  assert.ok(d.json.data.assessment.safetyFlags.length > 0)
  assert.equal(d.json.data.lead.fullName, 'Ada Lovelace')
  assert.ok(d.json.data.assessment.customerText.length > 0)
  // ...and stays out of the wider CRM
  assert.equal((await call('GET', '/api/crm-only', { sid: 'doc' })).status, 403)
  assert.equal((await call('GET', '/api/admin/skin/analytics', { sid: 'doc' })).status, 403)
})

test('internal clinical notes: reviewer and Super Admin only, attributed, never change status or version', async () => {
  assert.equal((await call('POST', A(esc.id, 'clinical-note'), { sid: 'skin', body: { note: 'x' } })).status, 403)
  assert.equal((await call('POST', A(esc.id, 'clinical-note'), { sid: 'doc', body: { note: '  ' } })).status, 400)
  const v = row(esc.id).version
  assert.equal((await call('POST', A(esc.id, 'clinical-note'), { sid: 'doc', body: { note: 'Lesion description warrants in-person dermatology review.' } })).status, 200)
  const ev = events(esc.id).find((e) => e.action === 'clinical_note')
  assert.match(ev.meta.note, /in-person dermatology/)
  assert.match(ev.actor, /^admin:.+:clinical_reviewer$/)
  assert.equal(row(esc.id).status, 'escalated')
  assert.equal(row(esc.id).version, v)
  assert.ok(!(row(esc.id).customerText || '').includes('in-person dermatology review.'), 'notes never enter the customer text')
})

test('escalating further needs a reason, keeps the case escalated, and re-alerts', async () => {
  assert.equal((await call('POST', A(esc.id, 'escalate'), { sid: 'doc', body: {} })).status, 400)
  const before = env.sent.admin.length
  assert.equal((await call('POST', A(esc.id, 'escalate'), { sid: 'doc', body: { reason: 'Urgent referral advised' } })).status, 200)
  assert.equal(row(esc.id).status, 'escalated')
  assert.ok(events(esc.id).some((e) => e.action === 'escalated_further' && e.meta.reason === 'Urgent referral advised'))
  assert.equal(env.sent.admin.length, before + 1)
  assert.match(env.sent.admin.at(-1).text, /Urgent referral advised/)
})

test('reviewer returns documented findings to Super Admin: no approval, no delivery, no extra alert', async () => {
  assert.equal((await call('POST', A(esc.id, 'return-to-review'), { sid: 'skin', body: { note: 'fine' } })).status, 403)
  assert.equal((await call('POST', A(esc.id, 'return-to-review'), { sid: 'doc', body: {} })).status, 400)
  assert.equal(row(esc.id).status, 'escalated')
  const before = env.sent.admin.length
  assert.equal((await call('POST', A(esc.id, 'return-to-review'), { sid: 'doc', body: { note: 'Reviewed history and photos; benign pattern, no urgent referral.' } })).status, 200)
  const a = row(esc.id)
  assert.equal(a.status, 'pending_review')
  assert.equal(a.approvedVersion, null)
  assert.equal(a.escalationRequired, true, 'the safety flag stays on')
  const ev = events(esc.id).find((e) => e.action === 'returned_to_review')
  assert.match(ev.meta.note, /benign pattern/)
  assert.match(ev.actor, /^admin:.+:clinical_reviewer$/)
  assert.equal(env.sent.admin.length, before, 'no clinical-complete alert')
  assert.equal(customerMsgs(), 0)
  for (const sid of ['doc', 'skin']) assert.equal((await call('POST', A(esc.id, 'approve'), { sid, body: { acknowledgeEscalation: true } })).status, 403)
  assert.equal((await call('POST', A(esc.id, 'send'), { sid: 'doc' })).status, 403)
  assert.equal(await assess.processApprovedDeliveries(), 0)
  assert.equal(customerMsgs(), 0)
})

test('Super Admin approves a returned case only after acknowledging; audit records reviewer, acknowledgement and version', async () => {
  assert.equal((await call('POST', A(esc.id, 'approve'), { sid: 'root' })).status, 400)
  assert.equal((await call('POST', A(esc.id, 'approve'), { sid: 'root', body: { acknowledgeEscalation: true } })).status, 200)
  assert.equal(row(esc.id).approvedVersion, row(esc.id).version)
  assert.equal(row(esc.id).escalationRequired, true)
  assert.ok(row(esc.id).safetyFlags.length > 0, 'warnings not erased')
  const ev = events(esc.id).find((e) => e.action === 'approved')
  assert.equal(ev.meta.escalationAcknowledged, true)
  assert.ok(ev.meta.clinicalReviewers.some((x) => /:clinical_reviewer$/.test(x)))
  assert.match(ev.actor, /:super_admin$/)
  assert.equal(await assess.processApprovedDeliveries(), 0, 'flagged case is never auto-delivered')
  assert.equal(customerMsgs(), 0)
})

test('Super Admin can approve a still-escalated case directly (no clinical sign-off required), and reject / request info', async () => {
  env.prisma.lead.rows.push({ id: 'c2', fullName: 'Grace', message: 'new lump that is growing and bleeding', telegramChatId: '8', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0, status: 'new' })
  const e2 = (await assess.createFromLeadIntake('c2')).assessment
  assert.equal(e2.status, 'escalated')
  assert.equal((await call('POST', A(e2.id, 'request-info'), { sid: 'root', body: { message: 'Please send a clearer photo' } })).status, 200)
  assert.equal(row(e2.id).status, 'escalated', 'stays in the reviewer queue')
  assert.equal((await call('POST', A(e2.id, 'approve'), { sid: 'root', body: { acknowledgeEscalation: true } })).status, 200)
  assert.equal(row(e2.id).status, 'approved')
  env.prisma.lead.rows.push({ id: 'c3', fullName: 'Hopper', message: 'new lump that is growing and bleeding', telegramChatId: '7', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0, status: 'new' })
  const e3 = (await assess.createFromLeadIntake('c3')).assessment
  assert.equal((await call('POST', A(e3.id, 'reject'), { sid: 'root', body: { reason: 'needs referral' } })).status, 200)
})

test('the alert retry is Super Admin only', async () => {
  env.prisma.lead.rows.push({ id: 'c4', fullName: 'Katherine', message: 'new lump that is growing and bleeding', telegramChatId: '6', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0, status: 'new' })
  const e4 = (await assess.createFromLeadIntake('c4')).assessment
  for (const sid of ['doc', 'skin']) assert.equal((await call('POST', A(e4.id, 'notify-review'), { sid })).status, 403)
  assert.equal((await call('POST', A(e4.id, 'notify-review'), { sid: 'root' })).json.data.status, 'already_sent')
})
