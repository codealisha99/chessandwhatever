import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { scrollChildIntoContainer } from '../lib/scroll'

interface Props {
  sans: string[]
  /** index of the ply being viewed; -1 = start position */
  cursor: number
  onJump: (ply: number) => void
  footer?: string
}

export function MoveList({ sans, cursor, onJump, footer }: Props) {
  const listRef = useRef<HTMLDivElement>(null)
  const last = sans.length - 1

  useEffect(() => {
    const container = listRef.current
    const el = container?.querySelector<HTMLElement>('[data-current="true"]') ?? null
    scrollChildIntoContainer(container, el)
  }, [cursor])

  // keyboard navigation (ignored while typing in inputs)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea')) return
      if (e.key === 'ArrowLeft') onJump(Math.max(-1, cursor - 1))
      else if (e.key === 'ArrowRight') onJump(Math.min(last, cursor + 1))
      else if (e.key === 'ArrowUp' || e.key === 'Home') onJump(-1)
      else if (e.key === 'ArrowDown' || e.key === 'End') onJump(last)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cursor, last, onJump])

  const rows = []
  for (let i = 0; i < sans.length; i += 2) rows.push(i)

  const cell = (ply: number) =>
    ply < sans.length ? (
      <button
        type="button"
        data-current={ply === cursor}
        aria-current={ply === cursor ? 'step' : undefined}
        onClick={() => onJump(ply)}
        className={`move-cell rounded-md px-2.5 py-1.5 text-left text-[15px] font-medium transition-colors ${
          ply === cursor ? 'bg-chalk-400 text-ink-950' : 'text-ink-200 hover:bg-white/5'
        }`}
      >
        {sans[ply]}
      </button>
    ) : (
      <span />
    )

  const nav = [
    { icon: ChevronFirst, to: -1, label: 'First move' },
    { icon: ChevronLeft, to: Math.max(-1, cursor - 1), label: 'Previous move' },
    { icon: ChevronRight, to: Math.min(last, cursor + 1), label: 'Next move' },
    { icon: ChevronLast, to: last, label: 'Last move' },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={listRef} className="scroll-thin min-h-[120px] flex-1 overflow-y-auto px-3 py-2 [overflow-anchor:none]">
        {sans.length === 0 ? (
          <div className="annot px-2 py-8 text-[16px] text-ink-400">White to play. The moves will be written down here.</div>
        ) : (
          <div>
            {rows.map((i) => (
              <div
                key={i}
                className={`grid grid-cols-[2.75rem_1fr_1fr] items-center rounded-md border-b border-[#171717]/10 py-0.5 ${(i / 2) % 2 === 1 ? 'bg-[#FFF4D6]/60' : ''}`}
              >
                <span className="digits pl-1.5 text-[14px] text-ink-500">{i / 2 + 1}</span>
                {cell(i)}
                {cell(i + 1)}
              </div>
            ))}
          </div>
        )}
        {footer && <div className="annot mt-4 border-t border-white/[0.06] px-2 pt-3 text-[16px] text-ink-200">{footer}</div>}
      </div>
      <div className="grid grid-cols-4 gap-1.5 border-t border-white/5 bg-[#FFF4D6]/60 p-2">
        {nav.map(({ icon: Icon, to, label }) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            disabled={sans.length === 0}
            onClick={() => onJump(to)}
            className="arcade-chip flex h-9 items-center justify-center rounded-lg disabled:opacity-35"
          >
            <Icon className="size-5" />
          </button>
        ))}
      </div>
    </div>
  )
}
