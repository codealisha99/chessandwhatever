import { Trophy } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Avatar, EmptyState, PageHeader, Spinner } from '../components/ui'
import { useAuth } from '../context/AuthContext'
import { api } from '../lib/api'
import type { User } from '../lib/types'

const score = (u: User) => (u.games ? Math.round(((u.wins + u.draws / 2) / u.games) * 100) : 0)

export default function Leaderboard() {
  const { user: me } = useAuth()
  const [rows, setRows] = useState<User[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api<User[]>('/leaderboard').then(setRows).catch((e: Error) => setError(e.message))
  }, [])

  return (
    <div className="mx-auto max-w-[1000px] px-5 py-12 sm:px-8">
      <PageHeader title="Rankings" lede="Registered players by rating. Guest games count toward your rating, but only registered accounts are listed here." />
      {!rows && !error && <div className="py-20"><Spinner className="size-8" /></div>}
      {error && <EmptyState icon={<Trophy className="size-7" />} title="Rankings couldn't be loaded">{error}</EmptyState>}
      {rows?.length === 0 && (
        <EmptyState icon={<Trophy className="size-7" />} title="No ranked players yet">
          Create an account and finish a rated game to take the first spot.
        </EmptyState>
      )}
      {rows && rows.length > 0 && (
        <ol className="arcade-card overflow-hidden rounded-2xl">
          <li className="grid grid-cols-[2.75rem_1fr_4.25rem] gap-2.5 border-b-2 border-[#171717] bg-[#FFD522] px-3 py-3 text-[12px] font-extrabold uppercase tracking-wider text-[#171717] sm:grid-cols-[3.5rem_1fr_6rem_6rem_5rem] sm:gap-4 sm:px-5">
            <span>Rank</span>
            <span>Player</span>
            <span className="hidden text-right sm:block">Games</span>
            <span className="hidden text-right sm:block">Score</span>
            <span className="text-right">Rating</span>
          </li>
          {rows.map((u, i) => {
            const top = i < 3
            return (
              <li key={u.id}>
                <Link
                  to={`/u/${u.username}`}
                  className={`grid grid-cols-[2.75rem_1fr_4.25rem] items-center gap-2.5 border-b border-[#171717]/12 px-3 transition-colors hover:bg-[#FFF4D6] sm:grid-cols-[3.5rem_1fr_6rem_6rem_5rem] sm:gap-4 sm:px-5 ${top ? 'py-4' : 'py-3'} ${u.id === me?.id ? 'bg-[#FFD522]/25' : ''}`}
                >
                  <span
                    className={`digits inline-flex w-9 items-center justify-center ${
                      top
                        ? 'h-9 rounded-lg border-2 border-[#171717] bg-[#E71920] text-[1.25rem] text-white shadow-[2px_2px_0_#171717]'
                        : 'text-[1.15rem] text-ink-500'
                    }`}
                  >
                    {i + 1}
                  </span>
                  <span className="flex min-w-0 items-center gap-3">
                    <Avatar name={u.username} size={top ? 40 : 30} />
                    <span className={`truncate font-bold ${top ? 'text-[17px]' : 'text-[15px]'}`}>
                      {u.username}
                      {u.id === me?.id && <span className="ml-2 rounded-full border border-[#171717] bg-[#FFD522] px-2 py-0.5 text-[11px] font-extrabold uppercase">you</span>}
                    </span>
                  </span>
                  <span className="digits hidden text-right text-[16px] text-ink-400 sm:block">{u.games}</span>
                  <span className="digits hidden text-right text-[16px] text-ink-400 sm:block">{score(u)}%</span>
                  <span className={`digits text-right ${top ? 'text-[1.7rem] text-[#C41219]' : 'text-[1.25rem]'}`}>{u.rating}</span>
                </Link>
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
