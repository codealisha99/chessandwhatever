import { Info, Loader2 } from 'lucide-react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { isProvisionalRating, provisionalTooltip } from '../lib/chess'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'

const VARIANTS: Record<Variant, string> = {
  primary: 'arcade-btn arcade-btn-primary',
  secondary: 'arcade-btn arcade-btn-secondary',
  ghost: 'arcade-btn arcade-btn-ghost',
  danger: 'arcade-btn arcade-btn-danger',
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  className = '',
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' | 'lg'; loading?: boolean }) {
  const sizes = { sm: 'h-9 px-3 text-[13px] gap-1.5 rounded-lg', md: 'h-10 px-4 text-sm gap-2 rounded-[10px]', lg: 'h-12 px-6 text-[15px] gap-2.5 rounded-xl' }
  return (
    <button
      type="button"
      disabled={disabled || loading}
      className={`inline-flex cursor-pointer select-none items-center justify-center disabled:pointer-events-none ${VARIANTS[variant]} ${sizes[size]} ${className}`}
      {...rest}
    >
      {loading && <Loader2 className="size-4 animate-spin" />}
      {children}
    </button>
  )
}

/** A crisp comic-arcade card panel with bold ink border and controlled offset shadow. */
export function Card({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <div className={`arcade-card rounded-2xl ${className}`}>
      {children}
    </div>
  )
}

export function Spinner({ className = '' }: { className?: string }) {
  return <Loader2 className={`animate-spin text-ink-100 ${className}`} />
}

/** Monogram badge with comic ink outline. */
export function Avatar({ name, size = 36, online }: { name: string; size?: number; online?: boolean }) {
  const letter = name.startsWith('Guest_') ? 'G' : name.slice(0, 1).toUpperCase()
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <div
        className="digits flex h-full w-full items-center justify-center rounded-[28%] border-2 border-[#171717] bg-[#FFD522] text-[#171717] shadow-[2px_2px_0_#171717]"
        style={{ fontSize: size * 0.5 }}
      >
        {letter}
      </div>
      {online !== undefined && (
        <span
          className={`absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-[#171717] ${online ? 'bg-[#0F9D8F]' : 'bg-[#8A8A94]'}`}
          title={online ? 'Online' : 'Offline'}
        />
      )}
    </div>
  )
}

export function Delta({ value }: { value: number }) {
  if (value === 0) return <span className="text-ink-400">±0</span>
  return <span className={value > 0 ? 'text-win' : 'text-loss'}>{value > 0 ? `+${value}` : `−${Math.abs(value)}`}</span>
}

/** Clear provisional rating badge with accessible hover/focus tooltip (replaces ambiguous "?" suffix). */
export function ProvisionalBadge({ games, compact = false }: { games?: number; compact?: boolean }) {
  if (!isProvisionalRating(games)) return null
  const tip = provisionalTooltip(games)
  return (
    <span className="group/prov relative inline-flex items-center">
      <button
        type="button"
        title={tip}
        aria-label={tip}
        className={`inline-flex cursor-help items-center gap-1 rounded-md border border-[#171717]/40 bg-[#FFD522]/45 font-extrabold uppercase tracking-wider text-[#171717] transition hover:bg-[#FFD522]/80 focus:outline-none ${
          compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-2 py-0.5 text-[11px]'
        }`}
      >
        Provisional
        <Info className={compact ? 'size-2.5' : 'size-3'} aria-hidden />
      </button>
      <span
        role="tooltip"
        className="pointer-events-none invisible absolute bottom-full right-0 z-30 mb-2 w-60 rounded-xl border-2 border-[#171717] bg-[#171717] px-3 py-2 text-left text-[12px] font-medium normal-case tracking-normal leading-snug text-[#FFF4D6] opacity-0 shadow-[3px_3px_0_#FFD522] transition-opacity group-focus-within/prov:visible group-focus-within/prov:opacity-100 group-hover/prov:visible group-hover/prov:opacity-100"
      >
        {tip}
      </span>
    </span>
  )
}

export function PageHeader({ title, lede, children }: { title: ReactNode; lede?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-10 flex flex-wrap items-end justify-between gap-6">
      <div className="max-w-2xl">
        <h1 className="display brand-headline text-6xl md:text-7xl">{title}</h1>
        {lede && <p className="mt-4 text-[15px] leading-relaxed text-ink-400">{lede}</p>}
      </div>
      {children}
    </div>
  )
}

export function EmptyState({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="arcade-card flex flex-col items-start gap-3 rounded-2xl px-6 py-10">
      <div className="flex size-11 items-center justify-center rounded-xl border-2 border-[#171717] bg-[#FFD522] text-[#171717] shadow-[2px_2px_0_#171717]">{icon}</div>
      <div className="text-lg font-extrabold text-ink-100">{title}</div>
      {children && <div className="max-w-md text-sm leading-relaxed text-ink-400">{children}</div>}
    </div>
  )
}

export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-4 py-3">
      <span>
        <span className="block text-sm font-bold text-ink-100">{label}</span>
        {hint && <span className="block text-xs text-ink-400">{hint}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full border-2 border-[#171717] transition-colors ${checked ? 'bg-[#E71920]' : 'bg-[#FFF4D6]'}`}
      >
        <span
          className={`absolute top-0.5 size-5 rounded-full border-2 border-[#171717] transition-all ${
            checked ? 'left-[22px] bg-[#FFD522]' : 'left-0.5 bg-white'
          }`}
        />
      </button>
    </label>
  )
}
