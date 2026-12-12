// Telegram Mini App API client. Authenticates every call with the signed Telegram initData.
const BASE_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:4000' : '')

async function request(initData, method, path, body) {
  const res = await fetch(`${BASE_URL}/api/miniapp${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `tma ${initData}` },
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try { json = await res.json() } catch { /* non-JSON error */ }
  if (!res.ok || !json?.success) {
    const err = new Error(json?.message || 'Something went wrong — please try again')
    err.status = res.status
    throw err
  }
  return json.data
}

export const getAdjustState = (initData, quoteId) => request(initData, 'GET', `/adjust/${encodeURIComponent(quoteId)}`)
export const getEligibleProducts = (initData, quoteId, { q = '', cursor = '' } = {}) => {
  const qs = new URLSearchParams({ limit: '12' })
  if (q) qs.set('q', q)
  if (cursor) qs.set('cursor', cursor)
  return request(initData, 'GET', `/adjust/${encodeURIComponent(quoteId)}/products?${qs}`)
}
export const submitAdjustment = (initData, quoteId, payload) => request(initData, 'POST', `/adjust/${encodeURIComponent(quoteId)}/submit`, payload)
