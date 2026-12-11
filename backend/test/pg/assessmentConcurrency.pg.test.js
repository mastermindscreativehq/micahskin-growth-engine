'use strict'

// REAL PostgreSQL: concurrent intake + consultation callers must yield ONE active assessment per lead.
// Same safety rules and setup as primaryIntegrity.pg.test.js (local *test* DB only; skipped without TEST_DATABASE_URL).
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const URL_ = process.env.TEST_DATABASE_URL
const skip = !URL_ && 'TEST_DATABASE_URL not set'
let prisma, assess, concernSvc

if (URL_) {
  const u = new URL(URL_)
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
    throw new Error(`Refusing to run: ${u.hostname}${u.pathname} is not a local *test* database`)
  }
  const { PrismaClient } = require('@prisma/client')
  prisma = new PrismaClient({ datasourceUrl: URL_ + (URL_.includes('?') ? '&' : '?') + 'connection_limit=40' })
  const id = require.resolve('../../src/lib/prisma.js')
  require.cache[id] = { id, filename: id, loaded: true, exports: prisma }
  concernSvc = require('../../src/services/skinConcernService')
  assess = require('../../src/services/skinAssessmentService')
}

const ACTIVE = ['draft', 'pending_review', 'needs_information', 'escalated', 'approved']
let n = 0
const newLead = () => prisma.lead.create({ data: { fullName: 'A' + ++n, sourcePlatform: 'Other', skinConcern: 'dry', message: 'dry skin for months' } })
const newConsult = (leadId) => prisma.deepConsultation.create({ data: { leadId, status: 'completed', answers: { stage_3: 'dry and flaky for months' } } })

/** Splits a SQL script into statements, honouring $$ ... $$ bodies and -- comments. */
function splitSql(sql) {
  const text = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
  const out = []
  let cur = ''
  let inDollar = false
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('$$', i)) { inDollar = !inDollar; cur += '$$'; i++; continue }
    if (text[i] === ';' && !inDollar) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue }
    cur += text[i]
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}
const GOVERNANCE_SQL = () => fs.readFileSync(path.join(__dirname, '../../scripts/migrate_dermatology_governance.sql'), 'utf8')
// BEGIN/COMMIT are skipped: the pooled client would send them on different connections.
const applyGovernance = async () => { for (const stmt of splitSql(GOVERNANCE_SQL()).filter((x) => !/^(BEGIN|COMMIT)$/i.test(x))) await prisma.$executeRawUnsafe(stmt) }
const sqlCode = async (fn) => { try { await fn(); return null } catch (e) { return e?.meta?.code ?? e?.code ?? String(e.message) } }

before(async () => {
  if (!URL_) return
  await applyGovernance() // idempotent; the index is the real guarantee under test
  await concernSvc.syncTaxonomy()
})

test('concurrent intake calls create exactly one assessment per lead', { skip }, async () => {
  // Many leads x many callers at once keeps the pool saturated so the find->create window really overlaps.
  const leads = await Promise.all(Array.from({ length: 20 }, newLead))
  await Promise.all(leads.flatMap((l) => Array.from({ length: 8 }, () => assess.createFromLeadIntake(l.id))))
  for (const l of leads) {
    assert.equal((await prisma.skinAssessment.findMany({ where: { leadId: l.id } })).length, 1)
  }
})

test('concurrent intake + consultation + second consultation share one active assessment', { skip }, async () => {
  const lead = await newLead()
  const c1 = await newConsult(lead.id)
  const c2 = await newConsult(lead.id)
  await Promise.all([
    assess.createFromLeadIntake(lead.id), assess.createFromLeadIntake(lead.id),
    assess.createFromConsultation(lead.id, c1.id), assess.createFromConsultation(lead.id, c2.id),
    assess.createFromConsultation(lead.id, c1.id),
  ])
  const rows = await prisma.skinAssessment.findMany({ where: { leadId: lead.id } })
  assert.equal(rows.filter((r) => ACTIVE.includes(r.status)).length, 1)
  assert.equal(rows.length, 1)
  const events = await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: rows[0].id } })
  assert.equal(events.filter((e) => e.action === 'created').length, 1)
})

test('history is preserved: after a rejection a new consultation creates a second row', { skip }, async () => {
  const lead = await newLead()
  const first = (await assess.createFromLeadIntake(lead.id)).assessment
  await assess.reject(first.id, 'admin:t', 'x')
  const c = await newConsult(lead.id)
  await assess.createFromConsultation(lead.id, c.id)
  const rows = await prisma.skinAssessment.findMany({ where: { leadId: lead.id } })
  assert.equal(rows.length, 2)
  assert.equal(rows.filter((r) => ACTIVE.includes(r.status)).length, 1)
})

const insertAssessment = (leadId, status, createdAt = new Date()) => prisma.skinAssessment.create({
  data: { leadId, status, report: {}, customerText: 't', createdAt },
})

test('governance SQL is idempotent and creates the admin tables, image columns and the index', { skip }, async () => {
  await applyGovernance()
  await applyGovernance()
  const idx = await prisma.$queryRawUnsafe(`SELECT indexdef FROM pg_indexes WHERE indexname = 'skin_assessments_one_active_per_lead'`)
  assert.equal(idx.length, 1)
  assert.match(idx[0].indexdef, /WHERE/)
  const cols = await prisma.$queryRawUnsafe(`SELECT column_name FROM information_schema.columns WHERE table_name = 'lead_skin_images' AND column_name IN ('analysisStatus','analysis','analyzedAt','analysisModel')`)
  assert.equal(cols.length, 4)
  assert.equal(await sqlCode(() => prisma.$executeRawUnsafe(`INSERT INTO admin_users (id, email, name, role, "passwordHash", "updatedAt") VALUES ('x1','a@b.c','n','owner','h', now())`)), '23514', 'role CHECK')
})

test('the database refuses a second ACTIVE assessment for a lead but allows history beside it', { skip }, async () => {
  const lead = await newLead()
  await insertAssessment(lead.id, 'rejected')
  await insertAssessment(lead.id, 'sent')
  await insertAssessment(lead.id, 'pending_review')
  assert.equal(await sqlCode(() => insertAssessment(lead.id, 'approved')), 'P2002')
  assert.equal(await sqlCode(() => insertAssessment(lead.id, 'escalated')), 'P2002')
  await insertAssessment(lead.id, 'rejected') // more history is fine
  const other = await newLead()
  await insertAssessment(other.id, 'pending_review') // other leads unaffected
})

test('migration repair keeps the most advanced duplicate, rejects the rest with an audit event', { skip }, async () => {
  await prisma.$executeRawUnsafe('DROP INDEX skin_assessments_one_active_per_lead')
  try {
    const lead = await newLead()
    const t = (m) => new Date(Date.now() - m * 60000)
    const old = await insertAssessment(lead.id, 'pending_review', t(30))
    const best = await insertAssessment(lead.id, 'approved', t(20))
    const newest = await insertAssessment(lead.id, 'pending_review', t(10))
    const hist = await insertAssessment(lead.id, 'sent', t(40))
    await applyGovernance() // re-creates the index after repairing
    const rows = Object.fromEntries((await prisma.skinAssessment.findMany({ where: { leadId: lead.id } })).map((r) => [r.id, r.status]))
    assert.equal(rows[best.id], 'approved')
    assert.equal(rows[old.id], 'rejected')
    assert.equal(rows[newest.id], 'rejected')
    assert.equal(rows[hist.id], 'sent', 'history is untouched')
    const ev = await prisma.skinAssessmentEvent.findMany({ where: { assessmentId: { in: [old.id, newest.id] } } })
    assert.equal(ev.length, 2)
    assert.ok(ev.every((e) => e.actor === 'system:migration' && e.toStatus === 'rejected'))
    assert.equal((await prisma.$queryRawUnsafe(`SELECT 1 FROM pg_indexes WHERE indexname = 'skin_assessments_one_active_per_lead'`)).length, 1)
  } finally {
    await applyGovernance()
  }
})

test('the service survives losing a race to the index: it returns the winner instead of failing', { skip }, async () => {
  const lead = await newLead()
  const winner = await insertAssessment(lead.id, 'pending_review')
  // Simulate a writer that bypassed the advisory lock: ensureAssessment must not surface the unique violation.
  const original = prisma.skinAssessment.findMany
  let hide = true
  prisma.skinAssessment.findMany = async (args) => (hide && args?.where?.leadId === lead.id ? (hide = false, []) : original.call(prisma.skinAssessment, args))
  try {
    const fresh = await prisma.lead.findUnique({ where: { id: lead.id } })
    const out = await assess.ensureAssessment(fresh, { stage_3: 'dry for months' }, null)
    assert.equal(out.assessment.id, winner.id)
    assert.equal(out.created, false)
  } finally {
    prisma.skinAssessment.findMany = original
  }
  assert.equal((await prisma.skinAssessment.findMany({ where: { leadId: lead.id } })).length, 1)
})
