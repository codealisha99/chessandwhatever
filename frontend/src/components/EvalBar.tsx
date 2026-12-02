import { evalToShare, formatEval, type EngineLine } from '../lib/engine'
import type { Color } from '../lib/types'

export function EvalBar({ line, orientation }: { line: EngineLine | null; orientation: Color }) {
  const share = evalToShare(line)
  const whiteAhead = share >= 0.5
  return (
    <div
      data-testid="eval-bar"
      className={`relative w-3.5 shrink-0 overflow-hidden rounded-md bg-[#1B1B1E] ring-2 ring-[#1B1B1E] sm:w-5 ${orientation === 'black' ? 'rotate-180' : ''}`}
    >
      <div
        data-testid="eval-bar-fill"
        className="absolute inset-x-0 bottom-0 bg-[#FFFDF5] transition-[height] duration-500 ease-out"
        style={{ height: `${share * 100}%` }}
      />
      <div className="absolute inset-x-0 top-1/2 h-px bg-chalk-400/70" />
      <span
        className={`absolute inset-x-0 hidden text-center digits text-[9px] font-bold sm:block ${orientation === 'black' ? 'rotate-180' : ''} ${
          whiteAhead ? 'text-[#1B1B1E]' : 'text-[#FFFDF5]'
        }`}
        style={whiteAhead ? { bottom: 4 } : { top: 4 }}
      >
        {formatEval(line)}
      </span>
    </div>
  )
}
