'use strict'

// Admin account management and the admin audit trail. Super Admin only.
const { Router } = require('express')
const requireAuth = require('../middleware/requireAuth')
const adminAuth = require('../services/adminAuthService')

const router = Router()
router.use(requireAuth.permission('users:manage'))

const wrap = (fn) => async (req, res) => {
  try {
    const data = await fn(req)
    res.json({ success: true, data })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message })
    console.error('[AdminUsers] unexpected error:', err.message)
    res.status(500).json({ success: false, message: 'Unexpected error' })
  }
}

router.get('/', wrap(() => adminAuth.listUsers()))

router.post('/', wrap(async (req) => {
  const user = await adminAuth.createUser(req.body || {})
  await adminAuth.audit(req, 'admin_created', { targetType: 'admin_user', targetId: user.id, meta: { email: user.email, role: user.role } })
  return user
}))

router.patch('/:id', wrap(async (req) => {
  const { name, role, isActive } = req.body || {}
  const { before, after } = await adminAuth.updateUser(req.params.id, { name, role, isActive })
  await adminAuth.audit(req, 'admin_updated', {
    targetType: 'admin_user', targetId: after.id,
    meta: { roleBefore: before.role, roleAfter: after.role, activeBefore: before.isActive, activeAfter: after.isActive },
  })
  return after
}))

router.post('/:id/reset-password', wrap(async (req) => {
  const user = await adminAuth.resetPassword(req.params.id, req.body?.password)
  await adminAuth.audit(req, 'admin_password_reset', { targetType: 'admin_user', targetId: user.id })
  return { id: user.id }
}))

router.get('/audit/events', wrap((req) => adminAuth.listAudit({ take: req.query.take, skip: req.query.skip, action: req.query.action })))

module.exports = router
