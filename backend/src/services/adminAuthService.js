'use strict'

/**
 * Individual admin identities, roles and the admin audit trail.
 *
 * Roles
 *   super_admin      everything, including user management
 *   skincare_admin   CRM + skin review operations incl. sending approved reports
 *   clinical_reviewer  skin review only: reads escalated cases, adds notes and returns findings to Super Admin;
 *                      cannot approve or send to customers, or open the wider CRM
 *
 * A session created before individual accounts existed (shared ADMIN_PASSWORD, no admin object)
 * is treated as a "legacy" super admin so deploying this change does not log anyone out.
 */

const crypto = require('crypto')
const prisma = require('../lib/prisma')

const ROLES = ['super_admin', 'skincare_admin', 'clinical_reviewer']
const ALL = ROLES
const PERMISSIONS = {
  'users:manage': ['super_admin'],
  'skin:view': ALL,
  'skin:edit': ALL, // report text, internal notes, concerns
  'skin:edit_assessment': ['super_admin'], // diagnosis text: Super Admin only
  'skin:approve': ['super_admin'], // approval of the final edited version: Super Admin only
  'skin:reject': ALL,
  'skin:escalate': ALL,
  'skin:request_info': ALL,
  'skin:clear_escalation': ['super_admin', 'clinical_reviewer'], // return documented findings to Super Admin review (not approval)
  'skin:clinical_notes': ['super_admin', 'clinical_reviewer'], // clinical review notes + escalation alert retry
  'skin:send': ['super_admin', 'skincare_admin'],
  'skin:analyze_images': ALL,
  'skin:analytics': ['super_admin', 'skincare_admin'],
  'skin:reconcile': ['super_admin'], // historical census reconciliation writes many rows
  'images:view': ALL,
  'quote:approve': ['super_admin'], // approve a product quote, mark it sent, or send it to the customer
}

class AdminAuthError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const can = (role, permission) => !!PERMISSIONS[permission]?.includes(role)
const permissionsFor = (role) => Object.keys(PERMISSIONS).filter((p) => can(role, p))

// ── Passwords (scrypt, per-user salt) ─────────────────────────────────────────

const MIN_PASSWORD = 12

function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(String(password), salt, 64)
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored || '').split('$')
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false
  const expected = Buffer.from(hashHex, 'hex')
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length)
  return crypto.timingSafeEqual(actual, expected)
}

function assertPasswordStrength(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new AdminAuthError(`Password must be at least ${MIN_PASSWORD} characters`)
  }
}

// ── Throttle (in-memory, per process: slows guessing; not a substitute for a WAF) ──

const failures = new Map()
const MAX_FAILS = 5
const LOCK_MS = 15 * 60 * 1000

function throttleCheck(key) {
  const f = failures.get(key)
  if (f && f.count >= MAX_FAILS && Date.now() < f.until) throw new AdminAuthError('Too many failed attempts. Try again later.', 429)
}
function throttleFail(key) {
  const f = failures.get(key)
  const count = (f && Date.now() < f.until + LOCK_MS ? f.count : 0) + 1
  failures.set(key, { count, until: Date.now() + LOCK_MS })
}
const throttleClear = (key) => failures.delete(key)

// ── Users ─────────────────────────────────────────────────────────────────────

const publicUser = (u) => u && ({
  id: u.id, email: u.email, name: u.name, role: u.role, isActive: u.isActive, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt,
})
const normEmail = (e) => String(e || '').trim().toLowerCase()

async function activeUserCount() {
  try {
    return await prisma.adminUser.count({ where: { isActive: true } })
  } catch (err) {
    if (err?.code === 'P2021') return 0 // table not created yet (SQL not applied): behave exactly as before individual accounts
    throw err // any other DB error must NOT re-enable the shared password
  }
}

async function listUsers() {
  return (await prisma.adminUser.findMany({ orderBy: { createdAt: 'asc' } })).map(publicUser)
}

async function createUser({ email, name, role, password }) {
  const e = normEmail(email)
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new AdminAuthError('A valid email is required')
  if (!ROLES.includes(role)) throw new AdminAuthError(`Role must be one of: ${ROLES.join(', ')}`)
  if (!String(name || '').trim()) throw new AdminAuthError('Name is required')
  assertPasswordStrength(password)
  try {
    return publicUser(await prisma.adminUser.create({ data: { email: e, name: String(name).trim().slice(0, 100), role, passwordHash: hashPassword(password) } }))
  } catch (err) {
    if (err?.code === 'P2002') throw new AdminAuthError('An admin with this email already exists', 409)
    throw err
  }
}

async function assertNotLastSuperAdmin(user, next) {
  const losesSuper = user.role === 'super_admin' && user.isActive && ((next.role && next.role !== 'super_admin') || next.isActive === false)
  if (!losesSuper) return
  const others = await prisma.adminUser.count({ where: { role: 'super_admin', isActive: true, id: { not: user.id } } })
  if (!others) throw new AdminAuthError('Cannot remove or deactivate the last active Super Admin', 409)
}

async function updateUser(id, { name, role, isActive }) {
  const user = await prisma.adminUser.findUnique({ where: { id } })
  if (!user) throw new AdminAuthError('Admin not found', 404)
  const data = {}
  if (name !== undefined) { if (!String(name).trim()) throw new AdminAuthError('Name is required'); data.name = String(name).trim().slice(0, 100) }
  if (role !== undefined) { if (!ROLES.includes(role)) throw new AdminAuthError(`Role must be one of: ${ROLES.join(', ')}`); data.role = role }
  if (isActive !== undefined) data.isActive = !!isActive
  await assertNotLastSuperAdmin(user, data)
  const updated = await prisma.adminUser.update({ where: { id }, data })
  liveCache.delete(id)
  return { before: publicUser(user), after: publicUser(updated) }
}

async function resetPassword(id, password) {
  assertPasswordStrength(password)
  const user = await prisma.adminUser.findUnique({ where: { id } })
  if (!user) throw new AdminAuthError('Admin not found', 404)
  await prisma.adminUser.update({ where: { id }, data: { passwordHash: hashPassword(password) } })
  return publicUser(user)
}

async function changeOwnPassword(id, current, next) {
  const user = await prisma.adminUser.findUnique({ where: { id } })
  if (!user || !verifyPassword(current, user.passwordHash)) throw new AdminAuthError('Current password is incorrect', 401)
  assertPasswordStrength(next)
  await prisma.adminUser.update({ where: { id }, data: { passwordHash: hashPassword(next) } })
}

const DUMMY_HASH = hashPassword('not-a-real-password-for-timing')

/** Verifies email + password. Always runs one scrypt so unknown emails are not distinguishable by timing. */
async function authenticate(email, password) {
  const e = normEmail(email)
  throttleCheck(e)
  const user = e ? await prisma.adminUser.findUnique({ where: { email: e } }) : null
  const ok = verifyPassword(password, user ? user.passwordHash : DUMMY_HASH)
  if (!user || !ok || !user.isActive) {
    throttleFail(e)
    return null
  }
  throttleClear(e)
  await prisma.adminUser.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } }).catch(() => {})
  return publicUser(user)
}

// ── Request principal ─────────────────────────────────────────────────────────

const liveCache = new Map() // id -> { at, user }
const LIVE_TTL_MS = 15 * 1000

async function liveUser(id) {
  const hit = liveCache.get(id)
  if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit.user
  const user = await prisma.adminUser.findUnique({ where: { id } })
  const value = user && user.isActive ? publicUser(user) : null
  liveCache.set(id, { at: Date.now(), user: value })
  return value
}

/**
 * The acting admin for a request, or null. The role is re-read from the database (short cache) so a
 * deactivation or role change takes effect without waiting for the session to expire.
 */
async function principalOf(req) {
  const s = req.session
  if (!s || !s.authenticated) return null
  if (s.admin?.id) {
    const u = await liveUser(s.admin.id)
    return u ? { id: u.id, role: u.role, name: u.name, email: u.email, legacy: false } : null
  }
  // Bootstrap session (shared password): valid only until the first individual account exists.
  if ((await activeUserCount()) > 0) return null
  return { id: null, role: 'super_admin', name: 'Legacy admin', email: null, legacy: true }
}

/** Stable actor string stored on assessment events: admin:<id>:<role> (legacy sessions: admin:legacy-<hash>:super_admin). */
function actorOf(req) {
  const p = req.admin
  if (p?.id) return `admin:${p.id}:${p.role}`
  const h = crypto.createHash('sha256').update(String(req.sessionID || 'unknown')).digest('hex').slice(0, 8)
  return `admin:legacy-${h}:${p?.role || 'super_admin'}`
}

/** Append-only audit record. Never throws: auditing must not break the action it describes. */
async function audit(req, action, { targetType = null, targetId = null, meta = null } = {}) {
  try {
    const p = req && req.admin
    await prisma.adminAuditEvent.create({
      data: { adminId: p?.id || null, actor: req ? actorOf(req) : 'system', role: p?.role || null, action, targetType, targetId, meta },
    })
  } catch (err) {
    console.error('[AdminAudit] write failed:', err.message)
  }
}

async function listAudit({ take = 100, skip = 0, action } = {}) {
  return prisma.adminAuditEvent.findMany({
    where: action ? { action } : {}, orderBy: { createdAt: 'desc' }, take: Math.min(Number(take) || 100, 500), skip: Number(skip) || 0,
  })
}

module.exports = {
  AdminAuthError, ROLES, PERMISSIONS, MIN_PASSWORD,
  can, permissionsFor, hashPassword, verifyPassword,
  activeUserCount, throttleCheck, throttleFail, throttleClear, listUsers, createUser, updateUser, resetPassword, changeOwnPassword, authenticate,
  principalOf, actorOf, audit, listAudit,
  _clearCaches: () => { liveCache.clear(); failures.clear() },
}
