// Origin for all API calls.
//   - Explicit VITE_API_URL always wins (local overrides / self-hosting).
//   - Local dev (no VITE_API_URL): point at the local backend, as before.
//   - Production build (no VITE_API_URL): same origin — vercel.json rewrites
//     /api/* to the Railway backend. Same-origin requests keep the admin
//     session cookie first-party, so it persists on mobile browsers
//     (Safari/iOS Chrome/blocked third-party cookies reject cross-site cookies).
const BASE_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:4000' : '')
console.log('[API] BASE_URL =', BASE_URL || '(same origin)')

// ── Protected fetch helper ────────────────────────────────────────────────────
//
// Wraps fetch for admin-only routes that require the session cookie.
// When the server returns 401 (session expired or cleared by a backend restart),
// it dispatches a browser-level 'session:expired' event so App.jsx can
// immediately show the login form — preventing the confusing "stale CRM" state
// where the UI looks loaded but every action silently fails with Unauthorised.

function _dispatchSessionExpired() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('session:expired'))
  }
}

async function protectedFetch(url, options = {}) {
  const res = await fetch(url, { credentials: 'include', ...options })
  const data = await res.json()
  if (res.status === 401) {
    _dispatchSessionExpired()
  }
  if (!res.ok) throw data
  return data
}

// ── Public form submissions ───────────────────────────────────────────────────

/**
 * Submit a skincare lead. Public — no auth cookie needed.
 */
export async function submitLead(formData) {
  const res = await fetch(`${BASE_URL}/api/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(formData),
  })
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

/**
 * Submit an academy registration. Public — no auth cookie needed.
 */
export async function submitAcademyRegistration(formData) {
  const res = await fetch(`${BASE_URL}/api/academy/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(formData),
  })
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

// ── Admin auth ────────────────────────────────────────────────────────────────
// Auth calls use raw fetch (not protectedFetch) — 401 here means
// "wrong password" or "not logged in yet", handled explicitly by the caller.

/**
 * Attempt admin login. Sends password to the server — never hardcode credentials here.
 * On success, the server sets an HTTP-only session cookie valid for 7 days.
 */
export async function loginAdmin(password, email) {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include', // Required to receive the session cookie
    body: JSON.stringify(email ? { email, password } : { password }),
  })
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

/**
 * Log out of admin. Destroys the server-side session and clears the cookie.
 */
export async function logoutAdmin() {
  const res = await fetch(`${BASE_URL}/api/auth/logout`, {
    method: 'POST',
    credentials: 'include',
  })
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

/**
 * Check whether the current session is still authenticated.
 * Used on page load to restore admin access without re-entering the password.
 * Throws (with 401) if not authenticated.
 */
export async function checkAdminSession() {
  const res = await fetch(`${BASE_URL}/api/auth/me`, {
    credentials: 'include',
  })
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

// ── CRM / Admin data ─────────────────────────────────────────────────────────
// All CRM calls go through protectedFetch, which adds credentials: 'include'
// and fires 'session:expired' if the server returns 401 (session was cleared
// by a backend restart or redeploy). App.jsx listens for that event and
// redirects to the login form automatically.

function buildQuery(params) {
  const clean = Object.fromEntries(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== '' && v !== null)
  )
  const qs = new URLSearchParams(clean).toString()
  return qs ? `?${qs}` : ''
}

export async function fetchLeads(params = {}) {
  return protectedFetch(`${BASE_URL}/api/leads${buildQuery(params)}`)
}

export async function fetchRegistrations(params = {}) {
  return protectedFetch(`${BASE_URL}/api/academy/registrations${buildQuery(params)}`)
}

export async function fetchStats() {
  return protectedFetch(`${BASE_URL}/api/stats`)
}

export async function updateLeadStatus(id, status) {
  return protectedFetch(`${BASE_URL}/api/leads/${id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
}

export async function updateRegistrationStatus(id, status) {
  return protectedFetch(`${BASE_URL}/api/academy/registrations/${id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
}

/**
 * Update premium delivery pipeline fields for a registration.
 * fields: { implementationStage, systemSetupStatus, deliveryNotes, deliveryOwner,
 *           implementationCallBooked, deliveryCompletedAt, implementationStatus }
 */
export async function updateImplementationDelivery(id, fields) {
  return protectedFetch(`${BASE_URL}/api/academy/registrations/${id}/delivery`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
}

/**
 * Toggle one or more task flags for a premium registration.
 * fields: { taskIntakeReviewed, taskScopeReady, taskCallBooked,
 *           taskBuildStarted, taskDeliveryComplete }
 */
export async function updateImplementationTasks(id, fields) {
  return protectedFetch(`${BASE_URL}/api/academy/registrations/${id}/tasks`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
}

/**
 * Trigger a manual operator action on an academy member.
 * action: 'resend-lesson' | 'unlock-next' | 'pause' | 'resume' |
 *         'complete-lesson' | 'graduate' | 'revoke'
 */
export async function academyOperatorAction(id, action) {
  return protectedFetch(`${BASE_URL}/api/academy/registrations/${id}/operator/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
}

// ── Academy Access Gate ───────────────────────────────────────────────────────

/**
 * Check whether a registration has completed payment.
 * Returns { paid: true, telegramBotLink, fullName, package } on success,
 * or { paid: false } if payment isn't confirmed yet.
 * Only call this from /academy/success — do NOT expose telegramBotLink elsewhere.
 */
export async function fetchAcademyAccess(registrationId) {
  const res = await fetch(`${BASE_URL}/api/academy/access/${encodeURIComponent(registrationId)}`)
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

// ── Academy Payment ───────────────────────────────────────────────────────────

/**
 * Save package choice for a registration and get the Paystack payment link.
 * Public — no auth cookie needed.
 */
export async function selectPackage(leadId, pkg) {
  const res = await fetch(`${BASE_URL}/api/academy/select-package`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadId, package: pkg }),
  })
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

// ── Conversion Tracking ───────────────────────────────────────────────────────

/**
 * Record a conversion event (click, signup, payment) against a Lead.
 * Best-effort — never throws; logs errors silently.
 *
 * @param {string}  leadId
 * @param {string}  type   academy_click | consult_click | academy_signup | academy_paid
 * @param {number}  [value]
 */
export async function trackConversion(leadId, type, value) {
  try {
    const body = { leadId, type }
    if (value != null) body.value = value
    await fetch(`${BASE_URL}/api/conversion/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    // Conversion tracking is non-blocking — swallow network errors silently
  }
}

// ── Phase 29: Flow Control ────────────────────────────────────────────────────

/**
 * Force a lead into a specific flow state from the CRM.
 * flow: one of the allowed currentFlow values
 * reason: optional human-readable reason for the audit log
 */
export async function updateLeadFlow(id, flow, reason = '') {
  return protectedFetch(`${BASE_URL}/api/leads/${id}/flow`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ flow, reason }),
  })
}

// ── Auto Reply Execution ──────────────────────────────────────────────────────

/**
 * Execute the initial reply send for a lead via Telegram relay.
 */
export async function sendInitialReply(id) {
  return protectedFetch(`${BASE_URL}/api/leads/${id}/send-initial-reply`, {
    method: 'POST',
  })
}

/**
 * Execute a follow-up send (1, 2, or 3) for a lead via Telegram relay.
 */
export async function sendFollowUp(id, num) {
  return protectedFetch(`${BASE_URL}/api/leads/${id}/send-followup-${num}`, {
    method: 'POST',
  })
}

// ── Conversion Engine — manual CRM actions ───────────────────────────────────

/**
 * Send a conversion offer immediately from the CRM.
 * actionType: 'product_offer' | 'consult_offer' | 'academy_offer' | 'resend_payment'
 */
export async function sendManualConversionAction(leadId, actionType, adminName = 'admin', note = '') {
  return protectedFetch(`${BASE_URL}/api/conversion/manual-action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadId, actionType, adminName, note }),
  })
}

/**
 * Resend the academy payment link to a lead via Telegram.
 */
export async function resendConversionPaymentLink(leadId, adminName = 'admin', note = '') {
  return protectedFetch(`${BASE_URL}/api/conversion/resend-payment-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadId, adminName, note }),
  })
}

/**
 * Send a custom operator-written conversion message to a lead immediately.
 */
export async function sendConversionCustomMessage(leadId, message, adminName = 'admin', note = '') {
  return protectedFetch(`${BASE_URL}/api/conversion/custom-message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadId, message, adminName, note }),
  })
}

/**
 * Fetch a context-aware message draft for the custom message modal.
 * Returns { draft: string } pre-filled with lead diagnosis/product context.
 */
export async function fetchConversionContext(leadId) {
  return protectedFetch(`${BASE_URL}/api/conversion/context/${encodeURIComponent(leadId)}`)
}

// ── Scraping / Import ─────────────────────────────────────────────────────────

/**
 * Trigger an Apify dataset import from the admin CRM.
 * Uses the existing browser session — no terminal or manual cookie copy needed.
 * Returns ImportSummary: { rawFetched, duplicatesSkipped, sentToProcessing,
 *   processed, qualifiedLeads, hot, warm, cold, rejected,
 *   droppedMissingText, droppedInvalidShape, errors }
 */
export async function importInstagramDataset(datasetId, platform = 'instagram') {
  return protectedFetch(`${BASE_URL}/api/scraping/apify/import-instagram`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ datasetId, platform }),
  })
}

/**
 * Check that the scraping route is live and whether the current browser
 * session is authenticated. Public — works even when not logged in.
 */
export async function fetchScrapingDebugAuth() {
  const res = await fetch(`${BASE_URL}/api/scraping/debug-auth`, {
    credentials: 'include',
  })
  return res.json()
}

/**
 * Extract valid post/reel URLs from a discovery dataset and save them as
 * comment_scrape_targets (pending).
 * Returns PrepareSummary: { rawItemsSeen, droppedInvalidShape, validCandidates,
 *   newTargetsSaved, duplicatesSkipped, invalidSkipped }
 */
export async function prepareInstagramComments(datasetId) {
  return protectedFetch(`${BASE_URL}/api/scraping/apify/prepare-instagram-comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ datasetId }),
  })
}

/**
 * Pick up to `limit` pending comment scrape targets and trigger an Apify run.
 * Returns HarvestResult: { pendingFound, targetsQueued, apifyRunId, apifyRunUrl,
 *   apifyRunStatus }
 */
export async function runInstagramComments(limit = 50) {
  return protectedFetch(`${BASE_URL}/api/scraping/apify/run-instagram-comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit }),
  })
}

/**
 * Fetch aggregate counts for comment_scrape_targets by status.
 * Returns: { pending, running, done, failed, total }
 */
export async function fetchCommentTargetStats() {
  return protectedFetch(`${BASE_URL}/api/scraping/comment-targets/stats`)
}

/**
 * Import a completed Apify comment-scrape dataset and convert commenters into leads.
 * Returns: { rawItems, normalizedCount, skippedInvalid, inserted, duplicates }
 */
export async function importInstagramCommentDataset(datasetId) {
  return protectedFetch(`${BASE_URL}/api/scraping/apify/import-instagram-comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ datasetId }),
  })
}

// ── Product Catalog ───────────────────────────────────────────────────────────

export async function fetchProducts(params = {}) {
  return protectedFetch(`${BASE_URL}/api/products${buildQuery(params)}`)
}

export async function createProduct(data) {
  return protectedFetch(`${BASE_URL}/api/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

export async function updateProduct(id, data) {
  return protectedFetch(`${BASE_URL}/api/products/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

export async function deactivateProduct(id) {
  return protectedFetch(`${BASE_URL}/api/products/${id}`, { method: 'DELETE' })
}

/**
 * Approve or reject a draft (n8n-ingested) product.
 * action: 'approve' | 'reject'
 */
export async function reviewProduct(id, action) {
  return protectedFetch(`${BASE_URL}/api/products/${id}/review`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
}

/**
 * Uploads a base64-encoded product image. { filename, contentType, dataBase64 }
 * Returns 503 if Supabase Storage isn't configured (SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY).
 */
export async function uploadProductImage(id, payload) {
  return protectedFetch(`${BASE_URL}/api/products/${id}/image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export async function ingestManualProducts(products) {
  return protectedFetch(`${BASE_URL}/api/products/ingest/manual`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ products }),
  })
}

export async function fetchIngestionLogs() {
  return protectedFetch(`${BASE_URL}/api/products/ingestion/logs`)
}

export async function matchProductsForLead(leadId) {
  return protectedFetch(`${BASE_URL}/api/products/match/${leadId}`)
}

export async function generateProductQuote(leadId) {
  return protectedFetch(`${BASE_URL}/api/products/quotes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadId }),
  })
}

export async function fetchQuotesForLead(leadId) {
  return protectedFetch(`${BASE_URL}/api/products/quotes/lead/${leadId}`)
}

export async function updateQuoteItem(quoteId, itemId, fields) {
  return protectedFetch(`${BASE_URL}/api/products/quotes/${quoteId}/items/${itemId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
}

export async function addQuoteItem(quoteId, productId, quantity = 1) {
  return protectedFetch(`${BASE_URL}/api/products/quotes/${quoteId}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productId, quantity }),
  })
}

export async function removeQuoteItem(quoteId, itemId) {
  return protectedFetch(`${BASE_URL}/api/products/quotes/${quoteId}/items/${itemId}`, {
    method: 'DELETE',
  })
}

export async function reviewQuote(quoteId, action) {
  return protectedFetch(`${BASE_URL}/api/products/quotes/${quoteId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
}

export async function restoreOriginalQuote(revisionId) {
  return protectedFetch(`${BASE_URL}/api/products/quotes/${revisionId}/restore-original`, { method: 'POST' })
}

export async function getLeadQuote(leadId) {
  return protectedFetch(`${BASE_URL}/api/products/leads/${leadId}/quote`)
}

export async function sendDiagnosisAndQuote(leadId, quoteId) {
  return protectedFetch(`${BASE_URL}/api/products/leads/${leadId}/send-quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quoteId: quoteId || undefined }),
  })
}

// ── Payments ──────────────────────────────────────────────────────────────────

export async function fetchPaymentTransactions(params = {}) {
  return protectedFetch(`${BASE_URL}/api/payments/transactions${buildQuery(params)}`)
}

// ── Fulfillment ───────────────────────────────────────────────────────────────

export async function fetchFulfillmentOrders(params = {}) {
  return protectedFetch(`${BASE_URL}/api/fulfillment/orders${buildQuery(params)}`)
}

export async function updateFulfillmentOrderStatus(orderId, status) {
  return protectedFetch(`${BASE_URL}/api/fulfillment/orders/${encodeURIComponent(orderId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
}

// ── Skin Images ───────────────────────────────────────────────────────────────

// ── Admin Command Center ──────────────────────────────────────────────────────

/**
 * Fetch the full operator command center payload.
 * Aggregates revenue, lead queues, fulfillment, consults, and system alerts.
 * Read-only — no mutations triggered.
 */
export async function fetchCommandCenter() {
  return protectedFetch(`${BASE_URL}/api/admin/command-center`)
}

export async function fetchFollowUpStatus() {
  return protectedFetch(`${BASE_URL}/api/admin/follow-ups/status`)
}

export async function pauseFollowUps() {
  return protectedFetch(`${BASE_URL}/api/admin/follow-ups/pause`, { method: 'POST' })
}

export async function resumeFollowUps() {
  return protectedFetch(`${BASE_URL}/api/admin/follow-ups/resume`, { method: 'POST' })
}

export async function fetchSkinImages(leadId) {
  return protectedFetch(`${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/skin-images`)
}

export async function updateSkinImage(leadId, imageId, payload) {
  return protectedFetch(
    `${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/skin-images/${encodeURIComponent(imageId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  )
}

/**
 * Fetches a skin photo through the authenticated backend proxy and returns it as a Blob.
 * Sends the admin session cookie via credentials: 'include' (works same-origin in
 * production and cross-origin in local dev, since the server allows credentials
 * for ALLOWED_ORIGINS). The Telegram URL is never involved in the browser.
 */
export async function fetchSkinImageFile(leadId, imageId) {
  const res = await fetch(
    `${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/skin-images/${encodeURIComponent(imageId)}/file`,
    { credentials: 'include' }
  )
  if (!res.ok) {
    if (res.status === 401) _dispatchSessionExpired()
    let message = 'Failed to load photo'
    try {
      const data = await res.json()
      if (data && data.message) message = data.message
    } catch {
      // non-JSON error body — keep default message
    }
    throw new Error(message)
  }
  return res.blob()
}

// ── Deep Consultation ─────────────────────────────────────────────────────────

export async function fetchDeepConsultation(leadId) {
  return protectedFetch(`${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/deep-consult`)
}

export async function markDeepConsultHumanReview(leadId, reason = '') {
  return protectedFetch(
    `${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/deep-consult/mark-human-review`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    }
  )
}

export async function sendHumanConsultOffer(leadId) {
  return protectedFetch(
    `${BASE_URL}/api/leads/${encodeURIComponent(leadId)}/deep-consult/send-human-offer`,
    { method: 'POST' }
  )
}

// ── Lead Acquisition Engine (Phase 32) ───────────────────────────────────────

export async function fetchAcquisitionStats() {
  return protectedFetch(`${BASE_URL}/api/admin/acquisition/stats`)
}

export async function triggerAcquisitionRun(country = 'NG') {
  return protectedFetch(`${BASE_URL}/api/admin/acquisition/trigger`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ country }),
  })
}

export async function previewAcquisitionRun(country = 'NG') {
  return protectedFetch(`${BASE_URL}/api/admin/acquisition/preview?country=${encodeURIComponent(country)}`)
}

export async function stopAcquisitionRun() {
  return protectedFetch(`${BASE_URL}/api/admin/acquisition/stop`, { method: 'POST' })
}

export async function fetchAcquisitionRunLog() {
  return protectedFetch(`${BASE_URL}/api/admin/acquisition/run-log`)
}

// ── Phase 36 — Human-Assisted Outreach Queue ─────────────────────────────────

export async function fetchOutreachQueue({
  status = 'pending',
  temperature = 'all',
  commentsOnly = true,
  limit = 100,
  minScore,
} = {}) {
  const params = new URLSearchParams({
    status,
    temperature,
    commentsOnly: commentsOnly ? 'true' : 'false',
    limit: String(limit),
  })
  if (minScore !== undefined) params.set('minScore', String(minScore))
  return protectedFetch(`${BASE_URL}/api/admin/outreach-queue?${params.toString()}`)
}

export async function updateOutreachStatus(id, status) {
  return protectedFetch(`${BASE_URL}/api/admin/outreach-queue/${encodeURIComponent(id)}`, {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ status }),
  })
}

// ── MICAHSKIN Conversion Engine (Phase 34 — MCE) ─────────────────────────────

/**
 * Per-lead timeline events (objections, clicks, follow-ups, route assignments).
 */
export async function fetchLeadTimeline(leadId, limit = 100) {
  return protectedFetch(`${BASE_URL}/api/mce/timeline/${encodeURIComponent(leadId)}?limit=${limit}`)
}

/**
 * Funnel-level conversion + revenue stats.
 */
export async function fetchMceFunnelStats() {
  return protectedFetch(`${BASE_URL}/api/mce/funnel/stats`)
}

/**
 * WhatsApp click rate + per-funnel click breakdown.
 */
export async function fetchMceWhatsAppStats() {
  return protectedFetch(`${BASE_URL}/api/mce/whatsapp/stats`)
}

/**
 * Top objections detected in inbound replies (default last 30 days).
 */
export async function fetchMceTopObjections({ days = 30, limit = 10 } = {}) {
  return protectedFetch(`${BASE_URL}/api/mce/objections/top?days=${days}&limit=${limit}`)
}

/**
 * City × funnel breakdown — feedback loop for the localiser.
 */
export async function fetchMceCityBreakdown(limit = 10) {
  return protectedFetch(`${BASE_URL}/api/mce/cities/breakdown?limit=${limit}`)
}

/**
 * Regenerate the WhatsApp CTA URL for a lead (e.g. after editing primary concern).
 */
export async function regenerateMceCta(leadId) {
  return protectedFetch(`${BASE_URL}/api/mce/whatsapp/cta/${encodeURIComponent(leadId)}`, {
    method: 'POST',
  })
}

/**
 * Re-run the conversation router on a lead — useful when the concern
 * or signal changes manually in the CRM.
 */
export async function reassignMceRoute(leadId, inboundText = '') {
  return protectedFetch(`${BASE_URL}/api/mce/router/reassign/${encodeURIComponent(leadId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inboundText }),
  })
}

/**
 * MCE follow-up due-counts + pause/resume.
 */
export async function fetchMceFollowUpStatus() {
  return protectedFetch(`${BASE_URL}/api/mce/follow-ups/status`)
}

export async function pauseMceFollowUps() {
  return protectedFetch(`${BASE_URL}/api/mce/follow-ups/pause`, { method: 'POST' })
}

export async function resumeMceFollowUps() {
  return protectedFetch(`${BASE_URL}/api/mce/follow-ups/resume`, { method: 'POST' })
}

// ── Content Intelligence Engine ───────────────────────────────────────────────────

/**
 * Get daily content queue for a specific date
 */
export async function fetchContentQueue(date = null) {
  const url = date
    ? `${BASE_URL}/api/content/queue?date=${date}`
    : `${BASE_URL}/api/content/queue`
  return protectedFetch(url)
}

/**
 * Generate a batch of 10 content pieces for today
 */
export async function generateContentBatch({ date = null, count = 10 } = {}) {
  return protectedFetch(`${BASE_URL}/api/content/generate-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date, count }),
  })
}

/**
 * Generate a single content piece
 */
export async function generateContentPiece(opts) {
  return protectedFetch(`${BASE_URL}/api/content/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  })
}

/**
 * Update content piece status (draft, approved, scheduled, posted, archived)
 */
export async function updateContentStatus(pieceId, status) {
  return protectedFetch(`${BASE_URL}/api/content/${encodeURIComponent(pieceId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
}

/**
 * Update content piece performance metrics (views, leads, conversions)
 */
export async function updateContentPerformance(pieceId, data) {
  return protectedFetch(`${BASE_URL}/api/content/${encodeURIComponent(pieceId)}/performance`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

/**
 * Save a content piece as a winning hook
 */
export async function saveContentHook(pieceId, performanceNote = null) {
  return protectedFetch(`${BASE_URL}/api/content/${encodeURIComponent(pieceId)}/save-hook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ performanceNote }),
  })
}

/**
 * Get winning hooks library with optional filters
 */
export async function fetchHookLibrary(filters = {}) {
  const params = new URLSearchParams()
  if (filters.platform) params.append('platform', filters.platform)
  if (filters.pillar) params.append('pillar', filters.pillar)
  if (filters.painCategory) params.append('painCategory', filters.painCategory)
  if (filters.limit) params.append('limit', filters.limit)

  const url = params.toString()
    ? `${BASE_URL}/api/content/hooks?${params.toString()}`
    : `${BASE_URL}/api/content/hooks`

  return protectedFetch(url)
}

/**
 * Deactivate a saved hook
 */
export async function deactivateHook(hookId) {
  return protectedFetch(`${BASE_URL}/api/content/hooks/${encodeURIComponent(hookId)}`, {
    method: 'DELETE',
  })
}

/**
 * Get content performance statistics
 */
export async function fetchContentStats({ days = 30 } = {}) {
  return protectedFetch(`${BASE_URL}/api/content/stats?days=${days}`)
}

/**
 * Get pain point categories
 */
export async function fetchPainCategories() {
  return protectedFetch(`${BASE_URL}/api/content/categories/pain`)
}

/**
 * Get content pillars
 */
export async function fetchPillars() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/pillars`)
}

/**
 * Get content platforms
 */
export async function fetchPlatforms() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/platforms`)
}

export async function fetchContentStyles() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/styles`)
}

export async function fetchObjectives() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/objectives`)
}

export async function fetchCtaStyles() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/cta-styles`)
}

// Pain Signal Database
export async function fetchPainSignals(filters = {}) {
  const params = new URLSearchParams()
  if (filters.painCategory) params.append('painCategory', filters.painCategory)
  if (filters.signalType)   params.append('signalType',   filters.signalType)
  if (filters.source)       params.append('source',       filters.source)
  if (filters.limit)        params.append('limit',        filters.limit)
  const qs = params.toString()
  return protectedFetch(`${BASE_URL}/api/content/signals${qs ? `?${qs}` : ''}`)
}

export async function addPainSignal(data) {
  return protectedFetch(`${BASE_URL}/api/content/signals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

export async function deletePainSignal(signalId) {
  return protectedFetch(`${BASE_URL}/api/content/signals/${encodeURIComponent(signalId)}`, {
    method: 'DELETE',
  })
}

export async function fetchTopPainSignals(limit = 20) {
  return protectedFetch(`${BASE_URL}/api/content/signals/top?limit=${limit}`)
}

export async function fetchSignalTypes() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/signal-types`)
}

export async function fetchSignalSources() {
  return protectedFetch(`${BASE_URL}/api/content/metadata/signal-sources`)
}

// Phase 40 — Generation Sessions & Lineage
export async function fetchGenerationSessions({ limit = 20, offset = 0 } = {}) {
  return protectedFetch(`${BASE_URL}/api/content/sessions?limit=${limit}&offset=${offset}`)
}

export async function fetchGenerationSession(sessionId) {
  return protectedFetch(`${BASE_URL}/api/content/sessions/${encodeURIComponent(sessionId)}`)
}

export async function markContentViewed(pieceId) {
  return protectedFetch(`${BASE_URL}/api/content/${encodeURIComponent(pieceId)}/viewed`, {
    method: 'POST',
  })
}

// ── Market Signal API (Comment Intelligence Pipeline) ─────────────────────────

export async function ingestMarketSignal(data) {
  return protectedFetch(`${BASE_URL}/api/market-signals/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

export async function analyzePendingSignals(limit = 10) {
  return protectedFetch(`${BASE_URL}/api/market-signals/analyze-pending`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit }),
  })
}

export async function analyzeMarketSignal(id) {
  return protectedFetch(`${BASE_URL}/api/market-signals/${encodeURIComponent(id)}/analyze`, {
    method: 'POST',
  })
}

export async function fetchMarketSignals(filters = {}) {
  const params = new URLSearchParams()
  if (filters.source)         params.append('source', filters.source)
  if (filters.status)         params.append('status', filters.status)
  if (filters.nicheCategory)  params.append('nicheCategory', filters.nicheCategory)
  if (filters.audienceSegment) params.append('audienceSegment', filters.audienceSegment)
  if (filters.limit)          params.append('limit', filters.limit)
  const qs = params.toString()
  return protectedFetch(`${BASE_URL}/api/market-signals${qs ? `?${qs}` : ''}`)
}

export async function fetchMarketInsights() {
  return protectedFetch(`${BASE_URL}/api/market-signals/insights`)
}

export async function fetchMarketHeatmap() {
  return protectedFetch(`${BASE_URL}/api/market-signals/heatmap`)
}

export async function fetchMarketTimeline(hours = 72) {
  return protectedFetch(`${BASE_URL}/api/market-signals/timeline?hours=${hours}`)
}

export async function fetchMarketStats() {
  return protectedFetch(`${BASE_URL}/api/market-signals/stats`)
}

export async function fetchTopPhrases(type = 'pain_point', limit = 20) {
  return protectedFetch(`${BASE_URL}/api/market-signals/phrases?type=${type}&limit=${limit}`)
}

// ── Funnel Analytics (assessment + bundle) ────────────────────────────────────
// The personalized skin assessment itself lives entirely inside the existing
// Telegram flow — there is no public web assessment API. This tracker is kept
// dormant for future use (e.g. Phase 2 bundle pages).

/**
 * Record a funnel event. Best-effort — never throws.
 * eventType: one of the ALLOWED_EVENT_TYPES in backend funnelEventService.js
 */
export async function trackFunnelEvent(eventType, { leadId, sessionId, bundleId, value, metadata } = {}) {
  try {
    await fetch(`${BASE_URL}/api/funnel/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType, leadId, sessionId, bundleId, value, metadata }),
    })
  } catch {
    // Analytics is non-blocking — swallow network errors silently
  }
}

// ── Product Bundles ────────────────────────────────────────────────────────────
// Admin CRUD (protected) + one public read. A Bundle is a curated collection of
// EXISTING SkincareProduct rows — the admin UI reuses fetchProducts() (already
// defined above) as the product selector; there is no second product API.

export async function fetchBundles(params = {}) {
  return protectedFetch(`${BASE_URL}/api/bundles${buildQuery(params)}`)
}

export async function fetchBundle(id) {
  return protectedFetch(`${BASE_URL}/api/bundles/${encodeURIComponent(id)}`)
}

export async function createBundle(payload) {
  return protectedFetch(`${BASE_URL}/api/bundles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export async function updateBundle(id, payload) {
  return protectedFetch(`${BASE_URL}/api/bundles/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export async function setBundleStatus(id, status) {
  return protectedFetch(`${BASE_URL}/api/bundles/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
}

export async function addBundleItem(id, productId) {
  return protectedFetch(`${BASE_URL}/api/bundles/${encodeURIComponent(id)}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productId }),
  })
}

export async function removeBundleItem(id, itemId) {
  return protectedFetch(`${BASE_URL}/api/bundles/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`, {
    method: 'DELETE',
  })
}

export async function reorderBundleItems(id, itemIds) {
  return protectedFetch(`${BASE_URL}/api/bundles/${encodeURIComponent(id)}/items/reorder`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds }),
  })
}

/**
 * Public — no auth cookie needed. Only ever returns a published bundle.
 */
export async function fetchPublicBundle(slug) {
  const res = await fetch(`${BASE_URL}/api/bundles/public/${encodeURIComponent(slug)}`)
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

// ── Dermatology Intelligence ─────────────────────────────────────────────────

/** Public — active skin-concern taxonomy for intake forms. */
export async function fetchSkinConcernTaxonomy() {
  const res = await fetch(`${BASE_URL}/api/skin-concerns`)
  const data = await res.json()
  if (!res.ok) throw data
  return data
}

const SKIN = `${BASE_URL}/api/admin/skin`
const jsonOpts = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })


export const fetchSkinAnalytics = (filters = {}) => protectedFetch(`${SKIN}/analytics${buildQuery(filters)}`)
export const fetchSkinConcernLeads = (filters = {}) => protectedFetch(`${SKIN}/leads${buildQuery(filters)}`)
export const fetchSkinTrends = (filters = {}, granularity = 'month') => protectedFetch(`${SKIN}/trends${buildQuery({ ...filters, granularity })}`)
export const fetchLeadSkinCensus = (leadId) => protectedFetch(`${SKIN}/leads/${encodeURIComponent(leadId)}/census`)
/** Census reconciliation: preview by default (no writes); pass apply=true to write. Super Admin only. */
export const reconcileSkinCensus = (apply = false) => protectedFetch(`${SKIN}/census/reconcile`, jsonOpts('POST', { apply }))
/** Authenticated CSV download using the active filters. */
export async function downloadSkinConcernExport(filters = {}) {
  const res = await fetch(`${SKIN}/export.csv${buildQuery(filters)}`, { credentials: 'include' })
  if (res.status === 401) _dispatchSessionExpired()
  if (!res.ok) throw new Error('Export failed')
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = 'skin-concern-leads.csv'
  a.click()
  URL.revokeObjectURL(url)
}

export const fetchLeadSkinConcerns = (leadId) => protectedFetch(`${SKIN}/leads/${encodeURIComponent(leadId)}/concerns`)
export const addLeadSkinConcern = (leadId, slug, primary = false) => protectedFetch(`${SKIN}/leads/${encodeURIComponent(leadId)}/concerns`, jsonOpts('POST', { slug, primary }))
export const setLeadPrimaryConcern = (leadId, slug) => protectedFetch(`${SKIN}/leads/${encodeURIComponent(leadId)}/concerns/primary`, jsonOpts('PUT', { slug }))
export const removeLeadSkinConcern = (leadId, slug) => protectedFetch(`${SKIN}/leads/${encodeURIComponent(leadId)}/concerns/${encodeURIComponent(slug)}`, { method: 'DELETE' })

export const fetchSkinAssessments = (status, leadId) => protectedFetch(`${SKIN}/assessments${buildQuery({ status, leadId })}`)
export const fetchSkinAssessment = (id) => protectedFetch(`${SKIN}/assessments/${encodeURIComponent(id)}`)
export const editSkinAssessment = (id, body) => protectedFetch(`${SKIN}/assessments/${encodeURIComponent(id)}`, jsonOpts('PATCH', body))
export const skinAssessmentAction = (id, action, body) => protectedFetch(`${SKIN}/assessments/${encodeURIComponent(id)}/${action}`, jsonOpts('POST', body))

// ── Admin accounts (Super Admin) and photo analysis ──────────────────────────
const ADMIN_USERS = `${BASE_URL}/api/admin/users`
export const fetchAdminUsers = () => protectedFetch(ADMIN_USERS)
export const createAdminUser = (body) => protectedFetch(ADMIN_USERS, jsonOpts('POST', body))
export const updateAdminUser = (id, body) => protectedFetch(`${ADMIN_USERS}/${encodeURIComponent(id)}`, jsonOpts('PATCH', body))
export const resetAdminUserPassword = (id, password) => protectedFetch(`${ADMIN_USERS}/${encodeURIComponent(id)}/reset-password`, jsonOpts('POST', { password }))
export const fetchAdminAudit = (params = {}) => protectedFetch(`${ADMIN_USERS}/audit/events${buildQuery(params)}`)
export const analyzeSkinAssessmentImages = (id, force = false) => skinAssessmentAction(id, 'analyze-images', { force })
