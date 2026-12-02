'use client'

import { useCallback, useEffect, useState } from 'react'
import { LoaderCircle, RefreshCw } from 'lucide-react'

type Changes = Record<'added' | 'changed' | 'deleted' | 'conflicts' | 'blockers', string[]>
type Job = {
  id: string; phase: string; updatedAt: string; expiresAt: string; error?: string; approvedBy?: string
  release: { version: string; commit: string; publishedAt: string }; changes: Changes
}
type Status = {
  enabled: boolean; disabledReason?: string | null; error?: string; approver?: boolean; locked?: boolean
  installed: { version: string; commit: string; publishedAt: string } | null
  job?: Job | null; check?: { status: string; at: string; error?: string } | null
}

const box = 'p-5 rounded-2xl border border-surface-800 bg-surface-900/60'
const input = 'w-full px-3 py-2 rounded-lg bg-surface-800 border border-surface-700 text-xs text-white'

export function UpdaterPanel() {
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [approval, setApproval] = useState('')
  const [password, setPassword] = useState('')
  const [checkedAt, setCheckedAt] = useState(0)

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/settings/updater', { cache: 'no-store' })
      const data: Status = await response.json()
      setStatus(data)
      setCheckedAt(Date.now())
      setError(response.ok ? '' : data.error ?? 'Updater status check failed.')
    } catch { setError('Updater status is unknown (request failed).') }
  }, [])

  useEffect(() => {
    const first = setTimeout(() => void load(), 0)
    const timer = setInterval(() => void load(), 5000)
    return () => { clearTimeout(first); clearInterval(timer) }
  }, [load])

  async function act(action: 'verify' | 'approve') {
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/settings/updater', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id: status?.job?.id, approval, password: action === 'approve' ? password : undefined }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error ?? 'Update request failed.')
      setApproval(''); setPassword('')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Update request failed.') }
    finally { setBusy(false); await load() }
  }

  const job = status?.job
  const ready = Boolean(status?.enabled && job?.phase === 'verified' && !job.changes.conflicts.length &&
    !job.changes.blockers.length && Date.parse(job.expiresAt) > checkedAt && status?.check?.status !== 'failed')
  const installed = status?.installed

  return (
    <section className={box}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-white">About &amp; Updates</h2>
          <p className="mt-1 text-xs text-slate-500">Signed GitHub releases. Checking never changes application files.</p>
        </div>
        <button type="button" onClick={() => void act('verify')} disabled={busy || !installed} className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-cyan-500/30 text-2xs text-cyan-400 disabled:opacity-40">
          {busy ? <LoaderCircle size={12} className="animate-spin" /> : <RefreshCw size={12} />} Check latest &amp; verify (read-only)
        </button>
      </div>
      <dl className="mt-4 grid grid-cols-[10rem_1fr] gap-y-1.5 text-xs">
        <dt className="text-slate-500">Installed</dt>
        <dd className="text-slate-300">{installed ? `${installed.version} · ${installed.commit.slice(0, 12)} · ${installed.publishedAt}` : 'Unknown — no trusted release baseline'}</dd>
        <dt className="text-slate-500">Latest published</dt>
        <dd className="text-slate-300">{job ? `${job.release.version} · ${job.release.commit.slice(0, 12)} · ${job.release.publishedAt}` : 'Unknown — run a check'}</dd>
        <dt className="text-slate-500">Last check</dt>
        <dd className={status?.check?.status === 'failed' ? 'text-red-400' : 'text-slate-300'}>{status?.check ? `${status.check.status} · ${status.check.at}${status.check.error ? ` — ${status.check.error}` : ''}` : 'Never run'}</dd>
        <dt className="text-slate-500">Installation</dt>
        <dd className="text-slate-300">{status?.enabled ? 'Enabled by the operator; each install needs your approval' : status?.disabledReason ?? 'Disabled by default'}</dd>
        {job && <><dt className="text-slate-500">Worker status</dt><dd className="text-slate-300">{job.phase} · {job.updatedAt}</dd></>}
      </dl>
      {status?.error && <p className="mt-3 text-xs text-red-400">{status.error}</p>}
      {error && error !== status?.error && <p className="mt-3 text-xs text-red-400">{error}</p>}
      {status?.locked && <p className="mt-3 text-xs text-amber-400">Updater lock held: an operation is active or was interrupted. If progress stops, the host operator must inspect it.</p>}
      {job?.error && <p className="mt-3 text-xs text-red-400">{job.error}</p>}
      {job && (
        <div className="mt-4 space-y-1">
          {(['added', 'changed', 'deleted', 'conflicts', 'blockers'] as const).map(kind => (
            <details key={kind} className="text-xs">
              <summary className={(kind === 'conflicts' || kind === 'blockers') && job.changes[kind].length ? 'text-amber-400' : 'text-slate-400'}>{kind}: {job.changes[kind].length}</summary>
              <ul className="ml-5 mt-1 list-disc text-slate-400">{job.changes[kind].map(name => <li key={name}><code>{name}</code></li>)}</ul>
            </details>
          ))}
          <p className="pt-2 text-2xs text-slate-500">Verification expires {job.expiresAt}. Data, configuration, secrets, dependencies and migrations are never installed by this updater.</p>
        </div>
      )}
      {ready && !status?.approver && <p className="mt-3 text-xs text-amber-400">Release is ready, but your account is not listed as an update approver by the host operator.</p>}
      {ready && status?.approver && job && (
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
          <input value={approval} onChange={event => setApproval(event.target.value)} placeholder="Type INSTALL THIS RELEASE" className={input} />
          <input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} placeholder="Current admin password" className={input} />
          <button type="button" onClick={() => void act('approve')} disabled={busy || approval !== 'INSTALL THIS RELEASE' || !password} className="px-3 py-1.5 rounded-md bg-cyan-600 border border-cyan-500/50 text-xs font-semibold text-white disabled:opacity-40">Approve install of {job.release.version}</button>
        </div>
      )}
    </section>
  )
}
