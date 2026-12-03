import assert from 'node:assert/strict'
import test from 'node:test'
import { api, ApiError } from '../src/lib/api.ts'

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
}

test('api retries transient 503 cold-start responses for /auth/guest and succeeds', async () => {
  installStorage()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    if (calls === 1) {
      return new Response(JSON.stringify({ ok: false, error: 'Game server is starting up' }), {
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
    const res = await api<{ token: string; user: { id: string } }>('/auth/guest', { method: 'POST' })
    assert.equal(calls, 2)
    assert.equal(res.token, 'tok_1')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('api retries transient network failure on GET and /auth/ticket, and surfaces clear error after exhausting retries', async () => {
  installStorage()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    throw new TypeError('Failed to fetch')
  }) as typeof fetch

  try {
    await assert.rejects(
      () => api('/auth/ticket', { method: 'POST' }),
      (err: unknown) => err instanceof ApiError && err.status === 0 && /Can't reach the server/i.test(err.message),
    )
    assert.equal(calls, 3)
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
      (err: unknown) => err instanceof ApiError && err.status === 401,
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
      (err: unknown) => err instanceof ApiError && err.status === 503,
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})
