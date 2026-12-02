import { Link } from 'react-router-dom'

export default function NotFound() {
  return (
    <div className="mx-auto max-w-[1320px] px-5 py-24 sm:px-8">
      <div className="display brand-headline text-[clamp(5rem,16vw,11rem)]">404</div>
      <h1 className="mt-4 text-2xl font-extrabold">There's nothing on this square</h1>
      <p className="mt-2 max-w-md text-ink-400">The link may be mistyped, or the page has been removed.</p>
      <Link to="/" className="arcade-btn arcade-btn-primary mt-8 inline-flex h-11 items-center rounded-xl px-5 text-sm">
        Go to the lobby
      </Link>
    </div>
  )
}
