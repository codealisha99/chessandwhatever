import { X } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export function Modal({ open, onClose, children, width = 'max-w-md', label }: { open: boolean; onClose: () => void; children: ReactNode; width?: string; label: string }) {
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // move focus into the dialog, keep Tab inside it, and hand focus back to whatever opened it
  useEffect(() => {
    if (!open) return
    const opener = document.activeElement as HTMLElement | null
    panel.current?.focus()
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !panel.current) return
      const items = panel.current.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
      const first = items[0]
      const last = items[items.length - 1]
      if (!first || !last) return
      const wrapTo = e.shiftKey
        ? document.activeElement === first || document.activeElement === panel.current
          ? last
          : null
        : document.activeElement === last
          ? first
          : null
      if (wrapTo) {
        e.preventDefault()
        wrapTo.focus()
      }
    }
    document.addEventListener('keydown', trap)
    return () => {
      document.removeEventListener('keydown', trap)
      opener?.focus?.()
    }
  }, [open])

  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={label}>
      <div className="absolute inset-0 bg-[#171717]/65 backdrop-blur-[2px]" onClick={onClose} />
      <div ref={panel} tabIndex={-1} className={`arcade-modal relative w-full ${width} animate-pop rounded-[22px] p-7 outline-none`}>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="arcade-chip absolute right-4 top-4 flex size-8 items-center justify-center rounded-lg"
        >
          <X className="size-4" />
        </button>
        {children}
      </div>
    </div>,
    document.body,
  )
}
