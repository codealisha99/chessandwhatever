const TOKEN_KEY = 'gambit.token'
let memoryToken: string | null = null

export const tokenStore = {
  get: (): string | null => {
    try {
      return localStorage.getItem(TOKEN_KEY) ?? memoryToken
    } catch {
      return memoryToken
    }
  },
  set: (t: string): void => {
    memoryToken = t
    try {
      localStorage.setItem(TOKEN_KEY, t)
    } catch {
      /* restricted storage (e.g. private browsing) — keep in memory for the active session */
    }
  },
  clear: (): void => {
    memoryToken = null
    try {
      localStorage.removeItem(TOKEN_KEY)
    } catch {
      /* ignore storage errors */
    }
  },
}

export type ApiErrorCode =
  | 'AUTH_REQUIRED'
  | 'GUEST_INIT_FAILED'
  | 'MATCHMAKING_UNAVAILABLE'
  | 'GAME_SERVER_UNAVAILABLE'
  | 'WS_CONNECTION_FAILED'
  | 'NETWORK_TIMEOUT'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'REQUEST_FAILED'

export class ApiError extends Error {
  readonly status: number
  readonly code: ApiErrorCode
  constructor(status: number, message: string, code: ApiErrorCode = 'REQUEST_FAILED') {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * API origin. Production points straight at the game server (VITE_API_URL) instead of going through a
 * Vercel rewrite: behind a rewrite the server only sees Vercel's IPs, which defeats per-client rate limits.
 * Empty = same-origin (Vite dev proxy, or the server serving the SPA itself).
 */
export const API_BASE = (import.meta.env?.VITE_API_URL ?? '').replace(/\/$/, '')

export function getGoogleAuthUrl(): string {
  return `${API_BASE}/api/auth/google`
}

const DEFAULT_RETRY_DELAYS_MS = [600, 1400, 2600]
const SESSION_RETRY_DELAYS_MS = [800, 1500, 2500, 4000, 6000]
const DEFAULT_TIMEOUT_MS = 15_000
const SESSION_TIMEOUT_MS = 20_000
const TRANSIENT_STATUSES = new Set([502, 503, 504, 520, 522, 524])

/** Public endpoints that never require Authorization — omitting the header avoids CORS preflights and stale-token leakage. */
function isPublicEndpoint(path: string): boolean {
  return (
    path === '/health' ||
    path === '/stats' ||
    path === '/leaderboard' ||
    path === '/games/live' ||
    path === '/auth/guest' ||
    path === '/auth/login' ||
    path === '/auth/signup' ||
    path === '/auth/forgot-password' ||
    path === '/auth/reset-password' ||
    path === '/auth/exchange' ||
    path === '/auth/google/exchange'
  )
}

function isRetryable(path: string, method: string): boolean {
  if (method === 'GET') return true
  return path === '/auth/guest' || path === '/auth/ticket'
}

function classifyHttpError(status: number, path: string, serverMessage?: string, serverCode?: string): ApiError {
  if (status === 401) {
    return new ApiError(status, serverMessage ?? 'Authentication required. Please sign in again.', 'AUTH_REQUIRED')
  }
  if (status === 429) {
    return new ApiError(status, serverMessage ?? 'Too many requests. Please wait a moment and try again.', 'RATE_LIMITED')
  }
  if (TRANSIENT_STATUSES.has(status) || serverCode === 'GAME_SERVER_UNAVAILABLE') {
    return new ApiError(
      status,
      serverMessage ?? 'Game server is waking up or temporarily unavailable. Please try again shortly.',
      'GAME_SERVER_UNAVAILABLE',
    )
  }
  if (path === '/auth/guest') {
    return new ApiError(status, serverMessage ?? 'Could not initialize a guest session. Please try again.', 'GUEST_INIT_FAILED')
  }
  if (path === '/auth/ticket') {
    return new ApiError(status, serverMessage ?? 'Could not establish a real-time game connection.', 'WS_CONNECTION_FAILED')
  }
  return new ApiError(status, serverMessage ?? `Request failed (${status})`, 'REQUEST_FAILED')
}

export interface ApiInit {
  method?: string
  body?: unknown
  timeoutMs?: number
  retryDelaysMs?: number[]
}

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const token = isPublicEndpoint(path) ? null : tokenStore.get()
  const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET')
  const isSessionInit = path === '/auth/guest' || path === '/auth/ticket'
  const retryDelays = init.retryDelaysMs ?? (isSessionInit ? SESSION_RETRY_DELAYS_MS : DEFAULT_RETRY_DELAYS_MS)
  const timeoutMs = init.timeoutMs ?? (isSessionInit ? SESSION_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
  const maxAttempts = isRetryable(path, method) ? retryDelays.length + 1 : 1
  const hasBody = init.body !== undefined

  let res: Response | null = null
  let lastTimedOut = false

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      lastTimedOut = false
      res = await fetch(`${API_BASE}/api${path}`, {
        method,
        headers: {
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: hasBody ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (!TRANSIENT_STATUSES.has(res.status) || attempt === maxAttempts - 1) break
    } catch (err) {
      clearTimeout(timer)
      res = null
      lastTimedOut = err instanceof DOMException ? err.name === 'AbortError' : (err as { name?: string })?.name === 'AbortError'
      if (attempt === maxAttempts - 1) {
        if (lastTimedOut) {
          throw new ApiError(
            0,
            path === '/auth/guest'
              ? 'Guest session setup timed out while the game server was waking up. Please try again.'
              : 'Request timed out while contacting the game server. Please try again.',
            'NETWORK_TIMEOUT',
          )
        }
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false
        if (offline) {
          throw new ApiError(0, 'You appear to be offline. Check your internet connection and try again.', 'NETWORK_ERROR')
        }
        const cause = err instanceof Error && err.message ? err.message : ''
        if (path === '/auth/guest') {
          throw new ApiError(
            0,
            cause
              ? `Network error while starting guest session (${cause}). The game server may be restarting — please try again.`
              : 'Network error while starting guest session. The game server may be restarting — please try again.',
            'GUEST_INIT_FAILED',
          )
        }
        if (path === '/auth/ticket') {
          throw new ApiError(0, 'Could not connect to the game server for real-time play. Please try again.', 'WS_CONNECTION_FAILED')
        }
        throw new ApiError(0, 'Game server is temporarily unreachable. Please try again in a moment.', 'GAME_SERVER_UNAVAILABLE')
      }
    }
    const delay = retryDelays[attempt] ?? 0
    if (delay > 0) await new Promise((r) => setTimeout(r, delay))
  }

  if (!res) {
    throw new ApiError(
      0,
      lastTimedOut
        ? 'Request timed out while contacting the game server. Please try again.'
        : 'Game server is temporarily unreachable. Please try again in a moment.',
      lastTimedOut ? 'NETWORK_TIMEOUT' : 'GAME_SERVER_UNAVAILABLE',
    )
  }

  const json = (await res.json().catch(() => null)) as { ok: boolean; data?: T; error?: string; code?: string } | null
  if (!res.ok || !json?.ok) {
    throw classifyHttpError(res.status, path, json?.error, json?.code)
  }
  return json.data as T
}

export async function getWsTicket(): Promise<string> {
  const res = await api<{ ticket: string; expiresIn: number }>('/auth/ticket', { method: 'POST' })
  return res.ticket
}

/**
 * WebSocket endpoint. Static hosts like Vercel can't proxy WebSockets, so production builds point
 * straight at the game server via VITE_WS_URL (e.g. wss://gambit-server-production.up.railway.app/ws).
 * Without it we use same-origin /ws (Vite dev proxy, or the server serving the SPA itself).
 */
export function wsUrl(ticketOrToken: string, isTicket: boolean = true): string {
  const base = import.meta.env?.VITE_WS_URL || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`
  return `${base}?${isTicket ? 'ticket' : 'token'}=${encodeURIComponent(ticketOrToken)}`
}
