const TOKEN_KEY = 'gambit.token'

export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
}

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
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


const RETRY_DELAYS_MS = [700, 1500]
const TRANSIENT_STATUSES = new Set([502, 503, 504])

function isRetryable(path: string, method: string): boolean {
  if (method === 'GET') return true
  return path === '/auth/guest' || path === '/auth/ticket'
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = tokenStore.get()
  const method = init.method ?? (init.body ? 'POST' : 'GET')
  const maxAttempts = isRetryable(path, method) ? RETRY_DELAYS_MS.length + 1 : 1

  let res: Response | null = null
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      res = await fetch(`${API_BASE}/api${path}`, {
        method,
        headers: {
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
      })
      if (!TRANSIENT_STATUSES.has(res.status) || attempt === maxAttempts - 1) break
    } catch {
      res = null
      if (attempt === maxAttempts - 1) {
        throw new ApiError(0, "Can't reach the server. Please check your connection and try again.")
      }
    }
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]))
  }

  if (!res) throw new ApiError(0, "Can't reach the server. Please check your connection and try again.")
  const json = (await res.json().catch(() => null)) as { ok: boolean; data?: T; error?: string } | null
  if (!res.ok || !json?.ok) throw new ApiError(res.status, json?.error ?? `Request failed (${res.status})`)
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

