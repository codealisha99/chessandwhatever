export interface ScrollContainerLike {
  scrollTop: number
  clientTop: number
  clientHeight: number
  scrollHeight: number
  getBoundingClientRect: () => { top: number; bottom: number }
}

export interface ScrollTargetLike {
  getBoundingClientRect: () => { top: number; bottom: number }
}

/**
 * Scroll `container` vertically just enough to keep `target` visible inside
 * `container`'s own scrollport, without ever scrolling any ancestor container
 * or the document viewport.
 */
export function scrollChildIntoContainer(container: ScrollContainerLike | null, target: ScrollTargetLike | null): void {
  if (!container || !target) return
  if (container.scrollHeight <= container.clientHeight) return

  const cRect = container.getBoundingClientRect()
  const tRect = target.getBoundingClientRect()
  const viewTop = cRect.top + container.clientTop
  const viewBottom = viewTop + container.clientHeight

  if (tRect.top < viewTop) {
    container.scrollTop = Math.max(0, container.scrollTop - (viewTop - tRect.top))
  } else if (tRect.bottom > viewBottom) {
    const maxScroll = container.scrollHeight - container.clientHeight
    container.scrollTop = Math.min(maxScroll, container.scrollTop + (tRect.bottom - viewBottom))
  }
}

/**
 * Scroll `container` to its bottom without ever scrolling any ancestor
 * container or the document viewport.
 */
export function scrollContainerToBottom(
  container: Pick<ScrollContainerLike, 'scrollTop' | 'scrollHeight' | 'clientHeight'> | null,
): void {
  if (!container) return
  if (container.scrollHeight <= container.clientHeight) return
  container.scrollTop = container.scrollHeight - container.clientHeight
}
