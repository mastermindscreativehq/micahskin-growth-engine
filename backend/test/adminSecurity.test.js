'use strict'

// Individual admin identities, role permissions on the skin APIs, and the admin audit trail.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.ADMIN_PASSWORD = 'legacy-shared-password'
require.cache[require.resolve('../src/services/monetizationScoringService.js')] = {
  id: 'm', filename: 'm', loaded: true, exports: { scoreLeadMonetization: async () => {} },
}
const express = require('express')
const adminAuth = require('../src/services/adminAuthService')
const concernSvc = require('../src/services/skinConcernService')
const assess = require('../src/services/skinAssessmentService')
const requireAuth = require('../src/middleware/requireAuth')
const authRouter = require('../src/routes/auth')
const adminUsersRouter = require('../src/routes/adminUsers')
const { adminRouter } = require('../src/routes/skinConcerns')

let server
let base
const sessions = new Map()
const PW = 'correct-horse-battery'

async function call(method, path, { sid = 's0', body } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-sid': sid }, body: body ? JSON.stringify(body) : undefined })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}
const login = (sid, email, password = PW) => call('POST', '/api/auth/login', { sid, body: { email, password } })
const leadRow = (id, extra = {}) => env.prisma.lead.rows.push({ id, fullName: 'L' + id, message: 'dry skin', telegramChatId: '9', email: 'c@example.com', telegramSkinType: 'dry', imageUploadStatus: 'skipped', imageUploadCount: 0, ...extra })
const events = (aid) => env.prisma.skinAssessmentEvent.rows.filter((e) => e.assessmentId === aid)
const auditActions = () => env.prisma.adminAuditEvent.rows.map((r) => r.action)

before(async () => {
  await concernSvc.syncTaxonomy()
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const sid = req.headers['x-sid'] || 's0'
    if (!sessions.has(sid)) sessions.set(sid, { destroy: (cb) => { sessions.delete(sid); cb() } })
    req.session = sessions.get(sid)
    req.sessionID = sid
    next()
  })
  app.use('/api/auth', authRouter)
  app.use('/api/admin/users', adminUsersRouter)
  app.use('/api/admin/skin', adminRouter)
  app.get('/api/crm-only', requireAuth, (req, res) => res.json({ ok: true }))
  await new Promise((r) => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('legacy shared password works only while no individual admin exists', async () => {
  const ok = await call('POST', '/api/auth/login', { sid: 'legacy', body: { password: 'legacy-shared-password' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.role, 'super_admin')
  assert.equal((await call('GET', '/api/auth/me', { sid: 'legacy' })).json.legacy, true)
  assert.equal((await call('GET', '/api/crm-only', { sid: 'legacy' })).status, 200)
  assert.equal((await call('POST', '/api/auth/login', { sid: 'x', body: { password: 'nope' } })).status, 401)
  assert.ok((await call('GET', '/api/auth/me', { sid: 'legacy' })).json.permissions.includes('users:manage'), 'bootstrap session can open Admin Users')
})

test('accounts: strong password required, last Super Admin protected, email unique', async () => {
  await assert.rejects(() => adminAuth.createUser({ email: 'a@x.com', name: 'A', role: 'super_admin', password: 'short' }), /at least 12/)
  await assert.rejects(() => adminAuth.createUser({ email: 'a@x.com', name: 'A', role: 'owner', password: PW }), /Role must be/)
  const root = await adminAuth.createUser({ email: 'Root@X.com', name: 'Root', role: 'super_admin', password: PW })
  assert.equal(root.email, 'root@x.com')
  await assert.rejects(() => adminAuth.createUser({ email: 'root@x.com', name: 'Dup', role: 'skincare_admin', password: PW }), (e) => e.status === 409)
  assert.ok(!('passwordHash' in root))
  assert.notEqual(env.prisma.adminUser.rows[0].passwordHash, PW)
  await assert.rejects(() => adminAuth.updateUser(root.id, { role: 'skincare_admin' }), (e) => e.status === 409)
  await assert.rejects(() => adminAuth.updateUser(root.id, { isActive: false }), (e) => e.status === 409)
  for (const [email, role] of [['skin@x.com', 'skincare_admin'], ['doc@x.com', 'clinical_reviewer']]) {
    await adminAuth.createUser({ email, name: role, role, password: PW })
  }
})

test('once an individual account exists the shared password is refused and email login works', async () => {
  const shared = await call('POST', '/api/auth/login', { sid: 'late', body: { password: 'legacy-shared-password' } })
  assert.equal(shared.status, 401)
  assert.equal((await call('GET', '/api/auth/me', { sid: 'legacy' })).status, 401, 'bootstrap session dies once an account exists')
  assert.equal((await call('GET', '/api/crm-only', { sid: 'legacy' })).status, 401)
  assert.equal((await login('bad', 'root@x.com', 'wrong-password-123')).status, 401)
  assert.equal((await login('bad', 'nobody@x.com')).status, 401)
  const r = await login('root', 'root@x.com')
  assert.equal(r.status, 200)
  assert.equal(r.json.role, 'super_admin')
  assert.equal((await login('skin', 'skin@x.com')).status, 200)
  assert.equal((await login('doc', 'doc@x.com')).status, 200)
  const me = (await call('GET', '/api/auth/me', { sid: 'doc' })).json
  assert.equal(me.role, 'clinical_reviewer')
  assert.ok(!me.permissions.includes('skin:approve') && !me.permissions.includes('skin:edit_assessment') && !me.permissions.includes('skin:send') && me.permissions.includes('skin:clear_escalation'))
  assert.ok(['login', 'login_failed'].every((a) => auditActions().includes(a)))
})

test('login is throttled after repeated failures', async () => {
  let last
  for (let i = 0; i < 6; i++) last = await login('thr', 'doc@x.com', 'wrong-password-123')
  assert.equal(last.status, 429)
  adminAuth._clearCaches()
})

test('Clinical Reviewer is kept out of the wider CRM; other roles are not', async () => {
  assert.equal((await call('GET', '/api/crm-only', { sid: 'doc' })).status, 403)
  assert.equal((await call('GET', '/api/crm-only', { sid: 'skin' })).status, 200)
  assert.equal((await call('GET', '/api/crm-only', { sid: 'root' })).status, 200)
  assert.equal((await call('GET', '/api/crm-only', { sid: 'nobody' })).status, 401)
})

test('user management is Super Admin only and is audited', async () => {
  assert.equal((await call('GET', '/api/admin/users', { sid: 'skin' })).status, 403)
  assert.equal((await call('GET', '/api/admin/users', { sid: 'doc' })).status, 403)
  assert.equal((await call('GET', '/api/admin/users', { sid: 'root' })).status, 200)
  const created = await call('POST', '/api/admin/users', { sid: 'root', body: { email: 'new@x.com', name: 'New', role: 'skincare_admin', password: PW } })
  assert.equal(created.status, 200)
  assert.ok(!JSON.stringify(created.json).includes('passwordHash'))
  const patched = await call('PATCH', `/api/admin/users/${created.json.data.id}`, { sid: 'root', body: { role: 'clinical_reviewer' } })
  assert.equal(patched.json.data.role, 'clinical_reviewer')
  assert.ok(['admin_created', 'admin_updated'].every((a) => auditActions().includes(a)))
  const ev = env.prisma.adminAuditEvent.rows.find((r) => r.action === 'admin_updated')
  assert.deepEqual([ev.meta.roleBefore, ev.meta.roleAfter], ['skincare_admin', 'clinical_reviewer'])
  assert.match(ev.actor, /^admin:.+:super_admin$/)
})

test('deactivating an admin takes effect on their very next request', async () => {
  const u = env.prisma.adminUser.rows.find((r) => r.email === 'new@x.com')
  assert.equal((await login('new', 'new@x.com')).status, 200)
  assert.equal((await call('GET', '/api/crm-only', { sid: 'new' })).status, 403) // now a clinical reviewer
  await call('PATCH', `/api/admin/users/${u.id}`, { sid: 'root', body: { isActive: false } })
  assert.equal((await call('GET', '/api/admin/skin/assessments', { sid: 'new' })).status, 401)
  assert.equal((await login('new2', 'new@x.com')).status, 401)
})

test('skin APIs enforce role permissions and record the acting admin and role', async () => {
  leadRow('p1')
  const a = (await assess.createFromLeadIntake('p1')).assessment
  for (const sid of ['root', 'skin', 'doc']) assert.equal((await call('GET', `/api/admin/skin/assessments/${a.id}`, { sid })).status, 200)
  assert.equal((await call('GET', '/api/admin/skin/assessments/' + a.id, { sid: 'nobody' })).status, 401)
  // analytics: not for the clinical reviewer
  assert.equal((await call('GET', '/api/admin/skin/analytics', { sid: 'doc' })).status, 403)
  assert.equal((await call('GET', '/api/admin/skin/analytics', { sid: 'skin' })).status, 200)
  // only the Super Admin edits and approves; clinical reviewer and skincare admin cannot
  for (const sid of ['doc', 'skin']) {
    assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid })).status, 403)
    assert.equal((await call('PATCH', `/api/admin/skin/assessments/${a.id}`, { sid, body: { customerText: 'x' } })).status, 403)
  }
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid: 'root' })).status, 200)
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/send`, { sid: 'doc' })).status, 403)
  assert.equal(env.sent.telegram.length, 0)
  const approved = events(a.id).find((e) => e.action === 'approved')
  const doc = env.prisma.adminUser.rows.find((r) => r.email === 'doc@x.com')
  const rootUser = env.prisma.adminUser.rows.find((r) => r.email === 'root@x.com')
  assert.equal(approved.actor, `admin:${rootUser.id}:super_admin`)
  // skincare admin can send what was approved
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/send`, { sid: 'skin' })).status, 200)
  assert.equal(env.sent.telegram.length, 1)
  const sentBy = env.prisma.skinAssessmentDelivery.rows.at(-1).sentBy
  assert.match(sentBy, /^admin:.+:skincare_admin$/)
})

test('Super Admin alone approves an escalated case (after acknowledging); reviewer returns findings; skincare cannot clear', async () => {
  leadRow('p2', { message: 'a sore that will not heal for months and a mole that changed' })
  const a = (await assess.createFromLeadIntake('p2')).assessment
  assert.equal(a.status, 'escalated')
  // reviewer and skincare admin cannot approve; Super Admin must acknowledge the escalation first
  for (const sid of ['doc', 'skin']) assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid, body: { acknowledgeEscalation: true } })).status, 403)
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid: 'root' })).status, 400)
  // skincare admin cannot clear it
  const denied = await call('POST', `/api/admin/skin/assessments/${a.id}/return-to-review`, { sid: 'skin', body: { note: 'looks fine' } })
  assert.equal(denied.status, 403)
  assert.equal(env.prisma.skinAssessment.rows.find((r) => r.id === a.id).status, 'escalated')
  // clinical reviewer can, with a reason
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/return-to-review`, { sid: 'doc', body: {} })).status, 400)
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/return-to-review`, { sid: 'doc', body: { note: 'reviewed images and history' } })).status, 200)
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid: 'skin', body: { acknowledgeEscalation: true } })).status, 403)
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid: 'doc', body: { acknowledgeEscalation: true } })).status, 403)
  assert.equal((await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid: 'root' })).status, 400)
  const ok = await call('POST', `/api/admin/skin/assessments/${a.id}/approve`, { sid: 'root', body: { acknowledgeEscalation: true } })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.data.escalationRequired, true, 'safety flag survives approval')
})

test('concern edits are permission-checked and audited', async () => {
  leadRow('p3')
  const r = await call('POST', '/api/admin/skin/leads/p3/concerns', { sid: 'doc', body: { slug: 'acne', primary: true } })
  assert.equal(r.status, 200)
  assert.ok(auditActions().includes('skin_concern_added'))
  assert.equal((await call('POST', '/api/admin/skin/leads/p3/concerns', { sid: 'nobody', body: { slug: 'acne' } })).status, 401)
})
