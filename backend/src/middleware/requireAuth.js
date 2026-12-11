/**
 * requireAuth middleware
 *
 * Protects admin API routes by verifying the server-side session.
 * Sessions come from POST /api/auth/login: individual admin accounts (email + password), or the
 * legacy shared ADMIN_PASSWORD only while no individual account exists.
 *
 *   requireAuth                   any signed-in admin EXCEPT a Clinical Reviewer (wider CRM is off-limits to them)
 *   requireAuth.anyRole           any signed-in admin, all roles
 *   requireAuth.permission(perm)  signed-in admin whose role holds the permission (see adminAuthService.PERMISSIONS)
 *
 * On success req.admin = { id, role, name, email, legacy }.
 */
const adminAuth = require('../services/adminAuthService')

async function gate(req, res, next, { allowClinical, permission }) {
  try {
    const principal = await adminAuth.principalOf(req)
    if (!principal) {
      if (req.session && req.session.authenticated && req.session.admin) req.session.authenticated = false // account removed/deactivated
      return res.status(401).json({ success: false, message: 'Unauthorised' })
    }
    if (permission ? !adminAuth.can(principal.role, permission) : (!allowClinical && principal.role === 'clinical_reviewer')) {
      return res.status(403).json({ success: false, message: 'Your role is not permitted to do this' })
    }
    req.admin = principal
    return next()
  } catch (err) {
    console.error('[requireAuth] failed:', err.message)
    return res.status(500).json({ success: false, message: 'Authorisation check failed' })
  }
}

function requireAuth(req, res, next) {
  return gate(req, res, next, { allowClinical: false })
}
requireAuth.anyRole = (req, res, next) => gate(req, res, next, { allowClinical: true })
requireAuth.permission = (permission) => (req, res, next) => gate(req, res, next, { allowClinical: true, permission })

module.exports = requireAuth
