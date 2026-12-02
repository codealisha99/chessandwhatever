import { LogOut, Menu, Settings, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { useOnline } from '../context/OnlineContext'
import { SettingsModal } from './SettingsModal'
import { Avatar } from './ui'
import { formatRating } from '../lib/chess'

const NAV = [
  { to: '/', label: 'Play', end: true },
  { to: '/computer', label: 'Practice' },
  { to: '/watch', label: 'Watch' },
  { to: '/leaderboard', label: 'Rankings' },
]

export function Logo({ className = '', imgClassName = 'h-10 sm:h-11 md:h-12' }: { className?: string; imgClassName?: string }) {
  return (
    <Link
      to="/"
      className={`brand-logo inline-flex shrink-0 items-center transition-transform duration-150 hover:scale-[1.03] ${className}`}
      aria-label="Chess and Whatever home"
    >
      <img
        src="/chess-and-whatever-logo-transparent.png"
        alt="Chess and Whatever"
        width={796}
        height={480}
        decoding="async"
        className={`block w-auto object-contain select-none ${imgClassName}`}
      />
    </Link>
  )
}

export function Layout() {
  const { user, logout } = useAuth()
  const { status, toasts, dismiss } = useOnline()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const navigate = useNavigate()
  const { pathname } = useLocation()

  const navLinks = (onClick?: () => void) =>
    NAV.map(({ to, label, end }) => (
      <NavLink
        key={to}
        to={to}
        end={end}
        onClick={onClick}
        className={({ isActive }) => `arcade-nav-link ${isActive ? 'active' : ''}`}
      >
        {label}
      </NavLink>
    ))

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="arcade-header sticky top-0 z-40">
        <div className="mx-auto flex h-16 max-w-[1320px] items-center justify-between gap-4 px-5 sm:px-8 lg:gap-6">
          <div className="flex items-center gap-5 lg:gap-10">
            <Logo />
            <nav aria-label="Main" className="hidden items-center gap-5 md:flex lg:gap-7">{navLinks()}</nav>
          </div>
          <div className="flex items-center gap-2">
            {user && <ConnectionDot status={status} />}
            <IconButton label="Settings" onClick={() => setSettingsOpen(true)}>
              <Settings className="size-[18px]" />
            </IconButton>
            {user ? (
              <>
                <Link to={`/u/${user.username}`} className="ml-0.5 flex items-center gap-2.5 rounded-xl py-1 pl-1 pr-2.5 transition-colors hover:bg-white/10">
                  <Avatar name={user.username} size={32} />
                  <span className="hidden text-sm leading-tight lg:block">
                    <span className="block font-bold text-[#FFF4D6]">{user.username}</span>
                    <span className="digits block text-[12px] text-[#FFD522]">{formatRating(user.rating, user.games)}</span>
                  </span>
                </Link>
                <IconButton
                  label="Sign out"
                  className="max-sm:hidden"
                  onClick={() => {
                    logout()
                    navigate('/')
                  }}
                >
                  <LogOut className="size-[18px]" />
                </IconButton>
              </>
            ) : (
              <div className="hidden items-center gap-2 sm:flex">
                <Link to="/login" className="whitespace-nowrap rounded-lg px-3 py-2 text-sm font-bold text-[#FFF4D6] transition-colors hover:text-[#FFD522]">
                  Sign in
                </Link>
                <Link to="/signup" className="arcade-nav-cta whitespace-nowrap rounded-[10px] px-4 py-2 text-sm">
                  Create account
                </Link>
              </div>
            )}
            <IconButton label="Menu" className="md:hidden" onClick={() => setMenuOpen((o) => !o)}>
              {menuOpen ? <X className="size-5" /> : <Menu className="size-5" />}
            </IconButton>
          </div>
        </div>
        {menuOpen && (
          <nav aria-label="Main" className="flex flex-col gap-1 border-t border-white/10 bg-[#171717] px-5 py-3 md:hidden">
            {navLinks(() => setMenuOpen(false))}
            {user ? (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false)
                  logout()
                  navigate('/')
                }}
                className="py-2 text-left text-[15px] font-bold text-[#FFF4D6] hover:text-[#FFD522]"
              >
                Sign out
              </button>
            ) : (
              <div className="mt-2 flex items-center gap-2 border-t border-white/10 pt-3">
                <NavLink to="/login" onClick={() => setMenuOpen(false)} className="rounded-lg px-3 py-2 text-sm font-bold text-[#FFF4D6] hover:text-[#FFD522]">
                  Sign in
                </NavLink>
                <NavLink to="/signup" onClick={() => setMenuOpen(false)} className="arcade-nav-cta rounded-[10px] px-4 py-2 text-sm">
                  Create account
                </NavLink>
              </div>
            )}
          </nav>
        )}
      </header>

      {/* keyed by path so each route change plays the page entrance once */}
      <main key={pathname} className="flex-1 animate-page">
        <Outlet />
      </main>

      <footer className="arcade-footer mt-16">
        <div className="mx-auto flex w-full max-w-[1320px] flex-wrap items-end justify-between gap-6 px-5 py-10 sm:px-8">
          <div>
            <Logo imgClassName="h-9 sm:h-10" />
            <p className="annot mt-3 text-[15px] text-[#FFF4D6]/80">Free to play, no ads. Every move checked by the server.</p>
          </div>
          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px] font-semibold">
            {NAV.map(({ to, label }) => (
              <Link key={to} to={to}>
                {label}
              </Link>
            ))}
            <Link to="/analysis">
              Analysis board
            </Link>
            <span className="text-[#FFF4D6]/60">Engine: Stockfish 19. Pieces: cburnett.</span>
          </nav>
        </div>
      </footer>

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      <div className="pointer-events-none fixed bottom-5 left-1/2 z-[60] flex w-full max-w-sm -translate-x-1/2 flex-col gap-2 px-4" aria-live="polite">
        {toasts.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => dismiss(t.id)}
            className={`pointer-events-auto animate-pop rounded-xl border-2 border-[#171717] px-4 py-3 text-left text-sm font-bold shadow-[4px_4px_0_#171717] ${
              t.tone === 'error' ? 'bg-[#C41219] text-white' : 'bg-[#FFD522] text-[#171717]'
            }`}
          >
            {t.text}
          </button>
        ))}
      </div>
    </div>
  )
}

/** connecting (first connect or a retry) is normal and brief; only a stopped connection is shown in red */
const CONNECTION = {
  online: { label: 'Connected', dot: 'bg-[#0F9D8F]' },
  connecting: { label: 'Connecting', dot: 'animate-pulse bg-[#FFD522]' },
  offline: { label: 'Offline', dot: 'bg-[#E71920]' },
} as const

function ConnectionDot({ status }: { status: keyof typeof CONNECTION }) {
  const { label, dot } = CONNECTION[status]
  return (
    <span className="mr-1 hidden items-center gap-2 rounded-full border border-white/15 bg-white/5 px-2.5 py-1 text-[12px] font-semibold text-[#FFF4D6] lg:flex" role="status">
      <span className={`size-2 rounded-full ${dot}`} />
      {label}
    </span>
  )
}

function IconButton({ label, onClick, children, className = '' }: { label: string; onClick: () => void; children: ReactNode; className?: string }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={`arcade-nav-icon flex size-9 items-center justify-center rounded-lg ${className}`}>
      {children}
    </button>
  )
}
