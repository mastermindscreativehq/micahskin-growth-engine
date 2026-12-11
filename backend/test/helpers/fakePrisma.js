'use strict'

/**
 * Minimal in-memory Prisma fake for the dermatology services. It enforces the same
 * unique constraints the real schema declares (P2002) so constraint-dependent logic
 * (duplicate rejection, single primary, idempotent delivery) is exercised for real.
 * It does NOT prove database behaviour — see skinAnalytics.test.js for SQL execution.
 */

let seq = 0
const id = () => 'id_' + ++seq

function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k])
      if ('hasSome' in v) return (row[k] || []).some((x) => v.hasSome.includes(x))
      if ('not' in v) return row[k] !== v.not
      if ('gte' in v) return row[k] >= v.gte
      return true
    }
    return row[k] === v
  })
}

const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k] && k in row).map((k) => [k, row[k]])) : row)

function table(name, { uniques = [], defaults = () => ({}) } = {}) {
  const rows = []
  const t = {
    rows,
    async create({ data }) {
      const row = { id: id(), createdAt: new Date(), updatedAt: new Date(), ...defaults(), ...data }
      for (const u of uniques) {
        if (u.some((k) => row[k] == null)) continue // NULLs never collide (Postgres semantics)
        if (rows.some((r) => u.every((k) => r[k] === row[k]))) {
          throw Object.assign(new Error(`Unique constraint failed on ${name}.${u.join(',')}`), { code: 'P2002' })
        }
      }
      rows.push(row)
      return { ...row }
    },
    async findMany({ where, orderBy, take, select } = {}) {
      let out = rows.filter((r) => matches(r, where)).map((r) => pick({ ...r }, select))
      if (take) out = out.slice(0, take)
      return out
    },
    async count({ where } = {}) {
      return rows.filter((r) => matches(r, where)).length
    },
    async findFirst({ where } = {}) {
      const r = rows.find((x) => matches(x, where))
      return r ? { ...r } : null
    },
    async findUnique({ where, select }) {
      const r = rows.find((x) => matches(x, where))
      return r ? pick({ ...r }, select) : null
    },
    async update({ where, data }) {
      const r = rows.find((x) => matches(x, where))
      if (!r) throw new Error('Record not found')
      const next = { ...r, ...data, updatedAt: new Date() }
      for (const u of uniques) {
        if (u.some((k) => next[k] == null)) continue
        if (rows.some((o) => o !== r && u.every((k) => o[k] === next[k]))) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
        }
      }
      Object.assign(r, next)
      return { ...r }
    },
    async updateMany({ where, data }) {
      const hit = rows.filter((x) => matches(x, where))
      hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }))
      return { count: hit.length }
    },
    async upsert({ where, create, update }) {
      const r = rows.find((x) => matches(x, where))
      return r ? t.update({ where, data: update }) : t.create({ data: create })
    },
  }
  return t
}

function createFakePrisma() {
  const p = {
    skinConcernCategory: table('cat', { uniques: [['slug']] }),
    skinConcern: table('concern', { uniques: [['slug']], defaults: () => ({ isActive: true }) }),
    leadSkinConcern: table('lsc', {
      uniques: [['leadId', 'concernId', 'source'], ['primaryKey']],
      defaults: () => ({ isPrimary: false, primaryKey: null, removedAt: null, removedBy: null, confidence: null, note: null }),
    }),
    skinAssessment: table('assessment', { uniques: [['consultationId']], defaults: () => ({ approvedVersion: null, approvedBy: null, approvedAt: null, sentAt: null, adminNotes: null }) }),
    skinAssessmentEvent: table('event'),
    skinAssessmentDelivery: table('delivery', { uniques: [['idempotencyKey']], defaults: () => ({ error: null, sentAt: null, message: null }) }),
    lead: table('lead'),
    messageLog: table('messageLog'),
    flowEventLog: table('flowEventLog'),
    deepConsultation: table('consult'),
    leadSkinImage: table('image'),
    adminUser: table('adminUser', { uniques: [['email']], defaults: () => ({ isActive: true, lastLoginAt: null }) }),
    adminAuditEvent: table('adminAudit'),
    skincareProduct: table('product'),
  }

  // include support for the read paths the services use
  const origCatFind = p.skinConcernCategory.findMany
  p.skinConcernCategory.findMany = async (args = {}) => {
    const cats = await origCatFind(args)
    const inc = args.include?.concerns
    return cats.map((c) => ({
      ...c,
      concerns: inc ? p.skinConcern.rows.filter((k) => k.categoryId === c.id && matches(k, inc.where)).map((k) => ({ ...k })) : undefined,
    }))
  }
  const origLscFind = p.leadSkinConcern.findMany
  p.leadSkinConcern.findMany = async (args = {}) => {
    const rows = await origLscFind(args)
    if (!args.include?.concern) return rows
    return rows.map((r) => {
      const concern = p.skinConcern.rows.find((c) => c.id === r.concernId)
      const category = p.skinConcernCategory.rows.find((c) => c.id === concern.categoryId)
      return { ...r, concern: { ...concern, category } }
    })
  }
  const origConcernFind = p.skinConcern.findMany
  p.skinConcern.findMany = async (args = {}) => origConcernFind({ ...args, where: args.where })
  p.skincareProduct.findMany = async ({ where }) => p.skincareProduct.rows.filter((r) => matches(r, where)).map((r) => ({ ...r }))

  const origAssessFind = p.skinAssessment.findUnique
  p.skinAssessment.findUnique = async (args) => {
    const r = await origAssessFind(args)
    if (!r || !args.include) return r
    const by = (t) => t.rows.filter((x) => x.assessmentId === r.id).map((x) => ({ ...x }))
    return { ...r, events: by(p.skinAssessmentEvent), deliveries: by(p.skinAssessmentDelivery) }
  }

  p.$queryRaw = async () => [] // lead row lock: no-op in the fake (real locking is tested against Postgres)
  p.$transaction = async (cb) => cb(p)
  return p
}

module.exports = { createFakePrisma }
