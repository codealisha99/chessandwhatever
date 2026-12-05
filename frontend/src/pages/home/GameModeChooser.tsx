import { ArrowDown, ArrowRight, Bot, Swords } from 'lucide-react'
import { Link } from 'react-router-dom'

interface Props {
  onlineCount?: number
  onPlayOnline: () => void
}

/** Two equally prominent landing-page CTAs: Play Online (human matchmaking) and Play with Computer (existing /computer Stockfish flow). */
export function GameModeChooser({ onlineCount, onPlayOnline }: Props) {
  return (
    <section className="mt-[clamp(2.5rem,6vh,4.25rem)]" aria-labelledby="choose-game-heading">
      <div className="mb-5 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="choose-game-heading" className="display text-[clamp(2rem,4.5vw,3.1rem)] text-[#171717]">
          CHOOSE YOUR GAME
        </h2>
        {onlineCount !== undefined && onlineCount > 0 && (
          <span className="inline-flex items-center gap-2 rounded-full border-2 border-[#171717] bg-white px-3 py-1 text-xs font-extrabold text-[#171717] shadow-[2px_2px_0_#171717]">
            <span className="size-2 animate-pulse rounded-full bg-[#0F9D8F]" aria-hidden />
            {onlineCount} {onlineCount === 1 ? 'player' : 'players'} online
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        {/* Card 1: PLAY ONLINE */}
        <button
          type="button"
          data-testid="cta-play-online"
          onClick={onPlayOnline}
          className="arcade-card group flex min-h-[156px] w-full cursor-pointer flex-col justify-between rounded-2xl p-6 text-left transition duration-150 hover:-translate-y-0.5 hover:bg-[#FFF4D6] hover:shadow-[7px_7px_0_#171717] active:translate-x-[2px] active:translate-y-[2px] active:shadow-[2px_2px_0_#171717] sm:p-7"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="flex size-13 shrink-0 items-center justify-center rounded-xl border-[2.5px] border-[#171717] bg-[#E71920] text-white shadow-[3px_3px_0_#171717] transition-transform duration-150 group-hover:scale-105">
              <Swords className="size-6" aria-hidden />
            </div>
            <span className="rounded-full border-2 border-[#171717] bg-[#FFF4D6] px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wider text-[#171717]">
              11 Clocks
            </span>
          </div>

          <div className="mt-5">
            <div className="display text-[2rem] leading-none text-[#171717] sm:text-[2.25rem]">
              PLAY ONLINE
            </div>
            <p className="mt-2 text-[15px] font-medium leading-snug text-ink-300">
              Challenge another player.
            </p>
          </div>

          <div className="mt-5 flex items-center justify-between gap-3 border-t-2 border-[#171717]/10 pt-3.5 text-sm font-extrabold text-[#C41219]">
            <span>Pick a time control</span>
            <ArrowDown className="size-4 shrink-0 transition-transform duration-150 group-hover:translate-y-0.5" aria-hidden />
          </div>
        </button>

        {/* Card 2: PLAY WITH COMPUTER (reuses existing /computer Stockfish flow) */}
        <Link
          to="/computer"
          data-testid="cta-play-computer"
          className="arcade-card group flex min-h-[156px] w-full flex-col justify-between rounded-2xl p-6 text-left transition duration-150 hover:-translate-y-0.5 hover:bg-[#FFD522]/30 hover:shadow-[7px_7px_0_#171717] active:translate-x-[2px] active:translate-y-[2px] active:shadow-[2px_2px_0_#171717] sm:p-7"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="flex size-13 shrink-0 items-center justify-center rounded-xl border-[2.5px] border-[#171717] bg-[#FFD522] text-[#171717] shadow-[3px_3px_0_#171717] transition-transform duration-150 group-hover:scale-105">
              <Bot className="size-6" aria-hidden />
            </div>
            <span className="rounded-full border-2 border-[#171717] bg-[#FFD522] px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wider text-[#171717]">
              Stockfish 19
            </span>
          </div>

          <div className="mt-5">
            <div className="display text-[2rem] leading-none text-[#171717] sm:text-[2.25rem]">
              PLAY WITH COMPUTER
            </div>
            <p className="mt-2 text-[15px] font-medium leading-snug text-ink-300">
              Challenge Stockfish anytime.
            </p>
          </div>

          <div className="mt-5 flex items-center justify-between gap-3 border-t-2 border-[#171717]/10 pt-3.5 text-sm font-extrabold text-[#171717] group-hover:text-[#C41219]">
            <span>8 difficulty levels · Instant play</span>
            <ArrowRight className="size-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden />
          </div>
        </Link>
      </div>
    </section>
  )
}
