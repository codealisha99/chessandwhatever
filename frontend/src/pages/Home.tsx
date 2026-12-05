import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useOnline } from '../context/OnlineContext'
import { api, ApiError } from '../lib/api'
import { TIME_CONTROLS } from '../lib/timeControls'
import type { Color } from '../lib/types'
import { ClockDemo } from './home/ClockDemo'
import { ClockGrid } from './home/ClockGrid'
import { ClockTile } from './home/ClockTile'
import { Desk } from './home/Desk'
import { EngineLadder } from './home/EngineLadder'
import { Faq } from './home/Faq'
import { FriendInvite } from './home/FriendInvite'
import { GameModeChooser } from './home/GameModeChooser'
import { LiveGames } from './home/LiveGames'
import { OperaGame } from './home/OperaGame'

interface Stats {
  online: number
  playing: number
  waiting: number
  /** players queued per time control, e.g. { "5+3": 1 } */
  waitingBy?: Record<string, number>
  players: number
  games: number
}

type Pending = { kind: 'queue'; tc: string } | { kind: 'room'; tc: string; color: Color | 'random' } | null

/** offered again at the end of the landing story */
const CLOSING_TCS = ['3+2', '5+3', '10+0']

export default function Home() {
  const { user, ensureGuest } = useAuth()
  const { status, connectionError, queuedFor, room, send, notify } = useOnline()
  const [pending, setPending] = useState<Pending>(null)
  const [awaitingQueueTc, setAwaitingQueueTc] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [stats, setStats] = useState<Stats | null>(null)
  const onlineClocksRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const load = () => api<Stats>('/stats').then(setStats).catch(() => setStats(null))
    load()
    const t = setInterval(load, 10_000)
    return () => clearInterval(t)
  }, [])

  // actions requested before the socket was ready (e.g. right after guest sign-in)
  useEffect(() => {
    if (!pending || status !== 'online') return
    const ok =
      pending.kind === 'queue'
        ? send({ type: 'queue', tc: pending.tc })
        : send({ type: 'create_room', tc: pending.tc, color: pending.color })
    if (ok) {
      if (pending.kind === 'queue') setAwaitingQueueTc(pending.tc)
      setPending(null)
    } else {
      notify('Matchmaking connection is temporarily unavailable. Retrying…', 'error')
    }
  }, [pending, status, send, notify])

  // Clear awaitingQueueTc once the server confirms lobby state (or after a brief safety timeout)
  useEffect(() => {
    if (!awaitingQueueTc) return
    if (queuedFor === awaitingQueueTc) {
      setAwaitingQueueTc(null)
      return
    }
    const t = setTimeout(() => setAwaitingQueueTc(null), 5000)
    return () => clearTimeout(t)
  }, [awaitingQueueTc, queuedFor])

  // Only clear pending action if the user was signed out / session expired (status === 'offline' and !user).
  // Keep pending alive while OnlineContext is actively retrying ('connecting') so the user's pick isn't dropped!
  useEffect(() => {
    if ((pending || awaitingQueueTc) && !user && status === 'offline') {
      setPending(null)
      setAwaitingQueueTc(null)
    }
  }, [pending, awaitingQueueTc, user, status])

  async function ensureUser() {
    if (user) return true
    setBusy(true)
    try {
      await ensureGuest()
      return true
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? e.code === 'AUTH_REQUIRED'
            ? 'Authentication is required to continue. Please sign in or try again.'
            : e.message
          : 'Could not initialize a guest session. Please try again.'
      notify(msg, 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  const searching = queuedFor ?? awaitingQueueTc ?? (pending?.kind === 'queue' ? pending.tc : null)

  async function quickPlay(tc: string) {
    if (searching === tc) {
      setPending(null)
      setAwaitingQueueTc(null)
      send({ type: 'cancel_queue' })
      return
    }
    if (await ensureUser()) {
      setAwaitingQueueTc(null)
      setPending({ kind: 'queue', tc })
    }
  }

  async function createRoom(tc: string, color: Color | 'random') {
    if (await ensureUser()) setPending({ kind: 'room', tc, color })
  }

  function focusPlayOnline() {
    const el = onlineClocksRef.current
    if (!el) return
    const top = Math.max(0, el.getBoundingClientRect().top + window.scrollY - 96)
    window.scrollTo({ top, behavior: 'smooth' })
    const firstTile = el.querySelector<HTMLButtonElement>('button.clock-tile')
    firstTile?.focus({ preventScroll: true })
  }

  const waitingBy = stats?.waitingBy ?? {}
  return (
    <div className="mx-auto max-w-[1320px] px-5 pb-16 pt-10 sm:px-8 lg:pt-16">
      <section id="play" className="scroll-mt-24" aria-label="Play">
        {/* Top Hero Zone: Two columns (Heading on left, Rating card on right) */}
        <div className="grid items-start gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,480px)]">
          <div>
            <div className="arcade-badge mb-5">
              <span className="size-2 rounded-full bg-[#E71920]" aria-hidden />
              Arcade Chess · Server-Timed · Free
            </div>
            <h1 className="display brand-headline animate-rise mx-auto w-full text-center text-[clamp(4.5rem,11vw,9.2rem)] leading-[0.88] lg:mx-0 lg:text-left">
              MAKE<br />YOUR<br />MOVE.
            </h1>
            <p className="mt-6 max-w-[36rem] text-[17px] leading-relaxed text-ink-300">
              {user
                ? "Pick a clock to play online, or challenge Stockfish anytime."
                : "Rated chess against real people, timed by the server — or unrated practice against Stockfish anytime. No sign-up required."}
            </p>
          </div>

          <div className="w-full max-w-[480px] lg:justify-self-end">
            {user ? <Desk user={user} /> : <OperaGame />}
          </div>
        </div>

        {/* Choose Your Game Zone: Side-by-side Play Online & Play with Computer CTAs */}
        <GameModeChooser onlineCount={stats?.online} onPlayOnline={focusPlayOnline} />

        {/* Time-Controls Zone: Below the Choose Your Game cards */}
        <div id="online-clocks" ref={onlineClocksRef} className="mt-[clamp(2.5rem,6vh,4rem)] scroll-mt-24">
          <ClockGrid searching={searching} busy={busy} waitingBy={waitingBy} onPick={quickPlay} />

          <p className="mt-7 flex min-h-5 items-center gap-2 text-[13px] text-ink-400" aria-live="polite">
            {(searching || !!stats?.online) && <span className={`size-1.5 shrink-0 rounded-full bg-accent-500 ${searching ? 'animate-pulse' : ''}`} />}
            {searching
              ? pending && status !== 'online'
                ? (connectionError ?? 'Connecting to the game server…')
                : 'Looking for an opponent. Tap the clock again to stop.'
              : stats?.online
                ? `${stats.online} ${stats.online === 1 ? 'player' : 'players'} online, ${stats.playing} ${stats.playing === 1 ? 'game' : 'games'} in progress.`
                : ''}
          </p>
        </div>
      </section>

      <section className="mt-24 grid items-start gap-12 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:gap-20" aria-label="More ways to play">
        <FriendInvite room={room} busy={busy} onCreate={createRoom} onCancel={() => send({ type: 'cancel_room' })} />
        <LiveGames />
      </section>

      {!user && (
        <div className="mt-32 space-y-32 sm:mt-40 sm:space-y-40">
          <ClockDemo />
          <EngineLadder />
          <Faq />
          <section className="arcade-halftone-yellow rounded-[28px] px-6 py-12 sm:px-12 sm:py-16" aria-labelledby="closing-heading">
            <h2 id="closing-heading" className="display text-[clamp(3rem,7vw,5.5rem)] text-[#171717]">
              Pick a clock.
            </h2>
            <p className="mt-3 max-w-lg text-[16px] font-medium leading-relaxed text-[#171717]/85">
              One click starts the search. If nobody is waiting yet, you'll be first in the queue for the next player who picks the same clock.
            </p>
            <div className="mt-9 grid max-w-2xl grid-cols-2 gap-x-3 gap-y-5 pt-1.5 sm:grid-cols-3">
              {TIME_CONTROLS.filter((t) => CLOSING_TCS.includes(t.id)).map((tc) => (
                <ClockTile key={tc.id} tc={tc} searching={searching === tc.id} disabled={busy} waiting={waitingBy[tc.id] ?? 0} onClick={() => quickPlay(tc.id)} />
              ))}
            </div>
            <a href="#play" className="mt-7 inline-block text-sm font-extrabold text-[#171717] underline decoration-2 underline-offset-4 hover:text-[#C41219]">
              See all eleven time controls
            </a>
          </section>
        </div>
      )}
    </div>
  )
}
