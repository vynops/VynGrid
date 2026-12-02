import { NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { loadGridConfig, getEnabledProducts } from '@/lib/config.server'
import { readCredential } from '@/lib/credentials.server'
import { fetchWithProductSession, ProductSessionError } from '@/lib/product-session.server'
import type { ProductConfig, ProductStatusResult } from '@/types'

export const dynamic = 'force-dynamic'

type HealthSample = { timestamp: string; status: ProductStatusResult['status'] }
type HealthHistory = Record<string, HealthSample[]>
const HISTORY_PATH = path.join(process.cwd(), 'data', 'health-history.json')

function readHistory(): HealthHistory {
  try { return JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8')) as HealthHistory } catch { return {} }
}

function writeHistory(history: HealthHistory) {
  fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true })
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(history), { encoding: 'utf8', mode: 0o600 })
}

function uptimeFor(history: HealthHistory, results: ProductStatusResult[]): ProductStatusResult[] {
  const cutoff = Date.now() - 30 * 24 * 3600_000
  const next = { ...history }
  for (const result of results) {
    next[result.id] = [...(next[result.id] ?? []), { timestamp: result.checkedAt, status: result.status }]
      .filter(sample => Date.parse(sample.timestamp) >= cutoff)
  }
  writeHistory(next)

  const now = new Date()
  return results.map(result => {
    const samples = next[result.id] ?? []
    const days: Array<boolean | null> = []
    for (let offset = 29; offset >= 0; offset--) {
      const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset))
      const nextDay = new Date(day.getTime() + 24 * 3600_000)
      const observed = samples.filter(sample => {
        const time = Date.parse(sample.timestamp)
        return time >= day.getTime() && time < nextDay.getTime()
      })
      days.push(observed.length === 0 ? null : observed.every(sample => sample.status === 'online'))
    }
    const observed = days.filter((day): day is boolean => day !== null)
    return { ...result, uptimeDays: days, uptimePercent: observed.length ? Math.round(observed.filter(Boolean).length / observed.length * 10000) / 100 : null }
  })
}

async function checkProduct(product: ProductConfig): Promise<ProductStatusResult> {
  const { id, url, healthPath, loginPath } = product
  const endpoint = new URL(healthPath, url).href
  const start    = Date.now()
  try {
    let response: Response
    if (loginPath) {
      const credential = readCredential(id)
      if (!credential) return { id, status: 'unknown', latencyMs: null, checkedAt: new Date().toISOString(), message: 'Session credentials required for health check' }
      response = await fetchWithProductSession(product, credential, endpoint, {
        signal: AbortSignal.timeout(4000),
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      })
    } else {
      response = await fetch(endpoint, {
        signal: AbortSignal.timeout(4000),
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      })
    }
    const latencyMs = Date.now() - start
    const status    = response.ok ? 'online' : 'degraded'
    let version: string | undefined
    try {
      const body = await response.json()
      version = body?.version ?? body?.v
    } catch {}
    return { id, status, latencyMs, checkedAt: new Date().toISOString(), version }
  } catch (err: any) {
    const latencyMs = Date.now() - start
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    return {
      id,
      status:    isTimeout ? 'degraded' : 'offline',
      latencyMs: isTimeout || err instanceof ProductSessionError ? latencyMs : null,
      checkedAt: new Date().toISOString(),
      message:   err?.message,
    }
  }
}

export async function GET() {
  try {
    const config   = loadGridConfig()
    const products = getEnabledProducts(config)

    const results = await Promise.all(
      products.map(checkProduct),
    )

    return NextResponse.json(uptimeFor(readHistory(), results), {
      headers: { 'Cache-Control': 'no-store, max-age=0' },
    })
  } catch (err) {
    return NextResponse.json({ error: 'Failed to load config' }, { status: 500 })
  }
}
