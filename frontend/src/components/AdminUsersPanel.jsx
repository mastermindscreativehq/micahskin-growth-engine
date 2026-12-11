import { useCallback, useEffect, useState } from 'react'
import { fetchAdminUsers, createAdminUser, updateAdminUser, resetAdminUserPassword, fetchAdminAudit } from '../api/index.js'

export const ROLE_LABELS = { super_admin: 'Super Admin', skincare_admin: 'Skincare Admin', clinical_reviewer: 'Clinical Reviewer' }
const ROLE_HELP = {
  super_admin: 'Everything, including admin accounts.',
  skincare_admin: 'CRM and skin reviews, may send approved reports. Cannot clear escalations.',
  clinical_reviewer: 'Skin reviews only: approve, escalate, clear escalations. Cannot send to customers or open the CRM.',
}

/** Super Admin only (the API enforces this; the tab is also hidden for other roles). */
export default function AdminUsersPanel() {
  const [users, setUsers] = useState([])
  const [audit, setAudit] = useState([])
  const [form, setForm] = useState({ email: '', name: '', role: 'skincare_admin', password: '' })
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    fetchAdminUsers().then((r) => setUsers(r.data || [])).catch((e) => setError(e.message || 'Failed to load admins'))
    fetchAdminAudit({ take: 50 }).then((r) => setAudit(r.data || [])).catch(() => {})
  }, [])
  useEffect(load, [load])

  const run = async (fn) => {
    setBusy(true); setError(null)
    try { await fn(); load() } catch (e) { setError(e.message || 'Action failed') } finally { setBusy(false) }
  }

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <h2 className="text-base font-bold">Admin accounts</h2>
        <p className="text-xs text-gray-500">Each person signs in with their own email and password. Every review action records who did it and in which role.</p>
        {error && <p className="mt-2 text-sm text-red-600" role="alert">{error}</p>}
        <table className="mt-3 w-full text-left text-xs">
          <thead><tr className="text-gray-500"><th className="py-1">Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last login</th><th /></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-t border-gray-100">
                <td className="py-1.5">{u.name}</td>
                <td>{u.email}</td>
                <td>
                  <select className="form-input !w-auto !py-0.5 text-xs" value={u.role} disabled={busy} aria-label={`Role for ${u.email}`}
                    onChange={(e) => run(() => updateAdminUser(u.id, { role: e.target.value }))}>
                    {Object.entries(ROLE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                </td>
                <td>{u.isActive ? 'Active' : 'Deactivated'}</td>
                <td>{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'never'}</td>
                <td className="space-x-2 text-right">
                  <button className="underline" disabled={busy} onClick={() => run(() => updateAdminUser(u.id, { isActive: !u.isActive }))}>{u.isActive ? 'Deactivate' : 'Reactivate'}</button>
                  <button className="underline" disabled={busy} onClick={() => {
                    const pw = window.prompt(`New password for ${u.email} (min 12 characters)`)
                    if (pw) run(() => resetAdminUserPassword(u.id, pw))
                  }}>Reset password</button>
                </td>
              </tr>
            ))}
            {!users.length && <tr><td colSpan={6} className="py-3 text-gray-400">No individual accounts yet. The shared ADMIN_PASSWORD still works until you create the first Super Admin below; after that it is disabled.</td></tr>}
          </tbody>
        </table>
      </section>

      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <h3 className="text-sm font-semibold">Add an admin</h3>
        <form className="mt-2 grid gap-2 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); run(async () => { await createAdminUser(form); setForm({ email: '', name: '', role: form.role, password: '' }) }) }}>
          <input className="form-input text-xs" aria-label="Name" placeholder="Full name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          <input className="form-input text-xs" aria-label="Email" type="email" placeholder="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          <select className="form-input text-xs" aria-label="Role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            {Object.entries(ROLE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <input className="form-input text-xs" aria-label="Initial password" type="password" autoComplete="new-password" placeholder="Initial password (min 12 characters)" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={12} />
          <p className="text-xs text-gray-500 sm:col-span-2">{ROLE_HELP[form.role]}</p>
          <button className="rounded border border-gray-400 px-3 py-1.5 text-xs font-medium disabled:opacity-40 sm:col-span-2" disabled={busy}>Create admin</button>
        </form>
      </section>

      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <h3 className="text-sm font-semibold">Recent admin activity</h3>
        <ul className="mt-2 space-y-0.5 text-xs text-gray-600">
          {audit.map((e) => <li key={e.id}>{new Date(e.createdAt).toLocaleString()} — {String(e.action).replace(/_/g, ' ')} {e.targetType ? `(${e.targetType})` : ''} · {e.actor}</li>)}
          {!audit.length && <li className="text-gray-400">No activity recorded yet.</li>}
        </ul>
      </section>
    </div>
  )
}
