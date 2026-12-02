import { NextResponse } from 'next/server'
import { loadGridConfig, getEnabledProducts } from '@/lib/config.server'
import { readCredential } from '@/lib/credentials.server'
import { enrichIncidentEvents, normalizeActivity } from '@/lib/activity'
import { fetchWithProductSession } from '@/lib/product-session.server'
import { resolveProductUrl } from '@/lib/utils'
import type { ActivityEvent, ProductConfig } from '@/types'

export const dynamic = 'force-dynamic'

const ACTIVITY_LIMITS: Record<string, number> = { vyndc: 500, vyndb: 1000, vynsap: 1000 }

function activityEndpoint(product: ProductConfig): string {
  const endpoint = new URL(product.activityPath ?? '/api/activity', product.url)
  const limit = ACTIVITY_LIMITS[product.id]
  if (limit) endpoint.searchParams.set('limit', String(limit))
  return endpoint.href
}

async function fetchProductEndpoint(
  product: ProductConfig,
  credential: { username: string; password: string } | null,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (product.loginPath && credential) return fetchWithProductSession(product, credential, url, init)
  const headers = new Headers(init.headers)
  if (credential) headers.set('Authorization', `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`)
  return fetch(url, { ...init, headers })
}

async function fetchProduct(product: ProductConfig): Promise<{ events: ActivityEvent[]; error?: string; warning?: string }> {
  const credential = readCredential(product.id)
  if (product.loginPath && !credential) return { events: [], error: 'Credentials not configured' }
  try {
    const endpoint = activityEndpoint(product)
    const request = { cache: 'no-store' as const, redirect: 'manual' as const, signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } }
    const response = await fetchProductEndpoint(product, credential, endpoint, request)
    if (!response.ok) return { events: [], error: `HTTP ${response.status}` }
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) return { events: [], error: 'Endpoint returned a login page, not JSON' }
    let events = normalizeActivity(product, await response.json())
    let warning: string | undefined
    if (product.id === 'vyndb' && events.some(event => event.action === 'incident.escalate')) {
      if (events.some(event => event.action === 'incident.escalate' && !event.incidentTitle)) {
        try {
          const incidents = await fetchProductEndpoint(product, credential, new URL('/api/incidents', product.url).href, request)
          if (!incidents.ok) throw new Error(`HTTP ${incidents.status}`)
          events = enrichIncidentEvents(events, await incidents.json())
          if (events.some(event => event.action === 'incident.escalate' && !event.incidentTitle)) {
            warning = 'Some escalation records could not be matched to an incident; details are unavailable'
          }
        } catch (error) {
          warning = `Incident details unavailable: ${error instanceof Error ? error.message : 'Connection failed'}`
        }
      }
      const href = new URL('/incidents', resolveProductUrl(product)).href
      events = events.map(event => event.action === 'incident.escalate' ? { ...event, href } : event)
    }
    return { events, warning }
  } catch (error) {
    return { events: [], error: error instanceof Error ? error.message : 'Connection failed' }
  }
}

export async function GET() {
  try {
    const products = getEnabledProducts(loadGridConfig())
    const results = await Promise.all(products.map(async product => ({ productId: product.id, productName: product.name, ...(await fetchProduct(product)) })))
    const events = [...new Map(results.flatMap(result => result.events).map(event => [event.id, event])).values()]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    return NextResponse.json({ events, sources: results.map(({ productId, productName, events: sourceEvents, error, warning }) => ({ productId, productName, count: sourceEvents.length, error, warning })) })
  } catch {
    return NextResponse.json({ error: 'Failed to load activity' }, { status: 500 })
  }
}