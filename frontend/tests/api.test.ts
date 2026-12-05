import assert from 'node:assert/strict'
import test from 'node:test'
import { api, ApiError, tokenStore } from '../src/lib/api.ts'

function installStorage() {
  const store = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => { store.clear() },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
  tokenStore.clear()
}

test('api retries transient 503 cold-start responses for /auth/guest without Authorization or Content-Type header', async () => {
  installStorage()
  tokenStore.set('stale.token.value')
  const originalFetch = globalThis.fetch
  let calls = 0
  let capturedHeaders: Record<string, string> | undefined
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>
    if (calls === 1) {
      return new Response(JSON.stringify({ ok: false, code: 'GAME_SERVER_UNAVAILABLE', error: 'Game server is starting up' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: true, data: { token: 'tok_1', user: { id: 'u1' } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const res = await api<{ token: string; user: { id: string } }>('/auth/guest', {
      method: 'POST',
      retryDelaysMs: [1, 1],
    })
    assert.equal(calls, 2)
    assert.equal(res.token, 'tok_1')
    assert.equal(capturedHeaders?.Authorization, undefined, 'public /auth/guest must not leak stale Authorization header')
    assert.equal(capturedHeaders?.['Content-Type'], undefined, 'bodyless /auth/guest must not force CORS preflight Content-Type')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('api distinguishes AUTH_REQUIRED, GUEST_INIT_FAILED, WS_CONNECTION_FAILED, GAME_SERVER_UNAVAILABLE, RATE_LIMITED, and NETWORK_TIMEOUT', async () => {
  installStorage()
  const originalFetch = globalThis.fetch

  try {
    // 1. 401 -> AUTH_REQUIRED
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'Please sign in again.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    await assert.rejects(
      () => api('/me', { retryDelaysMs: [1] }),
      (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED',
    )

    // 2. 429 -> RATE_LIMITED
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'Too many attempts.' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    await assert.rejects(
      () => api('/auth/guest', { method: 'POST', retryDelaysMs: [1] }),
      (err: unknown) => err instanceof ApiError && err.status === 429 && err.code === 'RATE_LIMITED',
    )

    // 3. 503 exhausted -> GAME_SERVER_UNAVAILABLE
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'Game server is starting up or temporarily unavailable.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    await assert.rejects(
      () => api('/auth/guest', { method: 'POST', retryDelaysMs: [1] }),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === 'GAME_SERVER_UNAVAILABLE',
    )

    // 4. Network failure on /auth/guest -> GUEST_INIT_FAILED with honest network/browser diagnostic (not "server restarting")
    globalThis.fetch = (async () => {
      throw new TypeError('Load failed')
    }) as typeof fetch
    await assert.rejects(
      () => api('/auth/guest', { method: 'POST', retryDelaysMs: [1] }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.code === 'GUEST_INIT_FAILED' &&
        /Load failed/.test(err.message) &&
        !/restarting/i.test(err.message),
    )

    // 5. Network failure on /auth/ticket -> WS_CONNECTION_FAILED
    await assert.rejects(
      () => api('/auth/ticket', { method: 'POST', retryDelaysMs: [1] }),
      (err: unknown) => err instanceof ApiError && err.status === 0 && err.code === 'WS_CONNECTION_FAILED' && /real-time/i.test(err.message),
    )

    // 6. AbortController timeout -> NETWORK_TIMEOUT
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'))
        })
      })) as typeof fetch
    await assert.rejects(
      () => api('/auth/guest', { method: 'POST', timeoutMs: 15, retryDelaysMs: [1] }),
      (err: unknown) => err instanceof ApiError && err.status === 0 && err.code === 'NETWORK_TIMEOUT' && /timed out/i.test(err.message),
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('api does not retry 4xx errors or non-idempotent login mutations', async () => {
  installStorage()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return new Response(JSON.stringify({ ok: false, error: 'Wrong username or password.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  try {
    await assert.rejects(
      () => api('/auth/login', { method: 'POST', body: { username: 'alice', password: 'bad' } }),
      (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED',
    )
    assert.equal(calls, 1)

    calls = 0
    globalThis.fetch = (async () => {
      calls++
      return new Response(JSON.stringify({ ok: false, error: 'Service unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    await assert.rejects(
      () => api('/auth/login', { method: 'POST', body: { username: 'alice', password: 'bad' } }),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === 'GAME_SERVER_UNAVAILABLE',
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('tokenStore falls back cleanly to memory when localStorage throws SecurityError', () => {
  const brokenStorage = {
    getItem() { throw new Error('SecurityError: storage blocked') },
    setItem() { throw new Error('SecurityError: storage blocked') },
    removeItem() { throw new Error('SecurityError: storage blocked') },
    clear() {},
    key() { return null },
    length: 0,
  }
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = brokenStorage as unknown as Storage
  tokenStore.clear()
  assert.equal(tokenStore.get(), null)
  tokenStore.set('mem_guest_token')
  assert.equal(tokenStore.get(), 'mem_guest_token')
  tokenStore.clear()
  assert.equal(tokenStore.get(), null)
})

test('api retries transient network resets and Cloudflare 52x responses on /auth/guest before succeeding', async () => {
  installStorage()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    if (calls === 1) throw new TypeError('Failed to fetch')
    if (calls === 2) return new Response('Origin timeout', { status: 524 })
    return new Response(JSON.stringify({ ok: true, data: { token: 'guest_tok_ok', user: { id: 'g1', isGuest: true, games: 0 } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const res = await api<{ token: string; user: { id: string; isGuest: boolean; games: number } }>('/auth/guest', {
      method: 'POST',
      retryDelaysMs: [1, 1, 1],
    })
    assert.equal(calls, 3)
    assert.equal(res.token, 'guest_tok_ok')
    assert.equal(res.user.isGuest, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('api automatically falls back to same-origin /api rewrite when cross-origin workers.dev throws WebKit Load failed', async () => {
  installStorage()
  const originalFetch = globalThis.fetch
  const requestedUrls: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    requestedUrls.push(u)
    if (u.startsWith('https://chessandwhatever.codealisha99.workers.dev')) {
      throw new TypeError('Load failed')
    }
    return new Response(
      JSON.stringify({ ok: true, data: { token: 'fallback_guest_tok', user: { id: 'g2', username: 'Guest_222222', isGuest: true, rating: 1200, games: 0 } } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    const res = await api<{ token: string; user: { id: string; username: string; isGuest: boolean } }>('/auth/guest', {
      method: 'POST',
      baseUrl: 'https://chessandwhatever.codealisha99.workers.dev',
      retryDelaysMs: [1],
    })
    assert.deepEqual(requestedUrls, [
      'https://chessandwhatever.codealisha99.workers.dev/api/auth/guest',
      '/api/auth/guest',
    ])
    assert.equal(res.token, 'fallback_guest_tok')
    assert.equal(res.user.isGuest, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})
