'use strict'

// In-memory stand-in for the Prisma where/orderBy/cursor semantics used by productEligibilityService.
// Supports: equality, not, gt, gte, lt, in, notIn, hasSome, has, isEmpty, contains(insensitive), NOT, OR, AND.
// It proves the app's filter LOGIC; it does not prove SQL behaviour.

function evalWhere(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'NOT') return !evalWhere(row, v)
    if (k === 'OR') return v.some((w) => evalWhere(row, w))
    if (k === 'AND') return v.every((w) => evalWhere(row, w))
    const val = row[k]
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      return Object.entries(v).every(([op, arg]) => {
        switch (op) {
          case 'not': return arg === null ? val != null : val !== arg
          case 'gt': return val != null && val > arg
          case 'gte': return val != null && val >= arg
          case 'lt': return val != null && val < arg
          case 'in': return arg.includes(val)
          case 'notIn': return !arg.includes(val)
          case 'hasSome': return (val || []).some((x) => arg.includes(x))
          case 'has': return (val || []).includes(arg)
          case 'isEmpty': return ((val || []).length === 0) === arg
          case 'contains': return String(val || '').toLowerCase().includes(String(arg).toLowerCase())
          case 'mode': return true
          default: throw new Error('catalogueFake: unsupported operator ' + op)
        }
      })
    }
    return (val === undefined ? null : val) === v
  })
}

function productTable(rows) {
  const cmp = (orderBy) => (a, b) => {
    for (const o of [].concat(orderBy || [])) {
      const [k, dir] = Object.entries(o)[0]
      if (a[k] < b[k]) return dir === 'desc' ? 1 : -1
      if (a[k] > b[k]) return dir === 'desc' ? -1 : 1
    }
    return 0
  }
  return {
    rows,
    stats: { findManyCalls: 0, maxTake: 0 },
    async findMany({ where, orderBy, take, skip = 0, cursor } = {}) {
      this.stats.findManyCalls++
      if (take) this.stats.maxTake = Math.max(this.stats.maxTake, take)
      let out = rows.filter((r) => evalWhere(r, where)).sort(cmp(orderBy))
      if (cursor) { const i = out.findIndex((r) => r.id === cursor.id); out = out.slice(i + 1 + Math.max(0, skip - 1)) } else out = out.slice(skip)
      if (take) out = out.slice(0, take)
      return out.map((r) => ({ ...r }))
    },
    async count({ where } = {}) { return rows.filter((r) => evalWhere(r, where)).length },
    async findUnique({ where }) { const r = rows.find((x) => evalWhere(x, where)); return r ? { ...r } : null },
    async findFirst({ where } = {}) { const r = rows.find((x) => evalWhere(x, where)); return r ? { ...r } : null },
  }
}

module.exports = { evalWhere, productTable }
