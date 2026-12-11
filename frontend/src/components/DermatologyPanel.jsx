import { Fragment, useEffect, useMemo, useState, useCallback } from 'react'
import {
  fetchSkinConcernTaxonomy, fetchSkinAnalytics, fetchSkinConcernLeads, downloadSkinConcernExport,
  fetchSkinTrends, fetchLeadSkinCensus, reconcileSkinCensus,
  fetchLeadSkinConcerns, addLeadSkinConcern, setLeadPrimaryConcern, removeLeadSkinConcern,
  fetchSkinAssessments, fetchSkinAssessment, editSkinAssessment, skinAssessmentAction,
  analyzeSkinAssessmentImages, fetchSkinImageFile, checkAdminSession,
} from '../api/index.js'

const STATUS_STYLE = {
  draft: 'bg-gray-100 text-gray-600',
  pending_review: 'bg-amber-100 text-amber-800',
  needs_information: 'bg-blue-100 text-blue-800',
  escalated: 'bg-red-100 text-red-700',
  approved: 'bg-green-100 text-green-700',
  rejected: 'bg-gray-200 text-gray-600',
  sent: 'bg-emerald-100 text-emerald-800',
}
const REVIEW_STATUSES = ['pending_review', 'needs_information', 'escalated', 'approved', 'sent', 'rejected']
const label = (s) => String(s || '').replace(/_/g, ' ')
const cap = (s) => { const t = String(s || ''); return t.charAt(0).toUpperCase() + t.slice(1) }

function StatusBadge({ status }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[status] || 'bg-gray-100 text-gray-600'}`}>{label(status)}</span>
}

function Tile({ title, value, onClick, tone = '' }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag onClick={onClick} className={`rounded-lg border border-gray-200 bg-white p-3 text-left ${onClick ? 'hover:bg-gray-50' : ''}`}>
      <p className="text-xs text-gray-500">{title}</p>
      <p className={`text-xl font-bold tabular-nums ${tone}`}>{value ?? '—'}</p>
    </Tag>
  )
}

// ── Lead concern editor (admin_confirmed source) ─────────────────────────────

export function LeadConcernEditor({ leadId, taxonomy, onChanged }) {
  const [rows, setRows] = useState([])
  const [pick, setPick] = useState('')
  const [err, setErr] = useState(null)

  const load = useCallback(() => {
    fetchLeadSkinConcerns(leadId).then((r) => setRows(r.data || [])).catch((e) => setErr(e.message || 'Failed to load'))
  }, [leadId])
  useEffect(load, [load])

  const run = async (fn) => {
    setErr(null)
    try { await fn(); load(); onChanged && onChanged() } catch (e) { setErr(e.message || 'Action failed') }
  }
  const active = rows.filter((r) => !r.removedAt)
  const slugs = [...new Set(active.map((r) => r.slug))]
  const all = taxonomy.flatMap((c) => c.concerns)

  return (
    <div className="space-y-2 text-sm">
      {err && <p className="text-xs text-red-600">{err}</p>}
      <ul className="space-y-1">
        {slugs.map((slug) => {
          const mine = active.filter((r) => r.slug === slug)
          const primary = mine.some((r) => r.isPrimary)
          return (
            <li key={slug} className="flex flex-wrap items-center gap-2">
              <span className={primary ? 'font-semibold' : ''}>{primary ? '★ ' : ''}{mine[0].name}</span>
              <span className="text-xs text-gray-400">{[...new Set(mine.map((r) => label(r.source)))].join(', ')}</span>
              {!primary && <button className="text-xs text-brand-600 underline" onClick={() => run(() => setLeadPrimaryConcern(leadId, slug))}>make primary</button>}
              <button className="text-xs text-red-600 underline" onClick={() => run(() => removeLeadSkinConcern(leadId, slug))}>remove</button>
            </li>
          )
        })}
        {!slugs.length && <li className="text-xs text-gray-400">No concerns recorded.</li>}
      </ul>
      <div className="flex gap-2">
        <select className="form-input !py-1 text-xs" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Add concern">
          <option value="">Add a concern…</option>
          {all.filter((c) => !slugs.includes(c.slug)).map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
        </select>
        <button disabled={!pick} className="rounded border border-gray-200 px-2 text-xs disabled:opacity-40" onClick={() => run(async () => { await addLeadSkinConcern(leadId, pick, !slugs.length); setPick('') })}>Add</button>
      </div>
    </div>
  )
}

// ── Skin Intelligence Census (rendered inside the Command Center) ────────────

const EMPTY_FILTERS = {
  from: '', to: '', category: '', concern: '', primary: '', secondary: '', skinType: '', leadSource: '', status: '', channel: '',
  infoSource: '', verification: '', hasConcern: '', needsReview: '',
}
const SKIN_TYPES = ['oily', 'dry', 'combination', 'normal', 'sensitive', 'other', 'not_recorded']
const VERIFY_STYLE = {
  admin_confirmed: 'bg-green-100 text-green-700', customer_reported: 'bg-blue-100 text-blue-700',
  ai_suggested: 'bg-purple-100 text-purple-700', none: 'bg-gray-100 text-gray-500',
}
const VERIFY_LABEL = { admin_confirmed: 'Admin confirmed', customer_reported: 'Customer reported', ai_suggested: 'AI suggested (unverified)', none: 'Not recorded' }
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString() : '—')

function VerifyBadge({ v }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs ${VERIFY_STYLE[v] || VERIFY_STYLE.none}`}>{VERIFY_LABEL[v] || label(v)}</span>
}

function Bars({ counts }) {
  const max = Math.max(1, ...counts)
  return (
    <span className="inline-flex h-5 items-end gap-px" aria-label="trend">
      {counts.map((c, i) => <span key={i} title={String(c)} className="w-1.5 bg-brand-400" style={{ height: `${Math.max(8, (c / max) * 100)}%` }} />)}
    </span>
  )
}

function BreakdownList({ title, rows, onPick }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-3">
      <h4 className="mb-1 text-xs font-semibold text-gray-600">{title}</h4>
      <ul className="space-y-0.5 text-xs">
        {rows.map((r) => (
          <li key={r.key} className={`flex justify-between gap-2 ${onPick ? 'cursor-pointer hover:text-brand-700' : ''}`} onClick={onPick ? () => onPick(r) : undefined}>
            <span>{r.name}</span><span className="tabular-nums text-gray-500">{r.leads}{r.pct != null ? ` (${r.pct}%)` : ''}</span>
          </li>
        ))}
        {!rows.length && <li className="text-gray-400">None</li>}
      </ul>
    </div>
  )
}

/** Presentational: everything arrives as props so the markup can be tested without a server. */
export function CensusView({ data, trends, set, filters }) {
  const trendBy = Object.fromEntries((trends?.series || []).map((s) => [s.slug, s.counts]))
  const inc = data.incomplete
  const flat = (groups) => groups.flatMap((g) => g.concerns.slice(0, 3).map((c) => ({ key: g.group + c.slug, name: `${label(g.group)} — ${c.name}`, leads: c.leads })))
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <Tile title="Total CRM leads" value={data.totalLeads} />
        <Tile title="Leads with a recorded concern" value={data.totalLeadsWithConcerns} onClick={() => set('hasConcern', 'yes')} />
        <Tile title="Leads with none recorded" value={data.leadsWithoutConcerns} tone="text-gray-600" onClick={() => set('hasConcern', 'no')} />
        <Tile title="Concern assignments" value={data.totalAssignments} />
        <Tile title="Distinct primary concerns" value={data.uniquePrimaryConcerns} />
        <Tile title="Distinct secondary concerns" value={data.uniqueSecondaryConcerns} />
        <Tile title="Pending clinical review" value={data.review.pending_review} tone="text-amber-700" onClick={() => set('status', 'pending_review')} />
        <Tile title="Escalated" value={data.review.escalated} tone="text-red-700" onClick={() => set('status', 'escalated')} />
        <Tile title="Approved" value={data.review.approved} tone="text-green-700" onClick={() => set('status', 'approved')} />
        <Tile title="Sent reports" value={data.review.sent} tone="text-emerald-700" onClick={() => set('status', 'sent')} />
      </div>
      <p className="text-xs text-gray-500" data-testid="census-note">
        <strong>How to read this.</strong> A lead is counted once in the lead totals however many concerns it has, and once under each concern it holds.
        A concern assignment is one lead + one concern (a customer and an AI row for the same concern count once). &quot;None recorded&quot; means missing information,
        not that the person has no skin problem. Assessments are counted separately and are not concerns. Dates filter by when the lead entered the CRM.
      </p>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <BreakdownList title="Incomplete skin information" rows={[
          { key: 'a', name: 'No recorded concern', leads: inc.noRecordedConcern },
          { key: 'b', name: 'Only the generic “Other”', leads: inc.onlyGenericOther },
          { key: 'c', name: 'Concerns but no primary', leads: inc.noPrimaryConcern },
          { key: 'd', name: 'AI-suggested only (unverified)', leads: inc.aiSuggestedOnly },
          { key: 'e', name: 'No skin type recorded', leads: inc.noSkinType },
          { key: 'f', name: 'Needs manual classification', leads: inc.needsManualClassification },
        ]} onPick={(r) => (r.key === 'f' ? set('needsReview', '1') : r.key === 'a' ? set('hasConcern', 'no') : r.key === 'e' ? set('skinType', 'not_recorded') : null)} />
        <BreakdownList title="Most reported combinations" rows={data.combinations.map((c, i) => ({ key: i, name: c.concerns.map((x) => x.name).join(' + '), leads: c.leads }))} />
        <BreakdownList title="Primary concerns" rows={data.primaryBreakdown.map((c) => ({ key: c.slug, name: c.name, leads: c.leads, pct: c.pct }))} onPick={(r) => set('primary', r.key)} />
        <BreakdownList title="Secondary concerns" rows={data.secondaryBreakdown.map((c) => ({ key: c.slug, name: c.name, leads: c.leads, pct: c.pct }))} onPick={(r) => set('secondary', r.key)} />
        <BreakdownList title="Top concerns by lead source" rows={flat(data.bySource)} />
        <BreakdownList title="Top concerns by skin type" rows={flat(data.bySkinType)} />
      </div>

      <div className="flex flex-wrap gap-2">
        {data.categories.map((c) => (
          <button key={c.slug} onClick={() => set('category', c.slug)}
            className={`rounded-full border px-3 py-1 text-xs ${filters.category === c.slug ? 'border-brand-500 bg-brand-50' : 'border-gray-200'}`}>
            {c.name}: <strong>{c.leads}</strong> ({c.pct}%)
          </button>
        ))}
      </div>

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs text-gray-500">
            <tr>
              <th className="p-2">Concern</th><th className="p-2">Unique leads</th><th className="p-2">% of leads with a concern</th>
              <th className="p-2">Primary</th><th className="p-2">Secondary</th><th className="p-2">Trend ({trends?.granularity || 'month'})</th>
            </tr>
          </thead>
          <tbody>
            {data.concerns.map((c) => (
              <tr key={c.slug} className="cursor-pointer border-t border-gray-100 hover:bg-gray-50" onClick={() => set('concern', c.slug)}>
                <td className="p-2 font-medium">{c.name}</td>
                <td className="p-2 tabular-nums">{c.leads}</td>
                <td className="p-2 tabular-nums">{c.pct}%</td>
                <td className="p-2 tabular-nums">{c.primaryLeads}</td>
                <td className="p-2 tabular-nums">{c.secondaryLeads}</td>
                <td className="p-2">{trendBy[c.slug] ? <Bars counts={trendBy[c.slug]} /> : <span className="text-xs text-gray-300">—</span>}</td>
              </tr>
            ))}
            {!data.concerns.length && <tr><td colSpan={6} className="p-3 text-center text-xs text-gray-400">No recorded concerns match these filters.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  )
}

const TL_STYLE = { lead: 'bg-gray-400', concern: 'bg-brand-500', consultation: 'bg-blue-500', assessment: 'bg-amber-500' }

/** Consolidated skin history for one lead. Presentational. */
export function LeadCensusView({ d, taxonomy, onChanged }) {
  const active = d.concerns.filter((c) => !c.removedAt)
  const l = d.lead
  return (
    <div className="space-y-3 text-xs" data-testid="lead-census">
      <div className="grid gap-1 sm:grid-cols-2">
        <p><strong>Lead source:</strong> {l.sourcePlatform}{l.sourceType ? ` · ${l.sourceType}` : ''} · {fmtDate(l.createdAt)}</p>
        <p><strong>Skin type:</strong> {label(l.skinType)}{l.telegramSkinType ? ` (“${l.telegramSkinType}”)` : ''}</p>
        <p><strong>Contact:</strong> {[l.email, l.phone].filter(Boolean).join(' · ') || '—'}</p>
        <p><strong>Form main concern:</strong> {label(l.skinConcern) || '—'}</p>
      </div>
      <div>
        <h5 className="font-semibold">What the customer wrote (original text, unchanged)</h5>
        {l.message && <p className="whitespace-pre-wrap text-gray-700">{l.message}</p>}
        {l.telegramConcern && <p className="text-gray-700">Telegram concern: {l.telegramConcern}</p>}
        {!l.message && !l.telegramConcern && <p className="text-gray-400">Nothing recorded.</p>}
      </div>
      <div>
        <h5 className="font-semibold">Recorded concerns (primary ★, others secondary)</h5>
        <ul className="space-y-0.5">
          {d.concerns.map((c) => (
            <li key={c.id} className={c.removedAt ? 'text-gray-400 line-through' : ''}>
              {c.isPrimary ? '★ ' : ''}<strong>{c.name}</strong> <VerifyBadge v={c.verification} />
              <span className="text-gray-500"> · {c.origin === 'reconciled' ? `reconciled from ${c.originField}` : 'recorded live'} · {fmtDate(c.recordedAt)}{c.confidence ? ` · keyword match ${c.confidence}` : ''}{c.removedAt ? ` · removed ${fmtDate(c.removedAt)}` : ''}</span>
            </li>
          ))}
          {!d.concerns.length && <li className="text-gray-400">No concern recorded yet (this is missing information, not an absence of a skin problem).</li>}
        </ul>
        {(l.primaryConcern || l.secondaryConcern) && <p className="mt-1 text-gray-500">Rule-engine diagnosis fields (not confirmed): primary “{l.primaryConcern || '—'}”, secondary “{l.secondaryConcern || '—'}”.</p>}
      </div>
      {d.aiObservations.length > 0 && (
        <div>
          <h5 className="font-semibold">AI photo observations (not a diagnosis)</h5>
          {d.aiObservations.map((o) => (
            <div key={o.imageId}>
              <ul className="list-disc pl-5">{o.observations.map((x, i) => <li key={i}>{x.area}: {x.description}{x.confidence ? ` (confidence ${x.confidence})` : ''}</li>)}</ul>
              {o.riskFlags.length > 0 && <p className="font-semibold text-red-700">Risk flags: {o.riskFlags.map(label).join(', ')}</p>}
            </div>
          ))}
        </div>
      )}
      <div>
        <h5 className="font-semibold">Consultations ({d.consultations.length})</h5>
        <ul>{d.consultations.map((c) => <li key={c.id}>{label(c.status)} · stage {c.currentStage} · {fmtDate(c.createdAt)}{c.needsHumanReview ? ' · human review requested' : ''}</li>)}</ul>
      </div>
      <div>
        <h5 className="font-semibold">Assessments and review</h5>
        <ul>{d.assessments.map((a) => <li key={a.id}><StatusBadge status={a.status} /> v{a.version} · {a.channel} · {fmtDate(a.createdAt)}{a.escalationRequired ? ' · requires clinical review' : ''}</li>)}</ul>
        {d.clinicalReview.length > 0 && <p className="text-gray-600">Approved by a clinical reviewer account: {d.clinicalReview.length} time(s). This is a review decision, not a stored diagnosis.</p>}
        {!d.assessments.length && <p className="text-gray-400">No assessment yet.</p>}
      </div>
      <div>
        <h5 className="font-semibold">Timeline</h5>
        <ul className="space-y-0.5">
          {d.timeline.map((t, i) => (
            <li key={i} className="flex items-center gap-2"><span className={`h-2 w-2 rounded-full ${TL_STYLE[t.type] || 'bg-gray-300'}`} /><span className="text-gray-500">{fmtDate(t.at)}</span> {t.text}</li>
          ))}
        </ul>
      </div>
      {taxonomy && (
        <div>
          <h5 className="mb-1 font-semibold">Admin classification ({active.length} active)</h5>
          <LeadConcernEditor leadId={l.id} taxonomy={taxonomy} onChanged={onChanged} />
        </div>
      )}
    </div>
  )
}

const selCls = 'form-input !py-1 text-xs'

export function SkinConcernAnalyticsSection() {
  const [taxonomy, setTaxonomy] = useState([])
  const [filters, setFilters] = useState(EMPTY_FILTERS)
  const [data, setData] = useState(null)
  const [trends, setTrends] = useState(null)
  const [granularity, setGranularity] = useState('month')
  const [list, setList] = useState({ rows: [], total: 0, page: 1 })
  const [open, setOpen] = useState(null)
  const [detail, setDetail] = useState(null)
  const [perms, setPerms] = useState([])
  const [recon, setRecon] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    fetchSkinConcernTaxonomy().then((r) => setTaxonomy(r.data || [])).catch(() => {})
    checkAdminSession().then((r) => setPerms(r.permissions || [])).catch(() => {})
  }, [])

  const load = useCallback(() => {
    setError(null)
    fetchSkinAnalytics(filters).then((r) => setData(r.data)).catch((e) => setError(e.message || 'Analytics failed'))
    fetchSkinConcernLeads({ ...filters, page: 1 }).then((r) => setList(r.data)).catch(() => {})
    fetchSkinTrends(filters, granularity).then((r) => setTrends(r.data)).catch(() => setTrends(null))
  }, [filters, granularity])
  useEffect(load, [load])

  const set = (k, v) => setFilters((f) => ({ ...f, [k]: v }))
  const more = () => fetchSkinConcernLeads({ ...filters, page: list.page + 1 }).then((r) => setList((l) => ({ ...r.data, rows: [...l.rows, ...r.data.rows] })))
  const concerns = useMemo(() => taxonomy.flatMap((c) => c.concerns), [taxonomy])
  const toggle = (id) => {
    if (open === id) { setOpen(null); setDetail(null); return }
    setOpen(id); setDetail(null)
    fetchLeadSkinCensus(id).then((r) => setDetail(r.data)).catch((e) => setError(e.message || 'Could not load lead'))
  }
  const runRecon = async (apply) => {
    if (apply && !window.confirm('Write historical skin information into the unified concern table? Existing data is never modified or deleted, and the run is safe to repeat.')) return
    try { setRecon((await reconcileSkinCensus(apply)).data); if (apply) load() } catch (e) { setError(e.message || 'Reconciliation failed') }
  }
  const SelectConcern = ({ k, ph }) => (
    <select className={selCls} value={filters[k]} onChange={(e) => set(k, e.target.value)} aria-label={ph}>
      <option value="">{`Any ${ph.toLowerCase()}`}</option>
      {concerns.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
    </select>
  )

  return (
    <section className="space-y-4" aria-label="Skin intelligence census">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-bold text-gray-900">Skin Concerns — Intelligence Census</h2>
        <div className="flex flex-wrap gap-2">
          <button className="rounded border border-gray-200 px-3 py-1 text-xs" onClick={() => setFilters(EMPTY_FILTERS)}>Clear filters</button>
          <button className="rounded border border-gray-200 px-3 py-1 text-xs" onClick={() => downloadSkinConcernExport(filters).catch((e) => setError(e.message))}>Export CSV</button>
          {perms.includes('skin:reconcile') && <button className="rounded border border-gray-200 px-3 py-1 text-xs" onClick={() => runRecon(false)}>Preview historical reconciliation</button>}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <input type="date" className={selCls} value={filters.from} onChange={(e) => set('from', e.target.value)} aria-label="From date" />
        <input type="date" className={selCls} value={filters.to} onChange={(e) => set('to', e.target.value)} aria-label="To date" />
        <select className={selCls} value={filters.category} onChange={(e) => set('category', e.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {taxonomy.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
        </select>
        <SelectConcern k="concern" ph="Concern" />
        <SelectConcern k="primary" ph="Primary concern" />
        <SelectConcern k="secondary" ph="Secondary concern" />
        <select className={selCls} value={filters.skinType} onChange={(e) => set('skinType', e.target.value)} aria-label="Skin type">
          <option value="">Any skin type</option>
          {SKIN_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
        </select>
        <select className={selCls} value={filters.leadSource} onChange={(e) => set('leadSource', e.target.value)} aria-label="Lead source">
          <option value="">Any lead source</option>
          {['TikTok', 'Instagram', 'Telegram', 'Other'].map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <select className={selCls} value={filters.status} onChange={(e) => set('status', e.target.value)} aria-label="Review status">
          <option value="">Any review status</option>
          {REVIEW_STATUSES.map((s) => <option key={s} value={s}>{label(s)}</option>)}
        </select>
        <select className={selCls} value={filters.channel} onChange={(e) => set('channel', e.target.value)} aria-label="Channel">
          <option value="">Any assessment channel</option>
          <option value="telegram">Telegram</option>
          <option value="website">Website</option>
        </select>
        <select className={selCls} value={filters.infoSource} onChange={(e) => set('infoSource', e.target.value)} aria-label="Information source">
          <option value="">Any information source</option>
          {Object.entries({ customer_reported: 'Customer reported', ai_detected: 'AI detected', admin_confirmed: 'Admin confirmed' }).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select className={selCls} value={filters.verification} onChange={(e) => set('verification', e.target.value)} aria-label="Verification status">
          <option value="">Any verification</option>
          {Object.entries(VERIFY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select className={selCls} value={filters.hasConcern} onChange={(e) => set('hasConcern', e.target.value)} aria-label="Recorded concern">
          <option value="">All leads</option>
          <option value="yes">Has a recorded concern</option>
          <option value="no">None recorded</option>
        </select>
        <label className="flex items-center gap-1 text-xs text-gray-600">
          <input type="checkbox" checked={!!filters.needsReview} onChange={(e) => set('needsReview', e.target.checked ? '1' : '')} /> Needs manual classification
        </label>
        <select className={selCls} value={granularity} onChange={(e) => setGranularity(e.target.value)} aria-label="Trend period">
          <option value="month">Trend: monthly</option>
          <option value="week">Trend: weekly</option>
        </select>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}
      {recon && (
        <div className="rounded border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900" role="status">
          <strong>{recon.dryRun ? 'Preview (nothing written)' : 'Reconciliation applied'}:</strong> {recon.leadsScanned} leads scanned · {recon.assignmentsCreated} assignments {recon.dryRun ? 'would be' : ''} created
          across {recon.leadsWithNewAssignments} leads · {recon.leadsNeedingReview} leads need manual classification.
          {recon.dryRun && <button className="ml-2 underline" onClick={() => runRecon(true)}>Apply now</button>}
        </div>
      )}
      {data && <CensusView data={data} trends={trends} set={set} filters={filters} />}

      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-gray-700">Lead census ({list.rows.length} of {list.total})</h3>
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 text-left text-gray-500">
              <tr>
                {['Lead', 'Contact', 'Primary', 'Secondary', 'Skin type', 'Description', 'Source', 'Last activity', 'Consultation', 'Assessment'].map((h) => <th key={h} className="p-2">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {list.rows.map((l) => (
                <Fragment key={l.id}>
                  <tr className="cursor-pointer border-t border-gray-100 align-top hover:bg-gray-50" onClick={() => toggle(l.id)}>
                    <td className="p-2 font-medium">{l.fullName}</td>
                    <td className="p-2">{[l.email, l.phone].filter(Boolean).join(' · ') || '—'}</td>
                    <td className="p-2">{l.primary ? <>★ {l.primary.name} <VerifyBadge v={l.verification} /></> : <span className="text-gray-400">not recorded</span>}</td>
                    <td className="p-2">{l.secondary.map((c) => c.name).join(', ') || '—'}</td>
                    <td className="p-2">{label(l.skinType)}</td>
                    <td className="max-w-[16rem] truncate p-2" title={l.description}>{l.description || '—'}</td>
                    <td className="p-2">{l.sourcePlatform}</td>
                    <td className="p-2">{fmtDate(l.lastActivityAt)}</td>
                    <td className="p-2">{label(l.consultationStatus)}</td>
                    <td className="p-2">{l.assessment ? <StatusBadge status={l.assessment.status} /> : '—'}</td>
                  </tr>
                  {open === l.id && (
                    <tr><td colSpan={10} className="bg-gray-50 p-3">
                      {detail ? <LeadCensusView d={detail} taxonomy={taxonomy} onChanged={load} /> : <p className="text-xs text-gray-400">Loading…</p>}
                    </td></tr>
                  )}
                </Fragment>
              ))}
              {!list.rows.length && <tr><td colSpan={10} className="p-3 text-center text-gray-400">No leads match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
        {list.rows.length < list.total && <button className="text-xs text-brand-600 underline" onClick={more}>Load more</button>}
      </div>
    </section>
  )
}

// ── Review queue + drawer ────────────────────────────────────────────────────

const OPEN = ['pending_review', 'needs_information', 'escalated', 'approved']

/** Which review actions the signed-in role may use on this assessment. Mirrors the backend rules; the server enforces them. */
export function availableActions(a, perms = []) {
  const has = (p) => perms.includes(p)
  return {
    edit: OPEN.includes(a.status) && has('skin:edit_assessment'),
    approve: ['pending_review', 'escalated'].includes(a.status) && has('skin:approve'),
    reject: OPEN.includes(a.status) && has('skin:reject'),
    escalate: ['pending_review', 'needs_information', 'approved', 'escalated'].includes(a.status) && has('skin:escalate'),
    clinicalNote: OPEN.includes(a.status) && has('skin:clinical_notes'),
    returnToReview: (a.status === 'needs_information' && has('skin:edit')) || (a.status === 'escalated' && has('skin:clear_escalation')),
    requestInfo: ['pending_review', 'needs_information', 'escalated'].includes(a.status) && has('skin:request_info'),
    send: a.status === 'approved' && has('skin:send'),
    notify: ['pending_review', 'escalated'].includes(a.status) && has('skin:approve'),
    analyzeImages: OPEN.includes(a.status) && has('skin:analyze_images'),
  }
}

/** The signed-in admin's permissions (null while loading). */
export function useMyPermissions() {
  const [perms, setPerms] = useState(null)
  useEffect(() => { checkAdminSession().then((r) => setPerms(r.permissions || [])).catch(() => setPerms([])) }, [])
  return perms
}

const actorLabel = (actor, names = {}) => {
  const m = /^admin:([^:]+):(.+)$/.exec(actor || '')
  if (!m) return actor || 'system'
  return `${names[m[1]] || (m[1].startsWith('legacy') ? 'Legacy admin' : 'Admin')} (${label(m[2])})`
}

function PhotoThumb({ leadId, image }) {
  const [url, setUrl] = useState(null)
  const [err, setErr] = useState(null)
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  const show = async () => {
    try { setUrl(URL.createObjectURL(await fetchSkinImageFile(leadId, image.id))) } catch (e) { setErr(e.message || 'Could not load photo') }
  }
  return (
    <div className="w-32 text-xs">
      {url ? <img src={url} alt="Customer skin photo" className="h-32 w-32 rounded object-cover" />
        : <button className="h-32 w-32 rounded border border-dashed border-gray-300 text-gray-500" onClick={show}>View photo</button>}
      {err && <p className="text-red-600">{err}</p>}
      {image.analysisStatus === 'failed' && <p className="text-amber-700">AI analysis failed</p>}
      {image.analysis?.imageQuality?.usable === false && <p className="text-amber-700">Unusable photo: {(image.analysis.imageQuality.issues || []).map(label).join(', ') || 'unclear'}</p>}
    </div>
  )
}

/** Presentational drawer: everything it needs arrives as props, so its markup and role gating can be tested without a server. */
export function ReviewDrawerView({
  d, permissions, taxonomy, text, setText, notes, setNotes, message, setMessage, reason, setReason, channel, setChannel,
  busy, err, onClose, onAction, onSave, onAnalyze, onConcernsChanged, confirm = (m) => window.confirm(m),
}) {
  const a = d.assessment
  const r = a.report || {}
  const can = availableActions(a, permissions || [])
  const dirty = text !== a.customerText || notes !== (a.adminNotes || '')
  const names = d.actorNames || {}
  const btn = 'rounded border px-3 py-1.5 text-xs font-medium disabled:opacity-40'
  const flagged = (d.images || []).flatMap((i) => (i.analysis?.riskFlags || []))
  const supplements = Array.isArray(r.supplements) ? r.supplements : []
  const escReason = [...(a.events || [])].reverse().find((e) => ['escalated', 'escalated_further'].includes(e.action) && e.meta?.reason)?.meta?.reason || (r.escalation?.messages || [])[0] || ''
  const [clinNote, setClinNote] = useState('')
  const [ack, setAck] = useState(false)

  return (
    <div className="space-y-4 rounded-lg border border-gray-300 bg-white p-4 text-sm" data-testid="review-drawer">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-bold">{d.lead?.fullName} <StatusBadge status={a.status} /></h3>
          <p className="text-xs text-gray-400">Version {a.version} · channel {a.channel}</p>
        </div>
        {onClose && <button className="text-xs text-gray-500 underline" onClick={onClose}>Close</button>}
      </div>

      <p className="rounded bg-amber-50 p-2 text-xs text-amber-900">
        {d.notices.approvalMeaning} Medical diagnoses must come from a licensed clinician.
      </p>
      {(a.escalationRequired || a.status === 'escalated') && (
        <div className="rounded bg-red-50 p-2 text-xs text-red-800" role="alert">
          <strong>Requires clinical review — escalated.</strong> Possible warning signs: {(a.safetyFlags || []).map(label).join(', ')}. No product recommendations are attached; do not convert this case into a sales message.
          {escReason && <span> <strong>Reason:</strong> {escReason}.</span>}
          {can.returnToReview && a.status === 'escalated' && <span> Submitting findings needs a documented outcome and hands the case to the Super Admin — it does not approve or send anything.</span>}
          {can.approve && <span> The escalation flags and reviewer notes stay on the record after approval.</span>}
        </div>
      )}
      {supplements.length > 0 && (
        <div className="rounded bg-blue-50 p-2 text-xs text-blue-900">
          <strong>New information since this report was written ({supplements.length}).</strong> The customer text was not changed automatically; review and edit it if needed.
          <ul className="mt-1 list-disc pl-5">
            {supplements.map((x, i) => (
              <li key={i}>{label(x.source)} · {new Date(x.at).toLocaleString()}
                {x.newConcerns?.length > 0 && <> · new concerns: {x.newConcerns.map(label).join(', ')}</>}
                {x.addedFlags?.length > 0 && <> · new flags: {x.addedFlags.map(label).join(', ')}</>}
                {x.observations?.length > 0 && <> · {x.observations.length} photo observation(s)</>}</li>
            ))}
          </ul>
        </div>
      )}
      {err && <p className="text-xs text-red-600" role="alert">{err}</p>}

      <details open>
        <summary className="cursor-pointer font-semibold">Customer input</summary>
        {d.lead?.message && <p className="mt-1 whitespace-pre-wrap text-xs text-gray-700">{d.lead.message}</p>}
        {d.consultation && (
          <ul className="mt-2 space-y-1 text-xs text-gray-700">
            {Object.entries(d.consultation.answers || {}).map(([k, v]) => <li key={k}><strong>{label(k)}:</strong> {String(v)}</li>)}
          </ul>
        )}
      </details>

      <details open>
        <summary className="cursor-pointer font-semibold">Photos ({(d.images || []).length}) and AI observations</summary>
        <p className="mt-1 text-xs text-gray-500">AI observations are visual descriptions only, never a diagnosis. Any warning sign escalates the case for human review.</p>
        <div className="mt-2 flex flex-wrap gap-3">{(d.images || []).map((im) => <PhotoThumb key={im.id} leadId={a.leadId} image={im} />)}</div>
        {flagged.length > 0 && <p className="mt-2 text-xs font-semibold text-red-700">Photo risk flags: {[...new Set(flagged)].map(label).join(', ')}</p>}
        {!(d.images || []).some((im) => im.analysis?.observations?.length) && (r.aiObservedFeatures || []).length > 0 && (
          <ul className="mt-1 list-disc pl-5 text-xs text-gray-700">{r.aiObservedFeatures.map((o, i) => <li key={i}><strong>{o.area}:</strong> {o.description}</li>)}</ul>
        )}
        {(d.images || []).filter((im) => im.analysis && im.analysisStatus === 'done').map((im, n) => (
          <div key={im.id} className="mt-2 text-xs text-gray-700" data-testid="image-analysis">
            <p className="font-semibold">Photo {n + 1} · AI observations (not a diagnosis)</p>
            <ul className="list-disc pl-5">
              {(im.analysis.observations || []).map((o, i) => (
                <li key={i}><strong>{o.area}:</strong> {o.description} <span className="rounded bg-gray-100 px-1">Confidence: {cap(o.confidence || 'low')}</span></li>
              ))}
            </ul>
            <p className="italic text-gray-500">Uncertainty: {im.analysis.uncertainty || 'Photo-based observation only; cannot be confirmed without in-person examination.'}</p>
            {(im.analysis.riskFlags || []).length > 0 && <p className="font-semibold text-red-700">Risk flags: {im.analysis.riskFlags.map(label).join(', ')}</p>}
          </div>
        ))}
        {!(d.images || []).length && <p className="text-xs text-gray-400">No photos on file.</p>}
        {can.analyzeImages && (d.images || []).length > 0 && (
          <button className={`${btn} mt-2 border-blue-500 text-blue-700`} disabled={busy} onClick={onAnalyze}>Analyse photos with AI</button>
        )}
      </details>

      <details open>
        <summary className="cursor-pointer font-semibold">Concerns (reported, AI-detected, admin-confirmed)</summary>
        <ul className="mt-1 space-y-0.5 text-xs">
          {d.concerns.filter((c) => !c.removedAt).map((c) => (
            <li key={c.id}>{c.isPrimary ? '★ ' : ''}{c.name} <span className="text-gray-400">— {label(c.source)}{c.confidence ? `, keyword strength: ${c.confidence}` : ''}{c.note ? `, “${c.note}”` : ''}</span></li>
          ))}
        </ul>
        {can.edit && <div className="mt-2"><LeadConcernEditor leadId={a.leadId} taxonomy={taxonomy} onChanged={onConcernsChanged} /></div>}
      </details>

      <details>
        <summary className="cursor-pointer font-semibold">Assessment detail & uncertainty</summary>
        <ul className="mt-1 list-disc pl-5 text-xs text-gray-700">{(r.uncertainty || []).map((u, i) => <li key={i}>{u}</li>)}</ul>
        {r.missingInfo?.length > 0 && <p className="mt-1 text-xs"><strong>Missing information:</strong> {r.missingInfo.map(label).join(', ')}</p>}
      </details>


      <div>
        <label className="font-semibold" htmlFor="cust-text">Customer-facing report {can.edit ? '(editable)' : '(read only for your role)'}</label>
        <textarea id="cust-text" className="form-input mt-1 h-56 text-xs" value={text} disabled={!can.edit} onChange={(e) => setText(e.target.value)} />
        <label className="mt-2 block font-semibold" htmlFor="admin-notes">Internal notes (never sent to the customer)</label>
        <textarea id="admin-notes" className="form-input mt-1 h-16 text-xs" value={notes} disabled={!can.edit} onChange={(e) => setNotes(e.target.value)} />
        {a.status === 'approved' && dirty && <p className="text-xs text-amber-700">Saving changes re-opens this report for review; the approval will be cleared.</p>}
        {can.edit && <button className={`${btn} mt-2`} disabled={busy || !dirty} onClick={onSave}>Save changes</button>}
        {!can.edit && ['pending_review', 'escalated', 'approved'].includes(a.status) && <p className="mt-1 text-xs text-gray-500">Only the Super Admin can edit and approve the diagnosis.</p>}
      </div>

      <div className="space-y-2 border-t border-gray-100 pt-3">
        {(can.reject || can.escalate || can.returnToReview) && (
          <input className="form-input text-xs" placeholder="Reason / note (required to submit findings; used for reject & escalate)" value={reason} onChange={(e) => setReason(e.target.value)} />
        )}
        {can.approve && a.escalationRequired && (
          <label className="flex items-start gap-2 text-xs text-red-800">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            I have reviewed the escalation flags and any clinical reviewer findings in the history below (AI assessment, not a confirmed medical diagnosis).
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          {can.approve && <button className={`${btn} border-green-600 text-green-700`} disabled={busy || dirty || (a.escalationRequired && !ack)} onClick={() => onAction('approve', { acknowledgeEscalation: ack })}>Approve Diagnosis</button>}
          {can.reject && <button className={`${btn} border-gray-400`} disabled={busy} onClick={() => onAction('reject', { reason })}>Reject Diagnosis</button>}
          {can.escalate && <button className={`${btn} border-red-500 text-red-700`} disabled={busy} onClick={() => onAction('escalate', { reason })}>{a.status === 'escalated' ? 'Escalate further (reason required)' : 'Escalate for clinical review'}</button>}
          {can.returnToReview && <button className={`${btn} border-amber-500 text-amber-800`} disabled={busy} onClick={() => onAction('return-to-review', { note: reason })}>{a.status === 'escalated' ? 'Submit findings to Super Admin' : 'Return to review'}</button>}
        </div>

        {can.notify && (a.deliveries || []).filter((x) => x.kind === 'review_notification').at(-1)?.status === 'failed' && (
          <p className="text-xs text-amber-800">The Telegram review alert failed (the review is still here). <button className="underline" disabled={busy} onClick={() => onAction('notify-review')}>Resend alert</button></p>
        )}

        {can.clinicalNote && (
          <div className="space-y-1">
            <textarea className="form-input h-16 text-xs" aria-label="Clinical review note" placeholder="Internal clinical review note (attributed, never shown to the customer)" value={clinNote} onChange={(e) => setClinNote(e.target.value)} />
            <button className={`${btn} border-purple-500 text-purple-700`} disabled={busy || !clinNote.trim()} onClick={() => onAction('clinical-note', { note: clinNote }, () => setClinNote(''))}>Add clinical note</button>
          </div>
        )}

        {can.requestInfo && (
          <div className="space-y-1">
            <textarea className="form-input h-16 text-xs" placeholder="Write the information request to send (only this message is sent — never the assessment)" value={message} onChange={(e) => setMessage(e.target.value)} />
            <button className={`${btn} border-blue-500 text-blue-700`} disabled={busy || !message.trim()}
              onClick={() => { if (confirm('Send this information request to the customer now?')) onAction('request-info', { message, channel: channel || undefined }, () => setMessage('')) }}>
              Request More Information
            </button>
          </div>
        )}

        {can.send && (
          <div className="flex flex-wrap items-center gap-2">
            <select className="form-input !w-auto !py-1 text-xs" value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="Delivery channel">
              <option value="">Auto channel</option><option value="telegram">Telegram</option><option value="email">Email</option><option value="whatsapp">WhatsApp</option>
            </select>
            <button className={`${btn} border-emerald-600 bg-emerald-600 text-white`} disabled={busy || dirty}
              onClick={() => { if (confirm('Send this approved report to the customer now? This cannot be undone.')) onAction('send', { channel: channel || undefined }) }}>
              Send approved report
            </button>
          </div>
        )}
        {a.status === 'approved' && !can.send && <p className="text-xs text-gray-500">Your role can approve reports but cannot send them to customers.</p>}
      </div>

      <details>
        <summary className="cursor-pointer font-semibold">History & delivery</summary>
        <ul className="mt-1 space-y-0.5 text-xs text-gray-600">
          {a.events.map((e) => <li key={e.id}>{new Date(e.createdAt).toLocaleString()} — {label(e.action)}{e.toStatus && e.toStatus !== e.fromStatus ? ` → ${label(e.toStatus)}` : ''} (v{e.version}, {actorLabel(e.actor, names)}){(e.meta?.note || e.meta?.reason) ? <span className="block pl-3 italic text-gray-500">“{e.meta.note || e.meta.reason}”</span> : null}</li>)}
          {a.deliveries.map((x) => <li key={x.id}>{label(x.kind)} via {x.channel}: {x.status} (v{x.version}, {actorLabel(x.sentBy, names)}){x.error ? ` — ${x.error}` : ''}</li>)}
        </ul>
      </details>
    </div>
  )
}

export function ReviewDrawer({ id, taxonomy, permissions, onClose, onChanged }) {
  const [d, setD] = useState(null)
  const [text, setText] = useState('')
  const [notes, setNotes] = useState('')
  const [message, setMessage] = useState('')
  const [reason, setReason] = useState('')
  const [channel, setChannel] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  const load = useCallback(() => {
    fetchSkinAssessment(id).then((r) => { setD(r.data); setText(r.data.assessment.customerText); setNotes(r.data.assessment.adminNotes || '') }).catch((e) => setErr(e.message || 'Failed to load'))
  }, [id])
  useEffect(load, [load])

  const run = async (fn, after) => {
    setBusy(true); setErr(null)
    try { await fn(); if (after) after(); load(); onChanged() } catch (e) { setErr(e.message || 'Action failed') } finally { setBusy(false) }
  }
  if (!d) return <div className="p-4 text-sm text-gray-500">{err || 'Loading…'}</div>

  return (
    <ReviewDrawerView
      d={d} permissions={permissions} taxonomy={taxonomy}
      text={text} setText={setText} notes={notes} setNotes={setNotes} message={message} setMessage={setMessage}
      reason={reason} setReason={setReason} channel={channel} setChannel={setChannel} busy={busy} err={err}
      onClose={onClose} onConcernsChanged={load}
      onSave={() => run(() => editSkinAssessment(id, { customerText: text, adminNotes: notes }))}
      onAction={(action, body, after) => run(() => skinAssessmentAction(id, action, body), after)}
      onAnalyze={() => run(() => analyzeSkinAssessmentImages(id))}
    />
  )
}

/**
 * Diagnosis Review section of the CRM lead detail: the lead's open assessment (or latest one) with the full review controls.
 * Reuses the existing review drawer, so every rule (versioned edits, escalation gate, Super Admin approval) is the backend's.
 */
export function DiagnosisReviewPanel({ lead }) {
  const permissions = useMyPermissions()
  const [taxonomy, setTaxonomy] = useState([])
  const [items, setItems] = useState(null)
  const load = useCallback(() => { fetchSkinAssessments(undefined, lead.id).then((r) => setItems(r.data || [])).catch(() => setItems([])) }, [lead.id])
  useEffect(load, [load])
  useEffect(() => { fetchSkinConcernTaxonomy().then((r) => setTaxonomy(r.data || [])).catch(() => {}) }, [])
  if (!items || !items.length) return null
  const current = items.find((x) => OPEN.includes(x.status)) || items[0]
  const awaiting = ['pending_review', 'escalated'].includes(current.status)
  return (
    <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/40 p-3" data-testid="diagnosis-review">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold uppercase tracking-wide text-amber-800">Diagnosis Review</span>
        <StatusBadge status={current.status} />
        {awaiting && <span className="text-amber-700">Awaiting Super Admin approval — nothing has been sent to the customer.</span>}
      </div>
      <p className="text-xs text-gray-600">
        Scheduled delivery: {lead.diagnosisSendAfter ? new Date(lead.diagnosisSendAfter).toLocaleString() : 'not scheduled'}.
        {' '}Once approved at the current version, the report is sent automatically when due (Telegram, not escalation-flagged); you can also send it yourself.
        {lead.diagnosisSent ? ' Already delivered.' : ''}
      </p>
      <ReviewDrawer key={current.id} id={current.id} taxonomy={taxonomy} permissions={permissions || []} onChanged={load} />
    </div>
  )
}

export function SkinReviewQueue({ defaultStatus = 'pending_review' }) {
  const permissions = useMyPermissions()
  const [taxonomy, setTaxonomy] = useState([])
  const linked = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('assessment') // alert link: opens that case directly
  const [linkedOpen, setLinkedOpen] = useState(!!linked)
  const [status, setStatus] = useState(defaultStatus)
  const [items, setItems] = useState([])
  const [open, setOpen] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => { fetchSkinConcernTaxonomy().then((r) => setTaxonomy(r.data || [])).catch(() => {}) }, [])
  const load = useCallback(() => {
    fetchSkinAssessments(status).then((r) => setItems(r.data || [])).catch((e) => setError(e.message || 'Failed to load queue'))
  }, [status])
  useEffect(load, [load])

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1">
        {REVIEW_STATUSES.map((s) => (
          <button key={s} onClick={() => { setStatus(s); setOpen(null) }}
            className={`rounded-full border px-3 py-1 text-xs ${status === s ? 'border-brand-500 bg-brand-50' : 'border-gray-200'}`}>{label(s)}</button>
        ))}
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {linked && linkedOpen && <ReviewDrawer id={linked} taxonomy={taxonomy} permissions={permissions} onClose={() => setLinkedOpen(false)} onChanged={load} />}
      {items.map((it) => (
        <div key={it.id}>
          <button className="flex w-full items-center justify-between rounded-lg border border-gray-200 bg-white p-3 text-left hover:bg-gray-50" onClick={() => setOpen(open === it.id ? null : it.id)}>
            <span className="text-sm font-medium">{it.lead?.fullName || it.leadId}</span>
            <span className="flex items-center gap-2 text-xs text-gray-500">{new Date(it.createdAt).toLocaleDateString()}<StatusBadge status={it.status} /></span>
          </button>
          {open === it.id && <ReviewDrawer id={it.id} taxonomy={taxonomy} permissions={permissions} onClose={() => setOpen(null)} onChanged={load} />}
        </div>
      ))}
      {!items.length && <p className="text-sm text-gray-400">No assessments with status “{label(status)}”.</p>}
    </div>
  )
}

export default SkinReviewQueue
