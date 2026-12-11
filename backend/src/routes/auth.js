const { Router } = require('express')
const adminAuth = require('../services/adminAuthService')

const router = Router()

const fail = (res, err) => res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Request failed' })

/**
 * POST /api/auth/login
 * Body: { email, password }  -> individual admin account (preferred)
 *       { password }         -> legacy shared ADMIN_PASSWORD, accepted ONLY while no active individual
 *                               admin account exists (bootstrap / pre-migration). Once any account exists
 *                               the shared password stops working so every action is attributable.
 * The password is never echoed. On success the session carries only { id } of the admin; the role is
 * re-read from the database on every request.
 */
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {}
  try {
    if (email) {
      const user = await adminAuth.authenticate(email, password)
      if (!user) {
        await adminAuth.audit({ sessionID: req.sessionID }, 'login_failed', { meta: { email: String(email).slice(0, 120).toLowerCase() } })
        return res.status(401).json({ success: false, message: 'Invalid email or password' })
      }
      req.session.authenticated = true
      req.session.admin = { id: user.id }
      req.admin = { id: user.id, role: user.role }
      await adminAuth.audit(req, 'login', { targetType: 'admin_user', targetId: user.id })
      return res.json({ success: true, role: user.role, name: user.name })
    }

    // Legacy shared password.
    if ((await adminAuth.activeUserCount()) > 0) {
      return res.status(401).json({ success: false, message: 'Sign in with your email and password' })
    }
    const adminPassword = (process.env.ADMIN_PASSWORD || '').trim()
    if (!adminPassword) {
      console.error('❌ ADMIN_PASSWORD env var is not set — legacy admin login is disabled')
      return res.status(500).json({ success: false, message: 'Server misconfiguration: ADMIN_PASSWORD not set' })
    }
    adminAuth.throttleCheck('legacy')
    if (!password || password !== adminPassword) {
      adminAuth.throttleFail('legacy')
      return res.status(401).json({ success: false, message: 'Invalid password' })
    }
    adminAuth.throttleClear('legacy')
    req.session.authenticated = true
    req.session.admin = undefined
    await adminAuth.audit({ sessionID: req.sessionID, admin: { role: 'super_admin' } }, 'bootstrap_login')
    return res.json({ success: true, role: 'super_admin', legacy: true })
  } catch (err) {
    return fail(res, err)
  }
})

/** POST /api/auth/logout — destroys the server-side session and clears the cookie. */
router.post('/logout', async (req, res) => {
  const principal = await adminAuth.principalOf(req).catch(() => null)
  if (principal?.id) { req.admin = principal; await adminAuth.audit(req, 'logout') }
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ success: false, message: 'Logout failed' })
    res.clearCookie('sid')
    return res.json({ success: true })
  })
})

/** GET /api/auth/me — session check plus the caller's role and permissions (for hiding unavailable UI). */
router.get('/me', async (req, res) => {
  try {
    const p = await adminAuth.principalOf(req)
    if (!p) return res.status(401).json({ success: false, authenticated: false })
    return res.json({
      success: true, authenticated: true,
      role: p.role, name: p.name, email: p.email, legacy: p.legacy, permissions: adminAuth.permissionsFor(p.role),
    })
  } catch (err) {
    return fail(res, err)
  }
})

/** POST /api/auth/change-password { current, next } — individual accounts only. */
router.post('/change-password', async (req, res) => {
  try {
    const p = await adminAuth.principalOf(req)
    if (!p || !p.id) return res.status(401).json({ success: false, message: 'Sign in with an individual admin account' })
    await adminAuth.changeOwnPassword(p.id, req.body?.current, req.body?.next)
    req.admin = p
    await adminAuth.audit(req, 'password_changed', { targetType: 'admin_user', targetId: p.id })
    return res.json({ success: true })
  } catch (err) {
    return fail(res, err)
  }
})

module.exports = router
