// Pure state helpers for the Telegram Mini App product editor. All edits stay local until submit.
// Prices here are for DISPLAY only — the backend recomputes every price from the catalogue/quote.

export function initLines(items) {
  return items.map((i) => ({
    key: i.baseItemId, baseItemId: i.baseItemId, productId: i.productId, name: i.name,
    imageUrl: i.imageUrl, unitPrice: i.unitPrice, quantity: i.quantity, removed: false,
  }))
}

export const activeLines = (lines) => lines.filter((l) => !l.removed)
export const estimateTotal = (lines) => activeLines(lines).reduce((s, l) => s + l.unitPrice * l.quantity, 0)

export function setQuantity(lines, key, qty, max) {
  const q = Math.min(max, Math.max(1, Math.round(qty) || 1))
  return lines.map((l) => (l.key === key ? { ...l, quantity: q } : l))
}

export const setRemoved = (lines, key, removed) => lines.map((l) => (l.key === key ? { ...l, removed } : l))

export function addProduct(lines, product, maxItems) {
  if (lines.some((l) => !l.removed && l.productId === product.id)) return lines
  if (activeLines(lines).length >= maxItems) return lines
  const existing = lines.find((l) => l.productId === product.id)
  if (existing) return lines.map((l) => (l === existing ? { ...l, removed: false, quantity: 1 } : l))
  return [...lines, { key: `new:${product.id}`, baseItemId: null, productId: product.id, name: product.name, imageUrl: product.imageUrl, unitPrice: product.price, quantity: 1, removed: false }]
}

export function hasChanges(lines, original) {
  const act = activeLines(lines)
  if (act.length !== original.length) return true
  return act.some((l) => !l.baseItemId || original.find((o) => o.baseItemId === l.baseItemId)?.quantity !== l.quantity)
}

/** Submission body: ids + quantities only (no prices), as the backend expects. */
export function buildSubmission(lines, budgetText) {
  const items = activeLines(lines).map((l) => (l.baseItemId ? { baseItemId: l.baseItemId, quantity: l.quantity } : { productId: l.productId, quantity: l.quantity }))
  const digits = String(budgetText || '').trim()
  return { items, budget: digits ? digits : null }
}

export const naira = (n) => `₦${Number(n || 0).toLocaleString('en-NG')}`
