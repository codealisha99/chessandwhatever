import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, tokenStore } from '../lib/api'
import type { User } from '../lib/types'

interface Session {
  token: string
  user: User
}

interface AuthValue {
  user: User | null
  token: string | null
  loading: boolean
  login: (username: string, password: string) => Promise<void>
  signup: (username: string, password: string) => Promise<void>
  playAsGuest: () => Promise<void>
  ensureGuest: () => Promise<User>
  logout: () => Promise<void>
  logoutAll: () => Promise<void>
  refresh: () => Promise<User | null>
  setAuthToken: (token: string) => Promise<void>
}

const AuthContext = createContext<AuthValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => tokenStore.get())
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(Boolean(token))
  const userRef = useRef<User | null>(user)
  userRef.current = user
  const bootPromiseRef = useRef<Promise<User | null> | null>(null)
  const guestPromiseRef = useRef<Promise<User> | null>(null)

  const adopt = useCallback((s: Session): User => {
    tokenStore.set(s.token)
    setToken(s.token)
    userRef.current = s.user
    setUser(s.user)
    return s.user
  }, [])

  const clearSession = useCallback(() => {
    tokenStore.clear()
    setToken(null)
    userRef.current = null
    setUser(null)
  }, [])

  const logout = useCallback(async () => {
    try {
      if (tokenStore.get()) {
        await api('/auth/logout', { method: 'POST' })
      }
    } catch {
      /* ignore server failure on logout */
    } finally {
      clearSession()
    }
  }, [clearSession])

  const logoutAll = useCallback(async () => {
    try {
      if (tokenStore.get()) {
        await api('/auth/logout-all', { method: 'POST' })
      }
    } catch {
      /* ignore */
    } finally {
      clearSession()
    }
  }, [clearSession])

  const lastRefreshErrorRef = useRef<unknown>(null)

  const refresh = useCallback(async (): Promise<User | null> => {
    if (!tokenStore.get()) return null
    lastRefreshErrorRef.current = null
    try {
      const me = await api<User>('/me')
      userRef.current = me
      setUser(me)
      return me
    } catch (err) {
      lastRefreshErrorRef.current = err
      if (err instanceof ApiError && (err.status === 401 || err.code === 'AUTH_REQUIRED')) {
        clearSession()
      }
      return null
    }
  }, [clearSession])

  const setAuthToken = useCallback(async (newToken: string) => {
    tokenStore.set(newToken)
    setToken(newToken)
    try {
      const u = await api<User>('/me')
      userRef.current = u
      setUser(u)
    } catch {
      clearSession()
    }
  }, [clearSession])

  useEffect(() => {
    if (!token) return
    const p = refresh().finally(() => {
      setLoading(false)
      if (bootPromiseRef.current === p) bootPromiseRef.current = null
    })
    bootPromiseRef.current = p
    // only on boot; later refreshes are explicit
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * Ensures the visitor has a valid session (reusing an existing authenticated or guest session,
   * awaiting any in-flight boot verification, restoring an existing token before minting a new guest,
   * and deduplicating concurrent guest creations).
   */
  const ensureGuest = useCallback(async (): Promise<User> => {
    if (userRef.current) return userRef.current
    if (bootPromiseRef.current) {
      const restored = await bootPromiseRef.current
      if (restored) return restored
      if (userRef.current) return userRef.current
    }
    // If a stored token survived boot (transient non-401 failure), retry restoring it rather than
    // silently minting a duplicate guest session that would orphan an active game.
    if (tokenStore.get()) {
      const restored = await refresh()
      if (restored) return restored
      if (userRef.current) return userRef.current
      if (tokenStore.get()) {
        throw (
          lastRefreshErrorRef.current ??
          new ApiError(0, 'Could not verify your existing session because the game server is temporarily unreachable. Please try again.', 'GAME_SERVER_UNAVAILABLE')
        )
      }
    }
    if (guestPromiseRef.current) return guestPromiseRef.current

    // Omit JSON body so POST /api/auth/guest is a CORS-simple request (no OPTIONS preflight round-trip).
    const p = api<Session>('/auth/guest', { method: 'POST' })
      .then((session) => adopt(session))
      .finally(() => {
        if (guestPromiseRef.current === p) guestPromiseRef.current = null
      })
    guestPromiseRef.current = p
    return p
  }, [adopt, refresh])

  const playAsGuest = useCallback(async () => {
    await ensureGuest()
  }, [ensureGuest])

  const value = useMemo<AuthValue>(
    () => ({
      user,
      token,
      loading,
      login: async (username, password) => {
        adopt(await api<Session>('/auth/login', { body: { username, password } }))
      },
      signup: async (username, password) => {
        adopt(await api<Session>('/auth/signup', { body: { username, password } }))
      },
      playAsGuest,
      ensureGuest,
      logout,
      logoutAll,
      refresh,
      setAuthToken,
    }),
    [user, token, loading, adopt, playAsGuest, ensureGuest, logout, logoutAll, refresh, setAuthToken],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
