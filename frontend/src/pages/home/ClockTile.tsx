import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { TimeControlOption } from '../../lib/timeControls'

/** One time control as a chess-clock button. `waiting` = other players queued for it right now. */
export function ClockTile({ tc, searching, disabled, waiting = 0, onClick }: { tc: TimeControlOption; searching: boolean; disabled: boolean; waiting?: number; onClick: () => void }) {
  const [base, inc] = tc.id.split('+')
  const [secs, setSecs] = useState(0)
  useEffect(() => {
    if (!searching) return setSecs(0)
    const start = Date.now()
    const t = setInterval(() => setSecs(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => clearInterval(t)
  }, [searching])

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-pressed={searching}
      aria-label={searching ? `Searching for a ${tc.label} game, select to cancel` : `Play ${base} minutes plus ${inc} seconds${waiting ? `, ${waiting} waiting` : ''}`}
      className="clock-tile group relative flex h-[80px] items-center justify-between rounded-[14px] px-4 text-left"
    >
      <span className="plunger" aria-hidden />
      <span className="digits flex items-baseline gap-1 text-[2.2rem] leading-none">
        {base}
        <span className={`text-[1.1rem] ${searching ? 'text-[#FFD522]' : 'text-ink-400 group-hover:text-[#171717]'}`}>+{inc}</span>
      </span>
      {searching ? (
        <span className="digits flex flex-col items-end gap-1 text-[13px] leading-tight text-white">
          <span className="inline-flex items-center rounded-md border border-[#171717] bg-[#FFD522] px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-[#171717] animate-pulse">
            SEARCHING...
          </span>
          <span className="flex items-center gap-1 font-extrabold text-white">
            {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}
            <X className="size-3.5 opacity-90" />
          </span>
        </span>
      ) : waiting > 0 ? (
        <span className="flex items-center gap-1.5 rounded-full border border-[#171717] bg-[#FFF4D6] px-2 py-0.5 text-[11px] font-extrabold text-[#171717]" aria-hidden>
          <span className="size-2 rounded-full bg-[#E71920] animate-pulse" />
          {waiting} waiting
        </span>
      ) : null}
    </button>
  )
}
