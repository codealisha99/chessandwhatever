import { History, UserX } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { GameRow, RatingChart } from '../components/GameRow'
import { formatRating, isProvisionalRating, ratingHistory } from '../lib/chess'
import { Avatar, EmptyState, ProvisionalBadge, Spinner } from '../components/ui'
import { api } from '../lib/api'
import type { GameSummary, User } from '../lib/types'

interface ProfileData {
  user: User
  online: boolean
  games: GameSummary[]
}

export default function Profile() {
  const { username = '' } = useParams()
  const [data, setData] = useState<ProfileData | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setData(null)
    setError(null)
    api<ProfileData>(`/users/${encodeURIComponent(username)}`).then(setData).catch((e: Error) => setError(e.message))
  }, [username])

  if (error) return <div className="mx-auto max-w-[1000px] px-5 py-12 sm:px-8"><EmptyState icon={<UserX className="size-7" />} title="No player by that name">{error}</EmptyState></div>
  if (!data) return <div className="mx-auto max-w-[1000px] px-5 py-24 sm:px-8"><Spinner className="size-8" /></div>

  const { user, online, games } = data
  const history = ratingHistory(games, user.id)
  const peak = history.length ? Math.max(...history, user.rating) : user.rating

  return (
    <div className="mx-auto max-w-[1000px] px-5 py-12 sm:px-8">
      <div className="flex flex-wrap items-end justify-between gap-8">
        <div className="flex items-center gap-5">
          <Avatar name={user.username} size={72} online={online} />
          <div className="min-w-0">
            <h1 className="display brand-headline truncate text-[clamp(3rem,7vw,4.75rem)]">{user.username}</h1>
            <p className="mt-2 text-[15px] text-ink-400">
              {online ? <span className="font-bold text-win">Online now</span> : 'Offline'}
              <span className="mx-2 text-ink-600" aria-hidden>/</span>
              {user.isGuest ? 'Guest account' : `Member since ${new Date(user.createdAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}`}
            </p>
          </div>
        </div>
        <div className="text-right">
          <div className="digits text-[clamp(4rem,9vw,6rem)] leading-[0.85] text-[#C41219]">{formatRating(user.rating, user.games)}</div>
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2 text-[13px] font-semibold text-ink-400">
            {isProvisionalRating(user.games) && <ProvisionalBadge games={user.games} />}
            <span>
              {user.games === 0
                ? 'No rated games'
                : isProvisionalRating(user.games)
                  ? `${user.games} ${user.games === 1 ? 'game' : 'games'} · Peak ${peak}`
                  : `Rating · Peak ${peak}`}
            </span>
          </div>
        </div>
      </div>

      <dl className="arcade-card mt-12 grid grid-cols-2 divide-x divide-y divide-[#171717]/15 overflow-hidden rounded-2xl sm:grid-cols-4 sm:divide-y-0">
        {[
          ['Games', user.games, 'text-ink-100'],
          ['Won', user.wins, 'text-win'],
          ['Drawn', user.draws, 'text-draw'],
          ['Lost', user.losses, 'text-loss'],
        ].map(([label, value, cls]) => (
          <div key={label} className="bg-white px-5 py-4">
            <dt className="text-[12px] font-extrabold uppercase tracking-wider text-ink-400">{label}</dt>
            <dd className={`digits mt-1 text-[2.25rem] leading-none ${cls}`}>{value}</dd>
          </div>
        ))}
      </dl>

      {history.length > 1 && <RatingChart values={history} />}

      <h2 className="display mb-3 mt-14 flex items-center gap-2 text-3xl">Recent games</h2>
      {games.length === 0 ? (
        <EmptyState icon={<History className="size-7" />} title="No rated games yet">
          Finished rated games appear here, with a link to replay and analyse each one.
        </EmptyState>
      ) : (
        <ul className="arcade-card rounded-2xl px-6 py-2">
          {games.map((g) => (
            <GameRow key={g.id} game={g} userId={user.id} />
          ))}
        </ul>
      )}
    </div>
  )
}
