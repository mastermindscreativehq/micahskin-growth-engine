import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { getAdjustState, getEligibleProducts, submitAdjustment } from '../api/miniapp.js'
import { initLines, activeLines, estimateTotal, setQuantity, setRemoved, addProduct, hasChanges, buildSubmission, naira } from '../lib/miniAppCart.js'

// Telegram Mini App: compact product editor. All edits are local; ONE submit at the end.
function loadTelegramScript() {
  if (window.Telegram?.WebApp) return Promise.resolve(window.Telegram.WebApp)
  return new Promise((resolve) => {
    const s = document.createElement('script')
    s.src = 'https://telegram.org/js/telegram-web-app.js'
    s.onload = () => resolve(window.Telegram?.WebApp || null)
    s.onerror = () => resolve(null)
    document.head.appendChild(s)
  })
}

function Thumb({ src, name }) {
  return src
    ? <img src={src} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover bg-gray-100" loading="lazy" />
    : <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-lg font-semibold text-brand-600">{String(name || '?').charAt(0)}</div>
}

export default function MiniAppAdjustPage() {
  const [params] = useSearchParams()
  const quoteId = params.get('q') || ''
  const [phase, setPhase] = useState('loading') // loading | error | blocked | edit | done
  const [message, setMessage] = useState('')
  const [state, setState] = useState(null)
  const [lines, setLines] = useState([])
  const [budget, setBudget] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState('')
  const [showAdd, setShowAdd] = useState(false)
  const [search, setSearch] = useState('')
  const [catalogue, setCatalogue] = useState({ products: [], nextCursor: null, reason: null, loading: false, loaded: false })
  const initDataRef = useRef('')
  const tgRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const tg = await loadTelegramScript()
      if (cancelled) return
      tgRef.current = tg
      const initData = tg?.initData || ''
      if (!tg || !initData || !quoteId) {
        setMessage('Please open this editor from the "Adjust My Products" button in your Telegram chat.')
        return setPhase('error')
      }
      initDataRef.current = initData
      tg.ready(); tg.expand()
      try {
        const data = await getAdjustState(initData, quoteId)
        if (cancelled) return
        setState(data); setLines(initLines(data.items))
        if (!data.canAdjust) { setMessage(data.blockedReason || 'This quote can no longer be adjusted here.'); return setPhase('blocked') }
        setPhase('edit')
      } catch (err) { if (!cancelled) { setMessage(err.message); setPhase('error') } }
    })()
    return () => { cancelled = true }
  }, [quoteId])

  async function loadProducts({ reset = false } = {}) {
    setCatalogue((c) => ({ ...c, loading: true }))
    try {
      const d = await getEligibleProducts(initDataRef.current, quoteId, { q: search, cursor: reset ? '' : catalogue.nextCursor || '' })
      setCatalogue((c) => ({ products: reset ? d.products : [...c.products, ...d.products], nextCursor: d.nextCursor, reason: d.reason, loading: false, loaded: true }))
    } catch (err) { setCatalogue((c) => ({ ...c, loading: false, loaded: true })); setFormError(err.message) }
  }
  useEffect(() => { if (showAdd) loadProducts({ reset: true }) /* eslint-disable-next-line */ }, [showAdd])

  const total = useMemo(() => estimateTotal(lines), [lines])
  const act = activeLines(lines)
  const changed = state ? hasChanges(lines, state.items) || budget.trim() !== '' : false
  const maxQty = state?.limits.maxQuantity || 10
  const inList = new Set(act.map((l) => l.productId).filter(Boolean))

  async function onSubmit() {
    setFormError('')
    if (act.length === 0) return setFormError('Keep at least one product.')
    setSubmitting(true)
    try {
      await submitAdjustment(initDataRef.current, quoteId, buildSubmission(lines, budget))
      setPhase('done')
      setTimeout(() => tgRef.current?.close?.(), 2500)
    } catch (err) { setFormError(err.message) } finally { setSubmitting(false) }
  }

  if (phase === 'loading') return <div className="p-6 text-center text-sm text-gray-500">Loading your quote…</div>
  if (phase === 'error' || phase === 'blocked') return <div className="mx-auto max-w-md p-6 text-center text-sm text-gray-700">{message}</div>
  if (phase === 'done') {
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <div className="text-4xl">✅</div>
        <h1 className="mt-3 text-lg font-semibold text-gray-900">Changes submitted</h1>
        <p className="mt-2 text-sm text-gray-600">Our team will review your request and send an updated quote. Nothing changes until it is approved. You can close this window.</p>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-md pb-32 text-gray-900">
      <header className="px-4 pt-4">
        <h1 className="text-lg font-semibold">Adjust My Products</h1>
        <p className="text-xs text-gray-500">Make all your changes here, then submit once.</p>
      </header>

      <ul className="mt-3 divide-y divide-gray-100 border-y border-gray-100 bg-white">
        {lines.map((l) => (
          <li key={l.key} className={`flex items-center gap-3 px-4 py-3 ${l.removed ? 'opacity-40' : ''}`}>
            <Thumb src={l.imageUrl} name={l.name} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{l.name}</p>
              <p className="text-xs text-gray-500">{naira(l.unitPrice)} each</p>
              {!l.removed && <p className="text-xs font-semibold text-gray-800">{naira(l.unitPrice * l.quantity)}</p>}
            </div>
            {l.removed ? (
              <button className="rounded-lg border border-gray-200 px-2 py-1 text-xs" onClick={() => setLines(setRemoved(lines, l.key, false))}>Undo</button>
            ) : (
              <div className="flex items-center gap-1">
                <button aria-label="Decrease" className="h-8 w-8 rounded-lg border border-gray-200 text-lg leading-none disabled:opacity-30" disabled={l.quantity <= 1} onClick={() => setLines(setQuantity(lines, l.key, l.quantity - 1, maxQty))}>−</button>
                <span className="w-6 text-center text-sm tabular-nums">{l.quantity}</span>
                <button aria-label="Increase" className="h-8 w-8 rounded-lg border border-gray-200 text-lg leading-none disabled:opacity-30" disabled={l.quantity >= maxQty} onClick={() => setLines(setQuantity(lines, l.key, l.quantity + 1, maxQty))}>+</button>
                <button aria-label="Remove" className="ml-1 h-8 w-8 rounded-lg text-red-500" onClick={() => setLines(setRemoved(lines, l.key, true))}>🗑</button>
              </div>
            )}
          </li>
        ))}
      </ul>

      <section className="px-4 pt-4">
        <button className="w-full rounded-xl border border-brand-200 bg-brand-50 py-2.5 text-sm font-medium text-brand-700" onClick={() => setShowAdd((v) => !v)}>
          {showAdd ? 'Hide products' : '＋ Add products for your skin concerns'}
        </button>
        {showAdd && (
          <div className="mt-3">
            {state.concerns?.length > 0 && <p className="mb-2 text-xs text-gray-500">Matched to your recorded concerns: {state.concerns.join(', ')}</p>}
            <form className="mb-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); loadProducts({ reset: true }) }}>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search matching products" className="min-w-0 flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm" />
              <button className="rounded-lg border border-gray-200 px-3 text-sm">Search</button>
            </form>
            {catalogue.loaded && catalogue.products.length === 0 && !catalogue.loading && (
              <p className="rounded-lg bg-gray-50 p-3 text-xs text-gray-600">
                {catalogue.reason ? 'We can’t suggest extra products for your current concerns here. Our team can help you directly.' : 'No more matching products are available right now.'}
              </p>
            )}
            <ul className="space-y-2">
              {catalogue.products.map((p) => (
                <li key={p.id} className="flex items-center gap-3 rounded-xl border border-gray-100 bg-white p-2">
                  <Thumb src={p.imageUrl} name={p.name} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{p.name}</p>
                    <p className="text-xs text-gray-500">{naira(p.price)}{p.matchedConcerns?.length ? ` · ${p.matchedConcerns.join(', ')}` : ''}</p>
                    {p.keyIngredients?.length > 0 && <p className="truncate text-[11px] text-gray-400">Key ingredients: {p.keyIngredients.join(', ')}</p>}
                  </div>
                  <button disabled={inList.has(p.id)} className="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40" onClick={() => setLines(addProduct(lines, p, state.limits.maxItems))}>{inList.has(p.id) ? 'Added' : 'Add'}</button>
                </li>
              ))}
            </ul>
            {catalogue.nextCursor && <button disabled={catalogue.loading} className="mt-2 w-full rounded-lg border border-gray-200 py-2 text-sm" onClick={() => loadProducts()}>{catalogue.loading ? 'Loading…' : 'Show more'}</button>}
          </div>
        )}
      </section>

      <section className="px-4 pt-4">
        <label className="text-sm font-medium" htmlFor="budget">Preferred budget (optional)</label>
        <input id="budget" inputMode="numeric" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="e.g. 25000" className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm" />
      </section>

      <footer className="fixed inset-x-0 bottom-0 border-t border-gray-100 bg-white px-4 py-3">
        <div className="mx-auto max-w-md">
          <div className="mb-2 flex items-baseline justify-between">
            <span className="text-sm text-gray-600">Estimated total</span>
            <span className="text-lg font-semibold tabular-nums">{naira(total)}</span>
          </div>
          {formError && <p className="mb-2 text-xs text-red-600">{formError}</p>}
          <button disabled={submitting || !changed || act.length === 0} onClick={onSubmit} className="w-full rounded-xl bg-brand-600 py-3 text-sm font-semibold text-white disabled:opacity-40">
            {submitting ? 'Submitting…' : 'Submit changes'}
          </button>
          <p className="mt-1.5 text-center text-[11px] text-gray-400">Final prices are confirmed by our team. Changes are a request until approved.</p>
        </div>
      </footer>
    </div>
  )
}
