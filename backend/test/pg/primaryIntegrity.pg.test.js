'use strict'

// REAL PostgreSQL integration tests for primary-concern integrity and concurrency.
//
//   node scripts/start-test-postgres.mjs        (throwaway local instance; prints the URL)
//   TEST_DATABASE_URL=<url> npm run test:pg
//
// Safety: refuses to run unless the URL is a local host AND the database name contains "test".
// Schema is expected to be pushed to that database already; the CHECK constraints from
// scripts/migrate_dermatology_primary_constraints.sql are applied here (to the test DB only).
// Without TEST_DATABASE_URL every test is skipped.

const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const URL_ = process.env.TEST_DATABASE_URL
const skip = !URL_ && 'TEST_DATABASE_URL not set'

let prisma, svc

if (URL_) {
  const u = new URL(URL_)
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
    throw new Error(`Refusing to run: ${u.hostname}${u.pathname} is not a local *test* database`)
  }
  const { PrismaClient } = require('@prisma/client')
  const withPool = URL_ + (URL_.includes('?') ? '&' : '?') + 'connection_limit=40'
  prisma = new PrismaClient({ datasourceUrl: withPool })
  const id = require.resolve('../../src/lib/prisma.js')
  require.cache[id] = { id, filename: id, loaded: true, exports: prisma }
  svc = require('../../src/services/skinConcernService')
}

let n = 0
async function newLead() {
  return prisma.lead.create({ data: { fullName: 'T' + ++n, sourcePlatform: 'Other', skinConcern: 'acne', message: 'm' } })
}
const rowsOf = (leadId) => prisma.leadSkinConcern.findMany({ where: { leadId }, include: { concern: true } })
const activePrimaries = async (leadId) => (await rowsOf(leadId)).filter((r) => r.isPrimary && !r.removedAt)

/** Invariants that must hold after ANY sequence of operations. */
async function assertInvariants(leadId, label = '') {
  const rows = await rowsOf(leadId)
  assert.ok(rows.every((r) => r.isPrimary === (r.primaryKey !== null)), `${label} isPrimary/primaryKey out of sync`)
  assert.ok(rows.every((r) => !r.removedAt || (!r.isPrimary && r.primaryKey === null)), `${label} removed row holds primary`)
  assert.ok(rows.filter((r) => r.isPrimary).length <= 1, `${label} more than one primary`)
  assert.ok(rows.every((r) => r.primaryKey === null || r.primaryKey === leadId))
  const seen = new Set()
  for (const r of rows.filter((x) => !x.removedAt)) {
    const k = r.concernId + r.source
    assert.ok(!seen.has(k), `${label} duplicate active (concern, source)`)
    seen.add(k)
  }
}

async function sqlError(fn) {
  try { await fn(); return null } catch (e) { return e }
}

before(async () => {
  if (!URL_) return
  // apply the constraint migration (idempotent) to the TEST database
  const sql = fs.readFileSync(path.join(__dirname, '../../scripts/migrate_dermatology_primary_constraints.sql'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
  for (const stmt of sql.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s))) {
    await prisma.$executeRawUnsafe(stmt)
  }
  await svc.syncTaxonomy()
})

beforeEach(async () => {
  if (!URL_) return
  await prisma.$executeRawUnsafe('TRUNCATE TABLE lead_skin_concerns, leads CASCADE')
})

after(async () => { if (prisma) await prisma.$disconnect() })

// ── cases 1–4, 7 ─────────────────────────────────────────────────────────────

test('1. a lead can hold several active concerns across sources', { skip }, async () => {
  const { id } = await newLead()
  await svc.addConcern(id, 'acne', { source: 'customer_reported' })
  await svc.addConcern(id, 'acne', { source: 'ai_detected', confidence: 'low' })
  await svc.addConcern(id, 'dryness', { source: 'customer_reported' })
  await svc.addConcern(id, 'skin_sensitivity', { source: 'admin_confirmed' })
  const active = (await rowsOf(id)).filter((r) => !r.removedAt)
  assert.equal(active.length, 4)
  assert.equal(new Set(active.map((r) => r.concern.slug)).size, 3)
  await assertInvariants(id)
})

test('2. only one active primary per lead (service and DB constraints)', { skip }, async () => {
  const { id } = await newLead()
  for (const s of ['acne', 'dryness', 'melasma']) await svc.addConcern(id, s, { source: 'customer_reported' })
  await svc.setPrimary(id, 'acne', { source: 'customer_reported' })
  await svc.setPrimary(id, 'dryness', { source: 'customer_reported' })
  const p = await activePrimaries(id)
  assert.equal(p.length, 1)
  assert.equal(p[0].concern.slug, 'dryness')
  await assertInvariants(id)

  // The database itself rejects every way of breaking the rule:
  const acne = (await rowsOf(id)).find((r) => r.concern.slug === 'acne')
  const second = await sqlError(() => prisma.$executeRawUnsafe(`UPDATE lead_skin_concerns SET "isPrimary"=true, "primaryKey"='${id}' WHERE id='${acne.id}'`))
  assert.equal(second?.meta?.code ?? second?.code, '23505', 'second primary must violate UNIQUE(primaryKey)')
  const desync = await sqlError(() => prisma.$executeRawUnsafe(`UPDATE lead_skin_concerns SET "isPrimary"=true WHERE id='${acne.id}'`))
  assert.match(String(desync?.message), /primary_sync/, 'isPrimary without primaryKey must violate CHECK')
  const desync2 = await sqlError(() => prisma.$executeRawUnsafe(`UPDATE lead_skin_concerns SET "primaryKey"='${id}' WHERE id='${acne.id}'`))
  assert.match(String(desync2?.message), /primary_sync/, 'primaryKey without isPrimary must violate CHECK')
  const other = await newLead()
  const foreign = await sqlError(() => prisma.$executeRawUnsafe(`UPDATE lead_skin_concerns SET "isPrimary"=true, "primaryKey"='${other.id}' WHERE id='${acne.id}'`))
  assert.match(String(foreign?.message), /primary_is_lead|primary_sync/, "primaryKey must equal the row's own lead")
  const dry = (await rowsOf(id)).find((r) => r.concern.slug === 'dryness')
  const removedPrimary = await sqlError(() => prisma.$executeRawUnsafe(`UPDATE lead_skin_concerns SET "removedAt"=now() WHERE id='${dry.id}'`))
  assert.match(String(removedPrimary?.message), /primary_active/, 'a removed row must not stay primary')
  await assertInvariants(id)
})

test('3. removing the primary promotes another concern (same concern first, then customer/admin, never AI-only)', { skip }, async () => {
  // same concern still active under another source -> stays the lead's primary concern
  const a = await newLead()
  await svc.addConcern(a.id, 'acne', { source: 'customer_reported' })
  await svc.addConcern(a.id, 'acne', { source: 'ai_detected' })
  await svc.addConcern(a.id, 'dryness', { source: 'customer_reported' })
  await svc.setPrimary(a.id, 'acne', { source: 'customer_reported' })
  await svc.removeConcern(a.id, 'acne', { source: 'customer_reported' })
  let p = await activePrimaries(a.id)
  assert.equal(p.length, 1)
  assert.deepEqual([p[0].concern.slug, p[0].source], ['acne', 'ai_detected'])
  await assertInvariants(a.id)

  // otherwise the best customer/admin concern is promoted
  const b = await newLead()
  await svc.addConcern(b.id, 'acne', { source: 'customer_reported' })
  await svc.addConcern(b.id, 'dryness', { source: 'customer_reported' })
  await svc.addConcern(b.id, 'melasma', { source: 'ai_detected' })
  await svc.setPrimary(b.id, 'acne', { source: 'customer_reported' })
  await svc.removeConcern(b.id, 'acne')
  p = await activePrimaries(b.id)
  assert.equal(p[0].concern.slug, 'dryness')
  await assertInvariants(b.id)

  // AI-only leftovers are not promoted: no primary
  const c = await newLead()
  await svc.addConcern(c.id, 'acne', { source: 'customer_reported' })
  await svc.addConcern(c.id, 'melasma', { source: 'ai_detected' })
  await svc.setPrimary(c.id, 'acne', { source: 'customer_reported' })
  await svc.removeConcern(c.id, 'acne')
  assert.equal((await activePrimaries(c.id)).length, 0)
  assert.equal((await rowsOf(c.id)).filter((r) => !r.removedAt).length, 1)
  await assertInvariants(c.id)
})

test('4. removed concerns never block a replacement primary, and can be revived', { skip }, async () => {
  const { id } = await newLead()
  await svc.addConcern(id, 'acne', { source: 'customer_reported' })
  await svc.setPrimary(id, 'acne', { source: 'customer_reported' })
  await svc.removeConcern(id, 'acne') // leaves removed row + no primary
  await svc.addConcern(id, 'dryness', { source: 'customer_reported' })
  await svc.setPrimary(id, 'dryness', { source: 'customer_reported' })
  assert.equal((await activePrimaries(id))[0].concern.slug, 'dryness')
  // revive the removed concern as the new primary: no duplicate row, history kept
  await svc.setPrimary(id, 'acne', { source: 'customer_reported' })
  const acneRows = (await rowsOf(id)).filter((r) => r.concern.slug === 'acne')
  assert.equal(acneRows.length, 1)
  assert.equal(acneRows[0].removedAt, null)
  assert.equal((await activePrimaries(id))[0].concern.slug, 'acne')
  await assertInvariants(id)
})

test('7. a lead with no concerns has no primary; clearing all concerns leaves none', { skip }, async () => {
  const { id } = await newLead()
  assert.equal((await rowsOf(id)).length, 0)
  await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness'] })
  assert.equal((await activePrimaries(id)).length, 1)
  await svc.replaceCustomerConcerns(id, { slugs: [] }) // "not sure"
  assert.equal((await activePrimaries(id)).length, 0)
  assert.equal((await rowsOf(id)).filter((r) => !r.removedAt).length, 0)
  assert.equal((await rowsOf(id)).length, 2) // history preserved
  await assertInvariants(id)
})

// ── case 5: concurrency ──────────────────────────────────────────────────────

test('5a. 30 simultaneous setPrimary calls for different concerns leave exactly one primary and no errors', { skip }, async () => {
  const slugs = ['acne', 'dryness', 'melasma', 'dark_spots', 'skin_sensitivity', 'scarring']
  for (let round = 0; round < 5; round++) {
    const { id } = await newLead()
    for (const s of slugs) await svc.addConcern(id, s, { source: 'customer_reported' })
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) => svc.setPrimary(id, slugs[i % slugs.length], { source: i % 2 ? 'admin_confirmed' : 'customer_reported' })),
    )
    const failed = results.filter((r) => r.status === 'rejected')
    assert.equal(failed.length, 0, `round ${round}: ${failed.map((f) => f.reason.message).join(' | ')}`)
    assert.equal((await activePrimaries(id)).length, 1, `round ${round}`)
    await assertInvariants(id, `round ${round}`)
  }
})

test('5b. simultaneous setPrimary on a concern that does not exist yet creates exactly one row', { skip }, async () => {
  const { id } = await newLead()
  const res = await Promise.allSettled(Array.from({ length: 15 }, () => svc.setPrimary(id, 'melasma', { source: 'admin_confirmed' })))
  assert.equal(res.filter((r) => r.status === 'rejected').length, 0)
  assert.equal((await rowsOf(id)).filter((r) => r.concern.slug === 'melasma').length, 1)
  assert.equal((await activePrimaries(id)).length, 1)
  await assertInvariants(id)
})

test('5c. removeConcern racing setPrimary on the same concern never leaves a removed row as primary', { skip }, async () => {
  let conflicts = 0
  for (let i = 0; i < 25; i++) {
    const { id } = await newLead()
    await svc.addConcern(id, 'acne', { source: 'customer_reported' })
    await svc.addConcern(id, 'dryness', { source: 'customer_reported' })
    await svc.setPrimary(id, 'dryness', { source: 'customer_reported' })
    const res = await Promise.allSettled([
      svc.removeConcern(id, 'acne'),
      svc.setPrimary(id, 'acne', { source: 'customer_reported' }),
      svc.removeConcern(id, 'dryness'),
      svc.setPrimary(id, 'dryness', { source: 'admin_confirmed' }),
    ])
    for (const r of res) {
      if (r.status === 'rejected') {
        // only clean, expected business errors are acceptable (404 already removed / 409 retry)
        assert.ok([404, 409].includes(r.reason.status), `unexpected error: ${r.reason.message}`)
        conflicts++
      }
    }
    await assertInvariants(id, `iteration ${i}`)
    // and the lead can always get a primary afterwards (the old stale-holder deadlock is gone)
    await svc.setPrimary(id, 'melasma', { source: 'admin_confirmed' })
    assert.equal((await activePrimaries(id)).length, 1)
    await assertInvariants(id, `iteration ${i} after recovery`)
  }
  console.log(`      (5c: ${conflicts} clean 404/409 outcomes across 25 races)`)
})

test('5d. simultaneous duplicate adds yield one row and clean 409s', { skip }, async () => {
  const { id } = await newLead()
  const res = await Promise.allSettled(Array.from({ length: 12 }, () => svc.addConcern(id, 'acne', { source: 'customer_reported' })))
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1)
  assert.ok(res.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 409))
  assert.equal((await rowsOf(id)).length, 1)
})

test('5e. concurrent customer re-intake and admin primary change stay consistent', { skip }, async () => {
  for (let i = 0; i < 10; i++) {
    const { id } = await newLead()
    await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness'] })
    const res = await Promise.allSettled([
      svc.replaceCustomerConcerns(id, { slugs: ['dryness', 'melasma'], primarySlug: 'melasma' }),
      svc.setPrimary(id, 'dryness', { source: 'admin_confirmed' }),
      svc.removeConcern(id, 'acne', { actor: 'admin:x' }),
    ])
    for (const r of res) if (r.status === 'rejected') assert.ok([404, 409].includes(r.reason.status), r.reason.message)
    await assertInvariants(id, `iteration ${i}`)
  }
})

// ── case 6 (Option 1: sources stay separate) ─────────────────────────────────

test('6. same concern from different sources is allowed by design; the SAME source can never duplicate', { skip }, async () => {
  const { id } = await newLead()
  await svc.addConcern(id, 'acne', { source: 'customer_reported' })
  await svc.addConcern(id, 'acne', { source: 'ai_detected' })
  await svc.addConcern(id, 'acne', { source: 'admin_confirmed' })
  for (const source of ['customer_reported', 'ai_detected', 'admin_confirmed']) {
    await assert.rejects(() => svc.addConcern(id, 'acne', { source }), (e) => e.status === 409)
  }
  const concernId = (await rowsOf(id))[0].concernId
  const dup = await sqlError(() => prisma.leadSkinConcern.create({ data: { leadId: id, concernId, source: 'ai_detected' } }))
  assert.equal(dup?.code, 'P2002') // unique (leadId, concernId, source) enforced by the DB
  const rows = await rowsOf(id)
  assert.equal(new Set(rows.map((r) => r.concern.slug)).size, 1) // still ONE concern for analytics
  await assertInvariants(id)
})

// ── customer re-intake vs admin choice ───────────────────────────────────────

test('re-intake never overrides an admin-selected primary', { skip }, async () => {
  const { id } = await newLead()
  await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness'], primarySlug: 'acne' })
  await svc.setPrimary(id, 'dryness', { source: 'admin_confirmed' }) // admin picks a concern the customer listed
  let p = (await activePrimaries(id))[0]
  assert.deepEqual([p.concern.slug, p.source], ['dryness', 'admin_confirmed'])

  await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness', 'melasma'], primarySlug: 'melasma' })
  p = (await activePrimaries(id))[0]
  assert.equal(p.concern.slug, 'dryness', 'explicit customer primary must not override the admin choice')
  assert.ok((await rowsOf(id)).some((r) => r.concern.slug === 'melasma' && !r.removedAt), 'new customer concerns are still recorded')
  await svc.replaceCustomerConcerns(id, { slugs: ['melasma'] }) // customer drops everything else, even the admin concern
  assert.ok((await rowsOf(id)).some((r) => r.concern.slug === 'dryness' && r.source === 'admin_confirmed' && !r.removedAt), 'admin rows untouched')
  assert.equal((await activePrimaries(id))[0].concern.slug, 'dryness')
  await assertInvariants(id)
})

test('re-intake may change a customer-chosen primary, but a first mention only seeds a missing primary', { skip }, async () => {
  const { id } = await newLead()
  await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness'], primarySlug: 'acne' })
  await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness'], primarySlug: 'dryness' })
  assert.equal((await activePrimaries(id))[0].concern.slug, 'dryness')
  await svc.replaceCustomerConcerns(id, { slugs: ['acne', 'dryness', 'melasma'] }) // no explicit primary
  assert.equal((await activePrimaries(id))[0].concern.slug, 'dryness')
  await assertInvariants(id)
})

test('admin primary on a concern the customer later removes survives and stays primary', { skip }, async () => {
  const { id } = await newLead()
  await svc.replaceCustomerConcerns(id, { slugs: ['acne'] })
  await svc.setPrimary(id, 'acne', { source: 'admin_confirmed' })
  await svc.replaceCustomerConcerns(id, { slugs: ['dryness'] }) // customer removes acne
  const p = (await activePrimaries(id))[0]
  assert.deepEqual([p.concern.slug, p.source], ['acne', 'admin_confirmed'])
  await assertInvariants(id)
})
