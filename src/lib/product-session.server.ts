import 'server-only'

import { createHash } from 'node:crypto'
import type { ProductConfig } from '@/types'

type IntegrationCredential = { username: string; password: string }
type ProductSession = { cookie: string; fingerprint: string; expiresAt: number }
type SessionState = {
  cache: Map<string, ProductSession>
  pending: Map<string, Promise<ProductSession>>
}

const SESSION_CACHE_KEY = '__vyngridProductSessions'
const SESSION_CACHE_TTL_MS = 10 * 60_000
const MAX_SESSION_CACHE_TTL_MS = 12 * 60 * 60_000
const sessionState = globalThis as typeof globalThis & { [SESSION_CACHE_KEY]?: SessionState }
const state = sessionState[SESSION_CACHE_KEY] ??= { cache: new Map(), pending: new Map() }

export class ProductSessionError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ProductSessionError'
    this.status = status
  }
}

function setCookiesFromHeaders(headers: Headers): string[] {
  return typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ?? '').split(/,(?=\s*[^;,]+=)/)
}

function cookiesFromHeaders(headers: Headers): string[] {
  return setCookiesFromHeaders(headers)
    .map(cookie => cookie.split(';')[0])
    .filter(cookie => cookie.includes('=') && cookie.split('=', 2)[1])
}

function sessionExpiry(setCookies: string[]): number {
  const now = Date.now()
  const sessionCookies = setCookies.filter(cookie => /session|auth|token/i.test(cookie.slice(0, cookie.indexOf('='))) && !/csrf/i.test(cookie))
  const cookies = sessionCookies.length ? sessionCookies : setCookies
  const expiries = cookies.flatMap(cookie => {
    const maxAge = cookie.match(/;\s*max-age=(\d+)/i)
    if (maxAge) return [now + Number(maxAge[1]) * 1000]
    const expires = cookie.match(/;\s*expires=([^;]+)/i)
    const expiry = expires ? Date.parse(expires[1]) : Number.NaN
    return Number.isNaN(expiry) ? [] : [expiry]
  }).filter(expiry => expiry > now)
  const expiry = expiries.length ? Math.min(...expiries, now + MAX_SESSION_CACHE_TTL_MS) : now + SESSION_CACHE_TTL_MS
  return Math.max(now + 1000, expiry - 10_000)
}

async function login(product: Pick<ProductConfig, 'url' | 'loginPath' | 'loginType'>, credential: IntegrationCredential): Promise<ProductSession> {
  if (!product.loginPath) throw new ProductSessionError('Product login path is not configured')

  let response: Response
  if (product.loginType === 'nextauth') {
    const csrf = await fetch(`${product.url}/api/auth/csrf`, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (!csrf.ok) throw new ProductSessionError(`CSRF request failed (HTTP ${csrf.status})`, csrf.status)
    const { csrfToken } = await csrf.json() as { csrfToken?: string }
    if (!csrfToken) throw new ProductSessionError('CSRF response did not contain a token')
    const csrfCookies = cookiesFromHeaders(csrf.headers).join('; ')
    response = await fetch(`${product.url}/api/auth/callback/credentials`, {
      method: 'POST',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        ...(csrfCookies ? { Cookie: csrfCookies } : {}),
      },
      body: new URLSearchParams({ csrfToken, email: credential.username, password: credential.password, json: 'true' }),
    })
  } else {
    response = await fetch(`${product.url}${product.loginPath}`, {
      method: 'POST',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: credential.username, password: credential.password }),
    })
  }

  const setCookies = setCookiesFromHeaders(response.headers)
  const cookies = setCookies.map(cookie => cookie.split(';')[0]).filter(cookie => cookie.includes('=') && cookie.split('=', 2)[1])
  const cookie = cookies.join('; ')
  if (!response.ok && !cookie) throw new ProductSessionError(`Login failed (HTTP ${response.status})`, response.status)
  if (!cookie) throw new ProductSessionError('Login returned no session cookie', response.status)

  return {
    cookie,
    fingerprint: createHash('sha256').update(`${credential.username}\0${credential.password}`).digest('hex'),
    expiresAt: sessionExpiry(setCookies),
  }
}

async function getSession(
  product: Pick<ProductConfig, 'id' | 'url' | 'loginPath' | 'loginType'>,
  credential: IntegrationCredential,
): Promise<ProductSession & { fromCache: boolean }> {
  const fingerprint = createHash('sha256').update(`${credential.username}\0${credential.password}`).digest('hex')
  const cached = state.cache.get(product.id)
  if (cached?.fingerprint === fingerprint && cached.expiresAt > Date.now()) return { ...cached, fromCache: true }

  const key = `${product.id}:${fingerprint}`
  let pending = state.pending.get(key)
  if (!pending) {
    pending = login(product, credential)
      .then(session => {
        state.cache.set(product.id, session)
        return session
      })
    state.pending.set(key, pending)
  }

  try {
    return { ...await pending, fromCache: false }
  } finally {
    if (state.pending.get(key) === pending) state.pending.delete(key)
  }
}

export function invalidateProductSession(productId: string, fingerprint: string, cookie: string): void {
  const cached = state.cache.get(productId)
  if (cached?.fingerprint === fingerprint && cached.cookie === cookie) state.cache.delete(productId)
}

export async function fetchWithProductSession(
  product: Pick<ProductConfig, 'id' | 'url' | 'loginPath' | 'loginType'>,
  credential: IntegrationCredential,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let session = await getSession(product, credential)
  const request = (cookie: string) => {
    const headers = new Headers(init.headers)
    headers.set('Cookie', cookie)
    return fetch(url, { ...init, headers })
  }

  let response = await request(session.cookie)
  if (response.status === 401 && session.fromCache) {
    invalidateProductSession(product.id, session.fingerprint, session.cookie)
    session = await getSession(product, credential)
    response = await request(session.cookie)
  }
  return response
}
