import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../lib/api'
import type { LiveGame } from '../../lib/types'

export function LiveGames() {
  const [games, setGames] = useState<LiveGame[] | null>(null)
  useEffect(() => {
    const load = () => api<LiveGame[]>('/games/live').then(setGames).catch(() => setGames(null))
    load()
    const t = setInterval(load, 6000)
    return () => clearInterval(t)
  }, [])
  const top = games?.slice(0, 4) ?? []
  return (
    <div className="arcade-card rounded-2xl p-6 sm:p-7">
      <h2 className="display text-3xl text-ink-100">Being played now</h2>
      {top.length === 0 ? (
        <p className="mt-2 max-w-sm text-[15px] leading-relaxed text-ink-400">No games in progress. Start one above and it will show up here for others to watch.</p>
      ) : (
        <ul className="mt-4 divide-y divide-[#171717]/10">
          {top.map((g) => (
            <li key={g.id}>
              <Link to={`/play/${g.id}`} className="-mx-3 flex items-center justify-between gap-4 rounded-xl px-3 py-2.5 transition-colors hover:bg-[#FFF4D6]">
                <span className="min-w-0 text-[15px]">
                  <span className="block truncate font-bold">
                    {g.white.username} <span className="text-ink-500">v</span> {g.black.username}
                  </span>
                  <span className="text-[13px] text-ink-500">Move {Math.max(1, Math.ceil(g.ply / 2))}, {g.tc.replace('+', ' + ')}</span>
                </span>
                <span className="digits shrink-0 rounded-md border border-[#171717] bg-[#FFD522] px-2 py-0.5 text-[14px] text-[#171717]">
                  {(g.white.games === 0 || g.white.isGuest) && (g.black.games === 0 || g.black.isGuest)
                    ? 'GUEST'
                    : Math.round((g.white.rating + g.black.rating) / 2)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Link to="/watch" className="mt-5 inline-block text-sm font-extrabold text-[#C41219] underline decoration-2 underline-offset-4 hover:text-[#171717]">
        See all live games
      </Link>
    </div>
  )
}
